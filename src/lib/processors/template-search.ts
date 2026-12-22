import {
  createWatermarkEngine,
  removeRepeatedWatermarkLayers,
  type ImageDataRemovalResult,
  type WatermarkEngine,
  type WatermarkMeta,
} from '@pilio/gemini-watermark-remover';
import type { PixelImageData } from './image-panorama-fallback';

/**
 * Fallback for marks the engine's size catalog does not predict, e.g. a Gemini
 * image that another tool resized or re-cropped so the sparkle sits at an
 * unusual offset. Searches the bottom-right corner for the calibrated sparkle
 * shape at any position and a range of sizes, then removes it with the
 * library's reverse-alpha routine using the best-fitting opacity.
 */

/** Normalized correlation a match must reach before anything is changed. */
export const MIN_MATCH_SCORE = 0.6;
/** The sparkle outline must line up too. JPEG-softened real marks score ~0.3; smooth textures stay under ~0.16. */
export const MIN_EDGE_SCORE = 0.25;
/** After removal, the sparkle shape must be mostly gone. */
const MAX_RESIDUAL_SCORE = 0.3;
// Small marks come from Gemini images shrunk afterwards, e.g. a 48px mark on a 1536px image saved at 768px.
const MIN_SIZE = 16;
/** Below this, the half-resolution template would be too coarse to match, so search at full resolution. */
const HALF_RES_MIN_SIZE = 40;
/**
 * Small sparkle-like shapes are common (UI glyphs, texture), so marks below this size are only
 * accepted where Gemini puts them. Gemini's right and bottom margins are 0.67x to 2.67x the mark
 * size (32px beside a 48px mark, 96px beside a 36px one), and resizing keeps those ratios. Phone screenshots keep the right edge but may crop or pad
 * the bottom, so only the right margin has a lower bound.
 */
const PLACEMENT_CHECK_BELOW = 32;
const MIN_RIGHT_MARGIN_RATIO = 0.5;
const MAX_MARGIN_RATIO = 2.8;

/** True when a mark at `position` sits where Gemini places its sparkle. */
export function isGeminiPlacement(width: number, height: number, position: Position): boolean {
  const right = width - position.x - position.width;
  const bottom = height - position.y - position.height;
  return right >= position.width * MIN_RIGHT_MARGIN_RATIO
    && right <= position.width * MAX_MARGIN_RATIO
    && bottom >= 0
    && bottom <= position.width * MAX_MARGIN_RATIO;
}

/** `isGeminiPlacement` with margins that match each other as well, as in any picture that was not cropped. */
function isGeminiSpot(width: number, height: number, position: Position): boolean {
  const right = width - position.x - position.width;
  const bottom = height - position.y - position.height;
  return isGeminiPlacement(width, height, position) && Math.abs(right - bottom) <= position.width * 0.25;
}
const MAX_SIZE = 112;
const ANYWHERE_COARSE_SCALE = 4;
const ANYWHERE_SIZE_STEP = 8;
const ANYWHERE_TOP_CANDIDATES = 24;
/**
 * A match far from any corner has no placement to back it up, so its shape must be near-perfect.
 * Measured on 273 pictures: real marks found only by this search score 0.91-0.99, while letters,
 * icons and texture on unmarked pages reach 0.83.
 */
const ANYWHERE_MIN_SCORE = 0.85;

interface Position { x: number; y: number; width: number; height: number }

export interface TemplateMatch {
  position: Position;
  score: number;
  edgeScore: number;
  /** In a picture's own bottom-right corner, with the even margins Gemini leaves. */
  atGeminiSpot?: boolean;
}

interface CoarseMatch {
  x: number;
  y: number;
  size: number;
  score: number;
}

let enginePromise: Promise<WatermarkEngine> | undefined;
const getEngine = () => (enginePromise ??= createWatermarkEngine());

function luminancePlane(image: PixelImageData, left: number, top: number, width: number, height: number): Float32Array {
  const plane = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = ((top + y) * image.width + left + x) * 4;
      plane[y * width + x] = image.data[index] * 0.2126 + image.data[index + 1] * 0.7152 + image.data[index + 2] * 0.0722;
    }
  }
  return plane;
}

function downsample2(plane: Float32Array, width: number, height: number): { plane: Float32Array; width: number; height: number } {
  const w = Math.floor(width / 2);
  const h = Math.floor(height / 2);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = 2 * y * width + 2 * x;
      out[y * w + x] = (plane[i] + plane[i + 1] + plane[i + width] + plane[i + width + 1]) / 4;
    }
  }
  return { plane: out, width: w, height: h };
}

/** Integral images of values and squared values for O(1) patch mean/variance. */
function integrals(plane: Float32Array, width: number, height: number) {
  const sum = new Float64Array((width + 1) * (height + 1));
  const sq = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    let rowSq = 0;
    for (let x = 0; x < width; x += 1) {
      const value = plane[y * width + x];
      rowSum += value;
      rowSq += value * value;
      const index = (y + 1) * (width + 1) + x + 1;
      sum[index] = sum[index - (width + 1)] + rowSum;
      sq[index] = sq[index - (width + 1)] + rowSq;
    }
  }
  const box = (table: Float64Array, x: number, y: number, size: number) => {
    const stride = width + 1;
    return table[(y + size) * stride + x + size] - table[y * stride + x + size] - table[(y + size) * stride + x] + table[y * stride + x];
  };
  return { sum: (x: number, y: number, size: number) => box(sum, x, y, size), sq: (x: number, y: number, size: number) => box(sq, x, y, size) };
}

/** Zero-mean template and its norm, so correlation needs one dot product per position. */
function centered(template: Float32Array): { values: Float32Array; norm: number } {
  let mean = 0;
  for (const value of template) mean += value;
  mean /= template.length;
  const values = new Float32Array(template.length);
  let norm = 0;
  for (let i = 0; i < template.length; i += 1) {
    values[i] = template[i] - mean;
    norm += values[i] * values[i];
  }
  return { values, norm: Math.sqrt(norm) };
}

function bestPosition(
  plane: Float32Array,
  width: number,
  height: number,
  template: Float32Array,
  size: number,
  xs: [number, number],
  ys: [number, number],
  table = integrals(plane, width, height),
  accept?: (x: number, y: number) => boolean,
): { x: number; y: number; score: number } {
  const { values, norm } = centered(template);
  const n = size * size;
  let best = { x: 0, y: 0, score: -1 };
  if (norm === 0) return best;
  for (let y = Math.max(0, ys[0]); y <= Math.min(height - size, ys[1]); y += 1) {
    for (let x = Math.max(0, xs[0]); x <= Math.min(width - size, xs[1]); x += 1) {
      if (accept && !accept(x, y)) continue;
      const sum = table.sum(x, y, size);
      const variance = table.sq(x, y, size) - (sum * sum) / n;
      if (variance <= 1e-6) continue;
      let dot = 0;
      for (let ty = 0; ty < size; ty += 1) {
        const row = (y + ty) * width + x;
        const trow = ty * size;
        for (let tx = 0; tx < size; tx += 1) dot += plane[row + tx] * values[trow + tx];
      }
      const score = dot / (norm * Math.sqrt(variance));
      if (score > best.score) best = { x, y, score };
    }
  }
  return best;
}

function downsampleTemplate(alpha: Float32Array, size: number): Float32Array {
  return downsample2(alpha, size, size).plane;
}

function quarterTemplate(alpha: Float32Array, size: number): { plane: Float32Array; size: number } {
  const half = downsample2(alpha, size, size);
  const quarter = downsample2(half.plane, half.width, half.height);
  return { plane: quarter.plane, size: quarter.width };
}

function sparseTemplateSamples(template: Float32Array, count = 32): Array<{ index: number; value: number }> {
  const { values } = centered(template);
  const ranked = Array.from(values, (value, index) => ({ index, value }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  const positive = ranked.filter((item) => item.value > 0).slice(0, Math.ceil(count * 0.7));
  const negative = ranked.filter((item) => item.value < 0).slice(0, count - positive.length);
  return [...positive, ...negative];
}

function addCoarseCandidate(candidates: CoarseMatch[], candidate: CoarseMatch) {
  candidates.push(candidate);
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > ANYWHERE_TOP_CANDIDATES * 4) candidates.length = ANYWHERE_TOP_CANDIDATES * 4;
}

function coarseMatchesAnywhere(image: PixelImageData, templates: Array<{ size: number; alpha: Float32Array }>): CoarseMatch[] {
  const full = luminancePlane(image, 0, 0, image.width, image.height);
  const half = downsample2(full, image.width, image.height);
  const quarter = downsample2(half.plane, half.width, half.height);
  const table = integrals(quarter.plane, quarter.width, quarter.height);
  const candidates: CoarseMatch[] = [];

  for (const { size, alpha } of templates) {
    const template = quarterTemplate(alpha, size);
    const samples = sparseTemplateSamples(template.plane);
    const templateNorm = Math.sqrt(samples.reduce((sum, sample) => sum + sample.value ** 2, 0));
    const n = template.size * template.size;
    if (templateNorm === 0 || template.size < 4) continue;

    for (let y = 0; y <= quarter.height - template.size; y += 1) {
      for (let x = 0; x <= quarter.width - template.size; x += 1) {
        const sum = table.sum(x, y, template.size);
        const mean = sum / n;
        const variance = table.sq(x, y, template.size) - (sum * sum) / n;
        if (variance <= 1e-6) continue;
        let dot = 0;
        for (const sample of samples) {
          const sx = sample.index % template.size;
          const sy = Math.floor(sample.index / template.size);
          dot += (quarter.plane[(y + sy) * quarter.width + x + sx] - mean) * sample.value;
        }
        const score = dot / (templateNorm * Math.sqrt(variance / n));
        if (candidates.length < ANYWHERE_TOP_CANDIDATES * 4 || score > candidates[candidates.length - 1].score) {
          addCoarseCandidate(candidates, {
            x: x * ANYWHERE_COARSE_SCALE,
            y: y * ANYWHERE_COARSE_SCALE,
            size,
            score,
          });
        }
      }
    }
  }

  const distinct: CoarseMatch[] = [];
  for (const candidate of candidates) {
    const centerX = candidate.x + candidate.size / 2;
    const centerY = candidate.y + candidate.size / 2;
    if (distinct.some((item) => Math.hypot(centerX - item.x - item.size / 2, centerY - item.y - item.size / 2) < Math.min(candidate.size, item.size) * 0.6)) continue;
    distinct.push(candidate);
    if (distinct.length >= ANYWHERE_TOP_CANDIDATES) break;
  }
  return distinct;
}

/** Finds the strongest calibrated Gemini mark anywhere in the image. */
export async function locateMarkAnywhereByTemplate(image: PixelImageData): Promise<TemplateMatch | null> {
  const engine = await getEngine();
  const templates: Array<{ size: number; alpha: Float32Array }> = [];
  for (let size = MIN_SIZE; size <= MAX_SIZE; size += ANYWHERE_SIZE_STEP) {
    templates.push({ size, alpha: await engine.getAlphaMap(size) });
  }
  const coarse = coarseMatchesAnywhere(image, templates);
  let best: TemplateMatch | null = null;

  for (const candidate of coarse) {
    const padding = 12;
    const left = Math.max(0, candidate.x - padding);
    const top = Math.max(0, candidate.y - padding);
    const right = Math.min(image.width, candidate.x + candidate.size + padding);
    const bottom = Math.min(image.height, candidate.y + candidate.size + padding);
    const width = right - left;
    const height = bottom - top;
    const plane = luminancePlane(image, left, top, width, height);
    const table = integrals(plane, width, height);

    for (let size = Math.max(MIN_SIZE, candidate.size - 5); size <= Math.min(MAX_SIZE, candidate.size + 5); size += 1) {
      const localX = candidate.x - left;
      const localY = candidate.y - top;
      const hit = bestPosition(
        plane,
        width,
        height,
        await engine.getAlphaMap(size),
        size,
        [localX - 6, localX + 6],
        [localY - 6, localY + 6],
        table,
      );
      if (hit.score < ANYWHERE_MIN_SCORE) continue;
      const position = { x: left + hit.x, y: top + hit.y, width: size, height: size };
      const edges = edgeScore(image, await engine.getAlphaMap(size), position);
      if (edges < MIN_EDGE_SCORE || isBrighterThanMark(image, await engine.getAlphaMap(size), position)) continue;
      if (!best || hit.score > best.score) best = { position, score: hit.score, edgeScore: edges };
    }
  }
  return best;
}

/** Finds the best sparkle match in the bottom-right corner, or null when none is convincing. */
export async function locateMarkByTemplate(image: PixelImageData): Promise<TemplateMatch | null> {
  const corner = await searchCorner(image);
  return corner?.drawn ? null : corner?.match ?? null;
}

/**
 * The corner search with its reason: `drawn` marks a sparkle that is part of the picture, being
 * brighter than Gemini's mark can be. The engine would spend half a minute trying to remove it.
 */
export async function searchCorner(image: PixelImageData): Promise<{ match: TemplateMatch; drawn: boolean } | null> {
  const engine = await getEngine();
  const region = Math.min(320, Math.floor(Math.min(image.width, image.height) * 0.3));
  if (region < MIN_SIZE + 8) return null;
  const left = image.width - region;
  const top = image.height - region;
  const full = luminancePlane(image, left, top, region, region);
  const fullTable = integrals(full, region, region);
  const half = downsample2(full, region, region);
  const halfTable = integrals(half.plane, half.width, half.height);

  // Coarse pass: small sizes at full resolution, larger ones at half resolution.
  let coarse = { size: 0, x: 0, y: 0, score: -1 };
  // The region is anchored to the bottom-right corner, so its own size stands in for the image's.
  const placed = (size: number) => size < PLACEMENT_CHECK_BELOW
    ? (x: number, y: number) => isGeminiPlacement(region, region, { x, y, width: size, height: size })
    : undefined;
  for (let size = MIN_SIZE; size < HALF_RES_MIN_SIZE; size += 3) {
    const hit = bestPosition(full, region, region, await engine.getAlphaMap(size), size, [0, region], [0, region], fullTable, placed(size));
    if (hit.score > coarse.score) coarse = { size, x: hit.x, y: hit.y, score: hit.score };
  }
  for (let size = HALF_RES_MIN_SIZE; size <= MAX_SIZE; size += 4) {
    const halfSize = Math.floor(size / 2);
    const template = downsampleTemplate(await engine.getAlphaMap(size), size).subarray(0, halfSize * halfSize);
    const hit = bestPosition(half.plane, half.width, half.height, template, halfSize, [0, half.width], [0, half.height], halfTable);
    if (hit.score > coarse.score) coarse = { size, x: hit.x * 2, y: hit.y * 2, score: hit.score };
  }
  if (coarse.score < MIN_MATCH_SCORE - 0.1) return null;

  // Refine at full resolution around the coarse hit.
  let fine = { size: coarse.size, x: coarse.x, y: coarse.y, score: -1 };
  for (let size = Math.max(MIN_SIZE - 2, coarse.size - 3); size <= coarse.size + 3; size += 1) {
    const hit = bestPosition(full, region, region, await engine.getAlphaMap(size), size,
      [coarse.x - 4, coarse.x + 4], [coarse.y - 4, coarse.y + 4], fullTable, placed(size));
    if (hit.score > fine.score) fine = { size, x: hit.x, y: hit.y, score: hit.score };
  }
  if (fine.score < MIN_MATCH_SCORE) return null;
  const position = { x: left + fine.x, y: top + fine.y, width: fine.size, height: fine.size };
  const edges = edgeScore(image, await engine.getAlphaMap(fine.size), position);
  if (edges < MIN_EDGE_SCORE) return null;
  return {
    match: { position, score: fine.score, edgeScore: edges, atGeminiSpot: isGeminiSpot(image.width, image.height, position) },
    drawn: isBrighterThanMark(image, await engine.getAlphaMap(fine.size), position),
  };
}

/** Colour difference per channel that still counts as the same flat bar (JPEG noise is a few levels). */
const BAR_TOLERANCE = 6;
/** Fewer flat rows than this are a picture's own border, not a screenshot's bar. */
const MIN_BAR_ROWS = 24;

/**
 * Where the picture ends above a flat bar along the bottom, as in a phone screenshot, or null when
 * there is no such bar. Only the right quarter of each row is read: that is where the mark's
 * corner is, and it keeps clear of the navigation pill in the middle of the bar.
 */
export function pictureBottomAboveBar(image: PixelImageData): number | null {
  const from = Math.floor(image.width * 0.75);
  const reference = ((image.height - 1) * image.width + from) * 4;
  let bottom = image.height;
  for (let y = image.height - 1; y >= 0; y -= 1) {
    let flat = true;
    for (let x = from; x < image.width && flat; x += 1) {
      const index = (y * image.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        if (Math.abs(image.data[index + channel] - image.data[reference + channel]) > BAR_TOLERANCE) flat = false;
      }
    }
    if (!flat) break;
    bottom = y;
  }
  return image.height - bottom >= MIN_BAR_ROWS && bottom >= MIN_BAR_ROWS ? bottom : null;
}

/**
 * The corner search for a phone screenshot: the picture ends above a flat bar, so its own
 * bottom-right corner is searched, with the same bars and evidence as any picture's corner.
 * Null when there is no bar or no convincing match.
 */
export async function locateMarkAboveBar(image: PixelImageData): Promise<TemplateMatch | null> {
  const bottom = pictureBottomAboveBar(image);
  if (bottom === null) return null;
  // Rows are stored top to bottom, so the picture without its bar is a prefix of the same pixels.
  return locateMarkByTemplate({ width: image.width, height: bottom, data: image.data.subarray(0, bottom * image.width * 4) });
}

/** Shorter bands are toolbars, text lines and buttons, not a picture. */
const MIN_FRAME_SIDE = 200;
/** A screenshot shows one picture, sometimes a few; only the tallest bands are searched. */
const MAX_FRAMES = 3;
/** Frame edges are found by colour, so tiny look-alikes at a slightly wrong edge are not trusted. */
const FRAME_MIN_MARK = 24;
const FRAME_MIN_SCORE = 0.7;

interface Frame { left: number; top: number; width: number; height: number }

/**
 * Pictures shown inside a screenshot, such as a chat app with buttons and text under the picture.
 * Rows of one flat colour across the whole width separate the picture from what is above and below
 * it, and columns of that same colour are its side margins. Tallest first; empty when the image has
 * no such rows.
 */
export function framedPictures(image: PixelImageData): Frame[] {
  const { width, height, data } = image;
  const near = (a: number, b: number) => {
    for (let channel = 0; channel < 3; channel += 1) if (Math.abs(data[a + channel] - data[b + channel]) > BAR_TOLERANCE) return false;
    return true;
  };
  const flatRow = (y: number) => {
    const start = y * width * 4;
    for (let x = 2; x < width; x += 2) if (!near(start + x * 4, start)) return false;
    return true;
  };
  const bands: Array<{ top: number; bottom: number }> = [];
  let top = -1;
  for (let y = 0; y <= height; y += 1) {
    if (y < height && !flatRow(y)) {
      if (top < 0) top = y;
    } else if (top >= 0) {
      if (y - top >= MIN_FRAME_SIDE && y - top < height) bands.push({ top, bottom: y });
      top = -1;
    }
  }
  bands.sort((a, b) => (b.bottom - b.top) - (a.bottom - a.top));

  const frames: Frame[] = [];
  for (const band of bands.slice(0, MAX_FRAMES)) {
    // The flat row next to the band gives the colour behind the picture.
    const behind = (band.top > 0 ? band.top - 1 : band.bottom) * width * 4;
    const marginColumn = (x: number) => {
      let same = 0;
      let seen = 0;
      for (let y = band.top; y < band.bottom; y += 4) {
        if (near((y * width + x) * 4, behind)) same += 1;
        seen += 1;
      }
      return same / seen > 0.97;
    };
    let left = 0;
    let right = width;
    while (right > 0 && marginColumn(right - 1)) right -= 1;
    while (left < right && marginColumn(left)) left += 1;
    if (right - left >= MIN_FRAME_SIDE) frames.push({ left, top: band.top, width: right - left, height: band.bottom - band.top });
  }
  return frames;
}

/**
 * The corner search inside each picture a screenshot shows. The mark must sit where Gemini puts it
 * in that picture, which is what tells it from the app's own icons. Null without a convincing match.
 */
export async function locateMarkInFrames(image: PixelImageData): Promise<TemplateMatch | null> {
  let best: TemplateMatch | null = null;
  for (const frame of framedPictures(image)) {
    const data = new Uint8ClampedArray(frame.width * frame.height * 4);
    for (let y = 0; y < frame.height; y += 1) {
      const from = ((frame.top + y) * image.width + frame.left) * 4;
      data.set(image.data.subarray(from, from + frame.width * 4), y * frame.width * 4);
    }
    const match = await locateMarkByTemplate({ width: frame.width, height: frame.height, data });
    if (!match || match.score < FRAME_MIN_SCORE || match.position.width < FRAME_MIN_MARK) continue;
    if (!isGeminiPlacement(frame.width, frame.height, match.position)) continue;
    if (best && best.score >= match.score) continue;
    best = { ...match, position: { ...match.position, x: match.position.x + frame.left, y: match.position.y + frame.top } };
  }
  return best;
}

function gradientMagnitude(plane: Float32Array, size: number): Float32Array {
  const out = new Float32Array(size * size);
  for (let y = 1; y < size - 1; y += 1) {
    for (let x = 1; x < size - 1; x += 1) {
      const i = y * size + x;
      out[i] = Math.hypot(plane[i + 1] - plane[i - 1], plane[i + size] - plane[i - size]);
    }
  }
  return out;
}

/** Correlation between the patch's edge strength and the template's edge strength. */
export function edgeScore(image: PixelImageData, alpha: Float32Array, position: Position): number {
  const size = position.width;
  const patch = gradientMagnitude(luminancePlane(image, position.x, position.y, size, size), size);
  const template = centered(gradientMagnitude(alpha, size));
  let mean = 0;
  for (const value of patch) mean += value;
  mean /= patch.length;
  let dot = 0;
  let variance = 0;
  for (let i = 0; i < patch.length; i += 1) {
    dot += (patch[i] - mean) * template.values[i];
    variance += (patch[i] - mean) ** 2;
  }
  return variance > 1e-6 && template.norm > 0 ? dot / (template.norm * Math.sqrt(variance)) : 0;
}

/**
 * Whether the original shows the sparkle at `position` at all. A real mark, even a faint
 * JPEG-softened one, matches both its outline (0.3+) and its filled shape (0.5+). Phantom
 * catalog matches on clean pictures or UI screenshots match one at most, by chance
 * (seen: outline 0.12 with shape 0.02, outline 0.1 with shape 0.45).
 */
export async function hasMarkEvidence(image: PixelImageData, position: Position, variant?: string | null): Promise<boolean> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > image.width || position.y + position.height > image.height) return true;
  const standard = await (await getEngine()).getAlphaMap(position.width);
  const alpha = await catalogAlphaMap(position.width, variant);
  if (isBrighterThanMark(image, alpha, position)) return false;
  if (alpha !== standard && isOutlineVariant(variant)) {
    // The outline maps are thin strokes, which the bars below were not set for. A find that shows
    // the filled sparkle still counts as before; otherwise the outline must clear both bars with
    // its own polarity and pass the faint-mark test as well.
    const filled = shapeScore(image, standard, position);
    if (edgeScore(image, standard, position) >= 0.2 && Math.abs(filled) >= 0.3) return true;
    if (faintMarkEvidence(image, standard, position, filled)) return true;
    const stroke = shapeScore(image, alpha, position);
    return edgeScore(image, alpha, position) >= 0.2 && stroke >= 0.3 && faintMarkEvidence(image, alpha, position, stroke);
  }
  const shape = shapeScore(image, alpha, position);
  if (edgeScore(image, alpha, position) >= 0.2 && Math.abs(shape) >= 0.3) return true;
  return faintMarkEvidence(image, alpha, position, shape);
}

const isOutlineVariant = (variant?: string | null) => variant === 'outline-light' || variant === 'outline-dark';

/**
 * The alpha map a catalog find was made with. The engine's variants each exist at one size (the
 * newer mark and its outline forms at 96px, the small newer mark at 36px); any other find is
 * judged against the standard sparkle, which the newer mark matches in shape.
 */
async function catalogAlphaMap(size: number, variant?: string | null): Promise<Float32Array> {
  const engine = await getEngine();
  if (size === 96 && (variant === '20260520' || isOutlineVariant(variant))) return engine.getAlphaMap(`96-${variant}` as unknown as number);
  if (size === 36 && variant === 'v2') return engine.getAlphaMap('36-v2' as unknown as number);
  return engine.getAlphaMap(size);
}

/** Signed edge agreement a faint mark reaches; clean pictures stay under ~0.04 at Gemini's spots. */
const FAINT_MARK_GRADIENT = 0.12;
/** After an exact removal, a real mark's edges are gone (|residual| under this). */
const FAINT_MARK_CLEARED = 0.1;

/**
 * A white mark on a near-white background, crossed by text or ruled lines, is faint: the busy
 * edges around it pull its outline score under the usual bar. It still brightens the picture
 * along every sparkle edge (positive signed gradient agreement), and an exact removal at full
 * opacity cancels those edges. A phantom match on a clean picture does neither: its signed
 * agreement is near zero, and the removal paints a dark sparkle in.
 */
function faintMarkEvidence(image: PixelImageData, alpha: Float32Array, position: Position, shape: number): boolean {
  if (shape < 0.25 || signedGradientResidual(image, alpha, position) < FAINT_MARK_GRADIENT) return false;
  const window = windowAround(image, position);
  const removed = removeRepeatedWatermarkLayers(window.image, alpha, window.position, { alphaGain: 1, maxPasses: 1 }) as { imageData: PixelImageData; passCount: number };
  return removed.passCount > 0 && Math.abs(signedGradientResidual(removed.imageData, alpha, window.position)) <= FAINT_MARK_CLEARED;
}

/** Shape correlation of the original with the calibrated sparkle at `position` (how well it explains the pixels). */
export async function markScore(image: PixelImageData, position: Position, variant?: string | null): Promise<number> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > image.width || position.y + position.height > image.height) return 0;
  return shapeScore(image, await catalogAlphaMap(position.width, variant), position);
}

/** An outline score at or above this after removal means a visible ring is left (clean removals: ~0.05-0.22). */
export const OUTLINE_RESIDUAL_SCORE = 0.3;

/**
 * How strongly the sparkle's outline still shows at `position` after removal. Resizing
 * blurs a near-opaque mark's edges, and the exact reverse solve then amplifies those
 * errors into a thin ring that the filled-shape residual check does not see.
 */
export async function outlineResidual(image: PixelImageData, position: Position): Promise<number> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > image.width || position.y + position.height > image.height) return 0;
  return edgeScore(image, await (await getEngine()).getAlphaMap(position.width), position);
}

function shapeScore(image: PixelImageData, alpha: Float32Array, position: Position): number {
  const plane = luminancePlane(image, position.x, position.y, position.width, position.height);
  const { values, norm } = centered(alpha);
  let mean = 0;
  for (const value of plane) mean += value;
  mean /= plane.length;
  let dot = 0;
  let variance = 0;
  for (let i = 0; i < plane.length; i += 1) {
    dot += (plane[i] - mean) * values[i];
    variance += (plane[i] - mean) ** 2;
  }
  return variance > 1e-6 && norm > 0 ? dot / (norm * Math.sqrt(variance)) : 0;
}

/**
 * Removes a mark the catalog missed. Returns a result shaped like the engine's,
 * so the normal residual check and MI-GAN repair can follow, or null.
 */
export async function removeMarkByTemplateSearch(image: PixelImageData): Promise<ImageDataRemovalResult | null> {
  // Prefer the tighter, faster corner refinement when it applies; otherwise use
  // the full-image memory-template scan.
  const corner = await locateMarkByTemplate(image);
  return removeMarkAt(image, corner ?? await locateMarkAnywhereByTemplate(image));
}

/** The app's own solve is only trusted at Gemini's spot, at a match that leaves no doubt about shape and outline. */
const SOLVE_MIN_SCORE = 0.85;
const SOLVE_MIN_EDGE = 0.5;
/** A channel this far under zero cannot have been the picture: the opacity or the place is wrong. */
const SOLVE_CLIP_LEVELS = 14;
/** Share of channels that may fall that far under zero; JPEG noise around the outline accounts for a few. */
const SOLVE_MAX_CLIPPED = 0.04;

/**
 * Reverses the blend directly: `(pixel - 255 a) / (1 - a)`. The opacity is the one that leaves no
 * sparkle edges, light or dark, before clamping; the result is refused when edges remain or when it
 * would need colours darker than black.
 */
function solveExactly(image: PixelImageData, alpha: Float32Array, position: Position): { gain: number; imageData: PixelImageData } | null {
  const size = position.width;
  const at = (x: number, y: number) => ((position.y + y) * image.width + position.x + x) * 4;
  const unblend = (value: number, opacity: number) => (value - 255 * opacity) / (1 - opacity);
  // The strength of sparkle edges left at a gain, on unclamped luminance.
  const leftover = (gain: number) => {
    const plane = luminancePlane(image, position.x, position.y, size, size);
    for (let i = 0; i < plane.length; i += 1) plane[i] = unblend(plane[i], Math.min(0.95, alpha[i] * gain));
    return planeAgreement(plane, alpha, size).levels;
  };
  let best = { gain: 1, levels: Infinity };
  for (let step = 40; step <= 115; step += 1) {
    const levels = Math.abs(leftover(step / 100));
    if (levels < best.levels) best = { gain: step / 100, levels };
  }
  if (best.levels > GAIN_RESIDUAL_LEVELS) return null;

  const data = new Uint8ClampedArray(image.data);
  let clipped = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const opacity = Math.min(0.95, alpha[y * size + x] * best.gain);
      for (let channel = 0; channel < 3; channel += 1) {
        const value = unblend(image.data[at(x, y) + channel], opacity);
        if (value < -SOLVE_CLIP_LEVELS) clipped += 1;
        data[at(x, y) + channel] = value;
      }
    }
  }
  if (clipped > size * size * 3 * SOLVE_MAX_CLIPPED) return null;
  return { gain: best.gain, imageData: { width: image.width, height: image.height, data } };
}

/** Reverse-alpha removal at a located match with the best-fitting opacity. */
export async function removeMarkAt(image: PixelImageData, match: TemplateMatch | null): Promise<ImageDataRemovalResult | null> {
  if (!match) return null;
  const alpha = await (await getEngine()).getAlphaMap(match.position.width);

  let best: { gain: number; residual: number; imageData: PixelImageData } | null = null;
  let refused = false;
  for (let gain = 0.5; gain <= 1.5001; gain += 0.05) {
    const pass = removeRepeatedWatermarkLayers(image, alpha, match.position, { alphaGain: gain, maxPasses: 1 }) as { imageData: PixelImageData; passCount: number };
    if (!pass.passCount) refused = true;
    const residual = Math.abs(shapeScore(pass.imageData, alpha, match.position));
    if (!best || residual < best.residual) best = { gain, residual, imageData: pass.imageData };
  }
  // The engine hands the picture back untouched when the result would be near black or flat, which
  // is exactly right for a mark on a dark or plain picture.
  const own = refused && match.atGeminiSpot && match.score >= SOLVE_MIN_SCORE && match.edgeScore >= SOLVE_MIN_EDGE ? solveExactly(image, alpha, match.position) : null;
  if (own) {
    const residual = Math.abs(shapeScore(own.imageData, alpha, match.position));
    if (!best || best.residual > MAX_RESIDUAL_SCORE || residual < best.residual) best = { ...own, residual: Math.min(residual, MAX_RESIDUAL_SCORE) };
  }
  if (!best || best.residual > MAX_RESIDUAL_SCORE) return null;

  const meta = {
    applied: true,
    skipReason: null,
    size: match.position.width,
    position: match.position,
    config: null,
    detection: { adaptiveConfidence: match.score, originalSpatialScore: match.score, processedSpatialScore: best.residual },
    source: 'gemclean-template-search',
    decisionTier: 'template-search',
    alphaGain: Number(best.gain.toFixed(2)),
    passCount: 1,
    attemptedPassCount: 1,
    passStopReason: null,
    qualityStatus: 'clean',
    selectionConfidence: match.score,
  };
  return {
    imageData: { width: image.width, height: image.height, data: new Uint8ClampedArray(best.imageData.data) },
    meta: meta as unknown as WatermarkMeta,
  };
}

/**
 * How the picture's luminance gradient lines up with the sparkle's alpha gradient. A leftover
 * mark is brighter along the sparkle, so it agrees (positive); an over-correction leaves a dark
 * sparkle and disagrees (negative). Gradients ignore the background's own brightness under the
 * mark, which fools a filled-shape score when the photo happens to be lighter there.
 * `correlation` is scale-free; `levels` is the leftover's strength in luminance levels at full
 * opacity, so a near-flat corner with a tiny leftover is not mistaken for a visible one.
 */
function gradientAgreement(image: PixelImageData, alpha: Float32Array, position: Position): { correlation: number; levels: number } {
  return planeAgreement(luminancePlane(image, position.x, position.y, position.width, position.width), alpha, position.width);
}

function planeAgreement(plane: Float32Array, alpha: Float32Array, size: number): { correlation: number; levels: number } {
  let dot = 0;
  let alphaNorm = 0;
  let planeNorm = 0;
  for (let y = 1; y < size - 1; y += 1) {
    for (let x = 1; x < size - 1; x += 1) {
      const i = y * size + x;
      const ax = alpha[i + 1] - alpha[i - 1];
      const ay = alpha[i + size] - alpha[i - size];
      const px = plane[i + 1] - plane[i - 1];
      const py = plane[i + size] - plane[i - size];
      dot += ax * px + ay * py;
      alphaNorm += ax * ax + ay * ay;
      planeNorm += px * px + py * py;
    }
  }
  if (alphaNorm <= 0) return { correlation: 0, levels: 0 };
  return { correlation: planeNorm > 1e-6 ? dot / Math.sqrt(alphaNorm * planeNorm) : 0, levels: dot / alphaNorm };
}

/** Brightness, in levels at full opacity, a full-strength removal may leave; a real mark leaves about none. */
const MAX_OVERSHOOT_LEVELS = 40;

/**
 * True when the shape at `position` is brighter than Gemini's see-through white mark can make it: a
 * full-strength removal would still leave a clear light sparkle. That is a drawn star, not the mark.
 */
function isBrighterThanMark(image: PixelImageData, alpha: Float32Array, position: Position): boolean {
  const data = new Uint8ClampedArray(position.width * position.height * 4);
  for (let y = 0; y < position.height; y += 1) {
    for (let x = 0; x < position.width; x += 1) {
      const from = ((position.y + y) * image.width + position.x + x) * 4;
      const to = (y * position.width + x) * 4;
      const opacity = Math.min(0.95, alpha[y * position.width + x]);
      for (let channel = 0; channel < 3; channel += 1) data[to + channel] = (image.data[from + channel] - 255 * opacity) / (1 - opacity);
    }
  }
  const solved = { width: position.width, height: position.height, data };
  return gradientAgreement(solved, alpha, { ...position, x: 0, y: 0 }).levels > MAX_OVERSHOOT_LEVELS;
}

/** How much of the mark's edge strength is still there after removal: 0 is none, 1 is all of it. */
export async function traceLeft(original: PixelImageData, cleaned: PixelImageData, position: Position): Promise<number> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > original.width || position.y + position.height > original.height) return 0;
  const alpha = await (await getEngine()).getAlphaMap(position.width);
  const before = gradientAgreement(original, alpha, position).levels;
  const after = gradientAgreement(cleaned, alpha, position).levels;
  // A trace under this many levels cannot be seen, whatever share of a faint mark it is.
  return before > 0 && Math.abs(after) > GAIN_RESIDUAL_LEVELS ? after / before : 0;
}

/** Signed edge agreement with the sparkle: positive for a leftover mark, negative for a dark ghost. */
export function signedGradientResidual(image: PixelImageData, alpha: Float32Array, position: Position): number {
  return gradientAgreement(image, alpha, position).correlation;
}

/** A leftover (light sparkle) or ghost (dark sparkle) this strong, in luminance levels at full opacity, is visible. */
const GAIN_RESIDUAL_LEVELS = 6;
/**
 * The looser bound a full-opacity solve must meet to replace the engine's lower or higher gain.
 * JPEG softens the sparkle's edges, which biases the edge measure by a few levels at the right gain.
 */
const FULL_OPACITY_LEVELS = 12;
/** The re-solved result must line up with the sparkle at most this much. */
const GAIN_RESIDUAL_LIMIT = 0.1;
/** A re-solve may not sharpen the sparkle's outline by more than this. */
const GAIN_OUTLINE_SLACK = 0.05;

interface SolveWindow { image: PixelImageData; position: Position; left: number; top: number }

/** A copy of the mark plus one mark width around it, so repeated solves never clone the whole picture. */
function windowAround(image: PixelImageData, position: Position): SolveWindow {
  const pad = position.width;
  const left = Math.max(0, position.x - pad);
  const top = Math.max(0, position.y - pad);
  const width = Math.min(image.width, position.x + position.width + pad) - left;
  const height = Math.min(image.height, position.y + position.height + pad) - top;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const from = ((top + y) * image.width + left) * 4;
    data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return { image: { width, height, data }, position: { ...position, x: position.x - left, y: position.y - top }, left, top };
}

/** The full picture with the solved window pasted back in. */
function pasteWindow(image: PixelImageData, window: SolveWindow, solved: PixelImageData): PixelImageData {
  const data = new Uint8ClampedArray(image.data);
  for (let y = 0; y < solved.height; y += 1) {
    data.set(solved.data.subarray(y * solved.width * 4, (y + 1) * solved.width * 4), ((window.top + y) * image.width + window.left) * 4);
  }
  return { width: image.width, height: image.height, data };
}

/**
 * Re-checks the opacity the catalog removed the mark with. Gemini stamps its sparkle at full
 * opacity, but the engine sometimes solves at another gain: above 1 when the photo under the mark
 * is lighter than its surroundings, which leaves a dark ghost of the sparkle, or below 1 when text
 * crosses the mark, which leaves part of it. The removal is redone at full opacity when that shows
 * no light or dark sparkle; otherwise, if the engine's result shows a clear one, at the gain that
 * clears it. Neither may sharpen the sparkle's outline.
 */
export async function refineRemovalGain(original: PixelImageData, removed: ImageDataRemovalResult): Promise<ImageDataRemovalResult> {
  const meta = removed.meta as WatermarkMeta & { alphaGain?: number; config?: { alphaVariant?: string } | null };
  const position = meta.position as Position | null;
  if (!meta.applied || !position || position.width !== position.height || position.width < MIN_SIZE) return removed;
  if (position.x < 1 || position.y < 1 || position.x + position.width >= original.width || position.y + position.height >= original.height) return removed;
  const variant = meta.config?.alphaVariant;
  if (variant && variant !== '20260520') return removed;
  const engine = await getEngine();
  const alpha = await engine.getAlphaMap((variant ? `${position.width}-${variant}` : position.width) as number);
  if (!alpha || alpha.length !== position.width * position.width) return removed;

  const window = windowAround(original, position);
  // The solver hands the picture back unchanged when a gain would clip or flatten it.
  const solve = (gain: number) => {
    const pass = removeRepeatedWatermarkLayers(window.image, alpha, window.position, { alphaGain: gain, maxPasses: 1 }) as { imageData: PixelImageData; passCount: number };
    return pass.passCount ? pass.imageData : null;
  };
  const engineOutline = edgeScore(removed.imageData as PixelImageData, alpha, position);
  // On a flat or near-black corner a solve's leftover is a few levels of noise, and the scale-free
  // correlation of that noise means nothing; there the strength in levels alone decides.
  const clean = (image: PixelImageData, levels: number, needAlignment: boolean) => {
    const agreement = gradientAgreement(image, alpha, window.position);
    return (!needAlignment || Math.abs(agreement.correlation) <= GAIN_RESIDUAL_LIMIT)
      && Math.abs(agreement.levels) <= levels
      && edgeScore(image, alpha, window.position) <= engineOutline + GAIN_OUTLINE_SLACK;
  };
  const redo = (gain: number, solved: PixelImageData): ImageDataRemovalResult => ({
    imageData: pasteWindow(original, window, solved),
    meta: { ...meta, alphaGain: gain, source: `${meta.source ?? 'catalog'}+gain-refined` } as unknown as WatermarkMeta,
  });

  if (Math.abs((meta.alphaGain ?? 1) - 1) > 0.01) {
    const full = solve(1);
    if (full && clean(full, FULL_OPACITY_LEVELS, false)) return redo(1, full);
  }

  const current = gradientAgreement(removed.imageData as PixelImageData, alpha, position);
  if (Math.abs(current.levels) <= GAIN_RESIDUAL_LEVELS) return removed;
  let best: { gain: number; levels: number; imageData: PixelImageData } | null = null;
  for (let step = 12; step <= 30; step += 1) {
    const gain = step / 20;
    const solved = solve(gain);
    if (!solved) continue;
    const { levels } = gradientAgreement(solved, alpha, window.position);
    if (!best || Math.abs(levels) < Math.abs(best.levels)) best = { gain, levels, imageData: solved };
  }
  if (!best || Math.abs(best.levels) >= Math.abs(current.levels) / 2 || !clean(best.imageData, GAIN_RESIDUAL_LEVELS, true)) return removed;
  return redo(best.gain, best.imageData);
}
