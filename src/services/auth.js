import crypto from 'node:crypto';
import { config } from '../config.js';

const digestCache = new WeakMap();

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function getKeyDigests(apiKeys) {
  if (!Array.isArray(apiKeys) || apiKeys.length === 0) return [];
  let cached = digestCache.get(apiKeys);
  if (!cached) {
    cached = apiKeys.map((key) => sha256Buffer(String(key)));
    digestCache.set(apiKeys, cached);
  }
  return cached;
}

/**
 * Extracts API key from x-api-key header or Authorization: Bearer <key>.
 */
export function extractApiKey(request) {
  const headerKey = request.headers?.['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }

  const authHeader = request.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  return null;
}

/**
 * Fastify onRequest / preHandler hook for /v1/* routes.
 * If no API keys are configured, allows all requests (open local/demo mode).
 */
export async function verifyApiKeyHook(request, reply) {
  const configuredKeys = request.server?.qrConfig?.apiKeys ?? config.apiKeys;
  if (!Array.isArray(configuredKeys) || configuredKeys.length === 0) {
    return;
  }

  const providedKey = extractApiKey(request);
  if (!providedKey) {
    return reply.code(401).send({
      ok: false,
      error: 'UNAUTHORIZED',
      message: 'Missing API key. Provide x-api-key header or Authorization: Bearer <key>.',
    });
  }

  const providedDigest = sha256Buffer(providedKey);
  const expectedDigests = getKeyDigests(configuredKeys);

  let matched = false;
  for (const expected of expectedDigests) {
    if (
      providedDigest.length === expected.length &&
      crypto.timingSafeEqual(providedDigest, expected)
    ) {
      matched = true;
    }
  }

  if (!matched) {
    return reply.code(401).send({
      ok: false,
      error: 'UNAUTHORIZED',
      message: 'Invalid API key.',
    });
  }
}

/**
 * Rate-limit key generator: returns hashed API key if present, otherwise req.ip.
 */
export function getRateLimitKey(req) {
  const key = extractApiKey(req);
  if (key) {
    const hash = crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
    return `apikey:${hash}`;
  }
  return req.ip || 'unknown';
}
