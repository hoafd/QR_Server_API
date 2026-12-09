import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import QRCode from 'qrcode';
import { Pool } from 'undici';
import { buildApp } from '../src/app.js';
import { closePool, getPoolStats } from '../src/services/qr-pool.js';

function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return sortedValues[idx];
}

function summarizeLatencies(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

function toMsFromNs(ns) {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return Number((ns / 1e6).toFixed(2));
}

function rssMB() {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
}

async function runConcurrent(totalTasks, concurrency, taskFn) {
  let nextIdx = 0;
  const latencies = new Array(totalTasks);
  let succeeded = 0;
  let failed = 0;
  const statusCounts = new Map();

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalTasks) return;
      const t0 = performance.now();
      try {
        const res = await taskFn(idx);
        const dt = performance.now() - t0;
        latencies[idx] = dt;
        const code = res.statusCode;
        statusCounts.set(code, (statusCounts.get(code) || 0) + 1);
        if (res.ok) {
          succeeded += 1;
        } else {
          failed += 1;
        }
      } catch {
        latencies[idx] = performance.now() - t0;
        failed += 1;
        statusCounts.set('ERR', (statusCounts.get('ERR') || 0) + 1);
      }
    }
  }

  const startedAt = performance.now();
  const workerCount = Math.min(concurrency, totalTasks);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const totalMs = performance.now() - startedAt;

  return {
    totalTasks,
    succeeded,
    failed,
    successRate: Number(((succeeded / totalTasks) * 100).toFixed(2)),
    totalMs: Number(totalMs.toFixed(2)),
    throughputRps: Number(((totalTasks / totalMs) * 1000).toFixed(2)),
    latency: summarizeLatencies(latencies),
    statusCounts: Object.fromEntries(statusCounts),
  };
}

function printScenarioReport(title, stats, elStats, extraLines = []) {
  console.log(`\n--------------------------------------------------------------`);
  console.log(`  ${title}`);
  console.log(`--------------------------------------------------------------`);
  console.log(`  Requests      : ${stats.totalTasks} (ok=${stats.succeeded}, fail=${stats.failed}, rate=${stats.successRate}%)`);
  console.log(`  Duration      : ${stats.totalMs} ms`);
  console.log(`  Throughput    : ${stats.throughputRps} req/s`);
  console.log(`  Latency (ms)  : p50=${stats.latency.p50} | p95=${stats.latency.p95} | max=${stats.latency.max}`);
  console.log(`  Event Loop ms : p95=${elStats.p95Ms} | max=${elStats.maxMs}`);
  for (const line of extraLines) {
    console.log(`  ${line}`);
  }
  console.log(`  HTTP Statuses : ${JSON.stringify(stats.statusCounts)}`);
}

async function main() {
  console.log('==============================================================');
  console.log('  QR Server Load & Event-Loop Responsiveness Benchmark');
  console.log('==============================================================');

  // Pre-generate 60 unique QR PNGs + 1 hot QR PNG BEFORE starting load monitoring
  const runId = Date.now();
  console.log('Preparing 60 unique QR PNG test images...');
  const coldImages = await Promise.all(
    Array.from({ length: 60 }, (_, i) => {
      const payload = `https://bench.qr-server.local/cold/${runId}/${i}`;
      return QRCode.toBuffer(payload, { type: 'png', width: 320, margin: 4, errorCorrectionLevel: 'M' }).then(
        (buffer) => ({ payload, buffer })
      );
    })
  );

  const hotPayload = `https://bench.qr-server.local/hot-cached/${runId}`;
  const hotBuffer = await QRCode.toBuffer(hotPayload, {
    type: 'png',
    width: 320,
    margin: 4,
    errorCorrectionLevel: 'M',
  });

  // Start real Fastify HTTP server on ephemeral port
  const app = await buildApp(
    {
      rateLimitMax: 10_000,
    },
    { logger: false, closePoolOnShutdown: false }
  );

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new Pool(address, {
    connections: 64,
    pipelining: 1,
    keepAliveTimeout: 5_000,
  });

  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();

  try {
    // Warm up 1 decode so worker WASM modules are fully instantiated before measuring
    const warmupRes = await client.request({
      path: '/v1/qr/decode',
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: await QRCode.toBuffer('BENCH-WARMUP', { type: 'png', width: 256, margin: 4 }),
    });
    await warmupRes.body.dump();

    const rssBeforeMB = rssMB();
    console.log(`Server listening at ${address} | RSS before load: ${rssBeforeMB} MB`);

    // =========================================================================
    // Scenario 1: Cold Unique Decode Burst (60 unique PNGs, concurrency 16)
    //             + simultaneous GET /healthz pings every 50ms
    // =========================================================================
    elMonitor.reset();
    const healthzLatencies = [];
    let healthzFailed = 0;
    let healthzRunning = true;

    const pingHealthz = async () => {
      const t0 = performance.now();
      try {
        const res = await client.request({ path: '/healthz', method: 'GET' });
        await res.body.dump();
        const dt = performance.now() - t0;
        healthzLatencies.push(dt);
        if (res.statusCode !== 200) healthzFailed += 1;
      } catch {
        healthzLatencies.push(performance.now() - t0);
        healthzFailed += 1;
      }
    };

    const healthzInFlight = new Set();
    const healthzTimer = setInterval(() => {
      if (!healthzRunning) return;
      const p = pingHealthz().finally(() => healthzInFlight.delete(p));
      healthzInFlight.add(p);
    }, 50);

    // Fire an immediate healthz ping at start of burst
    const initialPing = pingHealthz().finally(() => healthzInFlight.delete(initialPing));
    healthzInFlight.add(initialPing);

    const s1 = await runConcurrent(60, 16, async (idx) => {
      const { payload, buffer } = coldImages[idx];
      const res = await client.request({
        path: '/v1/qr/decode',
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: buffer,
      });
      const data = await res.body.json();
      const ok = res.statusCode === 200 && data?.ok === true && data?.codes?.[0]?.text === payload;
      return { statusCode: res.statusCode, ok };
    });

    healthzRunning = false;
    clearInterval(healthzTimer);
    await Promise.allSettled([...healthzInFlight]);

    const s1El = {
      p95Ms: toMsFromNs(elMonitor.percentile(95)),
      maxMs: toMsFromNs(elMonitor.max),
    };
    const healthzSummary = summarizeLatencies(healthzLatencies);
    printScenarioReport('Scenario 1: Cold Unique Decode Burst (60 unique PNGs, c=16)', s1, s1El, [
      `/healthz pings: count=${healthzLatencies.length}, fail=${healthzFailed}, p50=${healthzSummary.p50}ms | p95=${healthzSummary.p95}ms | max=${healthzSummary.max}ms`,
    ]);

    // =========================================================================
    // Scenario 2: Hot Cached Decode Burst (200 requests, concurrency 25, same image)
    // =========================================================================
    elMonitor.reset();
    let s2CacheHits = 0;

    const s2 = await runConcurrent(200, 25, async () => {
      const res = await client.request({
        path: '/v1/qr/decode',
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: hotBuffer,
      });
      const data = await res.body.json();
      if (data?.cached === true) s2CacheHits += 1;
      const ok = res.statusCode === 200 && data?.ok === true && data?.codes?.[0]?.text === hotPayload;
      return { statusCode: res.statusCode, ok };
    });

    const s2El = {
      p95Ms: toMsFromNs(elMonitor.percentile(95)),
      maxMs: toMsFromNs(elMonitor.max),
    };
    printScenarioReport('Scenario 2: Hot Cached Decode Burst (200 reqs, c=25, Single-Flight + LRU)', s2, s2El, [
      `Cache/SF Hits : ${s2CacheHits}/${s2.totalTasks} (${((s2CacheHits / s2.totalTasks) * 100).toFixed(1)}%)`,
    ]);

    // =========================================================================
    // Scenario 3: QR Generation Burst (40 unique QRs, concurrency 12)
    // =========================================================================
    elMonitor.reset();

    const s3 = await runConcurrent(40, 12, async (idx) => {
      const text = encodeURIComponent(`https://bench.qr-server.local/gen/${runId}/${idx}`);
      const res = await client.request({
        path: `/v1/qr/generate?data=${text}&format=png&size=300`,
        method: 'GET',
      });
      const buf = Buffer.from(await res.body.arrayBuffer());
      const isPng =
        buf.length > 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47;
      return { statusCode: res.statusCode, ok: res.statusCode === 200 && isPng };
    });

    const s3El = {
      p95Ms: toMsFromNs(elMonitor.percentile(95)),
      maxMs: toMsFromNs(elMonitor.max),
    };
    printScenarioReport('Scenario 3: QR Generation Burst (40 unique PNGs, c=12)', s3, s3El);

    const rssAfterMB = rssMB();
    const poolStats = getPoolStats();

    console.log('\n==============================================================');
    console.log('  Memory & Pool Summary');
    console.log('==============================================================');
    console.log(`  RSS Memory    : before=${rssBeforeMB} MB -> after=${rssAfterMB} MB (delta=${(rssAfterMB - rssBeforeMB).toFixed(2)} MB)`);
    console.log(`  Worker Pool   : threads=${poolStats.threads}, completed=${poolStats.completed}, runMean=${poolStats.runTimeMeanMs}ms, waitMean=${poolStats.waitTimeMeanMs}ms`);
    console.log(`  LRU Caches    : decodeSize=${poolStats.decodeCacheSize}, generateSize=${poolStats.generateCacheSize}, hits=${poolStats.cacheHits}, misses=${poolStats.cacheMisses}`);
    console.log('==============================================================\n');

    const allOk =
      s1.failed === 0 &&
      s2.failed === 0 &&
      s3.failed === 0 &&
      healthzFailed === 0 &&
      healthzSummary.p95 < 50;

    if (!allOk) {
      console.error('Benchmark verification FAILED:', {
        s1Failed: s1.failed,
        s2Failed: s2.failed,
        s3Failed: s3.failed,
        healthzFailed,
        healthzP95Ms: healthzSummary.p95,
      });
      process.exitCode = 1;
    } else {
      console.log('ALL BENCHMARK TARGETS PASSED (100% success rate, /healthz p95 < 50ms).');
    }
  } finally {
    elMonitor.disable();
    await client.close();
    await app.close();
    await closePool();
  }
}

main().catch((err) => {
  console.error('Benchmark crashed:', err);
  process.exit(1);
});
