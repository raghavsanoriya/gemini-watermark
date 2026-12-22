import { Zip, ZipPassThrough } from 'fflate';

/**
 * Writes a ZIP archive piece by piece, so neither the archive nor a whole picture has to fit in
 * memory. Pictures are stored as they are: PNGs are already compressed. Kept free of Expo and React
 * Native imports, so it can be exercised directly in Node.
 */
export function createZipWriter(write: (bytes: Uint8Array) => Promise<void>) {
  const pending: Uint8Array[] = [];
  const names = new Set<string>();
  let failure: Error | null = null;
  let written = 0;

  const zip = new Zip((error, data) => {
    if (error) failure = error;
    else if (data.length) pending.push(data);
  });

  const flush = async () => {
    if (failure) throw failure;
    for (const bytes of pending.splice(0, pending.length)) {
      await write(bytes);
      written += bytes.length;
    }
  };

  /** Two pictures can share a name; the second becomes `name-2.png`, so neither replaces the other. */
  const uniqueName = (name: string) => {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let unique = name;
    // Compared without case, since Windows and macOS unpack both spellings onto one file.
    for (let count = 2; names.has(unique.toLowerCase()); count += 1) unique = `${stem}-${count}${extension}`;
    names.add(unique.toLowerCase());
    return unique;
  };

  return {
    /** Adds one file. `read` hands over its next piece, or null at the end. */
    async add(name: string, read: () => Promise<Uint8Array | null>) {
      const entry = new ZipPassThrough(uniqueName(name));
      zip.add(entry);
      for (let piece = await read(); piece; piece = await read()) {
        entry.push(piece);
        await flush();
      }
      entry.push(new Uint8Array(0), true);
      await flush();
    },
    /** Writes the archive's directory; without it the file is not a readable ZIP. */
    async finish() {
      zip.end();
      await flush();
    },
    /** Bytes written so far. */
    get size() {
      return written;
    },
  };
}
