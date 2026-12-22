import sharp, { type Metadata } from 'sharp';
import { cleanImageData, isTraceVisible } from '@/lib/processors/pipeline';
import { markCorner } from '@/lib/upload-corner';
import { serverConfig } from './config';
import { HttpError } from './http';
import type { UploadFrame } from './upload';
import { nodeMiganSessionFactory } from './migan-node';

const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** Formats sharp may decode here, checked from the bytes rather than the upload's label. */
const ACCEPTED_FORMATS = new Set(['png', 'jpeg', 'webp']);
/**
 * Largest image the server decodes. Gemini's biggest outputs are about 17 MP (4K); a flat
 * 40 MP PNG of ~130 KB used to take over 1 GB of memory, so the cap stays close to need.
 */
export const MAX_INPUT_PIXELS = 24_000_000;
/** Longest side over shortest. Far past any real picture; a 999999x24 strip used to exhaust the server's memory. */
export const MAX_ASPECT_RATIO = 40;

/** Refuses a size the engine should not be asked to work on, before any pixels are allocated. */
function checkSize(width: number, height: number): void {
  if (width * height > MAX_INPUT_PIXELS) {
    throw new HttpError(413, 'This image has too many pixels for server processing. Use "This device" instead.');
  }
  if (Math.max(width, height) > Math.min(width, height) * MAX_ASPECT_RATIO) {
    throw new HttpError(413, 'This image is too long and narrow for server processing. Use "This device" instead.');
  }
}

/**
 * An uploaded corner must be exactly the corner the app cuts for a picture of that size. Without
 * this, a 95-byte upload could claim a 24 MP frame and cost the server a full-size clean.
 */
function checkFrame(frame: UploadFrame, cornerWidth: number, cornerHeight: number): void {
  if (frame.width < 1 || frame.height < 1) throw new HttpError(400, 'The frame has no size.');
  checkSize(frame.width, frame.height);
  const expected = markCorner(frame.width, frame.height);
  if (cornerWidth !== expected.width || cornerHeight !== expected.height || frame.left !== expected.left || frame.top !== expected.top) {
    throw new HttpError(400, 'The uploaded corner does not match the frame it names.');
  }
}

/**
 * After this long, no further slow search is started, so an awkward picture still gets its answer
 * inside the function's 60 s and the app's 65 s. Hosted CPUs take about twice as long as a desktop.
 */
const CLEAN_BUDGET_MS = 20_000;

export interface CleanOutcome {
  applied: boolean;
  markCount: number;
  /** Part of the mark may still show in the result. */
  trace: boolean;
  repairMode: string | null;
  message: string | null;
  /** Cleaned PNG; null when no mark was removed. */
  png: Buffer | null;
  /** Why MI-GAN could not run, when it failed. */
  miganError: string | null;
}

/**
 * Places an uploaded corner in a frame the size of the full picture. The engine predicts the
 * mark's spot from the picture's size, so the corner must sit where it sits in the original. The
 * rest of the frame is the corner's average colour: flat, so no search can find a mark in it.
 */
function placeInFrame(corner: Uint8ClampedArray, cornerWidth: number, cornerHeight: number, frame: UploadFrame): Uint8ClampedArray {
  const sums = [0, 0, 0];
  for (let index = 0; index < corner.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) sums[channel] += corner[index + channel];
  }
  const count = Math.max(1, corner.length / 4);
  const fill = (Math.round(sums[0] / count) | (Math.round(sums[1] / count) << 8) | (Math.round(sums[2] / count) << 16) | (255 << 24)) >>> 0;
  const data = new Uint8ClampedArray(frame.width * frame.height * 4);
  // Little-endian RGBA, the byte order of every platform Node runs on.
  new Uint32Array(data.buffer).fill(fill);
  for (let y = 0; y < cornerHeight; y += 1) {
    data.set(corner.subarray(y * cornerWidth * 4, (y + 1) * cornerWidth * 4), ((frame.top + y) * frame.width + frame.left) * 4);
  }
  return data;
}

/** The corner cut back out of the cleaned frame. */
function cutFromFrame(data: Uint8ClampedArray, frame: UploadFrame, cornerWidth: number, cornerHeight: number): Uint8ClampedArray {
  const corner = new Uint8ClampedArray(cornerWidth * cornerHeight * 4);
  for (let y = 0; y < cornerHeight; y += 1) {
    const from = ((frame.top + y) * frame.width + frame.left) * 4;
    corner.set(data.subarray(from, from + cornerWidth * 4), y * cornerWidth * 4);
  }
  return corner;
}

/**
 * Cleans one uploaded image entirely in memory. Nothing is written to disk. With a `frame`, the
 * upload is a corner of a larger picture: it is cleaned in place and only the corner comes back.
 * An aborted `signal` stops the work at its next stage.
 */
export async function cleanUploadedImage(file: File, frame: UploadFrame | null = null, signal?: AbortSignal): Promise<CleanOutcome> {
  if (!ACCEPTED_TYPES.has(file.type)) throw new HttpError(415, 'Server processing accepts PNG, JPG, and WEBP images.');
  if (file.size <= 0) throw new HttpError(400, 'The uploaded file is empty.');
  if (file.size > serverConfig.maxUploadBytes) {
    const limit = Math.round(serverConfig.maxUploadBytes / 1024 / 1024);
    throw new HttpError(413, `Server processing accepts images up to ${limit} MB. Use "This device" for larger files.`);
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  let header: Metadata;
  try {
    // Reads the header only; the pixel count is checked below, before any decoding.
    header = await sharp(bytes, { limitInputPixels: false }).metadata();
  } catch {
    throw new HttpError(422, 'This image could not be decoded.');
  }
  if (!header.format || !ACCEPTED_FORMATS.has(header.format)) {
    throw new HttpError(415, 'Server processing accepts PNG, JPG, and WEBP images.');
  }
  if (!header.width || !header.height) throw new HttpError(422, 'This image could not be decoded.');
  checkSize(header.width, header.height);
  if (frame) checkFrame(frame, header.width, header.height);

  let decoded: { data: Buffer; info: { width: number; height: number } };
  try {
    decoded = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new HttpError(422, 'This image could not be decoded.');
  }
  const { data, info } = decoded;
  // A rotation flag swaps the sides on decoding, so the corner is checked again as it will be placed.
  if (frame) checkFrame(frame, info.width, info.height);
  const pixelsIn = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const input = frame
    ? { width: frame.width, height: frame.height, data: placeInFrame(pixelsIn, info.width, info.height, frame) }
    : { width: info.width, height: info.height, data: pixelsIn };
  let miganError: string | null = null;
  const result = await cleanImageData(
    input,
    {
      miganSessionFactory: nodeMiganSessionFactory,
      signal,
      budgetMs: CLEAN_BUDGET_MS,
      onMiganError: (error) => {
        miganError = error instanceof Error ? error.message : String(error);
        console.error('[gemclean] MI-GAN repair failed', error);
      },
    },
  );
  const meta = result.meta as typeof result.meta & { repairMode?: string | null; qualityWarning?: string | null };
  if (!meta.applied) {
    return {
      applied: false,
      markCount: 0,
      trace: false,
      repairMode: meta.repairMode ?? null,
      message: meta.qualityWarning ?? 'No supported Gemini mark was detected. The original was left unchanged.',
      png: null,
      miganError,
    };
  }
  const pixels = frame ? cutFromFrame(result.imageData.data, frame, info.width, info.height) : result.imageData.data;
  const png = await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), {
    raw: { width: info.width, height: info.height, channels: 4 },
  }).png().toBuffer();
  return {
    applied: true,
    markCount: typeof (meta as typeof meta & { markCount?: number }).markCount === 'number'
      ? (meta as typeof meta & { markCount: number }).markCount
      : 1,
    trace: isTraceVisible(meta),
    repairMode: meta.repairMode ?? 'reverse-alpha',
    message: null,
    png,
    miganError,
  };
}
