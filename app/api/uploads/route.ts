import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  getSessionFromRequest,
  listUploads,
  recordUpload,
  deleteUploadFile,
  saveUploadFile,
  uploadStoragePath,
  type PlatformUploadRecord,
} from "@/lib/platform-store";
import { consumeRateLimit } from "@/lib/rate-limit";
import { isSameOriginMutation } from "@/lib/request-guard";
import { withPersistenceErrors } from "@/lib/persistence-errors";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, resolveUploadContentType } from "@/lib/upload-limits";

export const runtime = "nodejs";

const DOCUMENT_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const GALLERY_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function safeFileName(fileName: string) {
  return fileName.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-").slice(0, 96);
}

function uploadResponse(upload: PlatformUploadRecord) {
  return {
    id: upload.id,
    type: upload.type,
    documentKey: upload.documentKey,
    label: upload.label,
    fileName: upload.fileName,
    contentType: upload.contentType,
    size: upload.size,
    createdAt: upload.createdAt,
    url: `/api/uploads/${upload.id}`,
  };
}

async function requireProvider(request: Request) {
  const auth = await getSessionFromRequest(request);
  if (!auth) return { error: "Authentication required", status: 401 as const };
  if (auth.session.role !== "provider") {
    return { error: "Provider account required", status: 403 as const };
  }
  return { auth };
}

async function handleGET(request: Request) {
  const gate = await requireProvider(request);
  if ("error" in gate) {
    return NextResponse.json({ error: gate.error }, { status: gate.status });
  }

  const { searchParams } = new URL(request.url);
  const type =
    searchParams.get("type") === "gallery"
      ? "gallery"
      : searchParams.get("type") === "profile-image"
        ? "profile-image"
        : searchParams.get("type") === "cover-image"
          ? "cover-image"
          : searchParams.get("type") === "document"
            ? "document"
            : undefined;
  const uploads = await listUploads(gate.auth.session.userId, type);
  return NextResponse.json({ uploads: uploads.map(uploadResponse) });
}

async function handlePOST(request: Request) {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }

  const gate = await requireProvider(request);
  if ("error" in gate) {
    return NextResponse.json({ error: gate.error }, { status: gate.status });
  }

  const rateLimit = consumeRateLimit({
    key: `uploads:${gate.auth.session.userId}`,
    limit: 20,
    windowMs: 10 * 60 * 1000,
  });
  if (!rateLimit.ok) {
    return NextResponse.json(
      { error: "Too many uploads. Please try again shortly." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfter) } }
    );
  }

  const formData = await request.formData().catch(() => null);
  const file = formData?.get("file");
  const type =
    formData?.get("type") === "gallery"
      ? "gallery"
      : formData?.get("type") === "profile-image"
        ? "profile-image"
        : formData?.get("type") === "cover-image"
          ? "cover-image"
          : "document";
  const documentKey =
    typeof formData?.get("documentKey") === "string"
      ? String(formData.get("documentKey"))
      : undefined;
  const label =
    typeof formData?.get("label") === "string" && String(formData.get("label")).trim()
      ? String(formData.get("label")).trim()
      : type === "gallery"
      ? "Gallery photo"
      : type === "profile-image"
        ? "Profile picture"
        : type === "cover-image"
          ? "Cover photo"
          : "Provider document";

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "A file is required." }, { status: 400 });
  }

  const allowedTypes = type === "gallery" || type === "profile-image" || type === "cover-image" ? GALLERY_TYPES : DOCUMENT_TYPES;
  const contentType = resolveUploadContentType(file.name, file.type);
  if (!allowedTypes.has(contentType)) {
    return NextResponse.json(
      {
        error: allowedTypes === GALLERY_TYPES
          ? "Unsupported file type. Use a JPG, PNG or WebP photo."
          : "Unsupported file type. Use a PDF, Word document, or a JPG, PNG or WebP photo.",
      },
      { status: 400 }
    );
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: `File is too large. The limit is ${MAX_UPLOAD_LABEL}.` }, { status: 400 });
  }

  const id = `upload-${randomUUID()}`;
  const fileName = safeFileName(file.name || `${id}.bin`);
  const filePath = uploadStoragePath(gate.auth.session.userId, id, fileName);

  await saveUploadFile(filePath, Buffer.from(await file.arrayBuffer()));

  let upload;
  try {
    upload = await recordUpload({
      id,
      userId: gate.auth.session.userId,
      type,
      documentKey,
      label,
      fileName,
      contentType,
      size: file.size,
      path: filePath,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    // The record was not committed, so nothing references the file: remove it.
    await deleteUploadFile(filePath).catch(() => undefined);
    throw error;
  }

  return NextResponse.json({ upload: uploadResponse(upload) });
}

export const GET = withPersistenceErrors(handleGET);
export const POST = withPersistenceErrors(handlePOST);
