import { HttpError } from './http';

/** Room for multipart framing around the file: boundaries, part headers, the field name. */
const FORM_OVERHEAD_BYTES = 64 * 1024;

const tooLarge = (maxFileBytes: number) => new HttpError(
  413,
  `Server processing accepts images up to ${Math.max(1, Math.round(maxFileBytes / 1024 / 1024))} MB. Use "This device" for larger files.`,
);

/**
 * Reads the multipart upload with a hard size cap. `request.formData()` buffers the whole body
 * before anything can check its size, so a 60 MB post used ~180 MB of memory before being
 * rejected. Here an oversized declared length is refused without reading, and a streamed body
 * is cut off as soon as it passes the cap.
 */
export async function readUploadedFile(request: Request, maxFileBytes: number): Promise<File> {
  return (await readUpload(request, maxFileBytes)).file;
}

/**
 * Where an uploaded corner sits in the full picture. A phone with a picture over the upload limit
 * sends only the corner that holds the mark, plus the full size and the corner's offset, and keeps
 * the rest of the picture at full quality on the device.
 */
export interface UploadFrame {
  width: number;
  height: number;
  left: number;
  top: number;
}

const FRAME_FIELDS = ['frameWidth', 'frameHeight', 'cropLeft', 'cropTop'] as const;

function readFrame(form: FormData): UploadFrame | null {
  const values = FRAME_FIELDS.map((name) => form.get(name));
  if (values.every((value) => value === null)) return null;
  const numbers = values.map((value) => (typeof value === 'string' && /^\d{1,6}$/.test(value.trim()) ? Number(value) : NaN));
  if (numbers.some((value) => !Number.isFinite(value))) {
    throw new HttpError(400, 'frameWidth, frameHeight, cropLeft and cropTop must all be whole numbers.');
  }
  const [width, height, left, top] = numbers;
  return { width, height, left, top };
}

/** The uploaded file and, when the upload is a corner of a larger picture, where it sits. */
export async function readUpload(request: Request, maxFileBytes: number): Promise<{ file: File; frame: UploadFrame | null }> {
  const limit = maxFileBytes + FORM_OVERHEAD_BYTES;
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(maxFileBytes);
  if (!request.body) throw new HttpError(400, 'Upload an image in the "file" field.');

  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(maxFileBytes);
    }
    chunks.push(value as Uint8Array<ArrayBuffer>);
  }

  const contentType = request.headers.get('content-type') ?? '';
  const form = await new Response(new Blob(chunks), { headers: { 'content-type': contentType } }).formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File)) throw new HttpError(400, 'Upload an image in the "file" field.');
  return { file, frame: readFrame(form!) };
}
