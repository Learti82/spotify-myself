"use client";

import { db } from "./db";
import { fetchWithProgress } from "./http";
import { storeOfflineCopy } from "./library";
import { downloadFromCloud, fileUrl, setKeepOffline } from "./sync-client";
import { useDownloads } from "@/store/downloads";
import type { Song } from "./types";

export type PlayableSource = { url: string; local: boolean; release: () => void };

/**
 * Resolves the best way to play a song: the offline copy first (works without
 * internet), then your private synced copy, then the original download URL.
 */
export async function resolvePlayableSource(song: Song): Promise<PlayableSource> {
  const file = await db.audioFiles.get(song.id);
  if (file) {
    const url = URL.createObjectURL(file.blob);
    return { url, local: true, release: () => URL.revokeObjectURL(url) };
  }
  const online = navigator.onLine;
  if (song.cloudPath && online) {
    return { url: fileUrl(song.cloudPath), local: false, release: () => {} };
  }
  if (song.source === "url" && song.sourceUrl && online) {
    return { url: song.sourceUrl, local: false, release: () => {} };
  }
  if (!online) throw new Error(`"${song.title}" isn't downloaded on this device, and you're offline.`);
  throw new Error(`"${song.title}" has no audio file on this device. Re-attach the file to play it.`);
}

export function canDownload(song: Song): boolean {
  return song.source !== "youtube" && !song.offline && Boolean(song.cloudPath || (song.source === "url" && song.sourceUrl));
}

/** Downloads an authorized file into IndexedDB with visible progress. */
export async function downloadForOffline(song: Song): Promise<void> {
  if (song.source === "youtube") throw new Error("YouTube items stream only and can't be downloaded.");
  await setKeepOffline(song.id, true);
  if (song.cloudPath) return downloadFromCloud(song);
  if (!(song.source === "url" && song.sourceUrl)) throw new Error("No downloadable original for this song.");
  const progress = useDownloads.getState();
  progress.set(song.id, { loaded: 0, total: song.size ?? 0, label: song.title });
  try {
    const blob = await fetchWithProgress(`/api/fetch-audio?url=${encodeURIComponent(song.sourceUrl)}`, { cache: "no-store" }, (loaded, total) =>
      progress.set(song.id, { loaded, total: total || song.size || 0, label: song.title }),
    );
    await storeOfflineCopy(song.id, blob);
  } finally {
    progress.done(song.id);
  }
}
