"use client";

import { create } from "zustand";
import { db, uid } from "./db";
import { fetchWithProgress, putWithProgress } from "./http";
import { storeOfflineCopy } from "./library";
import {
  artworkPath,
  audioPath,
  normalizeManifest,
  type Manifest,
  type SyncPlaylist,
  type SyncSong,
} from "./sync-model";
import type { Song } from "./types";
import { useDownloads } from "@/store/downloads";

/**
 * Keeps this device's library in step with your other devices.
 *
 * 1. Upload: audio and artwork that only exist on this device go to private
 *    cloud storage (so other devices can fetch them).
 * 2. Merge: this device's library is sent to the server, which merges it with
 *    the shared copy (last change wins per item; deletions propagate).
 * 3. Apply: the merged library is written back here; new songs appear, deleted
 *    ones disappear, playlists and likes update.
 * 4. Download: songs not yet on this device are downloaded for offline use
 *    (unless you turned that off, or removed that song's offline copy).
 */

export type SyncMode = "vercel" | "local" | "off";

interface SyncState {
  mode: SyncMode | null;
  status: "idle" | "syncing" | "error";
  error?: string;
  lastSyncAt?: number;
  pendingUploads: number;
  autoDownload: boolean;
  set: (patch: Partial<SyncState>) => void;
}

export const useSync = create<SyncState>((set) => ({
  mode: null,
  status: "idle",
  pendingUploads: 0,
  autoDownload: true,
  set: (patch) => set(patch),
}));

// ---------- meta helpers ----------

async function getMeta<T>(key: string, fallback: T): Promise<T> {
  return ((await db.meta.get(key))?.value as T | undefined) ?? fallback;
}
async function setMeta(key: string, value: unknown) {
  await db.meta.put({ key, value });
}

/** Songs whose offline copy you removed on this device: never auto-downloaded again. */
export async function setKeepOffline(songId: string, keep: boolean) {
  const skip = new Set(await getMeta<string[]>("noAutoDownload", []));
  if (keep) skip.delete(songId);
  else skip.add(songId);
  await setMeta("noAutoDownload", [...skip]);
}

export async function setAutoDownload(on: boolean) {
  await setMeta("autoDownload", on);
  useSync.getState().set({ autoDownload: on });
  if (on) void syncNow();
}

// ---------- server calls ----------

async function fetchMode(): Promise<SyncMode> {
  try {
    const res = await fetch("/api/sync/status", { cache: "no-store" });
    if (!res.ok) return "off";
    return (await res.json()).mode as SyncMode;
  } catch {
    return "off";
  }
}

export function fileUrl(path: string): string {
  return `/api/sync/file?path=${encodeURIComponent(path)}`;
}

async function uploadFile(path: string, blob: Blob, onProgress?: (loaded: number, total: number) => void) {
  const mode = useSync.getState().mode;
  if (mode === "vercel") {
    const { upload } = await import("@vercel/blob/client");
    await upload(path, blob, {
      access: "private",
      handleUploadUrl: "/api/sync/upload",
      contentType: blob.type || (path.startsWith("art/") ? "image/jpeg" : "application/octet-stream"),
      multipart: blob.size > 8 * 1024 * 1024,
      onUploadProgress: onProgress ? (e) => onProgress(e.loaded, e.total) : undefined,
    });
  } else {
    await putWithProgress(fileUrl(path), blob, { "content-type": blob.type || "application/octet-stream" }, onProgress ?? (() => {}));
  }
}

// ---------- 1. uploads ----------

async function uploadPending(): Promise<void> {
  const dl = useDownloads.getState();
  const pending = await db.songs.filter((s) => s.offline === 1 && s.source !== "youtube" && !s.cloudPath).toArray();
  useSync.getState().set({ pendingUploads: pending.length });
  for (const song of pending) {
    const file = await db.audioFiles.get(song.id);
    if (!file) continue;
    const path = audioPath(song.id, song.fileName, song.mimeType ?? file.blob.type);
    const label = `Syncing ${song.title}`;
    dl.set(song.id, { loaded: 0, total: file.size, label });
    try {
      await uploadFile(path, file.blob, (loaded, total) => dl.set(song.id, { loaded, total, label }));
      await db.songs.update(song.id, { cloudPath: path, updatedAt: Date.now() });
    } finally {
      dl.done(song.id);
      useSync.getState().set({ pendingUploads: Math.max(0, useSync.getState().pendingUploads - 1) });
    }
  }

  // Artwork used by songs and playlist covers.
  const known = await getMeta<Record<string, string>>("artworkPaths", {});
  const used = new Set<string>();
  (await db.songs.toArray()).forEach((s) => s.artworkId && used.add(s.artworkId));
  (await db.playlists.toArray()).forEach((p) => p.coverId && used.add(p.coverId));
  for (const id of used) {
    if (known[id]) continue;
    const art = await db.artworks.get(id);
    if (!art) continue;
    const path = artworkPath(id);
    await uploadFile(path, art.blob);
    known[id] = path;
    await setMeta("artworkPaths", known);
  }
}

// ---------- 2. build this device's manifest ----------

async function localManifest(): Promise<Manifest> {
  const [songs, playlists, entries, favorites, tombstones, artworks] = await Promise.all([
    db.songs.toArray(),
    db.playlists.toArray(),
    db.playlistSongs.toArray(),
    db.favorites.toArray(),
    db.tombstones.toArray(),
    getMeta<Record<string, string>>("artworkPaths", {}),
  ]);
  const m: Manifest = { version: 1, songs: {}, playlists: {}, favorites: {}, tombstones: {}, artworks };
  for (const s of songs) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { offline, playCount, lastPlayedAt, ...rest } = s;
    m.songs[s.id] = rest;
  }
  for (const p of playlists) {
    m.playlists[p.id] = {
      ...p,
      entries: entries
        .filter((e) => e.playlistId === p.id)
        .sort((a, b) => a.position - b.position)
        .map((e) => ({ songId: e.songId, addedAt: e.addedAt })),
    };
  }
  for (const f of favorites) m.favorites[f.songId] = { songId: f.songId, likedAt: f.likedAt };
  for (const t of tombstones) m.tombstones[t.key] = t.deletedAt;
  return m;
}

// ---------- 3. apply the merged library here ----------

let applying = false;

async function applyManifest(m: Manifest): Promise<{ added: number }> {
  let added = 0;
  applying = true;
  try {
    await db.transaction(
      "rw",
      [db.songs, db.audioFiles, db.playlists, db.playlistSongs, db.favorites, db.history, db.tombstones, db.meta],
      async () => {
        // Deletions first.
        for (const [key, deletedAt] of Object.entries(m.tombstones)) {
          await db.tombstones.put({ key, deletedAt });
          const [kind, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
          if (kind === "song" && !m.songs[id] && (await db.songs.get(id))) {
            await db.songs.delete(id);
            await db.audioFiles.delete(id);
            await db.playlistSongs.where("songId").equals(id).delete();
            await db.favorites.delete(id);
            await db.history.where("songId").equals(id).delete();
          } else if (kind === "playlist" && !m.playlists[id]) {
            await db.playlists.delete(id);
            await db.playlistSongs.where("playlistId").equals(id).delete();
          } else if (kind === "fav" && !m.favorites[id]) {
            const fav = await db.favorites.get(id);
            if (fav && fav.likedAt <= deletedAt) await db.favorites.delete(id);
          }
        }

        // Songs: add new ones, take newer edits, keep this device's offline/play state.
        for (const remote of Object.values(m.songs) as SyncSong[]) {
          const local = await db.songs.get(remote.id);
          if (!local) {
            await db.songs.add({ ...remote, offline: 0, playCount: 0 } as Song);
            added++;
          } else if (remote.updatedAt > local.updatedAt) {
            await db.songs.put({ ...remote, offline: local.offline, playCount: local.playCount, lastPlayedAt: local.lastPlayedAt });
          }
        }

        // Playlists: take newer versions and rebuild their order.
        for (const remote of Object.values(m.playlists) as SyncPlaylist[]) {
          const local = await db.playlists.get(remote.id);
          if (local && remote.updatedAt <= local.updatedAt) continue;
          const { entries, ...playlist } = remote;
          await db.playlists.put(playlist);
          await db.playlistSongs.where("playlistId").equals(remote.id).delete();
          await db.playlistSongs.bulkAdd(
            entries
              .filter((e) => m.songs[e.songId])
              .map((e, position) => ({ id: uid(), playlistId: remote.id, songId: e.songId, position, addedAt: e.addedAt })),
          );
        }

        for (const f of Object.values(m.favorites)) {
          if (!(await db.favorites.get(f.songId))) await db.favorites.put({ songId: f.songId, likedAt: f.likedAt });
        }

        const known = await getMeta<Record<string, string>>("artworkPaths", {});
        await setMeta("artworkPaths", { ...known, ...m.artworks });
      },
    );
  } finally {
    applying = false;
  }

  // Artwork referenced here but not stored on this device yet.
  const needed = new Set<string>();
  Object.values(m.songs).forEach((s) => s.artworkId && needed.add(s.artworkId));
  Object.values(m.playlists).forEach((p) => p.coverId && needed.add(p.coverId));
  for (const id of needed) {
    if (!m.artworks[id] || (await db.artworks.get(id))) continue;
    try {
      const res = await fetch(fileUrl(m.artworks[id]));
      if (res.ok) await db.artworks.put({ id, blob: await res.blob() });
    } catch {}
  }
  return { added };
}

// ---------- 4. download for offline ----------

let downloading = false;

async function downloadMissing(): Promise<void> {
  if (downloading || !useSync.getState().autoDownload) return;
  downloading = true;
  try {
    const skip = new Set(await getMeta<string[]>("noAutoDownload", []));
    const missing = await db.songs.filter((s) => !s.offline && Boolean(s.cloudPath) && s.source !== "youtube" && !skip.has(s.id)).toArray();
    for (const song of missing) {
      if (!navigator.onLine) break;
      await downloadFromCloud(song).catch((err) => console.warn("Download failed", song.title, err));
    }
  } finally {
    downloading = false;
  }
}

/** Downloads a synced song's file into this device's offline storage, with progress. */
export async function downloadFromCloud(song: Song): Promise<void> {
  if (!song.cloudPath) throw new Error("This song isn't in your cloud library.");
  const dl = useDownloads.getState();
  dl.set(song.id, { loaded: 0, total: song.size ?? 0, label: song.title });
  try {
    const blob = await fetchWithProgress(fileUrl(song.cloudPath), { cache: "no-store" }, (loaded, total) =>
      dl.set(song.id, { loaded, total: total || song.size || 0, label: song.title }),
    );
    await storeOfflineCopy(song.id, blob.type ? blob : new Blob([blob], { type: song.mimeType ?? "audio/mpeg" }));
  } finally {
    dl.done(song.id);
  }
}

// ---------- orchestration ----------

let running: Promise<void> | null = null;
let again = false;

/** Runs a sync now (or once more after the one in progress). */
export function syncNow(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    const state = useSync.getState();
    if (!navigator.onLine) return;
    if (state.mode === null) state.set({ mode: await fetchMode() });
    if (useSync.getState().mode === "off") return;
    state.set({ status: "syncing", error: undefined });
    try {
      await uploadPending();
      const res = await fetch("/api/sync/library", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(await localManifest()),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? `Sync failed (${res.status})`);
      const { added } = await applyManifest(normalizeManifest(json));
      const now = Date.now();
      await setMeta("lastSyncAt", now);
      state.set({ status: "idle", lastSyncAt: now });
      if (added > 0) {
        const { toast } = await import("@/store/ui");
        toast(`${added} new song${added === 1 ? "" : "s"} from your other devices`, "success");
      }
      void downloadMissing();
    } catch (err) {
      state.set({ status: "error", error: (err as Error).message });
    }
  })().finally(() => {
    running = null;
    if (again) {
      again = false;
      void syncNow();
    }
  });
  return running;
}

/** Starts background sync: on launch, when back online, when reopened, every minute, and after edits. */
export function startSync(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void syncNow(), 1500);
  };

  void (async () => {
    useSync.getState().set({
      autoDownload: await getMeta("autoDownload", true),
      lastSyncAt: await getMeta<number | undefined>("lastSyncAt", undefined),
    });
    void syncNow();
  })();

  const SYNCED_TABLES = ["songs", "playlists", "playlistSongs", "favorites", "tombstones"];
  const onMutated = (parts: Record<string, unknown>) => {
    // Ignore our own writes (applying the merged library, storing downloads).
    if (applying || downloading) return;
    const touched = Object.keys(parts).some((k) => SYNCED_TABLES.some((t) => k.includes(`/${t}/`) || k.endsWith(`/${t}`)));
    if (!touched) return;
    if (running) again = true; // an edit made during a sync gets its own sync right after
    else soon();
  };
  const onVisible = () => document.visibilityState === "visible" && soon();
  const interval = setInterval(() => document.visibilityState === "visible" && void syncNow(), 60_000);

  // Dexie's global change event (also fires for changes made in other tabs).
  void import("dexie").then(({ default: Dexie }) => Dexie.on.storagemutated.subscribe(onMutated));
  window.addEventListener("online", soon);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearTimeout(timer);
    clearInterval(interval);
    void import("dexie").then(({ default: Dexie }) => Dexie.on.storagemutated.unsubscribe(onMutated));
    window.removeEventListener("online", soon);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
