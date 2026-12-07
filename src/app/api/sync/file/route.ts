import { NextResponse, type NextRequest } from "next/server";
import { hasSession, isFilePath, serveFile, storageMode, writeLocalFile } from "@/lib/storage";

/** Streams a private song or artwork file to the signed-in owner (Range supported for seeking). */
export async function GET(request: NextRequest) {
  if (!(await hasSession(request))) return new Response("Not signed in", { status: 401 });
  if (storageMode() === "off") return new Response("Sync is not configured", { status: 503 });
  const p = request.nextUrl.searchParams.get("path");
  if (!isFilePath(p)) return new Response("Invalid path", { status: 400 });
  return serveFile(p, request.headers.get("range"));
}

/** Local (development/test) mode only: receives an uploaded file. */
export async function PUT(request: NextRequest) {
  if (!(await hasSession(request))) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (storageMode() !== "local") return NextResponse.json({ error: "Not available" }, { status: 404 });
  const p = request.nextUrl.searchParams.get("path");
  if (!isFilePath(p)) return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  await writeLocalFile(p, await request.arrayBuffer());
  return NextResponse.json({ ok: true });
}
