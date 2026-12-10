import { Unzip, UnzipInflate } from 'fflate';
import type { UnzipFile } from 'fflate';

/**
 * Pulls the pictures out of a ZIP archive, fed to it in chunks so the archive itself is never held in
 * memory whole. Kept free of Expo and React Native imports, so it can be exercised directly in Node.
 *
 * The archive is untrusted: entry paths are only used for display (never as a file path), and the
 * number of pictures, each picture's size and the total size are capped. The sizes are counted on the
 * bytes actually inflated, since the sizes an archive declares can lie.
 */

export const ZIP_IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

export type ZipLimits = {
  /** Pictures taken from the archive; later ones are counted as skipped. */
  maxImages: number;
  /** Inflated size of one picture. */
  maxEntryBytes: number;
  /** Inflated size of all pictures together. */
  maxTotalBytes: number;
};

export type ZipImage = {
  /** Position among the pictures taken, from 0. */
  index: number;
  /** The entry's own file name, without folders, for display only. */
  name: string;
  extension: string;
  mimeType: string;
  bytes: Uint8Array;
};

export type ZipSkips = {
  /** Pictures past `maxImages`. */
  overLimit: number;
  /** Pictures over `maxEntryBytes`, or that would pass `maxTotalBytes`. */
  tooLarge: number;
  /** Pictures that could not be inflated (damaged, or an unsupported compression method). */
  unreadable: number;
};

/** Thrown when the archive itself cannot be read. */
export class ZipReadError extends Error {}

/** The display name for an entry, or null when it is not a picture this app takes. */
export function pictureEntry(path: string): { name: string; extension: string; mimeType: string } | null {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  const name = parts[parts.length - 1];
  if (!name || path.endsWith('/')) return null;
  // macOS resource forks and hidden files are never pictures, whatever they are named.
  if (parts.includes('__MACOSX') || name.startsWith('.')) return null;
  const extension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const mimeType = extension ? ZIP_IMAGE_TYPES[extension] : undefined;
  if (!extension || !mimeType) return null;
  // Control characters and path separators never reach the screen.
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').slice(-120);
  return { name: clean || `picture.${extension}`, extension, mimeType };
}

/**
 * A ZIP reader for one archive. Call `push` with each chunk in order (the last with `final`), and
 * take the pictures finished so far from `drain` after every push, so at most one picture's bytes and
 * the pictures not yet drained are in memory at a time.
 */
export function createZipImageReader(limits: ZipLimits) {
  const ready: ZipImage[] = [];
  const skips: ZipSkips = { overLimit: 0, tooLarge: 0, unreadable: 0 };
  let taken = 0;
  let totalBytes = 0;
  let entries = 0;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.onfile = (file: UnzipFile) => {
    entries += 1;
    const picture = pictureEntry(file.name);
    // Anything that is not a picture is never inflated at all.
    if (!picture) return;
    if (taken >= limits.maxImages) {
      skips.overLimit += 1;
      return;
    }
    // A declared size over the cap is refused before inflating; the real count below catches liars.
    if ((file.originalSize ?? 0) > limits.maxEntryBytes) {
      skips.tooLarge += 1;
      return;
    }
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let stopped = false;
    file.ondata = (error, data, final) => {
      if (stopped) return;
      if (error) {
        stopped = true;
        skips.unreadable += 1;
        return;
      }
      entryBytes += data.length;
      if (entryBytes > limits.maxEntryBytes || totalBytes + entryBytes > limits.maxTotalBytes) {
        stopped = true;
        skips.tooLarge += 1;
        chunks.length = 0;
        file.terminate();
        return;
      }
      if (data.length) chunks.push(data);
      if (!final) return;
      stopped = true;
      if (entryBytes === 0) {
        skips.unreadable += 1;
        return;
      }
      totalBytes += entryBytes;
      const bytes = new Uint8Array(entryBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      ready.push({ index: taken, ...picture, bytes });
      taken += 1;
    };
    try {
      file.start();
    } catch {
      // An entry compressed with a method this reader does not know.
      stopped = true;
      skips.unreadable += 1;
    }
  };

  return {
    push(chunk: Uint8Array, final = false) {
      try {
        unzip.push(chunk, final);
      } catch {
        throw new ZipReadError('This file is not a ZIP archive that can be read.');
      }
      if (final && entries === 0) throw new ZipReadError('This file is not a ZIP archive that can be read.');
    },
    /** The pictures finished since the last call, handed over once. */
    drain(): ZipImage[] {
      return ready.splice(0, ready.length);
    },
    get skips(): ZipSkips {
      return { ...skips };
    },
    get taken() {
      return taken;
    },
  };
}
