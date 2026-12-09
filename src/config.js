import os from 'node:os';

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

const availableCores =
  typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const defaultMaxThreads = Math.max(1, Math.min(4, availableCores > 1 ? availableCores - 1 : 1));
const maxThreads = Math.max(1, envInt('WORKER_THREADS', defaultMaxThreads));

export const config = Object.freeze({
  env: process.env.NODE_ENV || 'development',
  host: process.env.HOST || '0.0.0.0',
  port: envInt('PORT', 3000),
  logLevel: process.env.LOG_LEVEL || 'info',

  // Auth (optional: if empty, API is open for local/demo use)
  apiKeys: (process.env.API_KEYS || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean),

  // Rate limiting
  rateLimitMax: envInt('RATE_LIMIT_MAX', 120),
  rateLimitWindowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000),

  // Worker pool & anti-bottleneck
  worker: {
    minThreads: Math.max(1, Math.min(maxThreads, envInt('WORKER_MIN_THREADS', Math.max(1, Math.floor(maxThreads / 2))))),
    maxThreads,
    maxQueue: Math.max(4, envInt('WORKER_MAX_QUEUE', maxThreads * 6)),
    idleTimeoutMs: envInt('WORKER_IDLE_TIMEOUT_MS', 60_000),
    taskTimeoutMs: envInt('WORKER_TASK_TIMEOUT_MS', 10_000),
    enableWeChatFallback: envBool('ENABLE_WECHAT_FALLBACK', true),
  },

  // Under-pressure thresholds
  pressure: {
    maxEventLoopDelayMs: envInt('MAX_EVENT_LOOP_DELAY_MS', 750),
    maxEventLoopUtilization: envFloat('MAX_EVENT_LOOP_UTILIZATION', 0.96),
    maxHeapUsedBytes: envInt('MAX_HEAP_USED_MB', 768) * 1024 * 1024,
    maxRssBytes: envInt('MAX_RSS_MB', 1536) * 1024 * 1024,
    sampleIntervalMs: envInt('PRESSURE_SAMPLE_INTERVAL_MS', 1000),
    retryAfterSec: envInt('PRESSURE_RETRY_AFTER_SEC', 5),
  },

  // Upload & image safety limits
  limits: {
    maxFileSizeBytes: envInt('MAX_FILE_SIZE_MB', 10) * 1024 * 1024,
    maxInputPixels: envInt('MAX_INPUT_PIXELS', 16_777_216), // 16 MP (4096x4096)
    maxBatchDecode: envInt('MAX_BATCH_DECODE', 15),
    maxBatchGenerate: envInt('MAX_BATCH_GENERATE', 50),
    urlFetchHeadersTimeoutMs: envInt('URL_FETCH_HEADERS_TIMEOUT_MS', 5_000),
    urlFetchBodyTimeoutMs: envInt('URL_FETCH_BODY_TIMEOUT_MS', 10_000),
    allowPrivateUrls: envBool('ALLOW_PRIVATE_URLS', false),
  },

  // LRU cache
  cache: {
    decodeMaxItems: envInt('DECODE_CACHE_MAX_ITEMS', 5_000),
    decodeMaxBytes: envInt('DECODE_CACHE_MAX_MB', 32) * 1024 * 1024,
    decodeTtlMs: envInt('DECODE_CACHE_TTL_MS', 30 * 60_000),
    generateMaxItems: envInt('GENERATE_CACHE_MAX_ITEMS', 2_000),
    generateMaxBytes: envInt('GENERATE_CACHE_MAX_MB', 64) * 1024 * 1024,
    generateTtlMs: envInt('GENERATE_CACHE_TTL_MS', 60 * 60_000),
  },
});
