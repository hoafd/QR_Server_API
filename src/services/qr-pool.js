import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import Piscina from 'piscina';
import { LRUCache } from 'lru-cache';
import { config } from '../config.js';
import { buildQrPayload } from './payload-parser.js';

export class QueueOverloadedError extends Error {
  constructor(message = 'QR worker queue is overloaded; please retry shortly') {
    super(message);
    this.name = 'QueueOverloadedError';
    this.statusCode = 503;
    this.retryAfter = config.pressure.retryAfterSec;
  }
}

export class InvalidImageError extends Error {
  constructor(message = 'Invalid or unsupported image input') {
    super(message);
    this.name = 'InvalidImageError';
    this.statusCode = 415;
  }
}

const decodeCache = new LRUCache({
  max: config.cache.decodeMaxItems,
  maxSize: config.cache.decodeMaxBytes,
  ttl: config.cache.decodeTtlMs,
  sizeCalculation: (value) => {
    try {
      return Math.max(64, Buffer.byteLength(JSON.stringify(value), 'utf8'));
    } catch {
      return 256;
    }
  },
});

const generateCache = new LRUCache({
  max: config.cache.generateMaxItems,
  maxSize: config.cache.generateMaxBytes,
  ttl: config.cache.generateTtlMs,
  sizeCalculation: (value) => {
    const bufLen = value?.buffer?.byteLength || 0;
    const dataUrlLen = value?.dataUrl ? Buffer.byteLength(value.dataUrl, 'utf8') : 0;
    return Math.max(64, bufLen + dataUrlLen + 128);
  },
});

// Single-Flight deduplication maps: identical concurrent requests share 1 worker run
const decodeInFlight = new Map();
const generateInFlight = new Map();

let pool = null;
let cacheHits = 0;
let cacheMisses = 0;

function getPool() {
  if (!pool) {
    pool = new Piscina({
      filename: new URL('../workers/qr-worker.js', import.meta.url).href,
      minThreads: config.worker.minThreads,
      maxThreads: config.worker.maxThreads,
      maxQueue: config.worker.maxQueue,
      idleTimeout: config.worker.idleTimeoutMs,
    });
  }
  return pool;
}

function isQueueFullError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return (
    err.code === 'PISCINA_QUEUE_FULL' ||
    /no task queue available/i.test(msg) ||
    /queue.*full/i.test(msg)
  );
}

function isInvalidImageError(err) {
  if (!err) return false;
  if (err.code === 'INVALID_IMAGE') return true;
  const msg = String(err.message || '');
  return (
    /unsupported image format/i.test(msg) ||
    /exceeds pixel limit/i.test(msg) ||
    /input buffer is empty/i.test(msg) ||
    /input file contains/i.test(msg) ||
    /corrupt|premature end|bad seek|vipsjpeg|vips_foreign_load|invalid or unsupported image/i.test(msg)
  );
}

function toStandaloneArrayBuffer(buf) {
  if (buf instanceof ArrayBuffer) {
    return buf.slice(0);
  }
  if (ArrayBuffer.isView(buf)) {
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  throw new InvalidImageError('Expected Buffer or Uint8Array');
}

/**
 * Decode QR code(s) from an image Buffer/Uint8Array with SHA-256 LRU cache and Single-Flight dedup.
 *
 * @param {Buffer|Uint8Array} buffer
 * @param {object} [options]
 * @param {boolean} [options.multi=false]
 * @param {boolean} [options.enableHardFallback=true]
 * @param {boolean} [options.enableWeChat]
 * @param {boolean} [options.parsePayload=true]
 */
export async function decodeImageBuffer(buffer, options = {}) {
  const start = performance.now();

  if (!buffer || (!ArrayBuffer.isView(buffer) && !(buffer instanceof ArrayBuffer))) {
    throw new InvalidImageError('Image buffer is required');
  }
  const byteLength = buffer.byteLength;
  if (byteLength === 0) {
    throw new InvalidImageError('Image buffer is empty');
  }

  const normOpts = {
    multi: Boolean(options.multi),
    enableHardFallback: options.enableHardFallback !== false,
    enableWeChat:
      options.enableWeChat !== undefined
        ? Boolean(options.enableWeChat)
        : config.worker.enableWeChatFallback,
    parsePayload: options.parsePayload !== false,
  };

  const view =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  const hash = crypto.createHash('sha256');
  hash.update(view);
  hash.update(
    `|m:${normOpts.multi ? 1 : 0}|h:${normOpts.enableHardFallback ? 1 : 0}|w:${normOpts.enableWeChat ? 1 : 0}|p:${normOpts.parsePayload ? 1 : 0}`
  );
  const cacheKey = hash.digest('hex');

  const cachedEntry = decodeCache.get(cacheKey);
  if (cachedEntry) {
    cacheHits += 1;
    return {
      ...cachedEntry,
      durationMs: Number((performance.now() - start).toFixed(2)),
      cached: true,
    };
  }

  const existingFlight = decodeInFlight.get(cacheKey);
  if (existingFlight) {
    cacheHits += 1;
    const shared = await existingFlight;
    return {
      ...shared,
      durationMs: Number((performance.now() - start).toFixed(2)),
      cached: true,
    };
  }

  cacheMisses += 1;

  const p = getPool();
  if (p.queueSize >= config.worker.maxQueue) {
    throw new QueueOverloadedError();
  }

  const flightPromise = (async () => {
    const ab = toStandaloneArrayBuffer(view);
    try {
      const workerResult = await p.run(
        {
          task: 'decode',
          buffer: ab,
          options: normOpts,
        },
        {
          transferList: [ab],
          signal: AbortSignal.timeout(config.worker.taskTimeoutMs),
        }
      );

      const cacheValue = {
        codes: workerResult.codes,
        engine: workerResult.engine,
        stage: workerResult.stage,
        imageMeta: workerResult.imageMeta,
      };
      decodeCache.set(cacheKey, cacheValue);
      return cacheValue;
    } catch (err) {
      if (isQueueFullError(err)) {
        throw new QueueOverloadedError();
      }
      if (isInvalidImageError(err)) {
        throw new InvalidImageError(err.message);
      }
      throw err;
    }
  })();

  decodeInFlight.set(cacheKey, flightPromise);
  try {
    const result = await flightPromise;
    return {
      ...result,
      durationMs: Number((performance.now() - start).toFixed(2)),
      cached: false,
    };
  } finally {
    decodeInFlight.delete(cacheKey);
  }
}

/**
 * Generate a QR code with SHA-256 LRU cache and Single-Flight dedup.
 *
 * @param {object} options
 * @param {string} [options.data]
 * @param {string} [options.type]
 * @param {object} [options.payload]
 * @param {'png'|'svg'|'webp'|'dataUrl'} [options.format='png']
 * @param {number} [options.size=320]
 * @param {number} [options.margin=4]
 * @param {'L'|'M'|'Q'|'H'} [options.ecc='M']
 * @param {string} [options.fgColor='#000000']
 * @param {string} [options.bgColor='#ffffff']
 * @param {Buffer|Uint8Array} [options.logoBuffer]
 */
export async function generateQr(options = {}) {
  const start = performance.now();

  const resolvedData =
    options.type || options.payload
      ? buildQrPayload(options.type, options.payload, options.data)
      : String(options.data ?? '');

  if (!resolvedData) {
    throw new Error('QR data must not be empty');
  }

  const rawFmt = String(options.format || 'png').trim().toLowerCase();
  const format =
    rawFmt === 'dataurl' || rawFmt === 'data_url' || rawFmt === 'data-url' ? 'dataUrl' : rawFmt;
  const size = Number.isFinite(Number(options.size))
    ? Math.max(64, Math.min(2048, Number.parseInt(options.size, 10)))
    : 320;
  const margin = Number.isFinite(Number(options.margin))
    ? Math.max(0, Math.min(16, Number.parseInt(options.margin, 10)))
    : 4;
  const hasLogo = Boolean(options.logoBuffer && options.logoBuffer.byteLength > 0);
  const rawEcc = String(options.ecc || 'M').trim().toUpperCase();
  const ecc = hasLogo ? 'H' : ['L', 'M', 'Q', 'H'].includes(rawEcc) ? rawEcc : 'M';
  const fgColor = String(options.fgColor || '#000000').trim();
  const bgColor = String(options.bgColor || '#ffffff').trim();

  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify({ resolvedData, format, size, margin, ecc, fgColor, bgColor }));
  if (hasLogo) {
    const logoView =
      options.logoBuffer instanceof ArrayBuffer
        ? new Uint8Array(options.logoBuffer)
        : new Uint8Array(
            options.logoBuffer.buffer,
            options.logoBuffer.byteOffset,
            options.logoBuffer.byteLength
          );
    hash.update('|logo:');
    hash.update(logoView);
  }
  const cacheKey = hash.digest('hex');
  const etag = `"${cacheKey.slice(0, 24)}"`;

  const cachedEntry = generateCache.get(cacheKey);
  if (cachedEntry) {
    cacheHits += 1;
    return {
      ...cachedEntry,
      cached: true,
      durationMs: Number((performance.now() - start).toFixed(2)),
    };
  }

  const existingFlight = generateInFlight.get(cacheKey);
  if (existingFlight) {
    cacheHits += 1;
    const shared = await existingFlight;
    return {
      ...shared,
      cached: true,
      durationMs: Number((performance.now() - start).toFixed(2)),
    };
  }

  cacheMisses += 1;

  const p = getPool();
  if (p.queueSize >= config.worker.maxQueue) {
    throw new QueueOverloadedError();
  }

  const flightPromise = (async () => {
    const workerOpts = {
      data: resolvedData,
      format,
      size,
      margin,
      ecc,
      fgColor,
      bgColor,
    };

    const transferList = [];
    if (hasLogo) {
      const logoAb = toStandaloneArrayBuffer(options.logoBuffer);
      workerOpts.logoUint8 = logoAb;
      transferList.push(logoAb);
    }

    try {
      const workerResult = await p.run(
        {
          task: 'generate',
          options: workerOpts,
        },
        {
          transferList,
          signal: AbortSignal.timeout(config.worker.taskTimeoutMs),
        }
      );

      const outBuffer = Buffer.from(workerResult.buffer);
      const cacheValue = {
        buffer: outBuffer,
        contentType: workerResult.contentType,
        etag,
      };
      if (format === 'dataUrl') {
        cacheValue.dataUrl = outBuffer.toString('utf8');
      }

      generateCache.set(cacheKey, cacheValue);
      return cacheValue;
    } catch (err) {
      if (isQueueFullError(err)) {
        throw new QueueOverloadedError();
      }
      if (isInvalidImageError(err)) {
        throw new InvalidImageError(err.message);
      }
      throw err;
    }
  })();

  generateInFlight.set(cacheKey, flightPromise);
  try {
    const result = await flightPromise;
    return {
      ...result,
      cached: false,
      durationMs: Number((performance.now() - start).toFixed(2)),
    };
  } finally {
    generateInFlight.delete(cacheKey);
  }
}

/**
 * Return live Piscina pool and LRU cache statistics.
 */
export function getPoolStats() {
  const p = pool;
  const runMean = p?.histogram?.runTime?.average;
  const waitMean = p?.histogram?.waitTime?.average;

  return {
    threads: p ? p.threads.length : 0,
    queueSize: p ? p.queueSize : 0,
    maxQueue: config.worker.maxQueue,
    completed: p ? p.completed : 0,
    runTimeMeanMs: Number.isFinite(runMean) ? Number(runMean.toFixed(2)) : 0,
    waitTimeMeanMs: Number.isFinite(waitMean) ? Number(waitMean.toFixed(2)) : 0,
    decodeCacheSize: decodeCache.size,
    generateCacheSize: generateCache.size,
    cacheHits,
    cacheMisses,
  };
}

/**
 * Readiness check helper for @fastify/under-pressure.
 */
export function isQueueAvailable() {
  return !pool || pool.queueSize < config.worker.maxQueue;
}

/**
 * Pre-initialize the Piscina worker pool so workers spawn before serving traffic.
 */
export function warmupPool() {
  getPool();
}

/**
 * Gracefully shut down the Piscina worker pool.
 */
export async function closePool() {
  if (pool) {
    const activePool = pool;
    pool = null;
    await activePool.destroy();
  }
  decodeInFlight.clear();
  generateInFlight.clear();
}
