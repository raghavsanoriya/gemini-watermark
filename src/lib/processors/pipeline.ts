import { removeWatermarkFromImageDataSync } from '@pilio/gemini-watermark-remover/image-data';
import type { ImageDataRemovalResult } from '@pilio/gemini-watermark-remover';
import {
  hasDestructiveRemovalDamage,
  repairDetectedResidual,
  tryPanoramaImageFallback,
  type ExtendedMeta,
  type PixelImageData,
} from './image-panorama-fallback';
import { lamaModel, type LamaSessionFactory } from './lama-inpaint';
import { miganModel, repairWithModel, type MiganRequest, type MiganSessionFactory } from './migan-inpaint';
import type { RepairQuality } from '@/types/media';

/** Marks this small always get an MI-GAN pass after the reverse solve. */
const TINY_MARK_SIZE = 18;
/** The sizes Gemini stamps its sparkle at (0.5K/1K pictures and 2K/4K pictures). */
const GEMINI_MARK_SIZES = new Set([48, 96]);
/** Every size the catalog has an entry for, the smaller new mark included. */
const CATALOG_SIZES = [36, 48, 96];
/** A corner match this strong in both shape and outline is a real mark, not a look-alike. */
const CLEAR_MARK_SCORE = 0.9;
const CLEAR_MARK_EDGE = 0.5;

/**
 * An unmistakable Gemini mark where Gemini places it, safe to remove without the catalog. Either a
 * standard size, or clearly another one: a resized picture's mark, which the catalog has no entry
 * for and can spend 15 s relocating. A few pixels off a standard size, the catalog knows better.
 */
function isClearMark(image: { width: number; height: number }, match: TemplateMatch): boolean {
  const { width } = match.position;
  return (GEMINI_MARK_SIZES.has(width) || CATALOG_SIZES.every((size) => Math.abs(size - width) > 3))
    && match.score >= CLEAR_MARK_SCORE
    && match.edgeScore >= CLEAR_MARK_EDGE
    && isGeminiPlacement(image.width, image.height, match.position);
}
import {
  hasMarkEvidence,
  isGeminiPlacement,
  locateMarkAboveBar,
  locateMarkAnywhereByTemplate,
  locateMarkInFrames,
  markScore,
  outlineResidual,
  OUTLINE_RESIDUAL_SCORE,
  refineRemovalGain,
  removeMarkAt,
  searchCorner,
  traceLeft,
  type TemplateMatch,
} from './template-search';

type Box = { x: number; y: number; width: number; height: number };

function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.min(a.width * a.height, b.width * b.height);
}

export interface CleanImageOptions {
  /** Loads the MI-GAN model; omitted in the browser, where the bundled loader is used. */
  miganSessionFactory?: MiganSessionFactory;
  /** Called when the optional MI-GAN repair fails (the pipeline then falls back). */
  onMiganError?: (error: unknown) => void;
  /** 'best' tries the larger LaMa model first and falls back to MI-GAN if it cannot run or is rejected. */
  quality?: RepairQuality;
  /** Loads LaMa; omitted in the browser, where the self-hosted model is downloaded. */
  lamaSessionFactory?: LamaSessionFactory;
  /** Called when the LaMa repair fails to load or run (MI-GAN is tried next). */
  onLamaError?: (error: unknown) => void;
  /** Stops the work between stages once aborted, so an abandoned request does not hold up the next one. */
  signal?: AbortSignal;
  /**
   * Time after which no further slow search is started. The work already done is kept: a mark that
   * was found is still removed, and a picture without one is reported as such.
   */
  budgetMs?: number;
}

/**
 * A mark whose edges keep this share of their strength after removal, light or dark, is still plain to
 * see. Measured on 190 removals: the visibly poor ones reach 0.7-1.9, good ones stay under 0.36.
 */
const VISIBLE_TRACE = 0.5;

/** Whether part of a removed mark, or a dark ghost of it, may still show in the result. */
export function isTraceVisible(meta: unknown): boolean {
  const { traceLeft: left } = meta as { traceLeft?: number };
  return typeof left === 'number' && Math.abs(left) >= VISIBLE_TRACE;
}

/** What a caller can ask between stages: whether to stop, and whether there is time for another search. */
interface Clock { checkpoint: () => Promise<void>; timeLeft: () => boolean }

function startClock({ signal, budgetMs = Infinity }: CleanImageOptions): Clock {
  const started = performance.now();
  return {
    checkpoint: async () => {
      if (!signal) return;
      // The stages are long and synchronous; an abort only arrives when the event loop gets a turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    },
    timeLeft: () => performance.now() - started < budgetMs,
  };
}

const MAX_MARKS_PER_IMAGE = 4;

interface Position {
  x: number;
  y: number;
  width: number;
  height: number;
}

function overlapsKnownMark(position: Position, known: Position[]): boolean {
  return known.some((item) => {
    const left = Math.max(position.x, item.x);
    const top = Math.max(position.y, item.y);
    const right = Math.min(position.x + position.width, item.x + item.width);
    const bottom = Math.min(position.y + position.height, item.y + item.height);
    const overlap = Math.max(0, right - left) * Math.max(0, bottom - top);
    const smaller = Math.min(position.width * position.height, item.width * item.height);
    return smaller > 0 && overlap / smaller >= 0.5;
  });
}

/**
 * The full GemClean image pipeline, shared by the browser worker and the server:
 * calibrated reverse-alpha removal, a measured residual check, MI-GAN content-aware
 * repair when a leftover is visible, and Telea only as a fallback for clipped output.
 */
async function cleanOneMark(
  input: PixelImageData,
  options: CleanImageOptions,
  clock: Clock,
  followUp: boolean,
): Promise<ImageDataRemovalResult> {
  const original = { width: input.width, height: input.height, data: new Uint8ClampedArray(input.data) };
  const copy = (): PixelImageData => ({ width: original.width, height: original.height, data: new Uint8ClampedArray(original.data) });
  const runCatalog = (adaptiveMode: 'never' | 'auto') => removeWatermarkFromImageDataSync(copy(), {
    adaptiveMode,
    aggressiveLocatedFallback: true,
    locatedAggressiveRemoval: true,
  });
  // The wider searches only run if the corner search finds no clear mark.
  const cornerFound = await searchCorner(original);
  /** A sparkle drawn in the picture sits in the corner: the catalog would only find that one. */
  const drawnStar = cornerFound?.drawn ?? false;
  const corner = drawnStar ? null : cornerFound?.match ?? null;
  let searched: TemplateMatch | null | undefined;
  const search = async () => {
    if (searched !== undefined) return searched;
    // A screenshot shows the picture above a flat bar, or framed by an app's own buttons and text.
    // Its own corner is searched before the whole image, where a mark must be near-perfect to count.
    searched = corner ?? await locateMarkAboveBar(original) ?? await locateMarkInFrames(original);
    if (!searched) {
      await clock.checkpoint();
      searched = await locateMarkAnywhereByTemplate(original);
    }
    return searched;
  };

  type Located = { located: ImageDataRemovalResult; result: ImageDataRemovalResult };
  const fromSearch = async (match: TemplateMatch | null): Promise<Located | null> => {
    const removed = await removeMarkAt(original, match);
    return removed ? { located: removed, result: repairDetectedResidual(original, removed) } : null;
  };

  /**
   * Accepts a catalog removal only if the original supports it. The catalog can "validate" a
   * mark where the picture shows none (e.g. a 108px match on an already-clean image), and the
   * reverse solve then paints a dark sparkle in; a real mark always leaves its outline and shape.
   * It can also "validate" a standard-size mark in the wrong place on a resized image, so the
   * free search is consulted: if the two disagree on position or size, the better fit wins,
   * provided the full-image template match is stronger.
   */
  const acceptCatalog = async (found: ImageDataRemovalResult): Promise<Located | null> => {
    const box = found.meta.position;
    if (!found.meta.applied) return null;
    // Judged against the alpha map the catalog found it with (the newer mark and its outline forms).
    const variant = (found.meta as { config?: { alphaVariant?: string } | null }).config?.alphaVariant;
    if (box && !(await hasMarkEvidence(original, box, variant))) return null;
    const match = box ? await search() : null;
    const disagree = !!match && !!box && (
      overlap(box, match.position) < 0.5
      || Math.max(box.width, match.position.width) / Math.min(box.width, match.position.width) > 1.15
      // Gemini's own marks are 48px or 96px. Any other catalog size is the engine's local guess,
      // and even 2px off matters: a 50px solve of a 48px mark leaves its outline, and the repair
      // that follows paints a visible patch over a flat corner. A standard-size catalog match is
      // kept, because the search does not know the newer 2K mark shape and fits it at the wrong size.
      || (!GEMINI_MARK_SIZES.has(box.width) && box.width !== match.position.width)
    );
    if (disagree && match && box
      && match.score > (await markScore(original, box, variant)) + 0.05) {
      const better = await fromSearch(match);
      if (better) return better;
    }
    return { located: found, result: repairDetectedResidual(original, found) };
  };

  // Fastest first: an unmistakable standard mark where Gemini puts it, from the corner search
  // (~1 s). The catalog's own pass usually takes a fraction of a second but can take 15 s on a
  // textured 1K photo, where it relocates its small anchor. Anything less clear-cut, including the
  // newer 2K mark shape the search does not know, still goes to the catalog.
  let found: Located | null = null;
  if (corner && isClearMark(original, corner)) found = await fromSearch(corner);
  // Then the catalog's known offsets, the panorama layout, the free search, and only then the
  // library's adaptive search, which costs several seconds on a large photo and is rarely the one
  // that finds a mark the corner search missed.
  let last: ImageDataRemovalResult | null = null;
  await clock.checkpoint();
  if (!found && !drawnStar) {
    const quick = runCatalog('never');
    last = quick;
    await clock.checkpoint();
    found = await acceptCatalog(quick);
    if (!found) {
      await clock.checkpoint();
      const panorama = tryPanoramaImageFallback(copy(), removeWatermarkFromImageDataSync);
      if (panorama && (!panorama.meta.position || await hasMarkEvidence(original, panorama.meta.position))) {
        found = { located: { imageData: copy(), meta: { ...quick.meta, applied: false } as typeof quick.meta }, result: panorama };
      }
    }
  }
  if (!found) found = await fromSearch(await search());
  // A follow-up pass looks for another mark (collages) in an already-cleaned picture. The adaptive
  // search costs 2-7 s there and, after the catalog, corner and full-picture searches all came up
  // empty, it has not found one; the first pass still runs it.
  if (!found && !followUp && !drawnStar && clock.timeLeft()) {
    await clock.checkpoint();
    last = runCatalog('auto');
    found = await acceptCatalog(last);
  }
  // Built only when nothing was found: a full-size copy is ~4 bytes per pixel of memory.
  if (!found) {
    // The catalog ran unless the corner holds a star drawn in the picture.
    const meta = last?.meta ?? { applied: false, skipReason: 'no-mark-evidence', position: null, size: null, source: 'skipped', decisionTier: null } as unknown as ImageDataRemovalResult['meta'];
    return {
      imageData: copy(),
      meta: meta.applied
        ? { ...meta, applied: false, skipReason: 'no-mark-evidence', position: null, size: null } as typeof meta
        : meta,
    };
  }
  await clock.checkpoint();
  // A removal at the wrong opacity leaves a light or dark sparkle; redo it at the gain that clears it.
  const refined = await refineRemovalGain(original, found.located);
  if (refined !== found.located) found = { located: refined, result: repairDetectedResidual(original, refined) };
  // `located` is the reverse-alpha removal the rest of the pipeline builds on.
  const { located } = found;
  let result: ImageDataRemovalResult = found.result;
  const reverseAlpha = located.imageData;

  // MI-GAN is the preferred content-aware repair. Telea is kept only as an
  // offline fallback for clipped/black output; for a faint leftover its smears
  // are worse than the plain reverse-alpha result.
  const resultMeta = result.meta as ExtendedMeta;
  const removedPosition = resultMeta.applied && resultMeta.repairMode === 'reverse-alpha' ? resultMeta.position : null;
  const outlineLeft = !!removedPosition && await outlineResidual(result.imageData, removedPosition) >= OUTLINE_RESIDUAL_SCORE;
  // Below ~18px (a picture saved at a third of Gemini's size) resampling has mixed the mark into
  // its neighbours, so the exact solve leaves a faint trace that no score measures reliably.
  const tinyMark = !!removedPosition && removedPosition.width <= TINY_MARK_SIZE;
  const request: MiganRequest = outlineLeft && removedPosition
    ? { force: true, accept: async (candidate) => await outlineResidual(candidate, removedPosition) < OUTLINE_RESIDUAL_SCORE }
    : { force: tinyMark };
  let repaired: ImageDataRemovalResult | null = null;
  if (options.quality === 'best') {
    try {
      repaired = await repairWithModel(original, reverseAlpha, result, lamaModel(options.lamaSessionFactory), request);
    } catch (error) {
      options.onLamaError?.(error);
    }
  }
  if (!repaired) {
    try {
      repaired = await repairWithModel(original, reverseAlpha, result, miganModel(options.miganSessionFactory), request);
    } catch (error) {
      // The optional model may be unavailable (offline, or not shipped to this host).
      options.onMiganError?.(error);
    }
  }
  if (repaired) return repaired;
  if (
    located.meta.applied &&
    (result.meta as ExtendedMeta).repairMode === 'content-aware-telea' &&
    !hasDestructiveRemovalDamage(located.meta as ExtendedMeta)
  ) {
    result = {
      imageData: reverseAlpha,
      meta: { ...result.meta, source: located.meta.source, repairMode: 'reverse-alpha', repairSafety: 'rejected' } as typeof result.meta,
    };
  }
  return result;
}

/**
 * Cleans up to four distinct visible marks. Gemini collages and stitched images
 * can contain one mark per source panel, so a successful pass is fed back into
 * the detector until no new region is found. Overlap detection prevents a faint
 * residual in an already-cleaned region from being processed twice.
 */
export async function cleanImageData(
  input: PixelImageData,
  options: CleanImageOptions = {},
): Promise<ImageDataRemovalResult> {
  let current: PixelImageData = {
    width: input.width,
    height: input.height,
    data: new Uint8ClampedArray(input.data),
  };
  let lastApplied: ImageDataRemovalResult | null = null;
  let lastAttempt: ImageDataRemovalResult | null = null;
  const positions: Position[] = [];
  const clock = startClock(options);
  let trace = 0;

  for (let pass = 0; pass < MAX_MARKS_PER_IMAGE; pass += 1) {
    // The first mark is always looked for; more are only looked for while there is time.
    if (pass > 0 && !clock.timeLeft()) break;
    await clock.checkpoint();
    const result = await cleanOneMark(current, options, clock, pass > 0);
    lastAttempt = result;
    const position = result.meta.position;
    if (!result.meta.applied || !position || overlapsKnownMark(position, positions)) break;

    positions.push(position);
    const left = await traceLeft(current, result.imageData, position);
    if (Math.abs(left) > Math.abs(trace)) trace = left;
    current = {
      width: result.imageData.width,
      height: result.imageData.height,
      data: new Uint8ClampedArray(result.imageData.data),
    };
    lastApplied = result;
  }

  if (!lastApplied) return lastAttempt!;
  return {
    imageData: current,
    meta: {
      ...lastApplied.meta,
      markCount: positions.length,
      positions,
      traceLeft: Math.round(trace * 100) / 100,
    } as typeof lastApplied.meta,
  };
}
