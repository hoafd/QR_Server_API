import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import underPressure from '@fastify/under-pressure';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fastifyStatic from '@fastify/static';
import { config as baseConfig } from './config.js';
import {
  QueueOverloadedError,
  InvalidImageError,
  isQueueAvailable,
  warmupPool,
  closePool,
} from './services/qr-pool.js';
import {
  SsrfBlockedError,
  FetchTooLargeError,
  UnsupportedMediaError,
  RemoteFetchError,
} from './services/ssrf-fetch.js';
import { getRateLimitKey } from './services/auth.js';
import systemRoutes from './routes/system.js';
import qrDecodeRoutes from './routes/qr-decode.js';
import qrGenerateRoutes from './routes/qr-generate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function mergeConfig(base, override) {
  if (!isPlainObject(override)) return base;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(base[key]) && isPlainObject(value)) {
      result[key] = mergeConfig(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function shouldSkipRateLimit(req) {
  const urlPath = (req.url || '/').split('?')[0];
  if (
    urlPath === '/' ||
    urlPath === '/healthz' ||
    urlPath === '/readyz' ||
    urlPath === '/metrics' ||
    urlPath === '/v1/stats' ||
    urlPath.startsWith('/vendor/') ||
    urlPath === '/docs' ||
    urlPath.startsWith('/docs/')
  ) {
    return true;
  }
  // Apply strict rate limiting to /v1/qr/* API endpoints; skip static UI assets
  return !urlPath.startsWith('/v1/qr');
}

export async function buildApp(customConfig = {}, options = {}) {
  const {
    closePoolOnShutdown: cfgClosePool,
    logger: cfgLogger,
    ...configOverrides
  } = isPlainObject(customConfig) ? customConfig : {};

  const appConfig = mergeConfig(baseConfig, configOverrides);
  const closePoolOnShutdown =
    options.closePoolOnShutdown ?? cfgClosePool ?? true;

  const loggerOption =
    options.logger !== undefined
      ? options.logger
      : cfgLogger !== undefined
        ? cfgLogger
        : { level: appConfig.logLevel };

  const fastify = Fastify({
    logger: loggerOption,
    trustProxy: true,
    // Allow extra headroom for base64 JSON payloads (~33% overhead) while image limits stay strictly enforced
    bodyLimit: Math.max(Math.ceil(appConfig.limits.maxFileSizeBytes * 1.5) + 1024 * 1024, 16 * 1024 * 1024),
  });

  fastify.decorate('qrConfig', appConfig);

  // Pre-warm Piscina worker pool before under-pressure starts sampling event loop utilization
  warmupPool();

  // 1. CRITICAL: @fastify/under-pressure MUST be registered FIRST for immediate load shedding
  await fastify.register(underPressure, {
    maxEventLoopDelay: appConfig.pressure.maxEventLoopDelayMs,
    maxEventLoopUtilization: appConfig.pressure.maxEventLoopUtilization,
    maxHeapUsedBytes: appConfig.pressure.maxHeapUsedBytes,
    maxRssBytes: appConfig.pressure.maxRssBytes,
    sampleInterval: appConfig.pressure.sampleIntervalMs,
    retryAfter: appConfig.pressure.retryAfterSec,
    message: 'Server is currently under heavy load. Please retry shortly.',
    exposeStatusRoute: {
      url: '/readyz',
      routeOpts: { logLevel: 'warn' },
    },
    healthCheck: async () => isQueueAvailable(),
    healthCheckInterval: 500,
  });

  // 2. @fastify/helmet with CSP compatible with Web UI, Web Worker, ZXing-WASM, Camera, Swagger UI,
  //    AND plain HTTP LAN/Tailscale IP access (disable upgrade-insecure-requests & HSTS so mobile browsers don't break on http://100.x.x.x)
  await fastify.register(helmet, {
    global: true,
    hsts: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", 'blob:'],
        workerSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
        connectSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
  });

  // 3. @fastify/cors
  await fastify.register(cors, {
    origin: true,
    exposedHeaders: [
      'ETag',
      'X-Cache',
      'X-Process-Time-Ms',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
  });

  // 4. @fastify/rate-limit (skip dashboard polling, health checks, static & docs; strictly limit /v1/qr/*)
  await fastify.register(rateLimit, {
    global: true,
    max: appConfig.rateLimitMax,
    timeWindow: appConfig.rateLimitWindowMs,
    keyGenerator: getRateLimitKey,
    allowList: shouldSkipRateLimit,
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
  });

  // 5. @fastify/multipart + raw binary image/* content-type parser
  await fastify.register(multipart, {
    limits: {
      fileSize: appConfig.limits.maxFileSizeBytes,
      files: Math.max(appConfig.limits.maxBatchDecode + 5, 20),
      fields: 40,
      fieldSize: 1024 * 1024,
    },
  });

  fastify.addContentTypeParser(
    /^image\/.*/,
    {
      parseAs: 'buffer',
      bodyLimit: appConfig.limits.maxFileSizeBytes,
    },
    (_req, body, done) => {
      done(null, body);
    }
  );

  // 6. @fastify/swagger + @fastify/swagger-ui at /docs
  await fastify.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'QR Server API',
        description:
          'High-performance, anti-bottleneck QR Code Decode & Generate API powered by Fastify v5, Piscina Worker Pool, Sharp, ZXing-WASM, and ZBar-WASM.',
        version: '1.0.0',
      },
      tags: [
        { name: 'QR Decode', description: 'Single and batch QR code decoding endpoints' },
        { name: 'QR Generate', description: 'Single and batch QR code generation endpoints' },
        { name: 'System', description: 'Health, readiness, telemetry, and Prometheus metrics' },
      ],
      components: {
        securitySchemes: {
          ApiKeyAuth: {
            type: 'apiKey',
            in: 'header',
            name: 'x-api-key',
          },
          BearerAuth: {
            type: 'http',
            scheme: 'bearer',
          },
        },
      },
    },
  });

  await fastify.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // 7. @fastify/static #1: public/ -> /
  const publicDir = path.join(projectRoot, 'public');
  if (fs.existsSync(publicDir)) {
    await fastify.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
      index: ['index.html'],
      decorateReply: true,
    });

    // Clean alias route for the Vietnamese Web API Guide page
    fastify.get('/guide', { schema: { hide: true } }, async (_request, reply) => {
      return reply.sendFile('api-guide.html');
    });
  }

  // 7b. @fastify/static #2: node_modules/zxing-wasm/dist/ -> /vendor/zxing/ (100% offline Web Client)
  const vendorZxingDir = path.join(projectRoot, 'node_modules', 'zxing-wasm', 'dist');
  if (fs.existsSync(vendorZxingDir)) {
    await fastify.register(fastifyStatic, {
      root: vendorZxingDir,
      prefix: '/vendor/zxing/',
      decorateReply: false,
      maxAge: '7d',
    });
  }

  // Centralized error handler
  fastify.setErrorHandler((err, request, reply) => {
    if (err instanceof QueueOverloadedError || err?.code === 'QUEUE_OVERLOADED') {
      const retryAfter = err.retryAfter || appConfig.pressure.retryAfterSec;
      return reply
        .code(503)
        .header('Retry-After', String(retryAfter))
        .send({
          ok: false,
          error: 'QUEUE_OVERLOADED',
          message: err.message || 'Worker pool queue is overloaded. Please retry shortly.',
          retryAfter,
        });
    }

    if (
      err instanceof InvalidImageError ||
      err instanceof UnsupportedMediaError ||
      err?.code === 'INVALID_IMAGE' ||
      err?.code === 'UNSUPPORTED_MEDIA_TYPE' ||
      err?.statusCode === 415
    ) {
      return reply.code(415).send({
        ok: false,
        error: err.code || 'UNSUPPORTED_MEDIA_TYPE',
        message: err.message || 'Unsupported or invalid image format.',
      });
    }

    if (err instanceof SsrfBlockedError || err?.code === 'SSRF_BLOCKED') {
      return reply.code(403).send({
        ok: false,
        error: 'SSRF_BLOCKED',
        message: err.message || 'Target URL is blocked by SSRF policy.',
      });
    }

    if (
      err instanceof FetchTooLargeError ||
      err?.code === 'FILE_TOO_LARGE' ||
      err?.code === 'FST_REQ_FILE_TOO_LARGE' ||
      err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ||
      err?.statusCode === 413
    ) {
      return reply.code(413).send({
        ok: false,
        error: 'FILE_TOO_LARGE',
        message:
          err.message ||
          `Payload exceeds maximum allowed size (${Math.round(
            appConfig.limits.maxFileSizeBytes / (1024 * 1024)
          )} MB).`,
      });
    }

    if (
      err?.name === 'AbortError' ||
      err?.name === 'TimeoutError' ||
      err?.code === 'ABORT_ERR' ||
      err?.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      err?.code === 'UND_ERR_BODY_TIMEOUT' ||
      err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
      err?.statusCode === 504
    ) {
      return reply.code(504).send({
        ok: false,
        error: 'TIMEOUT',
        message: err.message || 'Request processing timed out.',
      });
    }

    if (err instanceof RemoteFetchError || err?.code === 'REMOTE_FETCH_ERROR') {
      const code = err.statusCode || 502;
      return reply.code(code).send({
        ok: false,
        error: 'REMOTE_FETCH_ERROR',
        message: err.message || 'Failed to fetch remote image.',
      });
    }

    if (err?.code === 'FST_FILES_LIMIT' || err?.code === 'FST_PARTS_LIMIT') {
      return reply.code(400).send({
        ok: false,
        error: 'BATCH_LIMIT_EXCEEDED',
        message: err.message || 'Too many multipart files or fields.',
      });
    }

    if (err?.validation) {
      return reply.code(400).send({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: err.message,
      });
    }

    if (err?.statusCode === 429) {
      return reply.code(429).send({
        ok: false,
        error: 'RATE_LIMITED',
        message: err.message || 'Too many requests. Please slow down.',
      });
    }

    if (err?.statusCode === 503) {
      return reply.code(503).send({
        ok: false,
        error: 'SERVICE_UNAVAILABLE',
        message: err.message || 'Service temporarily unavailable.',
      });
    }

    const statusCode =
      Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err }, 'Unhandled server error');
    }

    return reply.code(statusCode).send({
      ok: false,
      error: err?.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST'),
      message:
        statusCode >= 500 && appConfig.env === 'production'
          ? 'Internal server error'
          : err?.message || 'Unexpected error',
    });
  });

  // Register application routes
  await fastify.register(systemRoutes);
  await fastify.register(qrDecodeRoutes);
  await fastify.register(qrGenerateRoutes);

  // Cleanly tear down Piscina worker pool on shutdown when configured
  if (closePoolOnShutdown) {
    fastify.addHook('onClose', async () => {
      await closePool();
    });
  }

  return fastify;
}
