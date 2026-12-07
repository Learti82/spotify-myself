import "server-only";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import type { NextRequest } from "next/server";
import { authBypassed, SESSION_COOKIE, verifySessionToken } from "./auth";
import { STORAGE_PATH_RE } from "./sync-model";

/**
 * Private file storage for syncing the library between devices.
 *
 * - "vercel": Vercel Blob with private access (production). Files are never
 *   public; they are uploaded by the browser with a short-lived client token
 *   and read back only through the authenticated /api/sync/file route.
 * - "local": a folder on disk (development and the end-to-end tests).
 * - "off": nothing configured; every device keeps its own library.
 */
export type StorageMode = "vercel" | "local" | "off";

export const MANIFEST_PATH = "library/manifest.json";

export function storageMode(): StorageMode {
  if (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID) return "vercel";
  if (process.env.LOCAL_STORAGE_DIR || process.env.NODE_ENV !== "production") return "local";
  return "off";
}

function localRoot(): string {
  return path.resolve(process.env.LOCAL_STORAGE_DIR || ".data/storage");
}

function localFile(p: string): string {
  const root = localRoot();
  const full = path.resolve(root, p);
  if (!full.startsWith(root + path.sep)) throw new Error("Invalid path");
  return full;
}

export function isFilePath(p: unknown): p is string {
  return typeof p === "string" && STORAGE_PATH_RE.test(p);
}

/** Route handlers re-check the session themselves (defense in depth beyond proxy.ts). */
export async function hasSession(request: NextRequest): Promise<boolean> {
  return authBypassed() || verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
}

export class ConflictError extends Error {}

// ---------- Manifest (small JSON, read-modify-write with an ETag guard) ----------

export async function readManifest(): Promise<{ data: unknown; etag: string | null }> {
  if (storageMode() === "vercel") {
    const res = await get(MANIFEST_PATH, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200) return { data: null, etag: null };
    return { data: JSON.parse(await new Response(res.stream).text()), etag: res.blob.etag };
  }
  try {
    const text = await readFile(localFile(MANIFEST_PATH), "utf8");
    const s = await stat(localFile(MANIFEST_PATH));
    return { data: JSON.parse(text), etag: String(s.mtimeMs) };
  } catch {
    return { data: null, etag: null };
  }
}

/** Writes the manifest only if it hasn't changed since it was read (etag), else throws ConflictError. */
export async function writeManifest(data: unknown, etag: string | null): Promise<void> {
  const body = JSON.stringify(data);
  if (storageMode() === "vercel") {
    try {
      await put(MANIFEST_PATH, body, {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
      });
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError || /already exists/i.test((err as Error).message)) {
        throw new ConflictError("Library changed on another device");
      }
      throw err;
    }
    return;
  }
  const file = localFile(MANIFEST_PATH);
  const current = await stat(file).then((s) => String(s.mtimeMs)).catch(() => null);
  if (current !== etag) throw new ConflictError("Library changed on another device");
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, file);
}

// ---------- Audio and artwork files ----------

/** Streams a private file to the browser, honoring Range requests (seeking). */
export async function serveFile(p: string, range: string | null): Promise<Response> {
  const headers = new Headers({
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
  });
  if (storageMode() === "vercel") {
    const res = await get(p, { access: "private", headers: range ? { range } : undefined });
    if (!res || res.statusCode !== 200) return new Response("Not found", { status: 404 });
    for (const h of ["content-type", "content-length", "content-range", "etag"]) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    const partial = Boolean(res.headers.get("content-range"));
    return new Response(res.stream, { status: partial ? 206 : 200, headers });
  }

  const file = localFile(p);
  const info = await stat(file).catch(() => null);
  if (!info) return new Response("Not found", { status: 404 });
  headers.set("content-type", contentTypeFor(p));
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    const size = info.size;
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
    headers.set("content-length", String(end - start + 1));
    const stream = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>;
    return new Response(stream, { status: 206, headers });
  }
  headers.set("content-length", String(info.size));
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, { headers });
}

/** Local mode only: the browser PUTs the file to the server (Vercel mode uploads straight to Blob). */
export async function writeLocalFile(p: string, body: ArrayBuffer): Promise<void> {
  const file = localFile(p);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from(body));
}

export async function deleteFiles(paths: string[]): Promise<void> {
  const valid = paths.filter(isFilePath);
  if (!valid.length) return;
  if (storageMode() === "vercel") {
    await del(valid);
    return;
  }
  await Promise.all(valid.map((p) => rm(localFile(p), { force: true })));
}

function contentTypeFor(p: string): string {
  const ext = p.split(".").pop() ?? "";
  return (
    {
      mp3: "audio/mpeg",
      m4a: "audio/mp4",
      aac: "audio/aac",
      flac: "audio/flac",
      ogg: "audio/ogg",
      oga: "audio/ogg",
      opus: "audio/ogg",
      wav: "audio/wav",
      webm: "audio/webm",
      jpg: "image/jpeg",
    } as Record<string, string>
  )[ext] ?? "application/octet-stream";
}
