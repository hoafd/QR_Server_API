import sharp from 'sharp';
import Piscina from 'piscina';

// Must be called immediately at worker startup to prevent libvips thread oversubscription & RSS bloat
sharp.concurrency(1);
sharp.cache(false);

import { decodeCascade, warmupDecoder } from './cascade-decoder.js';
import { generateQrBuffer } from './qr-generator.js';

// Pre-warm zxing-wasm/reader module once per worker thread
await warmupDecoder();

/**
 * Piscina worker entry point handling 'decode' and 'generate' tasks.
 *
 * @param {{ task: 'decode' | 'generate', buffer?: ArrayBuffer | Uint8Array, options?: object }} job
 */
export default async function qrWorker(job) {
  if (!job || typeof job !== 'object') {
    throw new Error('Invalid worker job payload');
  }

  if (job.task === 'decode') {
    const raw = job.buffer;
    const inputUint8 =
      raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : null;

    if (!inputUint8 || inputUint8.byteLength === 0) {
      const err = new Error('Empty image buffer');
      err.code = 'INVALID_IMAGE';
      throw err;
    }

    return decodeCascade(inputUint8, job.options);
  }

  if (job.task === 'generate') {
    const result = await generateQrBuffer(job.options);
    const { bytes, contentType, isText } = result;
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

    // Zero-copy transfer of the standalone ArrayBuffer back to the main thread alongside metadata
    return Piscina.move({
      [Piscina.transferableSymbol]: [ab],
      [Piscina.valueSymbol]: {
        buffer: ab,
        contentType,
        isText: Boolean(isText),
      },
    });
  }

  throw new Error(`Unknown worker task: ${String(job.task)}`);
}
