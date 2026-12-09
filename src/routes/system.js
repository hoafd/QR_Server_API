import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import promClient from 'prom-client';
import { config } from '../config.js';
import { getPoolStats } from '../services/qr-pool.js';
import { verifyApiKeyHook } from '../services/auth.js';

function round2(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function round4(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 10000) / 10000;
}

async function systemRoutes(fastify) {
  const appConfig = fastify.qrConfig || config;

  // Dedicated registry per Fastify instance so repeated buildApp() calls in tests never collide
  const register = new promClient.Registry();
  promClient.collectDefaultMetrics({ register });

  // Event loop delay histogram
  const elDelay = monitorEventLoopDelay({ resolution: 20 });
  elDelay.enable();
  let lastElu = performance.eventLoopUtilization();

  fastify.addHook('onClose', async () => {
    elDelay.disable();
  });

  // HTTP request metrics across all routes
  const httpRequestsTotal = new promClient.Counter({
    name: 'qr_http_requests_total',
    help: 'Total number of HTTP requests handled by QR Server',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
  });

  const httpRequestDurationSeconds = new promClient.Histogram({
    name: 'qr_http_request_duration_seconds',
    help: 'HTTP request latency in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [register],
  });

  fastify.addHook('onRequest', async (request) => {
    request._metricsStartHr = process.hrtime.bigint();
  });

  fastify.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url || request.url.split('?')[0] || 'unknown';
    const method = request.method;
    const statusCode = String(reply.statusCode);

    httpRequestsTotal.inc({ method, route, status_code: statusCode });

    if (request._metricsStartHr !== undefined) {
      const elapsedSec = Number(process.hrtime.bigint() - request._metricsStartHr) / 1e9;
      httpRequestDurationSeconds.observe({ method, route, status_code: statusCode }, elapsedSec);
    }
  });

  // Worker pool & cache gauges refreshed dynamically on each Prometheus scrape
  const poolMetricsSpec = [
    ['qr_pool_threads', 'Active Piscina worker thread count', (s) => s.threads],
    ['qr_pool_queue_size', 'Current Piscina worker pool queue size', (s) => s.queueSize],
    ['qr_pool_max_queue', 'Configured Piscina worker pool max queue capacity', (s) => s.maxQueue],
    ['qr_pool_completed_total', 'Total completed QR worker tasks', (s) => s.completed],
    ['qr_pool_runtime_mean_ms', 'Mean QR worker execution duration in milliseconds', (s) => s.runTimeMeanMs],
    ['qr_pool_waittime_mean_ms', 'Mean QR worker queue wait time in milliseconds', (s) => s.waitTimeMeanMs],
    ['qr_cache_decode_size', 'Number of cached decode entries', (s) => s.decodeCacheSize],
    ['qr_cache_generate_size', 'Number of cached generate entries', (s) => s.generateCacheSize],
    ['qr_cache_hits_total', 'Total LRU cache hits', (s) => s.cacheHits],
    ['qr_cache_misses_total', 'Total LRU cache misses', (s) => s.cacheMisses],
  ];

  for (const [name, help, getter] of poolMetricsSpec) {
    new promClient.Gauge({
      name,
      help,
      registers: [register],
      collect() {
        const stats = getPoolStats() || {};
        const value = Number(getter(stats));
        this.set(Number.isFinite(value) ? value : 0);
      },
    });
  }

  // GET /healthz - Liveness probe
  fastify.get(
    '/healthz',
    {
      schema: {
        tags: ['System'],
        summary: 'Liveness health check',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              uptimeSec: { type: 'number' },
              timestamp: { type: 'string' },
            },
          },
        },
      },
    },
    async () => ({
      status: 'ok',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    })
  );

  // GET /metrics - Prometheus scrape endpoint
  fastify.get(
    '/metrics',
    {
      schema: {
        tags: ['System'],
        summary: 'Prometheus metrics endpoint',
      },
    },
    async (_request, reply) => {
      const payload = await register.metrics();
      return reply.code(200).header('Content-Type', register.contentType).send(payload);
    }
  );

  // GET /v1/stats - Live JSON telemetry for dashboard
  fastify.get(
    '/v1/stats',
    {
      onRequest: [verifyApiKeyHook],
      schema: {
        tags: ['System'],
        summary: 'Live server telemetry (Worker Pool, Cache, Memory, Event Loop)',
        response: {
          200: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    async () => {
      const mem = process.memoryUsage();
      const nowElu = performance.eventLoopUtilization();
      const deltaElu = performance.eventLoopUtilization(nowElu, lastElu);
      lastElu = nowElu;

      const meanDelayMs = Number.isFinite(elDelay.mean) ? round2(elDelay.mean / 1e6) : 0;
      const p99DelayMs = Number.isFinite(elDelay.percentile(99))
        ? round2(elDelay.percentile(99) / 1e6)
        : 0;
      const utilization = round4(
        Number.isFinite(deltaElu.utilization) ? deltaElu.utilization : nowElu.utilization
      );

      return {
        status: 'ok',
        uptimeSec: Math.round(process.uptime()),
        memory: {
          rssMB: round2(mem.rss / (1024 * 1024)),
          heapUsedMB: round2(mem.heapUsed / (1024 * 1024)),
          heapTotalMB: round2(mem.heapTotal / (1024 * 1024)),
        },
        eventLoop: {
          delayMs: meanDelayMs,
          p99DelayMs,
          utilization,
        },
        pool: getPoolStats(),
        config: {
          maxFileSizeMB: round2(appConfig.limits.maxFileSizeBytes / (1024 * 1024)),
          maxBatchDecode: appConfig.limits.maxBatchDecode,
          maxBatchGenerate: appConfig.limits.maxBatchGenerate,
          authEnabled: appConfig.apiKeys.length > 0,
          weChatFallback: Boolean(appConfig.worker.enableWeChatFallback),
        },
      };
    }
  );
}

// Allow onRequest/onResponse metric hooks to observe all routes in the Fastify app
systemRoutes[Symbol.for('skip-override')] = true;

export default systemRoutes;
