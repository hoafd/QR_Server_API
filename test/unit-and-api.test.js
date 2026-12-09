import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import { parseQrPayload, buildQrPayload } from '../src/services/payload-parser.js';
import { closePool } from '../src/services/qr-pool.js';

/**
 * Helper: build a raw multipart/form-data Buffer and Content-Type header.
 * @param {Array<{ name: string, value?: string, filename?: string, contentType?: string, buffer?: Buffer }>} parts
 */
function buildMultipartPayload(parts) {
  const boundary = `----QRServerTestBoundary${Math.random().toString(16).slice(2)}`;
  const chunks = [];

  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'));
    if (part.buffer !== undefined) {
      const filename = part.filename || 'file.png';
      const contentType = part.contentType || 'application/octet-stream';
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${filename}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
          'utf8'
        )
      );
      chunks.push(part.buffer);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    } else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"\r\n\r\n${String(part.value ?? '')}\r\n`,
          'utf8'
        )
      );
    }
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Helper: build a clean QR PNG buffer via qrcode library.
 */
async function makeQrPng(text, opts = {}) {
  return QRCode.toBuffer(text, {
    type: 'png',
    width: opts.width ?? 320,
    margin: opts.margin ?? 4,
    errorCorrectionLevel: opts.ecc ?? 'M',
    color: {
      dark: opts.dark ?? '#000000',
      light: opts.light ?? '#ffffff',
    },
  });
}

/**
 * Helper: build a valid EMVCo VietQR string with proper TLV lengths.
 */
function makeTlv(tag, value) {
  const str = String(value);
  return `${tag}${String(str.length).padStart(2, '0')}${str}`;
}

function makeSampleVietQr() {
  const beneficiary = makeTlv('00', '970436') + makeTlv('01', '0123456789');
  const tag38 =
    makeTlv('00', 'A000000727') +
    makeTlv('01', beneficiary) +
    makeTlv('02', 'QRIBFTTA');
  const tag62 = makeTlv('08', 'Thanh toan don hang 999');

  return (
    makeTlv('00', '01') +
    makeTlv('01', '12') +
    makeTlv('38', tag38) +
    makeTlv('53', '704') +
    makeTlv('54', '150000') +
    makeTlv('58', 'VN') +
    makeTlv('59', 'QR SERVER SHOP') +
    makeTlv('60', 'HANOI') +
    makeTlv('62', tag62) +
    '6304ABCD'
  );
}

// =============================================================================
// 1. UNIT TESTS: parseQrPayload & buildQrPayload
// =============================================================================
describe('Unit Tests: parseQrPayload & buildQrPayload', () => {
  it('parses and builds URL payloads', () => {
    const built = buildQrPayload('url', { url: 'https://example.com/path?q=1' });
    assert.equal(built, 'https://example.com/path?q=1');

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'url');
    assert.equal(parsed.url, 'https://example.com/path?q=1');
    assert.equal(parsed.host, 'example.com');
    assert.equal(parsed.protocol, 'https:');
  });

  it('parses and builds Wi-Fi payloads including escaped special characters', () => {
    const built = buildQrPayload('wifi', {
      ssid: 'Cafe;Guest:1',
      password: 'p@ss;word\\123',
      encryption: 'WPA',
      hidden: true,
    });
    assert.match(built, /^WIFI:/);

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'wifi');
    assert.equal(parsed.ssid, 'Cafe;Guest:1');
    assert.equal(parsed.password, 'p@ss;word\\123');
    assert.equal(parsed.encryption, 'WPA');
    assert.equal(parsed.hidden, true);
  });

  it('parses and builds vCard payloads', () => {
    const built = buildQrPayload('vcard', {
      fullName: 'Nguyen Van A',
      firstName: 'A',
      lastName: 'Nguyen',
      org: 'QR Labs',
      title: 'Lead Engineer',
      phone: '+84901234567',
      email: 'a@qrlabs.vn',
      url: 'https://qrlabs.vn',
      address: '123 Le Loi, HCM',
      note: 'VIP',
    });
    assert.match(built, /^BEGIN:VCARD/);
    assert.match(built, /END:VCARD$/);

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'vcard');
    assert.equal(parsed.fullName, 'Nguyen Van A');
    assert.equal(parsed.org, 'QR Labs');
    assert.equal(parsed.title, 'Lead Engineer');
    assert.deepEqual(parsed.phones, ['+84901234567']);
    assert.deepEqual(parsed.emails, ['a@qrlabs.vn']);
    assert.equal(parsed.url, 'https://qrlabs.vn');
    assert.equal(parsed.address, '123 Le Loi, HCM');
    assert.equal(parsed.note, 'VIP');
  });

  it('parses and builds Email payloads (mailto and MATMSG)', () => {
    const built = buildQrPayload('email', {
      to: 'support@example.com',
      subject: 'Hello QR',
      body: 'Test body',
    });
    assert.match(built, /^mailto:support@example\.com\?/);

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'email');
    assert.equal(parsed.to, 'support@example.com');
    assert.equal(parsed.subject, 'Hello QR');
    assert.equal(parsed.body, 'Test body');

    const matmsg = parseQrPayload('MATMSG:TO:ops@example.com;SUB:Alert;BODY:Check server;;');
    assert.equal(matmsg.type, 'email');
    assert.equal(matmsg.to, 'ops@example.com');
    assert.equal(matmsg.subject, 'Alert');
    assert.equal(matmsg.body, 'Check server');
  });

  it('parses and builds Phone payloads', () => {
    const built = buildQrPayload('phone', { number: '+84-28-3822-9999' });
    assert.equal(built, 'tel:+84-28-3822-9999');

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'phone');
    assert.equal(parsed.number, '+84-28-3822-9999');
  });

  it('parses and builds Geo payloads', () => {
    const built = buildQrPayload('geo', {
      lat: 10.776889,
      lng: 106.700806,
      query: 'Ho Chi Minh City',
    });
    assert.match(built, /^geo:10\.776889,106\.700806\?q=/);

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'geo');
    assert.equal(parsed.lat, 10.776889);
    assert.equal(parsed.lng, 106.700806);
    assert.equal(parsed.query, 'Ho Chi Minh City');
  });

  it('parses VietQR (EMVCo) payloads accurately', () => {
    const vietQr = makeSampleVietQr();
    const parsed = parseQrPayload(vietQr);
    assert.equal(parsed.type, 'vietqr');
    assert.equal(parsed.bankBin, '970436');
    assert.equal(parsed.accountNumber, '0123456789');
    assert.equal(parsed.serviceCode, 'QRIBFTTA');
    assert.equal(parsed.currency, '704');
    assert.equal(parsed.amount, '150000');
    assert.equal(parsed.countryCode, 'VN');
    assert.equal(parsed.merchantName, 'QR SERVER SHOP');
    assert.equal(parsed.merchantCity, 'HANOI');
    assert.equal(parsed.description, 'Thanh toan don hang 999');
    assert.equal(parsed.crc, 'ABCD');
  });

  it('parses and builds plain text payloads and handles empty strings', () => {
    const built = buildQrPayload('text', { text: 'Hello QR Server!' });
    assert.equal(built, 'Hello QR Server!');

    const parsed = parseQrPayload(built);
    assert.equal(parsed.type, 'text');
    assert.equal(parsed.value, 'Hello QR Server!');

    const emptyParsed = parseQrPayload('');
    assert.deepEqual(emptyParsed, { type: 'text', value: '' });

    assert.throws(() => buildQrPayload('text', {}, ''), /empty/i);
  });
});

// =============================================================================
// 2. API, SYSTEM, GENERATION, HARD DECODING, BATCH & SECURITY TESTS
// =============================================================================
describe('API Integration, Hard Real-World Decode Suite & Security Audit', () => {
  let app;

  before(async () => {
    app = await buildApp(
      {
        rateLimitMax: 2000,
      },
      { logger: false, closePoolOnShutdown: false }
    );
    await app.ready();
  });

  after(async () => {
    if (app) {
      await app.close();
    }
    await closePool();
  });

  // ---------------------------------------------------------------------------
  // System & Static Endpoints
  // ---------------------------------------------------------------------------
  describe('System & Static Endpoints', () => {
    it('GET /healthz returns ok status and uptime', async () => {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.status, 'ok');
      assert.equal(typeof body.uptimeSec, 'number');
      assert.equal(typeof body.timestamp, 'string');
    });

    it('GET /readyz returns 200 ok', async () => {
      const res = await app.inject({ method: 'GET', url: '/readyz' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.status, 'ok');
    });

    it('GET /v1/stats returns live telemetry for memory, eventLoop, pool, and config', async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/stats' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.status, 'ok');
      assert.equal(typeof body.memory.rssMB, 'number');
      assert.equal(typeof body.eventLoop.delayMs, 'number');
      assert.equal(typeof body.pool.maxQueue, 'number');
      assert.equal(typeof body.config.maxBatchDecode, 'number');
    });

    it('GET /metrics exposes expected Prometheus metric names', async () => {
      const res = await app.inject({ method: 'GET', url: '/metrics' });
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'] || '', /text\/plain/i);
      const text = res.body;

      const expectedMetrics = [
        'qr_http_requests_total',
        'qr_http_request_duration_seconds',
        'qr_pool_threads',
        'qr_pool_queue_size',
        'qr_pool_max_queue',
        'qr_pool_completed_total',
        'qr_pool_runtime_mean_ms',
        'qr_pool_waittime_mean_ms',
        'qr_cache_decode_size',
        'qr_cache_generate_size',
        'qr_cache_hits_total',
        'qr_cache_misses_total',
      ];
      for (const name of expectedMetrics) {
        assert.ok(text.includes(name), `Expected Prometheus metric "${name}" in /metrics`);
      }
    });

    it('GET / serves index.html Web UI', async () => {
      const res = await app.inject({ method: 'GET', url: '/' });
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'] || '', /text\/html/i);
      assert.match(res.body, /<!doctype html>|<html/i);
    });

    it('GET /guide and GET /api-guide.html serve the Web API Guide page', async () => {
      for (const pathUrl of ['/guide', '/api-guide.html']) {
        const res = await app.inject({ method: 'GET', url: pathUrl });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'] || '', /text\/html/i);
        assert.match(res.body, /Hướng dẫn API QR Server/i);
      }
      const jsRes = await app.inject({ method: 'GET', url: '/api-guide.js' });
      assert.equal(jsRes.statusCode, 200);
      assert.match(jsRes.headers['content-type'] || '', /javascript/i);
    });

    it('GET /docs/json returns valid OpenAPI 3.0 spec', async () => {
      const res = await app.inject({ method: 'GET', url: '/docs/json' });
      assert.equal(res.statusCode, 200);
      const spec = res.json();
      assert.match(spec.openapi, /^3\./);
      assert.ok(spec.paths['/v1/qr/decode']);
      assert.ok(spec.paths['/v1/qr/generate']);
    });

    it('GET /vendor/zxing/reader/zxing_reader.wasm serves the offline WASM binary', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/vendor/zxing/reader/zxing_reader.wasm',
      });
      assert.equal(res.statusCode, 200);
      const raw = res.rawPayload;
      assert.ok(raw.length > 100_000, 'WASM binary should be substantial in size');
      // WASM magic bytes: 0x00 0x61 0x73 0x6d (\0asm)
      assert.deepEqual([...raw.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
    });
  });

  // ---------------------------------------------------------------------------
  // QR Generation Endpoints
  // ---------------------------------------------------------------------------
  describe('QR Generation Endpoints', () => {
    it('GET /v1/qr/generate supports png, svg, webp, and dataUrl formats', async () => {
      // PNG
      const pngRes = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate?data=https://qr.example.com/png&format=png&size=256',
      });
      assert.equal(pngRes.statusCode, 200);
      assert.equal(pngRes.headers['content-type'], 'image/png');
      // PNG magic bytes
      assert.deepEqual([...pngRes.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.ok(pngRes.headers.etag);

      // SVG
      const svgRes = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate?data=https://qr.example.com/svg&format=svg',
      });
      assert.equal(svgRes.statusCode, 200);
      assert.match(svgRes.headers['content-type'], /image\/svg\+xml/i);
      assert.match(svgRes.body, /<svg\b/i);

      // WebP
      const webpRes = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate?data=https://qr.example.com/webp&format=webp&size=256',
      });
      assert.equal(webpRes.statusCode, 200);
      assert.equal(webpRes.headers['content-type'], 'image/webp');
      assert.equal(webpRes.rawPayload.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(webpRes.rawPayload.subarray(8, 12).toString('ascii'), 'WEBP');

      // dataUrl
      const dataUrlRes = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate?data=https://qr.example.com/dataurl&format=dataUrl',
      });
      assert.equal(dataUrlRes.statusCode, 200);
      const json = dataUrlRes.json();
      assert.equal(json.ok, true);
      assert.equal(json.format, 'dataUrl');
      assert.match(json.dataUrl, /^data:image\/png;base64,/);
    });

    it('supports ETag + If-None-Match -> 304 and X-Cache: HIT on repeated requests', async () => {
      const uniqueUrl = `/v1/qr/generate?data=etag-cache-test-${Date.now()}&format=png&size=240`;

      const first = await app.inject({ method: 'GET', url: uniqueUrl });
      assert.equal(first.statusCode, 200);
      assert.equal(first.headers['x-cache'], 'MISS');
      const etag = first.headers.etag;
      assert.ok(etag, 'ETag header must be returned');

      const second = await app.inject({ method: 'GET', url: uniqueUrl });
      assert.equal(second.statusCode, 200);
      assert.equal(second.headers['x-cache'], 'HIT');
      assert.equal(second.headers.etag, etag);

      const third = await app.inject({
        method: 'GET',
        url: uniqueUrl,
        headers: { 'if-none-match': etag },
      });
      assert.equal(third.statusCode, 304);
      assert.equal(third.headers.etag, etag);
      assert.equal(third.headers['x-cache'], 'HIT');
    });

    it('POST /v1/qr/generate supports structured wifi and vcard payloads with round-trip decode', async () => {
      // Structured Wi-Fi
      const wifiGen = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: {
          type: 'wifi',
          payload: { ssid: 'Office5G', password: 'UltraSecretPassword!', encryption: 'WPA' },
          format: 'png',
          size: 320,
        },
      });
      assert.equal(wifiGen.statusCode, 200);
      assert.equal(wifiGen.headers['content-type'], 'image/png');

      const wifiDec = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: wifiGen.rawPayload,
      });
      assert.equal(wifiDec.statusCode, 200);
      const wifiBody = wifiDec.json();
      assert.equal(wifiBody.codes[0].parsed.type, 'wifi');
      assert.equal(wifiBody.codes[0].parsed.ssid, 'Office5G');
      assert.equal(wifiBody.codes[0].parsed.password, 'UltraSecretPassword!');

      // Structured vCard
      const vcardGen = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: {
          type: 'vcard',
          payload: {
            fullName: 'Tran Thi B',
            org: 'Antigravity',
            phone: '+84988777666',
            email: 'b@example.com',
          },
          format: 'png',
          size: 360,
        },
      });
      assert.equal(vcardGen.statusCode, 200);

      const vcardDec = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: vcardGen.rawPayload,
      });
      assert.equal(vcardDec.statusCode, 200);
      const vcardBody = vcardDec.json();
      assert.equal(vcardBody.codes[0].parsed.type, 'vcard');
      assert.equal(vcardBody.codes[0].parsed.fullName, 'Tran Thi B');
      assert.equal(vcardBody.codes[0].parsed.org, 'Antigravity');
      assert.deepEqual(vcardBody.codes[0].parsed.phones, ['+84988777666']);
    });

    it('POST /v1/qr/generate with logoBase64 overlays center logo and passes round-trip decode', async () => {
      const logoBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 220, g: 38, b: 38, alpha: 1 },
        },
      })
        .png()
        .toBuffer();

      const expectedText = 'https://qr-server.local/branded-logo-roundtrip-2026';
      const genRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: {
          data: expectedText,
          format: 'png',
          size: 400,
          ecc: 'L', // Should auto-upgrade to H because logo is provided
          logoBase64: `data:image/png;base64,${logoBuf.toString('base64')}`,
        },
      });
      assert.equal(genRes.statusCode, 200);
      assert.equal(genRes.headers['content-type'], 'image/png');

      // Round-trip decode must recover exact payload despite center logo overlay
      const decRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: genRes.rawPayload,
      });
      assert.equal(decRes.statusCode, 200);
      const decoded = decRes.json();
      assert.equal(decoded.ok, true);
      assert.equal(decoded.codes[0].text, expectedText);
      assert.equal(decoded.codes[0].eccLevel, 'H');
    });

    it('rejects empty and oversized data with HTTP 400', async () => {
      const emptyGet = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate?data=',
      });
      assert.equal(emptyGet.statusCode, 400);
      assert.equal(emptyGet.json().ok, false);

      const missingGet = await app.inject({
        method: 'GET',
        url: '/v1/qr/generate',
      });
      assert.equal(missingGet.statusCode, 400);

      const emptyPost = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: { data: '' },
      });
      assert.equal(emptyPost.statusCode, 400);

      const invalidWifi = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: { type: 'wifi', payload: { password: 'no-ssid-here' } },
      });
      assert.equal(invalidWifi.statusCode, 400);

      const oversized = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: { data: 'A'.repeat(3000) },
      });
      assert.equal(oversized.statusCode, 400);
      assert.equal(oversized.json().error, 'PAYLOAD_TOO_LARGE');
    });

    it('POST /v1/qr/generate/batch generates multiple formats and handles invalid items gracefully', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate/batch',
        payload: {
          items: [
            { id: 'qr-1', data: 'Batch Item 1', format: 'dataUrl' },
            { id: 'qr-2', data: 'Batch Item 2', format: 'svg' },
            { id: 'qr-3', type: 'url', payload: { url: 'https://example.org' }, format: 'webp' },
            { id: 'qr-bad', data: '' },
          ],
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.total, 4);
      assert.equal(body.succeeded, 3);
      assert.equal(body.failed, 1);

      const r1 = body.results.find((r) => r.id === 'qr-1');
      assert.equal(r1.ok, true);
      assert.match(r1.dataUrl, /^data:image\/png;base64,/);

      const r2 = body.results.find((r) => r.id === 'qr-2');
      assert.equal(r2.ok, true);
      assert.equal(r2.format, 'svg');
      assert.match(r2.svg, /<svg\b/i);

      const r3 = body.results.find((r) => r.id === 'qr-3');
      assert.equal(r3.ok, true);
      assert.match(r3.dataUrl, /^data:image\/webp;base64,/);

      const rBad = body.results.find((r) => r.id === 'qr-bad');
      assert.equal(rBad.ok, false);
    });
  });

  // ---------------------------------------------------------------------------
  // QR Decoding: Input Modes + Hard Real-World Image Suite + Cache + Errors
  // ---------------------------------------------------------------------------
  describe('QR Decoding: Input Modes & Hard Real-World Image Suite', () => {
    it('decodes via raw image/png binary, multipart/form-data, JSON base64, and JSON dataUri', async () => {
      const text = 'https://example.com/input-modes-test';
      const png = await makeQrPng(text, { width: 300, margin: 4 });

      // 1. Raw image/png binary
      const rawRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: png,
      });
      assert.equal(rawRes.statusCode, 200);
      const rawJson = rawRes.json();
      assert.equal(rawJson.ok, true);
      assert.equal(rawJson.codes[0].text, text);
      assert.equal(rawJson.stage, 1);
      assert.equal(rawJson.engine, 'fast-zxing');

      // 2. multipart/form-data
      const mp = buildMultipartPayload([
        { name: 'file', filename: 'qr.png', contentType: 'image/png', buffer: png },
        { name: 'parsePayload', value: 'true' },
      ]);
      const mpRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': mp.contentType },
        payload: mp.payload,
      });
      assert.equal(mpRes.statusCode, 200);
      assert.equal(mpRes.json().codes[0].text, text);

      // 3. JSON base64
      const b64Res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        payload: { base64: png.toString('base64') },
      });
      assert.equal(b64Res.statusCode, 200);
      assert.equal(b64Res.json().codes[0].text, text);

      // 4. JSON dataUri
      const uriRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        payload: { dataUri: `data:image/png;base64,${png.toString('base64')}` },
      });
      assert.equal(uriRes.statusCode, 200);
      assert.equal(uriRes.json().codes[0].text, text);
    });

    it('decodes standard clean QR on Stage 1 (fast-zxing) and returns Cache HIT on repeat', async () => {
      const text = `stage1-clean-cache-${Date.now()}`;
      const png = await makeQrPng(text, { width: 320, margin: 4 });

      const first = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: png,
      });
      assert.equal(first.statusCode, 200);
      const firstBody = first.json();
      assert.equal(firstBody.ok, true);
      assert.equal(firstBody.codes[0].text, text);
      assert.equal(firstBody.stage, 1);
      assert.equal(firstBody.engine, 'fast-zxing');
      assert.equal(firstBody.cached, false);
      assert.equal(first.headers['x-cache'], 'MISS');

      const second = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: png,
      });
      assert.equal(second.statusCode, 200);
      const secondBody = second.json();
      assert.equal(secondBody.codes[0].text, text);
      assert.equal(secondBody.cached, true);
      assert.equal(second.headers['x-cache'], 'HIT');
    });

    it('decodes 45-degree rotated QR code', async () => {
      const text = 'HARD-CASE:ROTATED-45-DEG';
      const basePng = await makeQrPng(text, { width: 320, margin: 4 });
      const rotatedPng = await sharp(basePng)
        .rotate(45, { background: '#ffffff' })
        .png()
        .toBuffer();

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: rotatedPng,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.codes[0].text, text);
    });

    it('decodes inverted (white-on-black) QR code', async () => {
      const text = 'HARD-CASE:INVERTED-WHITE-ON-BLACK';
      const invertedPng = await makeQrPng(text, {
        width: 320,
        margin: 4,
        dark: '#ffffff',
        light: '#000000',
      });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: invertedPng,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.codes[0].text, text);
      assert.ok(body.stage >= 2, `Expected fallback stage >= 2 for inverted QR, got ${body.stage}`);
    });

    it('decodes zero quiet-zone (margin: 0) QR code', async () => {
      const text = 'HARD-CASE:ZERO-QUIET-ZONE';
      const zeroMarginPng = await makeQrPng(text, { width: 300, margin: 0 });

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: zeroMarginPng,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.codes[0].text, text);
    });

    it('decodes slightly blurred (sharp.blur(1.5)) QR code', async () => {
      const text = 'HARD-CASE:BLURRED-1.5';
      const basePng = await makeQrPng(text, { width: 360, margin: 4 });
      const blurredPng = await sharp(basePng).blur(1.5).png().toBuffer();

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: blurredPng,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.codes[0].text, text);
    });

    it('decodes tiny QR placed inside an 1800x1800 canvas (SAHI / hard fallback)', async () => {
      const text = 'HARD-CASE:TINY-QR-IN-1800X1800-CANVAS-SAHI-TEST-PAYLOAD';
      // 72x72 dense QR in corner of 1800x1800 canvas forces Stage 4 SAHI tiling fallback
      const tinyQr = await makeQrPng(text, { width: 72, margin: 2, ecc: 'H' });
      const bigCanvas = await sharp({
        create: {
          width: 1800,
          height: 1800,
          channels: 3,
          background: { r: 245, g: 245, b: 245 },
        },
      })
        .composite([{ input: tinyQr, left: 1620, top: 1620 }])
        .png()
        .toBuffer();

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: bigCanvas,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.codes[0].text, text);
      assert.equal(body.stage, 4);
      assert.ok(
        ['sahi-zxing', 'wechat-cnn'].includes(body.engine),
        `Expected Stage 4 engine (sahi-zxing or wechat-cnn), got ${body.engine}`
      );
      assert.equal(body.imageMeta.width, 1800);
      assert.equal(body.imageMeta.height, 1800);
    });

    it('decodes multiple QR codes in a single image when multi=true', async () => {
      const textA = 'MULTI-QR-ALPHA-001';
      const textB = 'MULTI-QR-BETA-002';
      const qrA = await makeQrPng(textA, { width: 260, margin: 4 });
      const qrB = await makeQrPng(textB, { width: 260, margin: 4 });

      const combined = await sharp({
        create: {
          width: 640,
          height: 340,
          channels: 3,
          background: { r: 255, g: 255, b: 255 },
        },
      })
        .composite([
          { input: qrA, left: 30, top: 40 },
          { input: qrB, left: 350, top: 40 },
        ])
        .png()
        .toBuffer();

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode?multi=true',
        headers: { 'content-type': 'image/png' },
        payload: combined,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.count, 2);
      const decodedTexts = body.codes.map((c) => c.text).sort();
      assert.deepEqual(decodedTexts, [textA, textB]);
    });

    it('returns semantic errors: blank white PNG -> 422 NO_QR_FOUND, fake .png text -> 415', async () => {
      const blankPng = await sharp({
        create: {
          width: 240,
          height: 240,
          channels: 3,
          background: { r: 255, g: 255, b: 255 },
        },
      })
        .png()
        .toBuffer();

      const blankRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': 'image/png' },
        payload: blankPng,
      });
      assert.equal(blankRes.statusCode, 422);
      const blankBody = blankRes.json();
      assert.equal(blankBody.ok, false);
      assert.equal(blankBody.error, 'NO_QR_FOUND');

      // Fake .png containing plain text via multipart
      const fakeMp = buildMultipartPayload([
        {
          name: 'file',
          filename: 'fake.png',
          contentType: 'image/png',
          buffer: Buffer.from('This is plain text pretending to be a PNG file', 'utf8'),
        },
      ]);
      const fakeRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode',
        headers: { 'content-type': fakeMp.contentType },
        payload: fakeMp.payload,
      });
      assert.equal(fakeRes.statusCode, 415);
      assert.equal(fakeRes.json().ok, false);
    });
  });

  // ---------------------------------------------------------------------------
  // Batch Decode
  // ---------------------------------------------------------------------------
  describe('Batch Decode Endpoint', () => {
    it('POST /v1/qr/decode/batch via multipart returns partial success (valid QR + blank + non-image)', async () => {
      const validQr = await makeQrPng('BATCH-VALID-QR-001', { width: 280, margin: 4 });
      const blankPng = await sharp({
        create: {
          width: 200,
          height: 200,
          channels: 3,
          background: { r: 255, g: 255, b: 255 },
        },
      })
        .png()
        .toBuffer();
      const fakePng = Buffer.from('definitely not an image', 'utf8');

      const mp = buildMultipartPayload([
        { name: 'files', filename: 'valid.png', contentType: 'image/png', buffer: validQr },
        { name: 'files', filename: 'blank.png', contentType: 'image/png', buffer: blankPng },
        { name: 'files', filename: 'not-an-image.png', contentType: 'image/png', buffer: fakePng },
      ]);

      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode/batch',
        headers: { 'content-type': mp.contentType },
        payload: mp.payload,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.total, 3);
      assert.equal(body.succeeded, 1);
      assert.equal(body.failed, 2);

      const validItem = body.results.find((r) => r.filename === 'valid.png');
      assert.equal(validItem.ok, true);
      assert.equal(validItem.codes[0].text, 'BATCH-VALID-QR-001');

      const blankItem = body.results.find((r) => r.filename === 'blank.png');
      assert.equal(blankItem.ok, false);
      assert.equal(blankItem.error, 'NO_QR_FOUND');
      assert.equal(blankItem.statusCode, 422);

      const fakeItem = body.results.find((r) => r.filename === 'not-an-image.png');
      assert.equal(fakeItem.ok, false);
      assert.equal(fakeItem.statusCode, 415);
    });

    it('rejects batch decode exceeding maxBatchDecode with HTTP 400', async () => {
      const tinyPng = await makeQrPng('OVER-LIMIT', { width: 120, margin: 2 });
      const maxBatch = app.qrConfig.limits.maxBatchDecode;
      const parts = [];
      for (let i = 0; i < maxBatch + 1; i++) {
        parts.push({
          name: 'files',
          filename: `img-${i}.png`,
          contentType: 'image/png',
          buffer: tinyPng,
        });
      }

      const mp = buildMultipartPayload(parts);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/qr/decode/batch',
        headers: { 'content-type': mp.contentType },
        payload: mp.payload,
      });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error, 'BATCH_LIMIT_EXCEEDED');
    });
  });

  // ---------------------------------------------------------------------------
  // Security & Auth Audit
  // ---------------------------------------------------------------------------
  describe('Security & Auth Audit', () => {
    it('blocks all SSRF attack URLs with HTTP 403 (SSRF_BLOCKED)', async () => {
      const ssrfUrls = [
        'http://127.0.0.1/qr.png',
        'http://169.254.169.254/latest/meta-data',
        'http://[::ffff:127.0.0.1]/qr.png',
        'file:///etc/passwd',
        'http://user:pass@example.com/a.png',
        'http://example.com:8080/a.png',
      ];

      for (const targetUrl of ssrfUrls) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/qr/decode',
          payload: { url: targetUrl },
        });
        assert.equal(
          res.statusCode,
          403,
          `Expected 403 SSRF_BLOCKED for "${targetUrl}", got ${res.statusCode}: ${res.body}`
        );
        const body = res.json();
        assert.equal(body.ok, false);
        assert.equal(body.error, 'SSRF_BLOCKED');
      }

      // Also verify logoUrl SSRF protection on POST /v1/qr/generate
      const logoSsrfRes = await app.inject({
        method: 'POST',
        url: '/v1/qr/generate',
        payload: {
          data: 'logo-ssrf-check',
          logoUrl: 'http://169.254.169.254/latest/meta-data',
        },
      });
      assert.equal(logoSsrfRes.statusCode, 403);
      assert.equal(logoSsrfRes.json().error, 'SSRF_BLOCKED');
    });

    it('enforces API Key auth (X-API-Key & Bearer) while leaving /healthz open', async () => {
      const authApp = await buildApp(
        {
          apiKeys: ['secret-test-key-123'],
          rateLimitMax: 2000,
        },
        { logger: false, closePoolOnShutdown: false }
      );
      await authApp.ready();

      try {
        // /healthz stays 200 without auth
        const healthRes = await authApp.inject({ method: 'GET', url: '/healthz' });
        assert.equal(healthRes.statusCode, 200);

        // Missing API key -> 401
        const missingRes = await authApp.inject({
          method: 'GET',
          url: '/v1/qr/generate?data=auth-check',
        });
        assert.equal(missingRes.statusCode, 401);
        assert.equal(missingRes.json().error, 'UNAUTHORIZED');

        // Wrong API key -> 401
        const wrongRes = await authApp.inject({
          method: 'GET',
          url: '/v1/qr/generate?data=auth-check',
          headers: { 'x-api-key': 'wrong-key-999' },
        });
        assert.equal(wrongRes.statusCode, 401);
        assert.equal(wrongRes.json().error, 'UNAUTHORIZED');

        // Valid X-API-Key -> 200
        const validHeaderRes = await authApp.inject({
          method: 'GET',
          url: '/v1/qr/generate?data=auth-check',
          headers: { 'x-api-key': 'secret-test-key-123' },
        });
        assert.equal(validHeaderRes.statusCode, 200);

        // Valid Authorization: Bearer ... -> 200
        const validBearerRes = await authApp.inject({
          method: 'GET',
          url: '/v1/stats',
          headers: { authorization: 'Bearer secret-test-key-123' },
        });
        assert.equal(validBearerRes.statusCode, 200);
        assert.equal(validBearerRes.json().config.authEnabled, true);
      } finally {
        await authApp.close();
      }
    });
  });
});
