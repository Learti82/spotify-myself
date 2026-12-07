"use client";

import { canDownload, downloadForOffline } from "./audio-source";
import { db } from "./db";
import { deleteSong, hasRemoteOriginal, removeOfflineCopy, toggleFavorite } from "./library";
import { setKeepOffline } from "./sync-client";
import type { Song } from "./types";
import { usePlayer } from "@/store/player";
import { toast, useUI } from "@/store/ui";

/** UI-level actions shared by menus, rows and pages (toasts + confirmations). */

export async function likeSong(song: Song) {
  const liked = await toggleFavorite(song.id);
  toast(liked ? "Added to Liked Songs" : "Removed from Liked Songs");
}

export async function downloadSong(song: Song) {
  if (!canDownload(song)) return;
  try {
    await downloadForOffline(song);
    toast(`"${song.title}" is available offline`, "success");
  } catch (err) {
    toast((err as Error).message, "error");
  }
}

export async function downloadMany(songs: Song[]) {
  const list = songs.filter(canDownload);
  if (!list.length) return toast("Nothing to download");
  for (const s of list) {
    try {
      await downloadForOffline(s);
    } catch (err) {
      toast(`${s.title}: ${(err as Error).message}`, "error");
    }
  }
  toast(`Downloaded ${list.length} song${list.length === 1 ? "" : "s"}`, "success");
}

export async function removeOffline(song: Song) {
  if (!hasRemoteOriginal(song)) {
    const ok = await useUI.getState().askConfirm({
      title: "Remove offline file?",
      message:
        "This song only exists on this device. The library entry will stay, but you'll need to re-attach the file to play it again.",
      confirmLabel: "Remove file",
      danger: true,
    });
    if (!ok) return;
  }
  await removeOfflineCopy(song.id);
  await setKeepOffline(song.id, false); // don't let sync download it again
  toast("Removed offline copy from this device. The song stays in your library.");
}

export async function deleteSongWithConfirm(song: Song) {
  const ok = await useUI.getState().askConfirm({
    title: "Delete from library?",
    message: `"${song.title}" will be removed from your library and playlists${
      song.cloudPath ? " on all your devices, and its synced file will be deleted" : ""
    }.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  usePlayer.getState().removeSongEverywhere(song.id);
  await deleteSong(song.id); // records a deletion that sync passes on to your other devices
  toast("Deleted from your library");
}

export async function songsByIds(ids: string[]): Promise<Song[]> {
  return (await db.songs.bulkGet(ids)).filter((s): s is Song => Boolean(s));
}
