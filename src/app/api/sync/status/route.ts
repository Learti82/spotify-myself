import { connection, NextResponse, type NextRequest } from "next/server";
import { hasSession, storageMode } from "@/lib/storage";

export async function GET(request: NextRequest) {
  await connection(); // read env at request time, not build time
  if (!(await hasSession(request))) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  return NextResponse.json({ mode: storageMode() });
}
