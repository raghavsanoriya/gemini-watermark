/**
 * Which part of a large picture is sent for cleaning when the whole picture is over the upload
 * limit. Gemini puts its mark in the bottom-right corner, at most 288 px in from either edge
 * (a 96 px mark with a 192 px margin), and the content-aware repair looks up to about 170 px
 * further around it. A corner of at least 768 px, or a quarter of the side for bigger pictures,
 * holds all of that; the rest of the picture never leaves the device.
 *
 * The Android app (mobile/App.tsx, `markCorner`) uses the same rule; keep the two in step.
 */
export const UPLOAD_CORNER_MIN = 768;

export interface UploadCorner {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function markCorner(width: number, height: number, minimum = UPLOAD_CORNER_MIN): UploadCorner {
  const cornerWidth = Math.min(width, Math.max(minimum, Math.ceil(width / 4)));
  const cornerHeight = Math.min(height, Math.max(minimum, Math.ceil(height / 4)));
  return { left: width - cornerWidth, top: height - cornerHeight, width: cornerWidth, height: cornerHeight };
}
