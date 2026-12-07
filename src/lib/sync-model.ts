import type { Playlist, Song } from "./types";

/**
 * The library as shared between devices. It lives as one private JSON file in
 * cloud storage; audio and artwork are separate private files it points to.
 *
 * Merging is last-write-wins per record, using each record's `updatedAt`.
 * Deletions are recorded as tombstones (`song:<id>`, `playlist:<id>`,
 * `fav:<songId>`) so a delete on one device removes the item everywhere.
 * Device-local state (whether a file is stored offline, play counts, history)
 * is deliberately not synced.
 */

/** A song as synced: everything except per-device state. */
export type SyncSong = Omit<Song, "offline" | "playCount" | "lastPlayedAt">;

export interface SyncPlaylist extends Playlist {
  entries: { songId: string; addedAt: number }[];
}

export interface SyncFavorite {
  songId: string;
  likedAt: number;
}

export interface Manifest {
  version: 1;
  songs: Record<string, SyncSong>;
  playlists: Record<string, SyncPlaylist>;
  favorites: Record<string, SyncFavorite>;
  /** `kind:id` → time of deletion. */
  tombstones: Record<string, number>;
  /** artworkId → storage path of the image. */
  artworks: Record<string, string>;
}

export function emptyManifest(): Manifest {
  return { version: 1, songs: {}, playlists: {}, favorites: {}, tombstones: {}, artworks: {} };
}

/** Accepts anything and returns a well-formed manifest (defends against bad input). */
export function normalizeManifest(input: unknown): Manifest {
  const m = (input && typeof input === "object" ? input : {}) as Partial<Manifest>;
  const obj = <T>(v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {});
  return {
    version: 1,
    songs: obj<SyncSong>(m.songs),
    playlists: obj<SyncPlaylist>(m.playlists),
    favorites: obj<SyncFavorite>(m.favorites),
    tombstones: obj<number>(m.tombstones),
    artworks: obj<string>(m.artworks),
  };
}

function newer<T>(a: T | undefined, b: T | undefined, time: (x: T) => number): T | undefined {
  if (!a) return b;
  if (!b) return a;
  return time(b) > time(a) ? b : a;
}

function mergeRecords<T>(
  a: Record<string, T>,
  b: Record<string, T>,
  time: (x: T) => number,
  tombstone: (id: string) => number | undefined,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const rec = newer(a[id], b[id], time);
    if (!rec) continue;
    const deletedAt = tombstone(id);
    if (deletedAt !== undefined && deletedAt >= time(rec)) continue;
    out[id] = rec;
  }
  return out;
}

/** Deterministic, order-independent merge of two manifests. */
export function mergeManifests(a: Manifest, b: Manifest): Manifest {
  const tombstones: Record<string, number> = { ...a.tombstones };
  for (const [k, t] of Object.entries(b.tombstones)) tombstones[k] = Math.max(t, tombstones[k] ?? 0);
  return {
    version: 1,
    tombstones,
    songs: mergeRecords(a.songs, b.songs, (s) => s.updatedAt ?? 0, (id) => tombstones[`song:${id}`]),
    playlists: mergeRecords(a.playlists, b.playlists, (p) => p.updatedAt ?? 0, (id) => tombstones[`playlist:${id}`]),
    favorites: mergeRecords(a.favorites, b.favorites, (f) => f.likedAt ?? 0, (id) => tombstones[`fav:${id}`]),
    artworks: { ...a.artworks, ...b.artworks },
  };
}

/** Storage paths are always of this shape; anything else is rejected server-side. */
export const STORAGE_PATH_RE = /^(audio|art)\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/;

export function audioPath(songId: string, fileName?: string, mimeType?: string): string {
  const MIME_EXT: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
  };
  const fromName = fileName?.toLowerCase().match(/\.([a-z0-9]{1,5})$/)?.[1];
  const ext = fromName ?? (mimeType ? MIME_EXT[mimeType.split(";")[0]] : undefined) ?? "bin";
  return `audio/${songId}.${ext}`;
}

export function artworkPath(artworkId: string): string {
  return `art/${artworkId}.jpg`;
}
