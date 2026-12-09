import dns from 'node:dns';
import ipaddr from 'ipaddr.js';
import { fileTypeFromBuffer } from 'file-type';
import { Agent, request as undiciRequest } from 'undici';
import { config } from '../config.js';

export class SsrfBlockedError extends Error {
  constructor(message = 'URL is blocked by SSRF policy') {
    super(message);
    this.name = 'SsrfBlockedError';
    this.code = 'SSRF_BLOCKED';
    this.statusCode = 403;
  }
}

export class FetchTooLargeError extends Error {
  constructor(message = 'Image exceeds maximum allowed file size') {
    super(message);
    this.name = 'FetchTooLargeError';
    this.code = 'FILE_TOO_LARGE';
    this.statusCode = 413;
  }
}

export class UnsupportedMediaError extends Error {
  constructor(message = 'Unsupported or invalid image format') {
    super(message);
    this.name = 'UnsupportedMediaError';
    this.code = 'UNSUPPORTED_MEDIA_TYPE';
    this.statusCode = 415;
  }
}

export class RemoteFetchError extends Error {
  constructor(message = 'Failed to fetch remote image', statusCode = 502) {
    super(message);
    this.name = 'RemoteFetchError';
    this.code = 'REMOTE_FETCH_ERROR';
    this.statusCode = statusCode;
  }
}

const ALLOWED_IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'tif',
  'tiff',
  'bmp',
  'avif',
]);

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/tiff',
  'image/bmp',
  'image/avif',
]);

const ALLOWED_PUBLIC_PORTS = new Set(['', '80', '443']);

/**
 * Checks whether an IP address is publicly routable unicast.
 * ipaddr.process() automatically unwraps IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1).
 */
export function isIpAllowed(ip, allowPrivateUrls = config.limits.allowPrivateUrls) {
  if (allowPrivateUrls) return true;
  if (typeof ip !== 'string' || ip.length === 0) return false;

  // Strip IPv6 zone index if present (e.g. fe80::1%eth0)
  const cleanIp = ip.split('%')[0];
  try {
    const parsed = ipaddr.process(cleanIp);
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

/**
 * Validates that a buffer is non-empty, within max file size, and matches allowed image magic bytes.
 */
export async function validateImageBuffer(
  buffer,
  maxBytes = config.limits.maxFileSizeBytes
) {
  if (!buffer || !(buffer instanceof Uint8Array)) {
    throw new UnsupportedMediaError('Image payload must be a binary buffer');
  }

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (buf.length === 0) {
    throw new UnsupportedMediaError('Image buffer is empty');
  }

  if (buf.length > maxBytes) {
    throw new FetchTooLargeError(
      `Image size (${buf.length} bytes) exceeds maximum limit (${maxBytes} bytes)`
    );
  }

  const detected = await fileTypeFromBuffer(buf);
  if (
    !detected ||
    (!ALLOWED_IMAGE_EXTS.has(detected.ext) && !ALLOWED_IMAGE_MIMES.has(detected.mime))
  ) {
    throw new UnsupportedMediaError(
      detected
        ? `Unsupported media type: ${detected.mime} (.${detected.ext})`
        : 'Unable to verify image magic bytes; unsupported or corrupted file'
    );
  }

  return detected;
}

function createSafeLookup(allowPrivateUrls) {
  return function safeLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options !== null ? options : {};

    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        cb(err);
        return;
      }

      if (!Array.isArray(addresses) || addresses.length === 0) {
        cb(new SsrfBlockedError(`DNS resolution returned no addresses for host "${hostname}"`));
        return;
      }

      for (const entry of addresses) {
        if (!isIpAllowed(entry.address, allowPrivateUrls)) {
          cb(
            new SsrfBlockedError(
              `Blocked private or non-public IP address (${entry.address}) resolved for "${hostname}"`
            )
          );
          return;
        }
      }

      if (opts.all) {
        cb(null, addresses);
      } else {
        cb(null, addresses[0].address, addresses[0].family);
      }
    });
  };
}

function parseAndValidateUrl(urlString, allowPrivateUrls) {
  if (typeof urlString !== 'string' || urlString.trim().length === 0) {
    throw new SsrfBlockedError('Invalid URL');
  }

  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    throw new SsrfBlockedError('Malformed URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Blocked unsupported URL protocol "${parsed.protocol}"`);
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('URLs with embedded credentials are not allowed');
  }

  if (!allowPrivateUrls && !ALLOWED_PUBLIC_PORTS.has(parsed.port)) {
    throw new SsrfBlockedError(`Blocked non-standard port "${parsed.port}"`);
  }

  const rawHost = parsed.hostname.toLowerCase();
  const bareHost = rawHost.replace(/^\[|\]$/g, '');

  if (!bareHost) {
    throw new SsrfBlockedError('URL must include a valid hostname');
  }

  if (!allowPrivateUrls) {
    if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
      throw new SsrfBlockedError(`Blocked local hostname "${bareHost}"`);
    }

    // Direct IP literal check before DNS/socket creation
    const cleanHost = bareHost.split('%')[0];
    if (ipaddr.isValid(cleanHost) && !isIpAllowed(cleanHost, false)) {
      throw new SsrfBlockedError(`Blocked private or non-public IP address (${cleanHost})`);
    }
  }

  return parsed;
}

/**
 * Safely fetches an image from a remote HTTP/HTTPS URL with strict SSRF protection,
 * redirect blocking, streaming byte limits, and magic-byte validation.
 */
export async function fetchImageSafely(urlString, options = {}) {
  const allowPrivateUrls =
    options.allowPrivateUrls !== undefined
      ? Boolean(options.allowPrivateUrls)
      : config.limits.allowPrivateUrls;
  const maxFileSizeBytes =
    options.maxFileSizeBytes ?? config.limits.maxFileSizeBytes;
  const headersTimeoutMs =
    options.headersTimeoutMs ?? config.limits.urlFetchHeadersTimeoutMs;
  const bodyTimeoutMs =
    options.bodyTimeoutMs ?? config.limits.urlFetchBodyTimeoutMs;

  const parsedUrl = parseAndValidateUrl(urlString, allowPrivateUrls);

  const agent = new Agent({
    connections: 4,
    pipelining: 0,
    keepAliveTimeout: 1_000,
    keepAliveMaxTimeout: 2_000,
    connect: {
      lookup: createSafeLookup(allowPrivateUrls),
      timeout: headersTimeoutMs,
    },
  });

  try {
    let response;
    try {
      response = await undiciRequest(parsedUrl.href, {
        method: 'GET',
        dispatcher: agent,
        maxRedirections: 0,
        headersTimeout: headersTimeoutMs,
        bodyTimeout: bodyTimeoutMs,
        headers: {
          'user-agent': 'QR-Server/1.0 (+ssrf-safe-fetch)',
          accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/tiff,image/*;q=0.8',
        },
      });
    } catch (err) {
      if (err instanceof SsrfBlockedError) throw err;
      if (err?.cause instanceof SsrfBlockedError) throw err.cause;

      const code = err?.code || err?.cause?.code;
      if (
        code === 'UND_ERR_HEADERS_TIMEOUT' ||
        code === 'UND_ERR_BODY_TIMEOUT' ||
        code === 'UND_ERR_CONNECT_TIMEOUT' ||
        err?.name === 'AbortError' ||
        err?.name === 'TimeoutError'
      ) {
        throw new RemoteFetchError('Remote image fetch timed out', 504);
      }

      throw new RemoteFetchError(`Failed to fetch remote image: ${err.message || 'network error'}`);
    }

    const { statusCode, headers, body } = response;

    // Redirects are blocked to prevent SSRF bypass via open redirects
    if (statusCode >= 300 && statusCode < 400) {
      body.destroy();
      throw new SsrfBlockedError(`Redirects are not allowed (received HTTP ${statusCode})`);
    }

    if (statusCode < 200 || statusCode >= 300) {
      body.destroy();
      throw new RemoteFetchError(`Remote server returned HTTP ${statusCode}`);
    }

    const contentLengthHeader = headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number.parseInt(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader,
        10
      );
      if (Number.isFinite(declaredLength) && declaredLength > maxFileSizeBytes) {
        body.destroy();
        throw new FetchTooLargeError(
          `Remote image Content-Length (${declaredLength} bytes) exceeds limit (${maxFileSizeBytes} bytes)`
        );
      }
    }

    const chunks = [];
    let totalBytes = 0;

    try {
      for await (const chunk of body) {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufChunk.length;
        if (totalBytes > maxFileSizeBytes) {
          body.destroy();
          throw new FetchTooLargeError(
            `Remote image exceeded maximum allowed size (${maxFileSizeBytes} bytes)`
          );
        }
        chunks.push(bufChunk);
      }
    } catch (err) {
      if (
        err instanceof FetchTooLargeError ||
        err instanceof SsrfBlockedError ||
        err instanceof UnsupportedMediaError ||
        err instanceof RemoteFetchError
      ) {
        throw err;
      }
      const code = err?.code || err?.cause?.code;
      if (code === 'UND_ERR_BODY_TIMEOUT' || err?.name === 'TimeoutError') {
        throw new RemoteFetchError('Remote image download timed out', 504);
      }
      throw new RemoteFetchError(`Error reading remote image stream: ${err.message || 'stream error'}`);
    }

    const buffer = Buffer.concat(chunks, totalBytes);
    await validateImageBuffer(buffer, maxFileSizeBytes);
    return buffer;
  } finally {
    await agent.close().catch(() => {});
  }
}
