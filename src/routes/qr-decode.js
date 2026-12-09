import { performance } from 'node:perf_hooks';
import { config } from '../config.js';
import { decodeImageBuffer, QueueOverloadedError } from '../services/qr-pool.js';
import {
  FetchTooLargeError,
  UnsupportedMediaError,
  fetchImageSafely,
  validateImageBuffer,
} from '../services/ssrf-fetch.js';
import { verifyApiKeyHook } from '../services/auth.js';

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function decodeBase64Image(rawInput, maxBytes) {
  if (typeof rawInput !== 'string' || rawInput.trim().length === 0) {
    throw new UnsupportedMediaError('Base64 image string is empty');
  }

  let base64Str = rawInput.trim();
  const dataUriMatch = base64Str.match(/^data:([^;]+);base64,(.*)$/is);
  if (dataUriMatch) {
    base64Str = dataUriMatch[2];
  }

  // Strip whitespace/newlines that may exist in formatted base64 payloads
  const cleaned = base64Str.replace(/\s+/g, '');
  if (cleaned.length === 0) {
    throw new UnsupportedMediaError('Base64 image payload is empty');
  }

  // Check approximate decoded size before allocating memory
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (estimatedBytes > maxBytes) {
    throw new FetchTooLargeError(
      `Decoded base64 image (~${estimatedBytes} bytes) exceeds maximum limit (${maxBytes} bytes)`
    );
  }

  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length > maxBytes) {
    throw new FetchTooLargeError(
      `Decoded base64 image (${buffer.length} bytes) exceeds maximum limit (${maxBytes} bytes)`
    );
  }
  return buffer;
}

async function consumeMultipartFile(part, maxBytes) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of part.file) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      part.file.resume();
      throw new FetchTooLargeError(
        `Uploaded file exceeds maximum allowed size (${maxBytes} bytes)`
      );
    }
    chunks.push(chunk);
  }

  if (part.file.truncated) {
    throw new FetchTooLargeError(
      `Uploaded file exceeds maximum allowed size (${maxBytes} bytes)`
    );
  }

  return Buffer.concat(chunks, totalBytes);
}

async function runWithBoundedConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let fatalError = null;

  async function worker() {
    while (true) {
      if (fatalError) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await workerFn(items[idx], idx);
      } catch (err) {
        fatalError = err;
        return;
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (fatalError) {
    throw fatalError;
  }

  return results;
}

export default async function qrDecodeRoutes(fastify) {
  const appConfig = fastify.qrConfig || config;

  // POST /v1/qr/decode
  fastify.post(
    '/v1/qr/decode',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['QR Decode'],
        summary: 'Decode QR code(s) from a single image',
        description:
          'Accepts multipart/form-data (field `file`, optional fields `multi`, `enableHardFallback`, `parsePayload`), raw binary (`image/*`), or JSON (`{ base64?, dataUri?, url?, multi?, enableHardFallback?, parsePayload? }`). Validates image magic bytes and uses a 4-tier anti-bottleneck decoding cascade.',
        querystring: {
          type: 'object',
          properties: {
            multi: { type: 'boolean', description: 'Detect multiple QR codes in one image' },
            enableHardFallback: {
              type: 'boolean',
              description: 'Enable deep fallback tiers (Sharp/ZBar/SAHI/WeChat) for difficult images',
            },
            parsePayload: {
              type: 'boolean',
              description: 'Parse structured QR payloads (URL, Wi-Fi, vCard, VietQR, etc.)',
            },
          },
        },
        response: {
          200: {
            description: 'QR code(s) decoded successfully',
            type: 'object',
            additionalProperties: true,
          },
          400: {
            description: 'Invalid request payload',
            type: 'object',
            additionalProperties: true,
          },
          413: {
            description: 'Image exceeds max allowed size',
            type: 'object',
            additionalProperties: true,
          },
          415: {
            description: 'Unsupported or invalid image format',
            type: 'object',
            additionalProperties: true,
          },
          422: {
            description: 'Valid image processed, but no QR code was found',
            type: 'object',
            additionalProperties: true,
          },
          503: {
            description: 'Server overloaded / worker pool queue full',
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    async (request, reply) => {
      const maxBytes = appConfig.limits.maxFileSizeBytes;
      let buffer = null;
      let multi = parseBool(request.query?.multi, false);
      let enableHardFallback = parseBool(request.query?.enableHardFallback, true);
      let parsePayload = parseBool(request.query?.parsePayload, true);

      if (request.isMultipart()) {
        for await (const part of request.parts()) {
          if (part.type === 'file') {
            if (!buffer) {
              buffer = await consumeMultipartFile(part, maxBytes);
            } else {
              // Drain any additional files so the multipart stream finishes cleanly
              part.file.resume();
            }
          } else if (part.type === 'field') {
            if (part.fieldname === 'multi') {
              multi = parseBool(part.value, multi);
            } else if (part.fieldname === 'enableHardFallback') {
              enableHardFallback = parseBool(part.value, enableHardFallback);
            } else if (part.fieldname === 'parsePayload') {
              parsePayload = parseBool(part.value, parsePayload);
            }
          }
        }

        if (!buffer) {
          return reply.code(400).send({
            ok: false,
            error: 'BAD_REQUEST',
            message: 'Multipart request must include an image file (field "file").',
          });
        }
      } else if (Buffer.isBuffer(request.body)) {
        buffer = request.body;
      } else if (request.body && typeof request.body === 'object') {
        const body = request.body;
        if (body.multi !== undefined) multi = parseBool(body.multi, multi);
        if (body.enableHardFallback !== undefined) {
          enableHardFallback = parseBool(body.enableHardFallback, enableHardFallback);
        }
        if (body.parsePayload !== undefined) {
          parsePayload = parseBool(body.parsePayload, parsePayload);
        }

        const encoded = body.base64 ?? body.dataUri;
        if (typeof encoded === 'string' && encoded.trim().length > 0) {
          buffer = decodeBase64Image(encoded, maxBytes);
        } else if (typeof body.url === 'string' && body.url.trim().length > 0) {
          buffer = await fetchImageSafely(body.url, appConfig.limits);
        } else {
          return reply.code(400).send({
            ok: false,
            error: 'BAD_REQUEST',
            message: 'Provide a multipart `file`, raw `image/*` body, or JSON `{ base64 | dataUri | url }`.',
          });
        }
      } else {
        return reply.code(400).send({
          ok: false,
          error: 'BAD_REQUEST',
          message: 'Empty or unsupported request body.',
        });
      }

      // Always verify magic bytes & size before handing to worker pool
      await validateImageBuffer(buffer, maxBytes);

      const result = await decodeImageBuffer(buffer, {
        multi,
        enableHardFallback,
        parsePayload,
      });

      const cacheHeader = result.cached ? 'HIT' : 'MISS';
      const processTime = String(Math.round((result.durationMs || 0) * 100) / 100);

      if (!Array.isArray(result.codes) || result.codes.length === 0) {
        return reply
          .code(422)
          .header('X-Cache', cacheHeader)
          .header('X-Process-Time-Ms', processTime)
          .send({
            ok: false,
            error: 'NO_QR_FOUND',
            message: 'Không tìm thấy mã QR trong ảnh',
            ...result,
          });
      }

      return reply
        .code(200)
        .header('X-Cache', cacheHeader)
        .header('X-Process-Time-Ms', processTime)
        .send({
          ok: true,
          count: result.codes.length,
          ...result,
        });
    }
  );

  // POST /v1/qr/decode/batch
  fastify.post(
    '/v1/qr/decode/batch',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['QR Decode'],
        summary: 'Decode QR codes from multiple images in one batch',
        description:
          'Accepts multipart/form-data with multiple files OR JSON `{ items: [{ id?, base64?, dataUri?, url? }], multi?, enableHardFallback?, parsePayload? }`. Processes items with bounded concurrency to prevent worker pool starvation.',
        response: {
          200: {
            description: 'Batch decode completed',
            type: 'object',
            additionalProperties: true,
          },
          400: {
            description: 'Empty batch or exceeds max batch size',
            type: 'object',
            additionalProperties: true,
          },
          503: {
            description: 'Server overloaded / worker pool queue full',
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    async (request, reply) => {
      const startedAt = performance.now();
      const maxBatch = appConfig.limits.maxBatchDecode;
      const maxBytes = appConfig.limits.maxFileSizeBytes;
      let multi = parseBool(request.query?.multi, false);
      let enableHardFallback = parseBool(request.query?.enableHardFallback, true);
      let parsePayload = parseBool(request.query?.parsePayload, true);

      const entries = [];

      if (request.isMultipart()) {
        let exceededBatchLimit = false;

        for await (const part of request.parts()) {
          if (part.type === 'file') {
            if (entries.length >= maxBatch) {
              exceededBatchLimit = true;
              part.file.resume();
              continue;
            }
            const idx = entries.length;
            const filename = part.filename || `file-${idx + 1}`;
            try {
              const buffer = await consumeMultipartFile(part, maxBytes);
              entries.push({
                id: filename,
                filename,
                buffer,
              });
            } catch (err) {
              entries.push({
                id: filename,
                filename,
                preError: err,
              });
            }
          } else if (part.type === 'field') {
            if (part.fieldname === 'multi') {
              multi = parseBool(part.value, multi);
            } else if (part.fieldname === 'enableHardFallback') {
              enableHardFallback = parseBool(part.value, enableHardFallback);
            } else if (part.fieldname === 'parsePayload') {
              parsePayload = parseBool(part.value, parsePayload);
            }
          }
        }

        if (exceededBatchLimit) {
          return reply.code(400).send({
            ok: false,
            error: 'BATCH_LIMIT_EXCEEDED',
            message: `Batch decode accepts at most ${maxBatch} images per request.`,
          });
        }

        if (entries.length === 0) {
          return reply.code(400).send({
            ok: false,
            error: 'EMPTY_BATCH',
            message: 'Multipart batch request must include at least one image file.',
          });
        }
      } else if (request.body && typeof request.body === 'object') {
        const body = request.body;
        if (body.multi !== undefined) multi = parseBool(body.multi, multi);
        if (body.enableHardFallback !== undefined) {
          enableHardFallback = parseBool(body.enableHardFallback, enableHardFallback);
        }
        if (body.parsePayload !== undefined) {
          parsePayload = parseBool(body.parsePayload, parsePayload);
        }

        const items = body.items;
        if (!Array.isArray(items) || items.length === 0) {
          return reply.code(400).send({
            ok: false,
            error: 'EMPTY_BATCH',
            message: 'JSON batch request must contain a non-empty `items` array.',
          });
        }

        if (items.length > maxBatch) {
          return reply.code(400).send({
            ok: false,
            error: 'BATCH_LIMIT_EXCEEDED',
            message: `Batch decode accepts at most ${maxBatch} items per request (received ${items.length}).`,
          });
        }

        for (let i = 0; i < items.length; i++) {
          const item = items[i] || {};
          entries.push({
            id: item.id !== undefined && item.id !== null ? String(item.id) : `item-${i + 1}`,
            item,
          });
        }
      } else {
        return reply.code(400).send({
          ok: false,
          error: 'BAD_REQUEST',
          message: 'Provide multipart files or JSON `{ items: [...] }`.',
        });
      }

      const concurrency = Math.max(1, Math.min(4, appConfig.worker.maxThreads));

      const results = await runWithBoundedConcurrency(entries, concurrency, async (entry) => {
        if (entry.preError) {
          return {
            id: entry.id,
            ...(entry.filename ? { filename: entry.filename } : {}),
            ok: false,
            error: entry.preError.code || 'UPLOAD_ERROR',
            statusCode: entry.preError.statusCode || 400,
            message: entry.preError.message,
          };
        }

        try {
          let buffer = entry.buffer;
          if (!buffer) {
            const { item } = entry;
            const encoded = item?.base64 ?? item?.dataUri;
            if (typeof encoded === 'string' && encoded.trim().length > 0) {
              buffer = decodeBase64Image(encoded, maxBytes);
            } else if (typeof item?.url === 'string' && item.url.trim().length > 0) {
              buffer = await fetchImageSafely(item.url, appConfig.limits);
            } else {
              return {
                id: entry.id,
                ok: false,
                error: 'BAD_ITEM',
                statusCode: 400,
                message: 'Each item must include `base64`, `dataUri`, or `url`.',
              };
            }
          }

          await validateImageBuffer(buffer, maxBytes);

          const itemMulti =
            entry.item?.multi !== undefined ? parseBool(entry.item.multi, multi) : multi;
          const itemFallback =
            entry.item?.enableHardFallback !== undefined
              ? parseBool(entry.item.enableHardFallback, enableHardFallback)
              : enableHardFallback;
          const itemParse =
            entry.item?.parsePayload !== undefined
              ? parseBool(entry.item.parsePayload, parsePayload)
              : parsePayload;

          const decoded = await decodeImageBuffer(buffer, {
            multi: itemMulti,
            enableHardFallback: itemFallback,
            parsePayload: itemParse,
          });

          if (!Array.isArray(decoded.codes) || decoded.codes.length === 0) {
            return {
              id: entry.id,
              ...(entry.filename ? { filename: entry.filename } : {}),
              ok: false,
              error: 'NO_QR_FOUND',
              statusCode: 422,
              message: 'Không tìm thấy mã QR trong ảnh',
              ...decoded,
            };
          }

          return {
            id: entry.id,
            ...(entry.filename ? { filename: entry.filename } : {}),
            ok: true,
            count: decoded.codes.length,
            ...decoded,
          };
        } catch (err) {
          // Shed load immediately if worker pool queue is saturated
          if (err instanceof QueueOverloadedError || err?.code === 'QUEUE_OVERLOADED') {
            throw err;
          }
          return {
            id: entry.id,
            ...(entry.filename ? { filename: entry.filename } : {}),
            ok: false,
            error: err.code || 'DECODE_ERROR',
            statusCode: err.statusCode || 400,
            message: err.message || 'Failed to decode image',
          };
        }
      });

      const succeeded = results.filter((r) => r.ok).length;
      const failed = results.length - succeeded;
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

      return reply.code(200).send({
        ok: true,
        total: results.length,
        succeeded,
        failed,
        durationMs,
        results,
      });
    }
  );
}
