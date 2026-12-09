import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { scanGrayBuffer } from '@undecaf/zbar-wasm';
import { config } from '../config.js';
import { parseQrPayload } from '../services/payload-parser.js';

const require = createRequire(import.meta.url);

const QR_FORMATS = ['QRCode', 'MicroQRCode', 'RMQRCode'];

const SHARP_INPUT_OPTIONS = Object.freeze({
  limitInputPixels: config.limits.maxInputPixels,
  pages: 1,
  failOn: 'error',
  sequentialRead: true,
});

let zxingWarmupPromise = null;
let wechatModulePromise = null;

/**
 * Load zxing-wasm/reader WASM binary offline from local node_modules once per thread.
 */
export function warmupDecoder() {
  if (!zxingWarmupPromise) {
    zxingWarmupPromise = (async () => {
      let wasmPath;
      try {
        wasmPath = require.resolve('zxing-wasm/reader/zxing_reader.wasm');
      } catch {
        wasmPath = new URL('../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', import.meta.url);
      }
      const wasmBuf = readFileSync(wasmPath);
      const wasmBinary = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength);
      await prepareZXingModule({ overrides: { wasmBinary } });
    })().catch((err) => {
      zxingWarmupPromise = null;
      throw err;
    });
  }
  return zxingWarmupPromise;
}

/**
 * Lazy-load WeChat CNN+SR scanner only when Stage 4 hard fallback is reached.
 */
async function getWeChatScanner() {
  if (!wechatModulePromise) {
    wechatModulePromise = (async () => {
      const mod = await import('qr-scanner-wechat');
      if (typeof mod.ready === 'function') {
        await mod.ready();
      }
      return mod;
    })().catch((err) => {
      wechatModulePromise = null;
      throw err;
    });
  }
  return wechatModulePromise;
}

function toImageData(rawBuffer, width, height, channels = 4) {
  const pixelCount = width * height;
  if (channels === 4 && rawBuffer.byteLength === pixelCount * 4) {
    return {
      data: new Uint8ClampedArray(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength),
      width,
      height,
    };
  }

  // Convert 1-channel grayscale or 3-channel RGB to standard 4-channel RGBA ImageData
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  if (channels === 1) {
    for (let i = 0, j = 0; i < pixelCount; i += 1, j += 4) {
      const v = rawBuffer[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = 255;
    }
  } else if (channels === 3) {
    for (let i = 0, j = 0; i < pixelCount; i += 1, j += 4) {
      const src = i * 3;
      rgba[j] = rawBuffer[src];
      rgba[j + 1] = rawBuffer[src + 1];
      rgba[j + 2] = rawBuffer[src + 2];
      rgba[j + 3] = 255;
    }
  } else {
    for (let i = 0, j = 0; i < pixelCount; i += 1, j += 4) {
      const src = i * channels;
      rgba[j] = rawBuffer[src];
      rgba[j + 1] = rawBuffer[src + 1] ?? rawBuffer[src];
      rgba[j + 2] = rawBuffer[src + 2] ?? rawBuffer[src];
      rgba[j + 3] = 255;
    }
  }
  return { data: rgba, width, height };
}

function normalizePosition(pos, offsetX = 0, offsetY = 0) {
  if (!pos) return null;
  if (pos.topLeft || pos.topRight || pos.bottomRight || pos.bottomLeft) {
    const mapPt = (pt) =>
      pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)
        ? { x: Math.round(pt.x + offsetX), y: Math.round(pt.y + offsetY) }
        : null;
    return {
      topLeft: mapPt(pos.topLeft),
      topRight: mapPt(pos.topRight),
      bottomRight: mapPt(pos.bottomRight),
      bottomLeft: mapPt(pos.bottomLeft),
    };
  }
  return null;
}

function normalizeZxingResults(results, { parsePayload, multi, offsetX = 0, offsetY = 0 }) {
  const seen = new Set();
  const codes = [];

  for (const r of results || []) {
    if (!r || r.isValid === false) continue;
    const text = typeof r.text === 'string' ? r.text : '';
    const hasBytes = r.bytes && r.bytes.byteLength > 0;
    if (!text && !hasBytes) continue;

    if (multi && seen.has(text)) continue;
    seen.add(text);

    const rawBase64 = hasBytes
      ? Buffer.from(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength).toString('base64')
      : Buffer.from(text, 'utf8').toString('base64');

    codes.push({
      text,
      rawBase64,
      format: r.format || 'QRCode',
      eccLevel: r.ecLevel || null,
      position: normalizePosition(r.position, offsetX, offsetY),
      parsed: parsePayload ? parseQrPayload(text) : null,
    });

    if (!multi && codes.length >= 1) break;
  }

  return codes;
}

function normalizeZbarResults(symbols, { parsePayload, multi }) {
  const seen = new Set();
  const codes = [];

  for (const sym of symbols || []) {
    if (!sym || sym.typeName !== 'ZBAR_QRCODE') continue;
    let text = '';
    try {
      text = sym.decode('utf-8');
    } catch {
      text = sym.data ? Buffer.from(sym.data).toString('utf8') : '';
    }
    if (!text && (!sym.data || sym.data.byteLength === 0)) continue;

    if (multi && seen.has(text)) continue;
    seen.add(text);

    const rawBase64 =
      sym.data && sym.data.byteLength > 0
        ? Buffer.from(sym.data.buffer, sym.data.byteOffset, sym.data.byteLength).toString('base64')
        : Buffer.from(text, 'utf8').toString('base64');

    let position = null;
    if (Array.isArray(sym.points) && sym.points.length >= 4) {
      position = {
        topLeft: { x: Math.round(sym.points[0].x), y: Math.round(sym.points[0].y) },
        bottomLeft: { x: Math.round(sym.points[1].x), y: Math.round(sym.points[1].y) },
        bottomRight: { x: Math.round(sym.points[2].x), y: Math.round(sym.points[2].y) },
        topRight: { x: Math.round(sym.points[3].x), y: Math.round(sym.points[3].y) },
      };
    }

    codes.push({
      text,
      rawBase64,
      format: 'QRCode',
      eccLevel: null,
      position,
      parsed: parsePayload ? parseQrPayload(text) : null,
    });

    if (!multi && codes.length >= 1) break;
  }

  return codes;
}

function normalizeWeChatResult(res, { parsePayload }) {
  if (!res || !res.text) return [];
  const text = String(res.text);
  let position = null;
  if (res.rect && Number.isFinite(res.rect.x) && Number.isFinite(res.rect.y)) {
    const x1 = Math.round(res.rect.x);
    const y1 = Math.round(res.rect.y);
    const x2 = Math.round(res.rect.x + (res.rect.width || 0));
    const y2 = Math.round(res.rect.y + (res.rect.height || 0));
    position = {
      topLeft: { x: x1, y: y1 },
      topRight: { x: x2, y: y1 },
      bottomRight: { x: x2, y: y2 },
      bottomLeft: { x: x1, y: y2 },
    };
  }

  return [
    {
      text,
      rawBase64: Buffer.from(text, 'utf8').toString('base64'),
      format: 'QRCode',
      eccLevel: null,
      position,
      parsed: parsePayload ? parseQrPayload(text) : null,
    },
  ];
}

function createInvalidImageError(err) {
  const wrapped = new Error(`Invalid or unsupported image: ${err?.message || String(err)}`);
  wrapped.code = 'INVALID_IMAGE';
  return wrapped;
}

/**
 * 4-Stage Cascade QR Code Decoder:
 *   Stage 1: fast-zxing (<=1000px RGBA, fast flags)
 *   Stage 2: enhanced-zxing (quiet-zone pad, grayscale, normalize, sharpen, rotate/invert/denoise, small upscale)
 *   Stage 3: zbar-gray (@undecaf/zbar-wasm grayscale + quiet-zone + normalized/sharpened variant)
 *   Stage 4: hard-fallback (WeChat CNN+SR lazy-loaded + SAHI 2x2 20%-overlap tiling for >=1200px images)
 *
 * @param {Uint8Array|Buffer} inputUint8Array
 * @param {object} [options]
 * @returns {Promise<{ codes: Array, engine: string, stage: number, imageMeta: { width: number, height: number } }>}
 */
export async function decodeCascade(inputUint8Array, options = {}) {
  const {
    multi = false,
    enableHardFallback = true,
    enableWeChat = config.worker.enableWeChatFallback,
    parsePayload = true,
  } = options;

  await warmupDecoder();

  let meta;
  try {
    meta = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS).metadata();
  } catch (err) {
    throw createInvalidImageError(err);
  }

  if (!meta || !meta.width || !meta.height) {
    throw createInvalidImageError(new Error('Could not determine image dimensions'));
  }

  // Account for EXIF orientation 5..8 swapping width and height after .rotate()
  const swapsAxes = meta.orientation >= 5 && meta.orientation <= 8;
  const origWidth = swapsAxes ? meta.height : meta.width;
  const origHeight = swapsAxes ? meta.width : meta.height;
  const imageMeta = { width: origWidth, height: origHeight };
  const maxSymbols = multi ? 16 : 1;

  // ---------------------------------------------------------------------------
  // Stage 1: fast-zxing (<=1000px, fast path)
  // ---------------------------------------------------------------------------
  {
    let stage1Buf;
    try {
      stage1Buf = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    } catch (err) {
      throw createInvalidImageError(err);
    }

    const res = await readBarcodes(
      toImageData(stage1Buf.data, stage1Buf.info.width, stage1Buf.info.height, stage1Buf.info.channels),
      {
      formats: QR_FORMATS,
      tryHarder: false,
      tryRotate: false,
      tryInvert: false,
      textMode: 'Plain',
      maxNumberOfSymbols: maxSymbols,
    });

    const codes = normalizeZxingResults(res, { parsePayload, multi });
    if (codes.length > 0) {
      return { codes, engine: 'fast-zxing', stage: 1, imageMeta };
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 2: enhanced-zxing (30px quiet zone + grayscale + normalize + sharpen + full flags)
  // ---------------------------------------------------------------------------
  const enhancedZxingOpts = {
    formats: QR_FORMATS,
    tryHarder: true,
    tryRotate: true,
    tryInvert: true,
    tryDownscale: true,
    tryDenoise: true,
    binarizer: 'LocalAverage',
    textMode: 'Plain',
    maxNumberOfSymbols: maxSymbols,
  };

  {
    // Pass 2a: <=1280px, grayscale + normalize + sharpen + 30px white quiet zone
    const pass2a = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .normalize()
      .sharpen()
      .extend({
        top: 30,
        bottom: 30,
        left: 30,
        right: 30,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const res2a = await readBarcodes(
      toImageData(pass2a.data, pass2a.info.width, pass2a.info.height, pass2a.info.channels),
      enhancedZxingOpts
    );
    const codes2a = normalizeZxingResults(res2a, { parsePayload, multi });
    if (codes2a.length > 0) {
      return { codes: codes2a, engine: 'enhanced-zxing', stage: 2, imageMeta };
    }

    // Pass 2b: Inverted-edge quiet-zone (black border) helps cropped inverted QRs with no quiet zone
    const pass2b = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
      .rotate()
      .flatten({ background: '#000000' })
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .normalize()
      .extend({
        top: 30,
        bottom: 30,
        left: 30,
        right: 30,
        background: { r: 0, g: 0, b: 0, alpha: 1 },
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const res2b = await readBarcodes(
      toImageData(pass2b.data, pass2b.info.width, pass2b.info.height, pass2b.info.channels),
      enhancedZxingOpts
    );
    const codes2b = normalizeZxingResults(res2b, { parsePayload, multi });
    if (codes2b.length > 0) {
      return { codes: codes2b, engine: 'enhanced-zxing', stage: 2, imageMeta };
    }

    // Pass 2c: Small image (<300px) 2x upscale (nearest first, then lanczos3)
    if (origWidth < 300 || origHeight < 300) {
      const targetW = Math.min(1280, origWidth * 2);
      const targetH = Math.min(1280, origHeight * 2);

      for (const kernel of ['nearest', 'lanczos3']) {
        const upscaled = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
          .rotate()
          .flatten({ background: '#ffffff' })
          .resize({ width: targetW, height: targetH, fit: 'inside', kernel })
          .grayscale()
          .normalize()
          .sharpen()
          .extend({
            top: 30,
            bottom: 30,
            left: 30,
            right: 30,
            background: { r: 255, g: 255, b: 255, alpha: 1 },
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const resUp = await readBarcodes(
          toImageData(upscaled.data, upscaled.info.width, upscaled.info.height, upscaled.info.channels),
          enhancedZxingOpts
        );
        const codesUp = normalizeZxingResults(resUp, { parsePayload, multi });
        if (codesUp.length > 0) {
          return { codes: codesUp, engine: 'enhanced-zxing', stage: 2, imageMeta };
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 3: zbar-gray (@undecaf/zbar-wasm on 1-channel grayscale buffer)
  // ---------------------------------------------------------------------------
  {
    // Pass 3a: plain grayscale + 30px white quiet zone
    const grayA = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .extend({ top: 30, bottom: 30, left: 30, right: 30, background: '#ffffff' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const abA = grayA.data.buffer.slice(grayA.data.byteOffset, grayA.data.byteOffset + grayA.data.byteLength);
    const symsA = await scanGrayBuffer(abA, grayA.info.width, grayA.info.height);
    const codesA = normalizeZbarResults(symsA, { parsePayload, multi });
    if (codesA.length > 0) {
      return { codes: codesA, engine: 'zbar-gray', stage: 3, imageMeta };
    }

    // Pass 3b: normalized + sharpened grayscale + 30px white quiet zone
    const grayB = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .normalize()
      .sharpen()
      .extend({ top: 30, bottom: 30, left: 30, right: 30, background: '#ffffff' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const abB = grayB.data.buffer.slice(grayB.data.byteOffset, grayB.data.byteOffset + grayB.data.byteLength);
    const symsB = await scanGrayBuffer(abB, grayB.info.width, grayB.info.height);
    const codesB = normalizeZbarResults(symsB, { parsePayload, multi });
    if (codesB.length > 0) {
      return { codes: codesB, engine: 'zbar-gray', stage: 3, imageMeta };
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 4: hard-fallback (WeChat CNN+SR + SAHI 2x2 overlapping tiles)
  // ---------------------------------------------------------------------------
  if (enableHardFallback !== false) {
    // 4a: Lazy-loaded WeChat CNN + Super-Resolution
    if (enableWeChat !== false) {
      try {
        const wechat = await getWeChatScanner();
        const wcImg = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
          .rotate()
          .flatten({ background: '#ffffff' })
          .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
          .extend({
            top: 30,
            bottom: 30,
            left: 30,
            right: 30,
            background: { r: 255, g: 255, b: 255, alpha: 1 },
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const wcRes = await wechat.scan(
          toImageData(wcImg.data, wcImg.info.width, wcImg.info.height, wcImg.info.channels)
        );
        const codesWc = normalizeWeChatResult(wcRes, { parsePayload });
        if (codesWc.length > 0) {
          return { codes: codesWc, engine: 'wechat-cnn', stage: 4, imageMeta };
        }
      } catch {
        // WeChat fallback failure is non-fatal; continue to SAHI tiling
      }
    }

    // 4b: SAHI 2x2 overlapping tiles (20% overlap) for large images (>=1200px)
    if (origWidth >= 1200 || origHeight >= 1200) {
      const baseImg = await sharp(inputUint8Array, SHARP_INPUT_OPTIONS)
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const bw = baseImg.info.width;
      const bh = baseImg.info.height;
      const tileW = Math.min(bw, Math.ceil(bw * 0.6));
      const tileH = Math.min(bh, Math.ceil(bh * 0.6));

      const tiles = [
        { left: 0, top: 0, width: tileW, height: tileH },
        { left: Math.max(0, bw - tileW), top: 0, width: tileW, height: tileH },
        { left: 0, top: Math.max(0, bh - tileH), width: tileW, height: tileH },
        { left: Math.max(0, bw - tileW), top: Math.max(0, bh - tileH), width: tileW, height: tileH },
      ];

      const collected = [];
      const seenTexts = new Set();

      for (const tile of tiles) {
        const tileBuf = await sharp(baseImg.data, {
          raw: { width: bw, height: bh, channels: baseImg.info.channels },
          limitInputPixels: config.limits.maxInputPixels,
          pages: 1,
          failOn: 'error',
          sequentialRead: true,
        })
          .extract(tile)
          .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
          .extend({
            top: 24,
            bottom: 24,
            left: 24,
            right: 24,
            background: { r: 255, g: 255, b: 255, alpha: 1 },
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const tileRes = await readBarcodes(
          toImageData(tileBuf.data, tileBuf.info.width, tileBuf.info.height, tileBuf.info.channels),
          {
            formats: QR_FORMATS,
            tryHarder: true,
            tryRotate: true,
            tryInvert: true,
            tryDownscale: true,
            binarizer: 'LocalAverage',
            textMode: 'Plain',
            maxNumberOfSymbols: maxSymbols,
          }
        );

        const tileCodes = normalizeZxingResults(tileRes, {
          parsePayload,
          multi,
          offsetX: Math.max(0, tile.left - 24),
          offsetY: Math.max(0, tile.top - 24),
        });

        for (const c of tileCodes) {
          if (seenTexts.has(c.text)) continue;
          seenTexts.add(c.text);
          collected.push(c);
          if (!multi) break;
        }

        if (!multi && collected.length > 0) break;
      }

      if (collected.length > 0) {
        return { codes: collected, engine: 'sahi-zxing', stage: 4, imageMeta };
      }
    }
  }

  return {
    codes: [],
    engine: 'none',
    stage: enableHardFallback !== false ? 4 : 3,
    imageMeta,
  };
}
