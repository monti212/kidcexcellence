import { MAX_UPLOAD_BYTES } from "@/lib/upload-limits";

const COMPRESSIBLE = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_EDGE = 2000;
const TARGET_BYTES = 1.5 * 1024 * 1024;

function canvasToBlob(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

/**
 * Shrinks large photos in the browser so phone pictures of documents fit the
 * upload limit. Returns the original file when it is already small, is not a
 * photo, or the browser cannot decode it.
 */
export async function shrinkImageForUpload(file: File): Promise<File> {
  if (!COMPRESSIBLE.has(file.type) || file.size <= TARGET_BYTES) return file;
  if (typeof createImageBitmap !== "function") return file;

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) return file;
    // JPEG has no transparency: paint white so PNG cut-outs do not turn black.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();

    for (const quality of [0.85, 0.75, 0.6]) {
      const blob = await canvasToBlob(canvas, quality);
      if (blob && (blob.size <= TARGET_BYTES || quality === 0.6) && blob.size <= MAX_UPLOAD_BYTES) {
        const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
        return new File([blob], name, { type: "image/jpeg", lastModified: Date.now() });
      }
    }
  } catch {
    // Fall through to the original file; the size check reports the problem.
  }
  return file;
}
