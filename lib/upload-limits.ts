// Netlify rejects function requests larger than about 4.5 MB before they
// reach the app, so every upload must stay below that once it is encoded as
// multipart form data. 4 MB leaves room for the form overhead.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_LABEL = "4 MB";

const EXTENSION_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/**
 * Some phones and cloud file pickers send an empty or generic content type.
 * Fall back to the file extension so a real PDF or photo is not refused.
 */
export function resolveUploadContentType(fileName: string, reportedType: string) {
  if (reportedType && reportedType !== "application/octet-stream") return reportedType;
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_TYPES[extension] ?? reportedType;
}
