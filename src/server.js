import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '..', '.env');

// Load optional .env BEFORE importing config.js / app.js so env vars take effect immediately
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[QR-Server] Warning: could not load .env file: ${err.message}`);
    }
  }
}

const [{ config }, { buildApp }, { closePool }] = await Promise.all([
  import('./config.js'),
  import('./app.js'),
  import('./services/qr-pool.js'),
]);

const app = await buildApp({}, { closePoolOnShutdown: false });

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  app.log.info({ signal }, 'Received shutdown signal, closing QR Server gracefully...');
  try {
    await app.close();
    await closePool();
    app.log.info('QR Server and worker pool closed cleanly.');
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'Error during graceful shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

try {
  await app.listen({ host: config.host, port: config.port });

  const displayHost =
    config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  const baseUrl = `http://${displayHost}:${config.port}`;

  console.log('');
  console.log('==============================================================');
  console.log('  QR Server is running!');
  console.log('==============================================================');
  console.log(`  Web UI & Dashboard : ${baseUrl}/`);
  console.log(`  Swagger API Docs   : ${baseUrl}/docs`);
  console.log(`  Liveness Health    : ${baseUrl}/healthz`);
  console.log(`  Readiness Probe    : ${baseUrl}/readyz`);
  console.log(`  Live Telemetry     : ${baseUrl}/v1/stats`);
  console.log(`  Prometheus Metrics : ${baseUrl}/metrics`);
  console.log('--------------------------------------------------------------');
  console.log(
    `  Workers: ${config.worker.minThreads}-${config.worker.maxThreads} threads | Max Queue: ${config.worker.maxQueue} | Auth: ${
      config.apiKeys.length > 0 ? 'API Key Enabled' : 'Open (Demo Mode)'
    }`
  );
  console.log('==============================================================');
  console.log('');
} catch (err) {
  app.log.error({ err }, 'Failed to start QR Server');
  await closePool().catch(() => {});
  process.exit(1);
}
