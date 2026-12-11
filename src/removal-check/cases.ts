/**
 * The removal test set: real Gemini output sizes, each stamped with the real Gemini mark (the
 * engine's own alpha map, blended the way Gemini blends it) over a picture whose clean pixels are
 * known. Because the truth is known, every result can be scored exactly, not by eye.
 *
 * Everything is generated in memory from pictures already in the repository, so the set is
 * deterministic and nothing large is committed.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { createWatermarkEngine } from '@pilio/gemini-watermark-remover';
// The size catalog is not a public export; it is read straight from the installed package file.
// @ts-expect-error -- untyped internal module of the engine package
import { resolveOfficialGeminiWatermarkConfig } from '../../node_modules/@pilio/gemini-watermark-remover/src/core/geminiSizeCatalog.js';

export interface Box { x: number; y: number; width: number; height: number }
export interface Picture { width: number; height: number; data: Uint8ClampedArray }

export interface RemovalCase {
  id: string;
  /** What the picture is meant to exercise, for the report. */
  note: string;
  /** The picture handed to the cleaner, already encoded the way a person would have it. */
  input: Buffer;
  inputType: 'image/png' | 'image/jpeg';
  /** Clean pixels at the input's size, or null for a picture with no mark. */
  truth: Picture | null;
  /** Where the mark sits in the input, or null for a picture with no mark. */
  box: Box | null;
}

const root = process.cwd();
const demo = join(root, 'public', 'demo', 'timber-after.jpg');
const theme = (name: string) => join(root, '.claude', 'skills', 'hallmark', 'references', 'themes', `${name}.jpg`);

/** Clean pictures to stamp. Each gives the mark a different kind of corner to sit on. */
const BACKGROUNDS: Record<string, { file: string; note: string; tone?: [number, number] }> = {
  photo: { file: demo, note: 'textured photo' },
  'photo-dark': { file: demo, note: 'dark photo (near-black corner)', tone: [0.3, 0] },
  'photo-bright': { file: demo, note: 'bright photo (near-white corner)', tone: [1.4, 40] },
  'ui-dark': { file: theme('midnight'), note: 'dark interface screenshot' },
  'ui-light': { file: theme('newsprint'), note: 'light interface screenshot' },
};

/** Gemini's own output sizes, from 0.5K to 4K, with each mark variant at least once. */
const ALL_SIZES: Array<[number, number]> = [
  [512, 512], [688, 384], [1024, 1024], [1376, 768], [768, 1376], [1408, 768],
  [1184, 864], [2048, 2048], [2752, 1536], [2816, 1536],
];
const KEY_SIZES: Array<[number, number]> = [[1024, 1024], [1376, 768], [2048, 2048], [2752, 1536]];

async function background(name: string, width: number, height: number): Promise<Picture> {
  const spec = BACKGROUNDS[name];
  let pipeline = sharp(spec.file).resize(width, height, { fit: 'cover' });
  if (spec.tone) pipeline = pipeline.linear(spec.tone[0], spec.tone[1]);
  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
}

let enginePromise: ReturnType<typeof createWatermarkEngine> | null = null;
const engine = () => (enginePromise ??= createWatermarkEngine());

/** Blends the white Gemini mark over the picture exactly as Gemini does: out = a*255 + (1-a)*in. */
async function stamp(clean: Picture): Promise<{ marked: Picture; box: Box }> {
  const config = resolveOfficialGeminiWatermarkConfig(clean.width, clean.height) as
    { logoSize: number; marginRight: number; marginBottom: number; alphaVariant?: string } | null;
  if (!config) throw new Error(`${clean.width}x${clean.height} is not a Gemini output size`);
  const size = config.logoSize;
  const key = config.alphaVariant ? `${size}-${config.alphaVariant}` : size;
  const alpha = await (await engine()).getAlphaMap(key as number);
  const box = { x: clean.width - config.marginRight - size, y: clean.height - config.marginBottom - size, width: size, height: size };
  const data = new Uint8ClampedArray(clean.data);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const a = alpha[y * size + x];
      const index = ((box.y + y) * clean.width + box.x + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) data[index + channel] = Math.round(a * 255 + (1 - a) * data[index + channel]);
    }
  }
  return { marked: { ...clean, data }, box };
}

const raw = (picture: Picture) => sharp(Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength),
  { raw: { width: picture.width, height: picture.height, channels: 4 } });

async function decode(bytes: Buffer): Promise<Picture> {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
}

export async function buildCases(options: { include4k?: boolean } = {}): Promise<RemovalCase[]> {
  const cases: RemovalCase[] = [];
  const available = Object.keys(BACKGROUNDS).filter((name) => existsSync(BACKGROUNDS[name].file));

  const add = async (bg: string, width: number, height: number, form: 'png' | 'jpeg' | 'half') => {
    const clean = await background(bg, width, height);
    const { marked, box } = await stamp(clean);
    const id = `${bg}-${width}x${height}-${form}`;
    if (form === 'png') {
      cases.push({ id, note: `${BACKGROUNDS[bg].note}, lossless PNG`, input: await raw(marked).png().toBuffer(), inputType: 'image/png', truth: clean, box });
    } else if (form === 'jpeg') {
      // A re-saved JPEG: the mark and its surroundings carry compression noise.
      cases.push({ id, note: `${BACKGROUNDS[bg].note}, re-saved as JPEG 90`, input: await raw(marked).jpeg({ quality: 90 }).toBuffer(), inputType: 'image/jpeg', truth: clean, box });
    } else {
      // Shared or screenshotted at half size: the mark is resampled and no longer matches the template exactly.
      const half = { width: Math.round(width / 2), height: Math.round(height / 2) };
      const input = await raw(marked).resize(half.width, half.height).jpeg({ quality: 88 }).toBuffer();
      const truth = await decode(await raw(clean).resize(half.width, half.height).png().toBuffer());
      const scaled = { x: Math.floor(box.x / 2), y: Math.floor(box.y / 2), width: Math.ceil(box.width / 2) + 1, height: Math.ceil(box.height / 2) + 1 };
      cases.push({ id, note: `${BACKGROUNDS[bg].note}, shrunk to half and saved as JPEG`, input, inputType: 'image/jpeg', truth, box: scaled });
    }
  };

  for (const [width, height] of ALL_SIZES) await add('photo', width, height, 'png');
  for (const bg of available.filter((name) => name !== 'photo')) {
    for (const [width, height] of KEY_SIZES) await add(bg, width, height, 'png');
  }
  for (const bg of ['photo', 'ui-light'].filter((name) => available.includes(name))) {
    for (const [width, height] of KEY_SIZES) await add(bg, width, height, 'jpeg');
  }
  for (const [width, height] of KEY_SIZES) await add('photo', width, height, 'half');
  if (options.include4k) await add('photo', 5504, 3072, 'png');

  // Pictures with no mark at all: the cleaner must hand them back untouched.
  for (const bg of available) {
    // Every key size, so each of Gemini's mark spots is checked on every kind of corner,
    // including text and ruled lines crossing the spot on the light interface.
    for (const [width, height] of KEY_SIZES) {
      const clean = await background(bg, width, height);
      cases.push({ id: `${bg}-${width}x${height}-unmarked`, note: `${BACKGROUNDS[bg].note}, no mark`, input: await raw(clean).png().toBuffer(), inputType: 'image/png', truth: null, box: null });
    }
  }
  return cases;
}

export { decode };
