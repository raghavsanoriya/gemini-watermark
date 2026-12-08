import { existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { nodeMiganSessionFactory } from '@/server/migan-node';
import { cleanImageData } from './pipeline';
import { outlineResidual, OUTLINE_RESIDUAL_SCORE } from './template-search';

const demo = (name: string) => join(process.cwd(), 'public', 'demo', name);
const modelAvailable = existsSync(join(process.cwd(), 'public', 'vendor', 'models', 'migan-pipeline-v2.onnx'));
const noMigan = { miganSessionFactory: async () => { throw new Error('MI-GAN disabled in this test'); } };

async function load(path: string, width?: number) {
  const pipeline = width ? sharp(path).resize(width).jpeg({ quality: 88 }) : sharp(path);
  const { data, info } = await sharp(await pipeline.toBuffer()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
}

describe('image pipeline safeguards', () => {
  it('leaves an already-clean image untouched instead of painting a phantom mark', async () => {
    const image = await load(demo('timber-after.jpg'));
    const result = await cleanImageData(image, noMigan);
    expect(result.meta.applied).toBe(false);
    expect(Buffer.from(result.imageData.data).equals(Buffer.from(image.data))).toBe(true);
  }, 60_000);

  // UI screenshots where the catalog used to "find" a mark and wiped text or smeared a button.
  for (const theme of ['rim', 'wayfind']) {
    const path = join(process.cwd(), '.claude', 'skills', 'hallmark', 'references', 'themes', `${theme}.jpg`);
    it.skipIf(!existsSync(path))(`leaves the ${theme} screenshot (no mark) untouched`, async () => {
      const image = await load(path);
      const result = await cleanImageData(image, noMigan);
      expect(result.meta.applied).toBe(false);
      expect(Buffer.from(result.imageData.data).equals(Buffer.from(image.data))).toBe(true);
    }, 60_000);
  }

  it('spots the outline a resized near-opaque mark leaves after the exact reverse solve', async () => {
    const result = await cleanImageData(await load(demo('timber-before.jpg'), 688), noMigan);
    expect(result.meta.applied).toBe(true);
    expect(await outlineResidual(result.imageData, result.meta.position!)).toBeGreaterThanOrEqual(OUTLINE_RESIDUAL_SCORE);
  }, 60_000);

  it.skipIf(!modelAvailable)('repaints that outline with MI-GAN', async () => {
    const result = await cleanImageData(await load(demo('timber-before.jpg'), 688), { miganSessionFactory: nodeMiganSessionFactory });
    expect((result.meta as { repairMode?: string }).repairMode).toBe('content-aware-migan');
    expect(await outlineResidual(result.imageData, result.meta.position!)).toBeLessThan(OUTLINE_RESIDUAL_SCORE);
  }, 120_000);

  // A picture saved at a third of Gemini's size: the 17px mark is mixed into its neighbours.
  it.skipIf(!modelAvailable)('gives tiny marks an MI-GAN pass after the exact solve', async () => {
    const result = await cleanImageData(await load(demo('timber-before.jpg'), 450), { miganSessionFactory: nodeMiganSessionFactory });
    expect(result.meta.applied).toBe(true);
    expect(result.meta.position!.width).toBeLessThanOrEqual(18);
    expect((result.meta as { repairMode?: string }).repairMode).toBe('content-aware-migan');
  }, 120_000);
});

describe('dark content under the mark', () => {
  // The exemption must not let a phantom removal through in dark corners.
  for (const [label, gain] of [['as shot', 1], ['darkened', 0.35]] as const) {
    it(`leaves an unmarked 2752x1536 photograph untouched (${label})`, async () => {
      const { data, info } = await sharp(demo('timber-after.jpg')).resize(2752, 1536, { fit: 'cover' })
        .linear(gain, 0).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const image = { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
      const result = await cleanImageData(image, noMigan);
      expect(result.meta.applied).toBe(false);
      expect(Buffer.from(result.imageData.data).equals(Buffer.from(image.data))).toBe(true);
    }, 120_000);
  }

  // A lossless 2752x1536 photograph (a Gemini 2K size) whose dark wood grain has colour channels at 0.
  // The exact solve restores them, and the engine used to count that as clipping damage and keep the
  // marked original.
  it('keeps the exact removal when the zero channels are the picture\'s own', async () => {
    const width = 2752;
    const height = 1536;
    const size = 96;
    const { data, info } = await sharp(demo('timber-after.jpg')).resize(width, height, { fit: 'cover' })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const truth = new Uint8ClampedArray(data);
    const marked = new Uint8ClampedArray(truth);
    const { createWatermarkEngine } = await import('@pilio/gemini-watermark-remover');
    const alpha = await (await createWatermarkEngine()).getAlphaMap(size);
    const left = info.width - 64 - size;
    const top = info.height - 64 - size;
    let zeroChannels = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const a = alpha[y * size + x];
        const index = ((top + y) * width + left + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) {
          if (truth[index + channel] === 0) zeroChannels += 1;
          marked[index + channel] = Math.round(a * 255 + (1 - a) * truth[index + channel]);
        }
      }
    }
    expect(zeroChannels).toBeGreaterThan(50);

    const result = await cleanImageData({ width, height, data: marked }, noMigan);
    expect(result.meta.applied).toBe(true);
    let error = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const index = ((top + y) * width + left + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) error += Math.abs(result.imageData.data[index + channel] - truth[index + channel]);
      }
    }
    expect(error / (size * size * 3)).toBeLessThan(2);
  }, 120_000);
});
