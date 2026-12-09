/* global ZXingWASM, BarcodeDetector, importScripts, createImageBitmap */
'use strict';

let zxingReady = false;
let zxingInitPromise = null;
let zxingLoadError = null;
let barcodeDetectorInstance = null;
let barcodeDetectorChecked = false;

function uint8ToBase64(bytes) {
  if (!bytes || !bytes.length) return '';
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  try {
    return btoa(binary);
  } catch {
    return '';
  }
}

function initZXing() {
  if (zxingReady) return Promise.resolve(true);
  if (zxingInitPromise) return zxingInitPromise;

  zxingInitPromise = (async () => {
    try {
      if (typeof ZXingWASM === 'undefined') {
        importScripts('/vendor/zxing/iife/reader/index.js');
      }
      if (typeof ZXingWASM === 'undefined' || typeof ZXingWASM.prepareZXingModule !== 'function') {
        throw new Error('ZXingWASM reader script did not expose prepareZXingModule');
      }
      await ZXingWASM.prepareZXingModule({
        overrides: {
          locateFile: (path) => '/vendor/zxing/reader/' + path,
        },
        fireImmediately: true,
      });
      zxingReady = true;
      zxingLoadError = null;
      return true;
    } catch (err) {
      zxingLoadError = err instanceof Error ? err.message : String(err);
      zxingInitPromise = null;
      return false;
    }
  })();

  return zxingInitPromise;
}

async function getNativeBarcodeDetector() {
  if (barcodeDetectorChecked) return barcodeDetectorInstance;
  barcodeDetectorChecked = true;

  try {
    if (typeof self.BarcodeDetector !== 'function' || typeof self.createImageBitmap !== 'function') {
      return null;
    }
    if (typeof self.BarcodeDetector.getSupportedFormats === 'function') {
      const formats = await self.BarcodeDetector.getSupportedFormats();
      if (!Array.isArray(formats) || !formats.includes('qr_code')) {
        return null;
      }
    }
    barcodeDetectorInstance = new self.BarcodeDetector({ formats: ['qr_code'] });
    return barcodeDetectorInstance;
  } catch {
    barcodeDetectorInstance = null;
    return null;
  }
}

function normalizeNativePosition(cornerPoints) {
  if (!Array.isArray(cornerPoints) || cornerPoints.length < 4) return null;
  return {
    topLeft: { x: Math.round(cornerPoints[0].x), y: Math.round(cornerPoints[0].y) },
    topRight: { x: Math.round(cornerPoints[1].x), y: Math.round(cornerPoints[1].y) },
    bottomRight: { x: Math.round(cornerPoints[2].x), y: Math.round(cornerPoints[2].y) },
    bottomLeft: { x: Math.round(cornerPoints[3].x), y: Math.round(cornerPoints[3].y) },
  };
}

function normalizeZxingPosition(pos) {
  if (!pos || !pos.topLeft) return null;
  return {
    topLeft: { x: Math.round(pos.topLeft.x), y: Math.round(pos.topLeft.y) },
    topRight: { x: Math.round(pos.topRight.x), y: Math.round(pos.topRight.y) },
    bottomRight: { x: Math.round(pos.bottomRight.x), y: Math.round(pos.bottomRight.y) },
    bottomLeft: { x: Math.round(pos.bottomLeft.x), y: Math.round(pos.bottomLeft.y) },
  };
}

async function decodeWithNative(imageData, multi) {
  const detector = await getNativeBarcodeDetector();
  if (!detector) return null;

  let bitmap = null;
  try {
    bitmap = await self.createImageBitmap(imageData);
    const detected = await detector.detect(bitmap);
    if (!Array.isArray(detected) || detected.length === 0) {
      return [];
    }
    const list = multi ? detected : detected.slice(0, 1);
    return list
      .filter((item) => item && typeof item.rawValue === 'string' && item.rawValue.length > 0)
      .map((item) => ({
        text: item.rawValue,
        rawBase64: '',
        format: 'QRCode',
        eccLevel: null,
        position: normalizeNativePosition(item.cornerPoints),
      }));
  } catch {
    return null;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
  }
}

async function decodeWithZXing(imageData, multi, tryHarder) {
  const ok = await initZXing();
  if (!ok) {
    throw new Error(zxingLoadError || 'Không thể tải ZXing WASM cục bộ');
  }

  const results = await ZXingWASM.readBarcodes(imageData, {
    formats: ['QRCode'],
    tryHarder: Boolean(tryHarder),
    tryRotate: true,
    tryInvert: true,
    tryDownscale: true,
    maxNumberOfSymbols: multi ? 16 : 1,
    textMode: 'Plain',
  });

  if (!Array.isArray(results) || results.length === 0) {
    return [];
  }

  return results
    .filter((r) => r && r.isValid !== false && typeof r.text === 'string' && r.text.length > 0)
    .map((r) => ({
      text: r.text,
      rawBase64: r.bytes ? uint8ToBase64(r.bytes) : '',
      format: r.format || 'QRCode',
      eccLevel: r.ecLevel || null,
      position: normalizeZxingPosition(r.position),
    }));
}

self.onmessage = async (event) => {
  const payload = event.data || {};
  const { id, type } = payload;

  if (type === 'warmup') {
    const start = performance.now();
    const [detector, zxingOk] = await Promise.all([getNativeBarcodeDetector(), initZXing()]);
    const engines = [];
    if (detector) engines.push('BarcodeDetector');
    if (zxingOk) engines.push('ZXing-WASM');
    self.postMessage({
      id,
      type: 'warmup',
      ok: engines.length > 0,
      engines,
      error: engines.length > 0 ? null : zxingLoadError || 'Không có bộ giải mã cục bộ khả dụng',
      durationMs: Math.round(performance.now() - start),
    });
    return;
  }

  const startedAt = performance.now();
  const { width, height, buffer, multi = false, tryHarder = true } = payload;

  try {
    if (!buffer || !width || !height) {
      throw new Error('Dữ liệu khung hình không hợp lệ');
    }

    const pixels = new Uint8ClampedArray(buffer);
    if (pixels.byteLength < width * height * 4) {
      throw new Error('Kích thước bộ đệm RGBA không khớp chiều rộng/chiều cao');
    }

    const imageData = new ImageData(pixels, width, height);

    // 1. Try native BarcodeDetector first if available (hardware accelerated)
    const nativeCodes = await decodeWithNative(imageData, multi);
    if (nativeCodes && nativeCodes.length > 0) {
      self.postMessage({
        id,
        ok: true,
        codes: nativeCodes,
        engine: 'browser-barcode-detector',
        durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      });
      return;
    }

    // 2. Fallback to offline local ZXing-WASM
    const zxingCodes = await decodeWithZXing(imageData, multi, tryHarder);
    self.postMessage({
      id,
      ok: true,
      codes: zxingCodes,
      engine: 'browser-zxing-wasm',
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      codes: [],
      engine: 'browser-error',
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    });
  }
};
