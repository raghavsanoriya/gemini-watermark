/**
 * Phase 1 release gate: proves the Gemini mark actually comes off.
 *
 *   npm run test:removal                 the engine the server, website and app all use (in process)
 *   REMOVAL_API_URL=<url> npm run test:removal   the live cleaning API the Android app calls
 *   REMOVAL_CROPS=all npm run test:removal       also save crops of passing cases to check by eye
 *
 * Each case is scored against the known clean picture. A marked case passes only when the mark is
 * gone (little error left in the mark area, no outline left) and nothing outside it was touched.
 * An unmarked case passes only when it comes back unchanged. A report lands in reports/removal/.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanImageData } from '@/lib/processors/pipeline';
import { OUTLINE_RESIDUAL_SCORE, outlineResidual } from '@/lib/processors/template-search';
import { nodeMiganSessionFactory } from '@/server/migan-node';
import { markCorner, type UploadCorner } from '@/lib/upload-corner';
import { buildCases, decode, type Box, type Picture, type RemovalCase } from './cases';

const API_URL = process.env.REMOVAL_API_URL?.trim() || '';
const TARGET = API_URL ? 'api' : 'engine';
/** The app's upload limit; larger pictures are sent as their marked corner. */
const API_UPLOAD_LIMIT = 4 * 1024 * 1024;
/** The API's rate limit can hold a request for several minutes; that wait is not a removal failure. */
const CASE_TIMEOUT_MS = API_URL ? 20 * 60_000 : 300_000;

/**
 * Share of the mark's own signal allowed to remain. The signal is the difference the mark made
 * (marked picture minus clean picture); what remains is the cleaned picture's leftover difference
 * projected onto it. A repaint that invents slightly different texture does not count against it;
 * a faint leftover mark does.
 */
const MAX_MARK_LEFT = 0.15;
/** The outline score must stay this close to the clean picture's own score at the same spot. */
const MAX_OUTLINE_GAIN = 0.1;
/** Average change allowed outside the repaired area (pixel levels). */
const MAX_COLLATERAL = 0.1;
/** REMOVAL_CROPS=all saves a crop for every marked case, not only failures, for checking passes by eye. */
const SAVE_ALL_CROPS = process.env.REMOVAL_CROPS === 'all';

interface Outcome {
  id: string;
  note: string;
  marked: boolean;
  pass: boolean;
  skipped?: string;
  reason?: string;
  applied?: boolean;
  repairMode?: string | null;
  errorBefore?: number;
  errorAfter?: number;
  markLeft?: number;
  outline?: number;
  collateral?: number;
  seconds?: number;
}

function meanError(a: Picture, b: Picture, box: Box): number {
  let total = 0;
  let count = 0;
  for (let y = box.y; y < Math.min(box.y + box.height, a.height); y += 1) {
    for (let x = box.x; x < Math.min(box.x + box.width, a.width); x += 1) {
      const index = (y * a.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) total += Math.abs(a.data[index + channel] - b.data[index + channel]);
      count += 3;
    }
  }
  return count ? total / count : 0;
}

/** Share of the mark's signal (input minus truth) still present in the output, 1 before cleaning and 0 when gone. */
function markLeft(output: Picture, input: Picture, truth: Picture, box: Box): number {
  let dot = 0;
  let norm = 0;
  for (let y = box.y; y < Math.min(box.y + box.height, input.height); y += 1) {
    for (let x = box.x; x < Math.min(box.x + box.width, input.width); x += 1) {
      const index = (y * input.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const signal = input.data[index + channel] - truth.data[index + channel];
        dot += (output.data[index + channel] - truth.data[index + channel]) * signal;
        norm += signal * signal;
      }
    }
  }
  return norm > 0 ? dot / norm : 0;
}

/** Average change outside the mark area, padded by one mark width for the repair's feathered edge. */
function collateral(output: Picture, input: Picture, box: Box | null): number {
  const pad = box ? box.width : 0;
  let total = 0;
  let count = 0;
  for (let y = 0; y < input.height; y += 1) {
    for (let x = 0; x < input.width; x += 1) {
      if (box && x >= box.x - pad && x < box.x + box.width + pad && y >= box.y - pad && y < box.y + box.height + pad) continue;
      const index = (y * input.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) total += Math.abs(output.data[index + channel] - input.data[index + channel]);
      count += 3;
    }
  }
  return count ? total / count : 0;
}

/** The picture with a cleaned corner pasted back where it was cut from. */
function pasteCorner(picture: Picture, cleaned: Picture, corner: UploadCorner): Picture {
  if (cleaned.width !== corner.width || cleaned.height !== corner.height) return cleaned;
  const data = new Uint8ClampedArray(picture.data);
  for (let y = 0; y < corner.height; y += 1) {
    data.set(cleaned.data.subarray(y * corner.width * 4, (y + 1) * corner.width * 4), ((corner.top + y) * picture.width + corner.left) * 4);
  }
  return { width: picture.width, height: picture.height, data };
}

async function decodeLikeServer(bytes: Buffer): Promise<Picture> {
  const { data, info } = await sharp(bytes).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
}

async function clean(item: RemovalCase, input: Picture): Promise<{ output: Picture; applied: boolean; repairMode: string | null } | { skipped: string }> {
  if (TARGET === 'engine') {
    const result = await cleanImageData(input, { miganSessionFactory: nodeMiganSessionFactory });
    const meta = result.meta as typeof result.meta & { repairMode?: string | null };
    return { output: result.imageData as Picture, applied: Boolean(meta.applied), repairMode: meta.repairMode ?? null };
  }
  // Over the upload limit, send only the marked corner with the frame it sits in, as the app does,
  // and paste the cleaned corner back into the untouched picture.
  const corner = item.input.byteLength > API_UPLOAD_LIMIT ? markCorner(input.width, input.height) : null;
  const upload = corner
    ? await sharp(Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength), { raw: { width: input.width, height: input.height, channels: 4 } })
      .extract(corner).png().toBuffer()
    : item.input;
  if (upload.byteLength > API_UPLOAD_LIMIT) return { skipped: `even the marked corner is over the ${API_UPLOAD_LIMIT / 1024 / 1024} MB upload limit` };
  const form = new FormData();
  const type = corner ? 'image/png' : item.inputType;
  form.append('file', new Blob([new Uint8Array(upload)], { type }), `${item.id}.${type === 'image/png' ? 'png' : 'jpg'}`);
  if (corner) {
    form.append('frameWidth', String(input.width));
    form.append('frameHeight', String(input.height));
    form.append('cropLeft', String(corner.left));
    form.append('cropTop', String(corner.top));
  }
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(API_URL, { method: 'POST', body: form });
    if ((response.status === 429 || response.status === 503) && attempt < 5) {
      const wait = Number(response.headers.get('retry-after')) || 15;
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      continue;
    }
    if (!response.ok) throw new Error(`API answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      const body = await response.json() as { applied?: boolean; repairMode?: string | null };
      return { output: input, applied: body.applied === true, repairMode: body.repairMode ?? null };
    }
    const cleaned = await decode(Buffer.from(await response.arrayBuffer()));
    return { output: corner ? pasteCorner(input, cleaned, corner) : cleaned, applied: true, repairMode: response.headers.get('x-gemclean-repair-mode') };
  }
}

async function score(item: RemovalCase): Promise<Outcome> {
  const marked = Boolean(item.box && item.truth);
  const started = Date.now();
  const input = await decodeLikeServer(item.input);
  const result = await clean(item, input);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if ('skipped' in result) return { id: item.id, note: item.note, marked, pass: true, skipped: result.skipped, seconds };
  const { output, applied, repairMode } = result;
  const base = { id: item.id, note: item.note, marked, applied, repairMode, seconds };

  if (output.width !== input.width || output.height !== input.height) {
    return { ...base, pass: false, reason: `size changed to ${output.width}x${output.height}` };
  }
  const outside = Math.round(collateral(output, input, item.box) * 1000) / 1000;
  if (!marked) {
    const pass = !applied && outside === 0;
    return { ...base, collateral: outside, pass, reason: pass ? undefined : 'changed a picture that has no mark' };
  }

  const box = item.box!;
  const errorBefore = Math.round(meanError(input, item.truth!, box) * 100) / 100;
  const errorAfter = Math.round(meanError(output, item.truth!, box) * 100) / 100;
  const left = Math.round(markLeft(output, input, item.truth!, box) * 1000) / 1000;
  const outline = Math.round((await outlineResidual(output, box)) * 1000) / 1000;
  const outlineClean = Math.round((await outlineResidual(item.truth!, box)) * 1000) / 1000;
  const reasons: string[] = [];
  if (!applied) reasons.push('mark not found');
  if (left > MAX_MARK_LEFT) reasons.push(`${Math.round(left * 100)}% of the mark is left`);
  // A negative share is an over-correction: the repair darkened the mark's shape, leaving a dark ghost of it.
  if (left < -MAX_MARK_LEFT) reasons.push(`dark ghost of the mark left (${Math.round(-left * 100)}% over-corrected)`);
  if (outline >= OUTLINE_RESIDUAL_SCORE && outline > outlineClean + MAX_OUTLINE_GAIN) reasons.push(`mark outline still visible (${outline}, clean picture ${outlineClean})`);
  if (outside > MAX_COLLATERAL) reasons.push(`changed the picture outside the mark (${outside})`);
  const pass = reasons.length === 0;
  if (!pass || SAVE_ALL_CROPS) await saveCrop(item.id, input, output, item.truth!, box);
  return { ...base, errorBefore, errorAfter, markLeft: left, outline, collateral: outside, pass, reason: reasons.join('; ') || undefined };
}

/** Saves marked | cleaned | original around the mark, 3× size, so a failure can be judged by eye. */
async function saveCrop(id: string, input: Picture, output: Picture, truth: Picture, box: Box) {
  const pad = Math.max(16, box.width);
  const left = Math.max(0, box.x - pad);
  const top = Math.max(0, box.y - pad);
  const width = Math.min(input.width - left, box.width + 2 * pad);
  const height = Math.min(input.height - top, box.height + 2 * pad);
  const scale = Math.max(1, Math.round(300 / width));
  const tiles = await Promise.all([input, output, truth].map((picture) => sharp(Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength),
    { raw: { width: picture.width, height: picture.height, channels: 4 } })
    .extract({ left, top, width, height }).resize(width * scale, height * scale, { kernel: 'nearest' }).png().toBuffer()));
  const dir = join(process.cwd(), 'reports', 'removal', 'crops');
  mkdirSync(dir, { recursive: true });
  await sharp({ create: { width: width * scale * 3 + 16, height: height * scale, channels: 4, background: '#ffffff' } })
    .composite(tiles.map((tile, index) => ({ input: tile, left: index * (width * scale + 8), top: 0 })))
    .png().toFile(join(dir, `${TARGET}-${id}.png`));
}

function writeReport(outcomes: Outcome[]) {
  const dir = join(process.cwd(), 'reports', 'removal');
  mkdirSync(dir, { recursive: true });
  const ran = outcomes.filter((item) => !item.skipped);
  const markedRan = ran.filter((item) => item.marked);
  const cleanRan = ran.filter((item) => !item.marked);
  const lines = [
    `# Gemini mark removal check (${TARGET}${API_URL ? `: ${API_URL}` : ''})`,
    '',
    `Run ${new Date().toISOString()}.`,
    '',
    `- Marked pictures cleaned: **${markedRan.filter((item) => item.pass).length} / ${markedRan.length}**`,
    `- Unmarked pictures left untouched: **${cleanRan.filter((item) => item.pass).length} / ${cleanRan.length}**`,
    `- Skipped: ${outcomes.length - ran.length}`,
    '',
    '| Case | Result | Mark left | Error before → after | Outline | Outside change | Repair | Seconds |',
    '|---|---|---|---|---|---|---|---|',
    ...outcomes.map((item) => `| ${item.id} | ${item.skipped ? `skipped: ${item.skipped}` : item.pass ? 'pass' : `**FAIL**: ${item.reason}`} | ${item.markLeft !== undefined ? `${Math.round(item.markLeft * 100)}%` : '–'} | ${item.marked && item.errorBefore !== undefined ? `${item.errorBefore} → ${item.errorAfter}` : '–'} | ${item.outline ?? '–'} | ${item.collateral ?? '–'} | ${item.repairMode ?? '–'} | ${item.seconds ?? '–'} |`),
    '',
  ];
  writeFileSync(join(dir, `${TARGET}.md`), lines.join('\n'));
  writeFileSync(join(dir, `${TARGET}.json`), JSON.stringify(outcomes, null, 2));
}

const outcomes: Outcome[] = [];
let cases: RemovalCase[] = [];

describe(`Gemini mark removal (${TARGET})`, async () => {
  cases = await buildCases({ include4k: process.env.REMOVAL_4K === '1' });
  beforeAll(() => { outcomes.length = 0; });
  afterAll(() => writeReport(outcomes));

  for (const item of cases) {
    it(item.id, async () => {
      const outcome = await score(item);
      outcomes.push(outcome);
      expect(outcome.pass, outcome.reason).toBe(true);
    }, CASE_TIMEOUT_MS);
  }
});
