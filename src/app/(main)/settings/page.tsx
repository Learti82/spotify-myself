"use client";

import { Cloud, CloudOff, HardDrive, Keyboard, Loader2, LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/Modal";
import { PageContainer, Section } from "@/components/ui";
import { formatBytes, formatRelativeDate, pluralize } from "@/lib/format";
import { requestPersistentStorage } from "@/lib/library";
import { setAutoDownload, syncNow, useSync } from "@/lib/sync-client";
import { useOnline, useSongs, useStorageEstimate } from "@/hooks/library";
import { SHORTCUTS } from "@/hooks/useKeyboardShortcuts";
import { toast } from "@/store/ui";

export default function SettingsPage() {
  const songs = useSongs();
  const online = useOnline();
  const [persistTick, setPersistTick] = useState(0);
  const storage = useStorageEstimate([songs?.length, persistTick]);
  const sync = useSync();

  const notUploaded = (songs ?? []).filter((s) => s.offline && !s.cloudPath && s.source !== "youtube").length;
  const notHere = (songs ?? []).filter((s) => !s.offline && s.cloudPath).length;
  const offlineBytes = (songs ?? []).filter((s) => s.offline).reduce((t, s) => t + (s.size ?? 0), 0);

  return (
    <PageContainer className="max-w-3xl">
      <h1 className="mb-6 text-3xl font-bold">Settings</h1>

      <Section title="This device">
        <div className="space-y-3 rounded-lg bg-surface p-5 text-sm">
          <div className="flex items-start gap-3">
            <HardDrive size={18} className="mt-0.5 shrink-0 text-muted" />
            <div className="flex-1">
              <p>{pluralize(songs?.filter((s) => s.offline).length ?? 0, "song")} stored offline ({formatBytes(offlineBytes)}).</p>
              {storage && (
                <p className="mt-1 text-muted">
                  Browser storage: {formatBytes(storage.usage)} used of ~{formatBytes(storage.quota)}.{" "}
                  {storage.persisted ? "Persistent storage is on." : "Persistent storage is off — the browser may evict data when space is low."}
                </p>
              )}
            </div>
          </div>
          {storage && !storage.persisted && (
            <Button
              variant="secondary"
              onClick={async () => {
                const ok = await requestPersistentStorage();
                setPersistTick((t) => t + 1);
                toast(ok ? "Persistent storage enabled" : "The browser declined. Installing the app usually allows it.", ok ? "success" : "default");
              }}
            >
              <ShieldCheck size={16} /> Keep my offline music safe
            </Button>
          )}
          <p className="text-muted">Tip: install Cadence from your browser&apos;s menu (“Install app” / “Add to Home Screen”) for a full-screen, offline-ready app.</p>
        </div>
      </Section>

      <Section title="Sync across your devices">
        <div className="space-y-4 rounded-lg bg-surface p-5 text-sm" data-testid="sync-settings">
          {sync.mode === "off" ? (
            <p className="flex items-start gap-2 text-muted">
              <CloudOff size={16} className="mt-0.5 shrink-0" />
              Sync isn&apos;t set up on the server yet, so each device keeps its own library. Connect a private Vercel Blob store to the
              project to sync music between your laptop and phone.
            </p>
          ) : (
            <>
              <p className="flex items-start gap-2">
                <Cloud size={16} className="mt-0.5 shrink-0 text-accent" />
                <span>
                  Music you import on any device appears on all of them. Files are stored privately in your own cloud storage and can only be
                  reached after unlocking Cadence.
                </span>
              </p>
              <p className="text-muted" data-testid="sync-status">
                {!online
                  ? "Offline. Changes will sync when you're back online."
                  : sync.status === "syncing"
                    ? "Syncing…"
                    : sync.status === "error"
                      ? `Last sync failed: ${sync.error}`
                      : sync.lastSyncAt
                        ? `Up to date · last synced ${formatRelativeDate(sync.lastSyncAt).toLowerCase()}`
                        : "Not synced yet."}
                {notUploaded > 0 && ` · ${pluralize(notUploaded, "song")} waiting to upload`}
                {notHere > 0 && ` · ${pluralize(notHere, "song")} not downloaded on this device`}
              </p>
              <label className="flex cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-[var(--color-accent)]"
                  checked={sync.autoDownload}
                  onChange={(e) => void setAutoDownload(e.target.checked)}
                />
                <span>
                  Download all my music to this device for offline listening
                  <span className="block text-muted">Turn off on devices with little storage; songs then stream when online.</span>
                </span>
              </label>
              <Button variant="secondary" disabled={!online || sync.status === "syncing"} onClick={() => void syncNow()}>
                {sync.status === "syncing" ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />} Sync now
              </Button>
            </>
          )}
        </div>
      </Section>

      <Section title="Keyboard shortcuts">
        <ul className="divide-y divide-white/5 rounded-lg bg-surface px-5 text-sm">
          {SHORTCUTS.map(([keys, action]) => (
            <li key={keys} className="flex items-center justify-between py-2.5">
              <span className="text-muted">{action}</span>
              <kbd className="flex items-center gap-1 rounded bg-white/10 px-2 py-0.5 font-mono text-xs"><Keyboard size={12} /> {keys}</kbd>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Account">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface p-5 text-sm">
          <p className="text-muted">This app is private: there is no sign-up, no public profiles and no sharing.</p>
          <form action="/api/auth/logout" method="post">
            <Button variant="secondary" type="submit"><LogOut size={16} /> Lock app</Button>
          </form>
        </div>
      </Section>
    </PageContainer>
  );
}
