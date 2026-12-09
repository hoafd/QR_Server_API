import { performance } from 'node:perf_hooks';
import { config } from '../config.js';
import { generateQr, QueueOverloadedError } from '../services/qr-pool.js';
import { buildQrPayload } from '../services/payload-parser.js';
import {
  FetchTooLargeError,
  UnsupportedMediaError,
  fetchImageSafely,
  validateImageBuffer,
} from '../services/ssrf-fetch.js';
import { verifyApiKeyHook } from '../services/auth.js';

const MAX_QR_PAYLOAD_BYTES = 2953;
const ALLOWED_FORMATS = new Set(['png', 'svg', 'webp', 'dataUrl']);
const ALLOWED_ECC = new Set(['L', 'M', 'Q', 'H']);
const ALLOWED_TYPES = new Set(['text', 'url', 'wifi', 'vcard', 'email', 'phone', 'geo']);
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

class BadRequestError extends Error {
  constructor(message, code = 'INVALID_PARAMETERS') {
    super(message);
    this.name = 'BadRequestError';
    this.code = code;
    this.statusCode = 400;
  }
}

function parseIntOpt(value, fallback, min, max, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new BadRequestError(`${label} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function normalizeEtag(etag) {
  if (!etag) return '';
  const trimmed = String(etag).trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  if (trimmed.startsWith('W/"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed.replace(/^"|"$/g, '')}"`;
}

function stripEtagQuotes(tag) {
  return String(tag || '')
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"|"$/g, '');
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const target = stripEtagQuotes(etag);
  const candidates = String(ifNoneMatchHeader)
    .split(',')
    .map((s) => s.trim());
  for (const candidate of candidates) {
    if (candidate === '*' || stripEtagQuotes(candidate) === target) {
      return true;
    }
  }
  return false;
}

function decodeBase64Logo(rawInput, maxBytes) {
  if (typeof rawInput !== 'string' || rawInput.trim().length === 0) {
    throw new UnsupportedMediaError('logoBase64 string is empty');
  }
  let base64Str = rawInput.trim();
  const dataUriMatch = base64Str.match(/^data:([^;]+);base64,(.*)$/is);
  if (dataUriMatch) {
    base64Str = dataUriMatch[2];
  }
  const cleaned = base64Str.replace(/\s+/g, '');
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > maxBytes) {
    throw new FetchTooLargeError(`Logo exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  return Buffer.from(cleaned, 'base64');
}

async function consumeMultipartLogo(part, maxBytes) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of part.file) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      part.file.resume();
      throw new FetchTooLargeError(`Logo file exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(chunk);
  }

  if (part.file.truncated) {
    throw new FetchTooLargeError(`Logo file exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  return Buffer.concat(chunks, totalBytes);
}

function parseAndValidateGenerateParams(raw, { hasLogo = false, defaultFormat = 'png' } = {}) {
  const format = raw.format !== undefined && raw.format !== '' ? String(raw.format) : defaultFormat;
  if (!ALLOWED_FORMATS.has(format)) {
    throw new BadRequestError(
      `Unsupported format "${format}". Allowed: png, svg, webp, dataUrl.`
    );
  }

  let type = raw.type !== undefined && raw.type !== '' ? String(raw.type).toLowerCase() : undefined;
  if (type !== undefined && !ALLOWED_TYPES.has(type)) {
    throw new BadRequestError(
      `Unsupported type "${type}". Allowed: text, url, wifi, vcard, email, phone, geo.`
    );
  }

  let payload = raw.payload;
  if (typeof payload === 'string' && payload.trim().length > 0) {
    try {
      payload = JSON.parse(payload);
    } catch {
      throw new BadRequestError('`payload` must be a valid JSON object');
    }
  }

  const fallbackData = raw.data !== undefined && raw.data !== null ? String(raw.data) : '';
  let resolvedData;
  try {
    resolvedData = buildQrPayload(type, payload, fallbackData);
  } catch (err) {
    const isEmpty = /empty/i.test(String(err?.message || ''));
    throw new BadRequestError(
      err?.message || 'Invalid QR payload. Provide `data` or structured `type` + `payload`.',
      isEmpty ? 'EMPTY_PAYLOAD' : 'INVALID_PAYLOAD'
    );
  }

  if (typeof resolvedData !== 'string' || resolvedData.length === 0) {
    throw new BadRequestError('QR payload cannot be empty. Provide `data` or structured `type` + `payload`.', 'EMPTY_PAYLOAD');
  }

  const byteLength = Buffer.byteLength(resolvedData, 'utf8');
  if (byteLength > MAX_QR_PAYLOAD_BYTES) {
    throw new BadRequestError(
      `QR payload length (${byteLength} bytes) exceeds QR version 40 maximum (${MAX_QR_PAYLOAD_BYTES} bytes).`,
      'PAYLOAD_TOO_LARGE'
    );
  }

  const size = parseIntOpt(raw.size, 300, 64, 2048, 'size');
  const margin = parseIntOpt(raw.margin, 4, 0, 16, 'margin');

  const rawEcc =
    raw.ecc !== undefined && raw.ecc !== ''
      ? String(raw.ecc).toUpperCase()
      : hasLogo
        ? 'H'
        : 'M';
  if (!ALLOWED_ECC.has(rawEcc)) {
    throw new BadRequestError(`Invalid ECC level "${rawEcc}". Allowed: L, M, Q, H.`);
  }

  const fgColor = raw.fgColor !== undefined && raw.fgColor !== '' ? String(raw.fgColor) : '#000000';
  const bgColor = raw.bgColor !== undefined && raw.bgColor !== '' ? String(raw.bgColor) : '#ffffff';

  if (!HEX_COLOR_RE.test(fgColor)) {
    throw new BadRequestError(`Invalid fgColor "${fgColor}". Expected hex color (e.g. #000000).`);
  }
  if (!HEX_COLOR_RE.test(bgColor)) {
    throw new BadRequestError(`Invalid bgColor "${bgColor}". Expected hex color (e.g. #ffffff).`);
  }

  return {
    data: resolvedData,
    type,
    payload,
    format,
    size,
    margin,
    ecc: rawEcc,
    fgColor,
    bgColor,
  };
}

function sendGeneratedResponse(request, reply, result, format) {
  const quotedEtag = normalizeEtag(result.etag);
  const processTime = String(Math.round((result.durationMs || 0) * 100) / 100);
  const cacheHeader = result.cached ? 'HIT' : 'MISS';

  if (format === 'dataUrl') {
    const dataUrl =
      result.dataUrl ||
      `data:${result.contentType || 'image/png'};base64,${result.buffer.toString('base64')}`;

    return reply
      .code(200)
      .header('X-Cache', cacheHeader)
      .header('X-Process-Time-Ms', processTime)
      .send({
        ok: true,
        format: 'dataUrl',
        dataUrl,
        etag: result.etag,
        cached: Boolean(result.cached),
        durationMs: result.durationMs,
      });
  }

  if (quotedEtag && matchesIfNoneMatch(request.headers['if-none-match'], quotedEtag)) {
    return reply
      .code(304)
      .header('ETag', quotedEtag)
      .header('Cache-Control', 'public, max-age=86400')
      .header('X-Cache', cacheHeader)
      .header('X-Process-Time-Ms', processTime)
      .send();
  }

  return reply
    .code(200)
    .header('Content-Type', result.contentType || 'image/png')
    .header('ETag', quotedEtag)
    .header('Cache-Control', 'public, max-age=86400')
    .header('X-Cache', cacheHeader)
    .header('X-Process-Time-Ms', processTime)
    .send(result.buffer);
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

export default async function qrGenerateRoutes(fastify) {
  const appConfig = fastify.qrConfig || config;

  // GET /v1/qr/generate
  fastify.get(
    '/v1/qr/generate',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['QR Generate'],
        summary: 'Generate a QR code via query parameters',
        description:
          'Generates a QR code image (PNG, SVG, WebP) or JSON dataUrl. Supports ETag / If-None-Match 304 caching.',
        querystring: {
          type: 'object',
          properties: {
            data: { type: 'string', description: 'Raw QR payload text (max 2953 UTF-8 bytes)' },
            type: {
              type: 'string',
              enum: ['text', 'url', 'wifi', 'vcard', 'email', 'phone', 'geo'],
            },
            format: {
              type: 'string',
              enum: ['png', 'svg', 'webp', 'dataUrl'],
              default: 'png',
            },
            size: { type: 'integer', minimum: 64, maximum: 2048, default: 300 },
            margin: { type: 'integer', minimum: 0, maximum: 20, default: 4 },
            ecc: { type: 'string', enum: ['L', 'M', 'Q', 'H'], default: 'M' },
            fgColor: { type: 'string', default: '#000000' },
            bgColor: { type: 'string', default: '#ffffff' },
          },
        },
      },
    },
    async (request, reply) => {
      const params = parseAndValidateGenerateParams(request.query || {});
      const result = await generateQr(params);
      return sendGeneratedResponse(request, reply, result, params.format);
    }
  );

  // POST /v1/qr/generate
  fastify.post(
    '/v1/qr/generate',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['QR Generate'],
        summary: 'Generate a QR code (JSON or multipart with optional logo)',
        description:
          'Accepts JSON (`{ data?, type?, payload?, format?, size?, margin?, ecc?, fgColor?, bgColor?, logoBase64?, logoUrl? }`) or `multipart/form-data` with optional `logo` image file. Supports ETag / If-None-Match 304 caching for binary outputs.',
      },
    },
    async (request, reply) => {
      const maxBytes = appConfig.limits.maxFileSizeBytes;
      let rawParams = {};
      let logoBuffer;

      if (request.isMultipart()) {
        for await (const part of request.parts()) {
          if (part.type === 'file') {
            if (!logoBuffer && (part.fieldname === 'logo' || part.fieldname === 'file')) {
              logoBuffer = await consumeMultipartLogo(part, maxBytes);
            } else {
              part.file.resume();
            }
          } else if (part.type === 'field') {
            rawParams[part.fieldname] = part.value;
          }
        }
      } else if (request.body && typeof request.body === 'object') {
        rawParams = request.body;
      } else {
        throw new BadRequestError('Request body must be JSON or multipart/form-data.');
      }

      if (!logoBuffer) {
        if (typeof rawParams.logoBase64 === 'string' && rawParams.logoBase64.trim().length > 0) {
          logoBuffer = decodeBase64Logo(rawParams.logoBase64, maxBytes);
        } else if (typeof rawParams.logoUrl === 'string' && rawParams.logoUrl.trim().length > 0) {
          logoBuffer = await fetchImageSafely(rawParams.logoUrl, appConfig.limits);
        }
      }

      if (logoBuffer) {
        await validateImageBuffer(logoBuffer, maxBytes);
      }

      const params = parseAndValidateGenerateParams(rawParams, {
        hasLogo: Boolean(logoBuffer),
      });

      const result = await generateQr({
        ...params,
        logoBuffer,
      });

      return sendGeneratedResponse(request, reply, result, params.format);
    }
  );

  // POST /v1/qr/generate/batch
  fastify.post(
    '/v1/qr/generate/batch',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['QR Generate'],
        summary: 'Generate multiple QR codes in a single batch',
        description:
          'Accepts JSON `{ items: [{ id?, data?, type?, payload?, format?, size?, margin?, ecc?, fgColor?, bgColor? }] }` up to MAX_BATCH_GENERATE items. Returns an array of generated dataUrl or SVG results.',
        response: {
          200: {
            description: 'Batch QR generation completed',
            type: 'object',
            additionalProperties: true,
          },
          400: {
            description: 'Empty batch or exceeds max batch size',
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    async (request, reply) => {
      const startedAt = performance.now();
      const maxBatch = appConfig.limits.maxBatchGenerate;
      const items = request.body?.items;

      if (!Array.isArray(items) || items.length === 0) {
        return reply.code(400).send({
          ok: false,
          error: 'EMPTY_BATCH',
          message: 'Request body must include a non-empty `items` array.',
        });
      }

      if (items.length > maxBatch) {
        return reply.code(400).send({
          ok: false,
          error: 'BATCH_LIMIT_EXCEEDED',
          message: `Batch generate accepts at most ${maxBatch} items per request (received ${items.length}).`,
        });
      }

      const concurrency = Math.max(1, Math.min(4, appConfig.worker.maxThreads));

      const results = await runWithBoundedConcurrency(items, concurrency, async (item, index) => {
        const id =
          item && item.id !== undefined && item.id !== null ? String(item.id) : `item-${index + 1}`;
        try {
          const requestedFormat =
            item?.format !== undefined && item?.format !== '' ? String(item.format) : 'dataUrl';

          const params = parseAndValidateGenerateParams(
            { ...item, format: requestedFormat },
            { defaultFormat: 'dataUrl' }
          );

          const effectiveFormat = params.format === 'svg' ? 'svg' : params.format === 'webp' ? 'webp' : 'dataUrl';
          const generated = await generateQr({
            ...params,
            format: effectiveFormat,
          });

          if (effectiveFormat === 'svg') {
            return {
              id,
              ok: true,
              format: 'svg',
              svg: generated.buffer.toString('utf8'),
              etag: generated.etag,
              cached: Boolean(generated.cached),
              durationMs: generated.durationMs,
            };
          }

          const dataUrl =
            generated.dataUrl ||
            `data:${generated.contentType || 'image/png'};base64,${generated.buffer.toString('base64')}`;

          return {
            id,
            ok: true,
            format: 'dataUrl',
            dataUrl,
            etag: generated.etag,
            cached: Boolean(generated.cached),
            durationMs: generated.durationMs,
          };
        } catch (err) {
          if (err instanceof QueueOverloadedError || err?.code === 'QUEUE_OVERLOADED') {
            throw err;
          }
          return {
            id,
            ok: false,
            error: err.code || 'GENERATE_ERROR',
            message: err.message || 'Failed to generate QR code',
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
