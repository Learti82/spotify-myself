import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse, type NextRequest } from "next/server";
import { hasSession, isFilePath, storageMode } from "@/lib/storage";

/**
 * Vercel mode: issues a short-lived client token so the browser uploads a song
 * or artwork straight to the private Blob store (no 4.5 MB function body limit).
 */
export async function POST(request: NextRequest) {
  if (!(await hasSession(request))) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (storageMode() !== "vercel") return NextResponse.json({ error: "Not available" }, { status: 404 });
  try {
    const body = (await request.json()) as HandleUploadBody;
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!isFilePath(pathname)) throw new Error("Invalid upload path");
        const isAudio = pathname.startsWith("audio/");
        return {
          allowedContentTypes: isAudio ? ["audio/*", "video/mp4", "video/webm", "application/octet-stream"] : ["image/*"],
          maximumSizeInBytes: isAudio ? 500 * 1024 * 1024 : 10 * 1024 * 1024,
          addRandomSuffix: false,
          allowOverwrite: true,
        };
      },
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
