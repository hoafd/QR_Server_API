import QRCode from 'qrcode';
import sharp from 'sharp';
import { config } from '../config.js';
import { buildQrPayload } from '../services/payload-parser.js';

const VALID_ECC = new Set(['L', 'M', 'Q', 'H']);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const SHARP_INPUT_OPTIONS = Object.freeze({
  limitInputPixels: config.limits.maxInputPixels,
  pages: 1,
  failOn: 'error',
  sequentialRead: true,
});

function clampInt(val, min, max, fallback) {
  const num = Number.parseInt(val, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeFormat(raw) {
  const f = String(raw || 'png').trim().toLowerCase();
  if (f === 'svg') return 'svg';
  if (f === 'webp') return 'webp';
  if (f === 'dataurl' || f === 'data_url' || f === 'data-url') return 'dataUrl';
  if (f === 'png') return 'png';
  throw new Error(`Unsupported QR format: "${raw}". Expected png, svg, webp, or dataUrl.`);
}

function normalizeColor(raw, fallback) {
  if (!raw) return fallback;
  const trimmed = String(raw).trim();
  if (HEX_COLOR_RE.test(trimmed)) return trimmed;
  return fallback;
}

/**
 * Generate a QR code buffer in png, svg, webp, or dataUrl format, with optional center logo overlay.
 *
 * @param {object} options
 * @param {string} [options.data]
 * @param {string} [options.type]
 * @param {object} [options.payload]
 * @param {'png'|'svg'|'webp'|'dataUrl'} [options.format='png']
 * @param {number} [options.size=320]
 * @param {number} [options.margin=4]
 * @param {'L'|'M'|'Q'|'H'} [options.ecc='M']
 * @param {string} [options.fgColor='#000000']
 * @param {string} [options.bgColor='#ffffff']
 * @param {Uint8Array|Buffer|ArrayBuffer} [options.logoUint8]
 * @returns {Promise<{ bytes: Uint8Array, contentType: string, isText?: boolean }>}
 */
export async function generateQrBuffer(options = {}) {
  const text =
    options.type || options.payload
      ? buildQrPayload(options.type, options.payload, options.data)
      : String(options.data ?? '');

  if (!text) {
    throw new Error('QR data must not be empty');
  }

  const format = normalizeFormat(options.format);
  const size = clampInt(options.size, 64, 2048, 320);
  const margin = clampInt(options.margin, 0, 16, 4);
  const fgColor = normalizeColor(options.fgColor, '#000000');
  const bgColor = normalizeColor(options.bgColor, '#ffffff');

  let logoBytes = null;
  if (options.logoUint8) {
    if (options.logoUint8 instanceof ArrayBuffer) {
      logoBytes = new Uint8Array(options.logoUint8);
    } else if (ArrayBuffer.isView(options.logoUint8)) {
      logoBytes = new Uint8Array(
        options.logoUint8.buffer,
        options.logoUint8.byteOffset,
        options.logoUint8.byteLength
      );
    }
    if (logoBytes && logoBytes.byteLength === 0) {
      logoBytes = null;
    }
  }

  const rawEcc = String(options.ecc || 'M').trim().toUpperCase();
  const baseEcc = VALID_ECC.has(rawEcc) ? rawEcc : 'M';
  // Always auto-upgrade to 'H' (30% recovery) when overlaying a center logo
  const effectiveEcc = logoBytes ? 'H' : baseEcc;

  const qrOpts = {
    width: size,
    margin,
    errorCorrectionLevel: effectiveEcc,
    color: {
      dark: fgColor,
      light: bgColor,
    },
  };

  if (format === 'svg') {
    const svgString = await QRCode.toString(text, { ...qrOpts, type: 'svg' });
    const buf = Buffer.from(svgString, 'utf8');
    return {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      contentType: 'image/svg+xml; charset=utf-8',
      isText: true,
    };
  }

  // Generate base PNG
  let rasterBuf = await QRCode.toBuffer(text, { ...qrOpts, type: 'png' });

  // Composite center logo with a clean white rounded-square quiet pad (~20% QR size)
  if (logoBytes) {
    const qrMeta = await sharp(rasterBuf, SHARP_INPUT_OPTIONS).metadata();
    const qrW = qrMeta.width || size;
    const qrH = qrMeta.height || size;
    const qrMin = Math.min(qrW, qrH);

    const badgeSize = Math.max(20, Math.round(qrMin * 0.2));
    const pad = Math.max(3, Math.round(badgeSize * 0.1));
    const logoBox = Math.max(12, badgeSize - pad * 2);
    const radius = Math.max(4, Math.round(badgeSize * 0.16));

    const padSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${badgeSize}" height="${badgeSize}">` +
        `<rect x="0" y="0" width="${badgeSize}" height="${badgeSize}" rx="${radius}" ry="${radius}" fill="#ffffff"/>` +
        `</svg>`,
      'utf8'
    );

    const resizedLogo = await sharp(logoBytes, SHARP_INPUT_OPTIONS)
      .rotate()
      .resize({
        width: logoBox,
        height: logoBox,
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      })
      .png()
      .toBuffer();

    let pipeline = sharp(rasterBuf, SHARP_INPUT_OPTIONS).composite([
      { input: padSvg, gravity: 'center' },
      { input: resizedLogo, gravity: 'center' },
    ]);

    if (format === 'webp') {
      rasterBuf = await pipeline.webp({ lossless: true, quality: 95 }).toBuffer();
    } else {
      rasterBuf = await pipeline.png({ compressionLevel: 6 }).toBuffer();
    }
  } else if (format === 'webp') {
    rasterBuf = await sharp(rasterBuf, SHARP_INPUT_OPTIONS)
      .webp({ lossless: true, quality: 95 })
      .toBuffer();
  }

  if (format === 'dataUrl') {
    const dataUrl = `data:image/png;base64,${rasterBuf.toString('base64')}`;
    const textBuf = Buffer.from(dataUrl, 'utf8');
    return {
      bytes: new Uint8Array(textBuf.buffer, textBuf.byteOffset, textBuf.byteLength),
      contentType: 'text/plain; charset=utf-8',
      isText: true,
    };
  }

  const contentType = format === 'webp' ? 'image/webp' : 'image/png';
  return {
    bytes: new Uint8Array(rasterBuf.buffer, rasterBuf.byteOffset, rasterBuf.byteLength),
    contentType,
    isText: false,
  };
}
