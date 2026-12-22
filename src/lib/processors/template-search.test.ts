import { describe, expect, it } from 'vitest';
import { createWatermarkEngine } from '@pilio/gemini-watermark-remover';
import { cleanImageData } from './pipeline';
import {
  framedPictures,
  isGeminiPlacement,
  locateMarkAnywhereByTemplate,
  locateMarkByTemplate,
  locateMarkInFrames,
  removeMarkByTemplateSearch,
  traceLeft,
} from './template-search';

type TestMark = { size: number; marginRight: number; marginBottom: number; gain: number };

/** Textured image, 1536x2752 by default (a common Gemini 9:16 size), with optional marks. */
async function scene(mark?: TestMark | TestMark[], width = 1536, height = 2752) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const value = 95 + Math.sin(x * 0.11) * 12 + Math.cos(y * 0.07) * 10;
      data[index] = value;
      data[index + 1] = value - 4;
      data[index + 2] = value - 8;
      data[index + 3] = 255;
    }
  }
  const clean = new Uint8ClampedArray(data);
  for (const item of mark ? (Array.isArray(mark) ? mark : [mark]) : []) {
    const alpha = await (await createWatermarkEngine()).getAlphaMap(item.size);
    const left = width - item.marginRight - item.size;
    const top = height - item.marginBottom - item.size;
    for (let y = 0; y < item.size; y += 1) {
      for (let x = 0; x < item.size; x += 1) {
        const a = Math.min(1, alpha[y * item.size + x] * item.gain);
        const index = ((top + y) * width + left + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) data[index + channel] = Math.round(a * 255 + (1 - a) * data[index + channel]);
      }
    }
  }
  return { image: { width, height, data }, clean };
}

async function anywhereScene(positions = [{ x: 86, y: 104, width: 48, height: 48 }]) {
  const width = 640;
  const height = 480;
  const size = 48;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const value = 92 + Math.sin(x * 0.13) * 14 + Math.cos(y * 0.09) * 11;
      data[index] = value;
      data[index + 1] = value - 5;
      data[index + 2] = value - 9;
      data[index + 3] = 255;
    }
  }
  for (const position of positions) {
    const alpha = await (await createWatermarkEngine()).getAlphaMap(size);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const a = Math.min(1, alpha[y * size + x] * 0.8);
        const index = ((position.y + y) * width + position.x + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) data[index + channel] = Math.round(a * 255 + (1 - a) * data[index + channel]);
      }
    }
  }
  return { image: { width, height, data }, positions };
}

describe('corner template search', () => {
  // The user's face-swap image: a faint 48px mark ~90px from the edges, which
  // matches none of the catalog's official offsets (32, 64, 96).
  const offCatalog = { size: 48, marginRight: 89, marginBottom: 89, gain: 0.65 };

  it('finds a mark at an offset the catalog does not predict', async () => {
    const { image } = await scene(offCatalog);
    const match = await locateMarkByTemplate(image);
    expect(match).not.toBeNull();
    expect(Math.abs(match!.position.x - (1536 - 89 - 48))).toBeLessThanOrEqual(2);
    expect(Math.abs(match!.position.y - (2752 - 89 - 48))).toBeLessThanOrEqual(2);
    expect(Math.abs(match!.position.width - 48)).toBeLessThanOrEqual(3);
  }, 60_000);

  it('removes that mark accurately', async () => {
    const { image, clean } = await scene(offCatalog);
    const result = await removeMarkByTemplateSearch(image);
    expect(result?.meta.applied).toBe(true);
    const left = 1536 - 89 - 48;
    const top = 2752 - 89 - 48;
    let maxError = 0;
    for (let y = top; y < top + 48; y += 1) {
      for (let x = left; x < left + 48; x += 1) {
        const index = (y * 1536 + x) * 4;
        maxError = Math.max(maxError, Math.abs(result!.imageData.data[index] - clean[index]));
      }
    }
    expect(maxError).toBeLessThan(12);
    expect((await cleanImageData(image)).meta.applied).toBe(true);
  }, 60_000);

  it('does not invent a mark on an image without one', async () => {
    const { image } = await scene();
    expect(await locateMarkByTemplate(image)).toBeNull();
    expect((await cleanImageData(image)).meta.applied).toBe(false);
  }, 60_000);

  // The same photo saved at half size: the catalog "validated" a 36px mark in the wrong
  // place and left the real 24px sparkle untouched.
  it('removes a small mark on a shrunk image even when the catalog claims another spot', async () => {
    const { image, clean } = await scene({ size: 24, marginRight: 44, marginBottom: 44, gain: 0.65 }, 768, 1376);
    const result = await cleanImageData(image);
    expect(result.meta.applied).toBe(true);
    const left = 768 - 44 - 24;
    const top = 1376 - 44 - 24;
    expect(Math.abs(result.meta.position!.x - left)).toBeLessThanOrEqual(2);
    expect(Math.abs(result.meta.position!.y - top)).toBeLessThanOrEqual(2);
    let maxError = 0;
    for (let y = top; y < top + 24; y += 1) {
      for (let x = left; x < left + 24; x += 1) {
        const index = (y * 768 + x) * 4;
        maxError = Math.max(maxError, Math.abs(result.imageData.data[index] - clean[index]));
      }
    }
    expect(maxError).toBeLessThan(16);
  }, 60_000);

  // A phone screenshot: the picture was scaled down and its bottom cut off, so the margins differ.
  it('finds a small mark in a screenshot that cropped the bottom margin', async () => {
    const { image } = await scene({ size: 22, marginRight: 41, marginBottom: 25, gain: 0.65 }, 720, 1300);
    const result = await cleanImageData(image);
    expect(result.meta.applied).toBe(true);
    expect(Math.abs(result.meta.position!.x - (720 - 41 - 22))).toBeLessThanOrEqual(2);
    expect(Math.abs(result.meta.position!.y - (1300 - 25 - 22))).toBeLessThanOrEqual(2);
  }, 60_000);

  it('ignores a small sparkle shape away from where Gemini places the mark', async () => {
    const { image } = await scene({ size: 20, marginRight: 150, marginBottom: 60, gain: 0.65 }, 768, 1376);
    expect(await locateMarkByTemplate(image)).toBeNull();
  }, 60_000);

  it('recognises Gemini placement by proportionate margins', () => {
    expect(isGeminiPlacement(1536, 2752, { x: 1399, y: 2615, width: 48, height: 48 })).toBe(true);
    expect(isGeminiPlacement(768, 1376, { x: 699, y: 1307, width: 25, height: 25 })).toBe(true);
    // A screenshot that cut the bottom keeps the right margin.
    expect(isGeminiPlacement(720, 1300, { x: 656, y: 1251, width: 22, height: 22 })).toBe(true);
    expect(isGeminiPlacement(1000, 1000, { x: 700, y: 700, width: 20, height: 20 })).toBe(false);
    expect(isGeminiPlacement(1000, 1000, { x: 975, y: 900, width: 20, height: 20 })).toBe(false);
    expect(isGeminiPlacement(1000, 1000, { x: 900, y: 970, width: 20, height: 20 })).toBe(false);
  });

  it('cleans two distinct marks from one image', async () => {
    const marks: TestMark[] = [
      { size: 48, marginRight: 40, marginBottom: 40, gain: 0.75 },
      { size: 48, marginRight: 128, marginBottom: 40, gain: 0.75 },
    ];
    const { image } = await scene(marks);
    const result = await cleanImageData(image);
    const meta = result.meta as typeof result.meta & { markCount?: number; positions?: unknown[] };

    expect(result.meta.applied).toBe(true);
    expect(meta.markCount).toBe(2);
    expect(meta.positions).toHaveLength(2);
  }, 120_000);

  it('finds a Gemini mark away from every corner', async () => {
    const { image, positions } = await anywhereScene();
    const [position] = positions;
    const match = await locateMarkAnywhereByTemplate(image);

    expect(match).not.toBeNull();
    expect(Math.abs(match!.position.x - position.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(match!.position.y - position.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(match!.position.width - position.width)).toBeLessThanOrEqual(3);
  }, 120_000);

  it('cleans multiple Gemini marks spread across the picture', async () => {
    const positions = [
      { x: 86, y: 104, width: 48, height: 48 },
      { x: 422, y: 286, width: 48, height: 48 },
    ];
    const { image } = await anywhereScene(positions);
    const result = await cleanImageData(image);
    const meta = result.meta as typeof result.meta & { markCount?: number; positions?: unknown[] };

    expect(result.meta.applied).toBe(true);
    expect(meta.markCount).toBe(2);
    expect(meta.positions).toHaveLength(2);
  }, 120_000);
});

/** A phone screenshot of a chat app: the picture sits in a flat page with a round button and an input bar under it. */
async function chatScreenshot(mark: TestMark | undefined, page: number, button: number) {
  const { image: picture } = await scene(mark, 640, 640);
  const width = 720;
  const height = 1500;
  const left = 40;
  const top = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const inBar = y >= 1320 && y < 1420 && x >= 30 && x < width - 30;
      const inButton = Math.hypot(x - (width - 90), y - 1370) < 34;
      const value = inButton ? button : inBar ? Math.round((page * 3 + button) / 4) : page;
      data.set([value, value, value, 255], index);
    }
  }
  for (let y = 0; y < picture.height; y += 1) {
    data.set(picture.data.subarray(y * picture.width * 4, (y + 1) * picture.width * 4), ((top + y) * width + left) * 4);
  }
  return { image: { width, height, data }, left, top };
}

describe('pictures inside a screenshot', () => {
  const mark = { size: 48, marginRight: 32, marginBottom: 32, gain: 1 };

  it.each([['light', 255, 31], ['dark', 19, 227]])('finds the mark in a %s chat screenshot, in the picture\'s own corner', async (_name, page, button) => {
    const { image, left, top } = await chatScreenshot(mark, page, button);
    expect(framedPictures(image)[0]).toEqual({ left, top, width: 640, height: 640 });
    const match = await locateMarkInFrames(image);
    expect(Math.abs(match!.position.x - (left + 640 - 32 - 48))).toBeLessThanOrEqual(1);
    expect(Math.abs(match!.position.y - (top + 640 - 32 - 48))).toBeLessThanOrEqual(1);
  }, 60_000);

  // The round button above the navigation bar used to be taken for a faint mark and repainted.
  it.each([['light', 255, 31], ['dark', 19, 227]])('leaves an unmarked %s chat screenshot untouched', async (_name, page, button) => {
    const { image } = await chatScreenshot(undefined, page, button);
    const before = new Uint8ClampedArray(image.data);
    const result = await cleanImageData(image);
    expect(result.meta.applied).toBe(false);
    expect(Buffer.compare(Buffer.from(result.imageData.data), Buffer.from(before))).toBe(0);
  }, 60_000);
});

describe('a mark on a dark picture', () => {
  // The engine refuses any result that is nearly black, which on a black picture is the right one:
  // the mark was found, left in place and reported as missing.
  it('is removed even though the picture under it is nearly black', async () => {
    const size = 48;
    const width = 1024;
    const data = new Uint8ClampedArray(width * width * 4);
    for (let index = 0; index < width * width; index += 1) {
      const value = 3 + ((index * 7 + Math.floor(index / width) * 3) % 4);
      data.set([value, value, value + 2, 255], index * 4);
    }
    const clean = new Uint8ClampedArray(data);
    const alpha = await (await createWatermarkEngine()).getAlphaMap(size);
    const origin = width - 32 - size;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const a = alpha[y * size + x];
        const index = ((origin + y) * width + origin + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) data[index + channel] = Math.round(a * 255 + (1 - a) * data[index + channel]);
      }
    }
    const result = await removeMarkByTemplateSearch({ width, height: width, data });
    expect(result?.meta.applied).toBe(true);
    let maxError = 0;
    for (let y = origin; y < origin + size; y += 1) {
      for (let x = origin; x < origin + size; x += 1) {
        const index = (y * width + x) * 4;
        maxError = Math.max(maxError, Math.abs(result!.imageData.data[index] - clean[index]));
      }
    }
    expect(maxError).toBeLessThan(8);
  }, 60_000);
});

describe('what is not a Gemini mark', () => {
  // Gemini's mark is see-through white, so the picture always shows through it a little.
  it('leaves a solid drawn star alone, even where the mark would be', async () => {
    const { image } = await scene(undefined, 1024, 1024);
    const alpha = await (await createWatermarkEngine()).getAlphaMap(48);
    for (let y = 0; y < 48; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        if (alpha[y * 48 + x] < 0.15) continue;
        image.data.set([255, 255, 255, 255], ((944 + y) * 1024 + 944 + x) * 4);
      }
    }
    expect(await locateMarkByTemplate(image)).toBeNull();
  }, 60_000);

  it('measures how much of a mark is left', async () => {
    const position = { x: 1024 - 32 - 48, y: 1024 - 32 - 48, width: 48, height: 48 };
    const { image, clean } = await scene({ size: 48, marginRight: 32, marginBottom: 32, gain: 1 }, 1024, 1024);
    const { image: half } = await scene({ size: 48, marginRight: 32, marginBottom: 32, gain: 0.5 }, 1024, 1024);
    expect(await traceLeft(image, { ...image, data: clean }, position)).toBe(0);
    expect(await traceLeft(image, half, position)).toBeCloseTo(0.5, 1);
  });
});

describe('limits on one clean', () => {
  it('stops when the caller has gone', async () => {
    const { image } = await scene(undefined, 640, 640);
    const gone = new AbortController();
    gone.abort();
    await expect(cleanImageData(image, { signal: gone.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('still removes the first mark when the time for more searches is used up', async () => {
    const { image } = await scene([
      { size: 48, marginRight: 40, marginBottom: 40, gain: 0.75 },
      { size: 48, marginRight: 128, marginBottom: 40, gain: 0.75 },
    ], 1024, 1024);
    const result = await cleanImageData(image, { budgetMs: 1 });
    expect(result.meta.applied).toBe(true);
    expect((result.meta as typeof result.meta & { markCount?: number }).markCount).toBe(1);
  }, 60_000);
});
