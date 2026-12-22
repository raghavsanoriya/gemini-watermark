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
/** A corner match this strong in both shape and outline is a real mark, not a look-alike. */
const CLEAR_MARK_SCORE = 0.9;
const CLEAR_MARK_EDGE = 0.5;

/** An unmistakable standard-size Gemini mark where Gemini places it, safe to remove without the catalog. */
function isClearStandardMark(image: { width: number; height: number }, match: TemplateMatch): boolean {
  return GEMINI_MARK_SIZES.has(match.position.width)
    && match.score >= CLEAR_MARK_SCORE
    && match.edgeScore >= CLEAR_MARK_EDGE
    && isGeminiPlacement(image.width, image.height, match.position);
}
import {
  hasMarkEvidence,
  isGeminiPlacement,
  locateMarkAboveBar,
  locateMarkAnywhereByTemplate,
  locateMarkByTemplate,
  markScore,
  outlineResidual,
  OUTLINE_RESIDUAL_SCORE,
  refineRemovalGain,
  removeMarkAt,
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
  options: CleanImageOptions = {},
  followUp = false,
): Promise<ImageDataRemovalResult> {
  const original = { width: input.width, height: input.height, data: new Uint8ClampedArray(input.data) };
  const copy = (): PixelImageData => ({ width: original.width, height: original.height, data: new Uint8ClampedArray(original.data) });
  const runCatalog = (adaptiveMode: 'never' | 'auto') => removeWatermarkFromImageDataSync(copy(), {
    adaptiveMode,
    aggressiveLocatedFallback: true,
    locatedAggressiveRemoval: true,
  });
  // The free corner search runs at most once, and the wider searches only if it finds no clear mark.
  let cornerSearched: TemplateMatch | null | undefined;
  const cornerSearch = async () => {
    if (cornerSearched === undefined) cornerSearched = await locateMarkByTemplate(original);
    return cornerSearched;
  };
  let searched: TemplateMatch | null | undefined;
  const search = async () => {
    if (searched !== undefined) return searched;
    const corner = await cornerSearch();
    if (corner && !corner.alphaMap) return (searched = corner);
    // A phone screenshot: the picture's own corner sits above a flat bar. A clear mark there or
    // anywhere else comes before a faint match (one accepted on placement and edge evidence).
    const aboveBar = await locateMarkAboveBar(original);
    searched = (aboveBar && !aboveBar.alphaMap ? aboveBar : await locateMarkAnywhereByTemplate(original)) ?? corner ?? aboveBar;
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
  const corner = await cornerSearch();
  if (corner && isClearStandardMark(original, corner)) found = await fromSearch(corner);
  // Then the catalog's known offsets, the panorama layout, the free search, and only then the
  // library's adaptive search, which costs several seconds on a large photo and is rarely the one
  // that finds a mark the corner search missed.
  let last: ImageDataRemovalResult | null = null;
  if (!found) {
    const quick = runCatalog('never');
    last = quick;
    found = await acceptCatalog(quick);
    if (!found) {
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
  if (!found && !followUp) {
    last = runCatalog('auto');
    found = await acceptCatalog(last);
  }
  // Built only when nothing was found: a full-size copy is ~4 bytes per pixel of memory.
  if (!found) {
    // The catalog always ran when nothing was found, so `last` is set here.
    const meta = last!.meta;
    return {
      imageData: copy(),
      meta: meta.applied
        ? { ...meta, applied: false, skipReason: 'no-mark-evidence', position: null, size: null } as typeof meta
        : meta,
    };
  }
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

  for (let pass = 0; pass < MAX_MARKS_PER_IMAGE; pass += 1) {
    const result = await cleanOneMark(current, options, pass > 0);
    lastAttempt = result;
    const position = result.meta.position;
    if (!result.meta.applied || !position || overlapsKnownMark(position, positions)) break;

    positions.push(position);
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
    } as typeof lastApplied.meta,
  };
}
