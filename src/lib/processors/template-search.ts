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
 * accepted where Gemini puts them. Gemini's right and bottom margins are 0.67x or ~1.85x the mark
 * size, and resizing keeps those ratios. Phone screenshots keep the right edge but may crop or pad
 * the bottom, so only the right margin has a lower bound.
 */
const PLACEMENT_CHECK_BELOW = 32;
const MIN_RIGHT_MARGIN_RATIO = 0.5;
const MAX_MARGIN_RATIO = 2.4;

/** True when a mark at `position` sits where Gemini places its sparkle. */
export function isGeminiPlacement(width: number, height: number, position: Position): boolean {
  const right = width - position.x - position.width;
  const bottom = height - position.y - position.height;
  return right >= position.width * MIN_RIGHT_MARGIN_RATIO
    && right <= position.width * MAX_MARGIN_RATIO
    && bottom >= 0
    && bottom <= position.width * MAX_MARGIN_RATIO;
}
const MAX_SIZE = 112;
const ANYWHERE_COARSE_SCALE = 4;
const ANYWHERE_SIZE_STEP = 8;
const ANYWHERE_TOP_CANDIDATES = 24;

interface Position { x: number; y: number; width: number; height: number }

export interface TemplateMatch {
  position: Position;
  score: number;
  edgeScore: number;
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
      if (hit.score < MIN_MATCH_SCORE) continue;
      const position = { x: left + hit.x, y: top + hit.y, width: size, height: size };
      const edges = edgeScore(image, await engine.getAlphaMap(size), position);
      if (edges < MIN_EDGE_SCORE) continue;
      if (!best || hit.score > best.score) best = { position, score: hit.score, edgeScore: edges };
    }
  }
  return best;
}

/** Finds the best sparkle match in the bottom-right corner, or null when none is convincing. */
export async function locateMarkByTemplate(image: PixelImageData): Promise<TemplateMatch | null> {
  const engine = await getEngine();
  const region = Math.min(320, Math.floor(Math.min(image.width, image.height) * 0.3));
  if (region < MIN_SIZE + 8) return null;
  const left = image.width - region;
  const top = image.height - region;
  const full = luminancePlane(image, left, top, region, region);

  // Coarse pass: small sizes at full resolution, larger ones at half resolution.
  const fullTable = integrals(full, region, region);
  let coarse = { size: 0, x: 0, y: 0, score: -1 };
  // The region is anchored to the bottom-right corner, so its own size stands in for the image's.
  const placed = (size: number) => size < PLACEMENT_CHECK_BELOW
    ? (x: number, y: number) => isGeminiPlacement(region, region, { x, y, width: size, height: size })
    : undefined;
  for (let size = MIN_SIZE; size < HALF_RES_MIN_SIZE; size += 3) {
    const hit = bestPosition(full, region, region, await engine.getAlphaMap(size), size, [0, region], [0, region], fullTable, placed(size));
    if (hit.score > coarse.score) coarse = { size, x: hit.x, y: hit.y, score: hit.score };
  }
  const half = downsample2(full, region, region);
  const halfTable = integrals(half.plane, half.width, half.height);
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
  return { position, score: fine.score, edgeScore: edges };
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
export async function hasMarkEvidence(image: PixelImageData, position: Position): Promise<boolean> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > image.width || position.y + position.height > image.height) return true;
  const alpha = await (await getEngine()).getAlphaMap(position.width);
  const shape = shapeScore(image, alpha, position);
  if (edgeScore(image, alpha, position) >= 0.2 && Math.abs(shape) >= 0.3) return true;
  return faintMarkEvidence(image, alpha, position, shape);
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
export async function markScore(image: PixelImageData, position: Position): Promise<number> {
  if (position.width !== position.height || position.x < 0 || position.y < 0
    || position.x + position.width > image.width || position.y + position.height > image.height) return 0;
  return shapeScore(image, await (await getEngine()).getAlphaMap(position.width), position);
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

/** Reverse-alpha removal at a located match with the best-fitting opacity. */
export async function removeMarkAt(image: PixelImageData, match: TemplateMatch | null): Promise<ImageDataRemovalResult | null> {
  if (!match) return null;
  const engine = await getEngine();
  const alpha = await engine.getAlphaMap(match.position.width);

  let best: { gain: number; residual: number; imageData: PixelImageData } | null = null;
  for (let gain = 0.5; gain <= 1.5001; gain += 0.05) {
    const pass = removeRepeatedWatermarkLayers(image, alpha, match.position, { alphaGain: gain, maxPasses: 1 }) as { imageData: PixelImageData };
    const residual = Math.abs(shapeScore(pass.imageData, alpha, match.position));
    if (!best || residual < best.residual) best = { gain, residual, imageData: pass.imageData };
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
  const size = position.width;
  const plane = luminancePlane(image, position.x, position.y, size, size);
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
