import { NextResponse, type NextRequest } from "next/server";
import { ConflictError, deleteFiles, hasSession, isFilePath, readManifest, storageMode, writeManifest } from "@/lib/storage";
import { mergeManifests, normalizeManifest, type Manifest } from "@/lib/sync-model";

/** The shared library. GET returns it; POST merges a device's copy into it and returns the result. */

export async function GET(request: NextRequest) {
  if (!(await hasSession(request))) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (storageMode() === "off") return NextResponse.json({ error: "Sync is not configured" }, { status: 503 });
  const { data } = await readManifest();
  return NextResponse.json(normalizeManifest(data), { headers: { "cache-control": "no-store" } });
}

/** Files that belonged to items the merge removed (deleted on some device). */
function orphanedFiles(before: Manifest, after: Manifest): string[] {
  const paths: string[] = [];
  for (const [id, song] of Object.entries(before.songs)) {
    if (!after.songs[id] && song.cloudPath) paths.push(song.cloudPath);
  }
  return paths.filter(isFilePath);
}

export async function POST(request: NextRequest) {
  if (!(await hasSession(request))) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (storageMode() === "off") return NextResponse.json({ error: "Sync is not configured" }, { status: 503 });
  let incoming: Manifest;
  try {
    incoming = normalizeManifest(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid library data" }, { status: 400 });
  }

  // Optimistic concurrency: re-read and re-merge if another device wrote in between.
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data, etag } = await readManifest();
    const current = normalizeManifest(data);
    const merged = mergeManifests(current, incoming);
    try {
      await writeManifest(merged, etag);
    } catch (err) {
      if (err instanceof ConflictError) continue;
      return NextResponse.json({ error: (err as Error).message }, { status: 500 });
    }
    const orphans = [...orphanedFiles(current, merged), ...orphanedFiles(incoming, merged)];
    if (orphans.length) await deleteFiles([...new Set(orphans)]).catch(() => {});
    return NextResponse.json(merged, { headers: { "cache-control": "no-store" } });
  }
  return NextResponse.json({ error: "The library is busy; try again." }, { status: 409 });
}
