import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const envPath = path.join(rootDir, '.env');
const envExamplePath = path.join(rootDir, '.env.example');

function parseCliPort(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let raw = null;
    if (arg === '--port' || arg === '-p') {
      raw = argv[i + 1];
    } else if (arg.startsWith('--port=')) {
      raw = arg.slice('--port='.length);
    } else if (arg.startsWith('-p=')) {
      raw = arg.slice('-p='.length);
    }
    if (raw !== null && raw !== undefined) {
      const port = Number.parseInt(String(raw), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error(`[QR-Server] Invalid port "${raw}". Please choose a number between 1 and 65535.`);
        process.exit(1);
      }
      return port;
    }
  }
  return null;
}

// Auto-create .env from .env.example on host if missing (skipped automatically in Docker where .env.example is not copied)
if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
  try {
    fs.copyFileSync(envExamplePath, envPath);
    console.log('[QR-Server] Created .env automatically from .env.example');
  } catch (err) {
    console.warn(`[QR-Server] Warning: could not auto-create .env: ${err.message}`);
  }
}

// Load optional .env BEFORE importing config.js / app.js (existing env vars like PORT=... take precedence)
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[QR-Server] Warning: could not load .env file: ${err.message}`);
    }
  }
}

// CLI --port / -p flag takes highest precedence
const cliPort = parseCliPort(process.argv.slice(2));
if (cliPort !== null) {
  process.env.PORT = String(cliPort);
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
