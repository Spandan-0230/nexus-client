import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitUiHint } from "../components/NotificationToast";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../lib/firebase";
import { registerLogoutHook, toUserErrorMessage } from "./authBridge";
import { downloadEncryptedMedia, formatFileSize, type AttachmentMeta } from "./chatSync";
import { isAndroidClient } from "./deviceSessionService";
import { downloadEncryptedDmMedia } from "./dmService";
import { downloadEncryptedGroupMedia, type WrappedGroupMemberKey } from "./groupService";
import { getPrivacyPrefs, updatePrivacyPrefs } from "./privacyService";

export type DownloadStatus = "downloading" | "completed" | "failed" | "cancelled";

export interface DownloadItem {
  id: string;
  name: string;
  size: number;
  bytesDone: number;
  progressPct: number;
  speedBps: number;
  etaSecs: number | null;
  status: DownloadStatus;
  path: string | null;
  uri?: string | null;
  mimeType?: string;
  isImage?: boolean;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

interface AndroidDownloadBridge {
  saveFileBase64?: (name: string, mime: string, b64: string) => boolean;
  saveFileBase64WithUri?: (name: string, mime: string, b64: string) => string;
  openSavedFile?: (uri: string, mime: string) => boolean;
  openSavedFolder?: (isImage: boolean) => boolean;
}

function getAndroidBridge(): AndroidDownloadBridge | undefined {
  return (window as unknown as { NexusAndroidAuth?: AndroidDownloadBridge }).NexusAndroidAuth;
}

const LEGACY_HISTORY_STORAGE_KEY = "nexus_dl_history_v1";
const HISTORY_STORAGE_KEY_PREFIX = "nexus_dl_history_v2:";
const MAX_HISTORY = 24;
const cancelledIds = new Set<string>();
const pendingBatchIds = new Set<string>();
const downloadControllers = new Map<string, AbortController>();
const retryMeta = new Map<string, { attachment: AttachmentMeta; ctx: DownloadContext }>();
const listeners = new Set<() => void>();
let dlAuthEpoch = 0;
let activeDlUid: string | null = null;

function historyKeyForUid(uid: string): string {
  return `${HISTORY_STORAGE_KEY_PREFIX}${uid}`;
}

function isPersistentSession(): boolean {
  try {
    return !(
      typeof sessionStorage !== "undefined" &&
      Boolean(sessionStorage.getItem("nexus_cached_profile_v1")) &&
      !localStorage.getItem("nexus_cached_profile_v1")
    );
  } catch {
    return true;
  }
}

function formatPreviewPath(folder: string, fileName: string): string {
  const cleanFolder = folder.replace(/[\\/]+$/, "");
  const cleanName = fileName.replace(/[\\/]+/g, "_");
  const sep = cleanFolder.includes("/") && !cleanFolder.includes("\\") ? "/" : "\\";
  return `${cleanFolder}${sep}${cleanName}`;
}

function loadPersistedHistory(uid: string | null): DownloadItem[] {
  if (!uid) return [];
  try {
    localStorage.removeItem(LEGACY_HISTORY_STORAGE_KEY);
    const raw =
      (typeof sessionStorage !== "undefined" ? sessionStorage.getItem(historyKeyForUid(uid)) : null) ??
      localStorage.getItem(historyKeyForUid(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (i): i is DownloadItem =>
          Boolean(i && typeof i.id === "string" && typeof i.name === "string" && i.status !== "downloading")
      )
      .slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

function persistHistory(): void {
  if (!activeDlUid) return;
  try {
    const key = historyKeyForUid(activeDlUid);
    const finished = itemsState
      .filter((i) => i.status !== "downloading")
      .slice(0, MAX_HISTORY);
    const serialized = JSON.stringify(finished);
    if (isPersistentSession()) {
      localStorage.setItem(key, serialized);
      if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
    } else if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(key, serialized);
      localStorage.removeItem(key);
    }
  } catch {
    // ignore quota errors
  }
}

const itemsState: DownloadItem[] = [];

function syncDownloadUid(uid: string | null): void {
  const nextUid = uid && uid.trim() ? uid.trim() : null;
  if (nextUid === activeDlUid) return;
  if (activeDlUid !== null) {
    dlAuthEpoch += 1;
    cancelledIds.clear();
    pendingBatchIds.clear();
    retryMeta.clear();
    for (const ctrl of downloadControllers.values()) {
      ctrl.abort();
    }
    downloadControllers.clear();
  }
  activeDlUid = nextUid;
  itemsState.length = 0;
  itemsState.push(...loadPersistedHistory(nextUid));
  for (const l of listeners) l();
}

try {
  syncDownloadUid(auth.currentUser?.uid ?? null);
  if (typeof window !== "undefined") {
    onAuthStateChanged(auth, (user) => syncDownloadUid(user?.uid ?? null));
  }
} catch {
  // ignore non-browser init
}

registerLogoutHook((uid) => {
  dlAuthEpoch += 1;
  cancelledIds.clear();
  pendingBatchIds.clear();
  retryMeta.clear();
  for (const ctrl of downloadControllers.values()) {
    ctrl.abort();
  }
  downloadControllers.clear();
  itemsState.length = 0;
  try {
    localStorage.removeItem(LEGACY_HISTORY_STORAGE_KEY);
    const targetUid = uid || activeDlUid;
    if (targetUid) {
      localStorage.removeItem(historyKeyForUid(targetUid));
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(historyKeyForUid(targetUid));
      }
    }
  } catch {
    // ignore
  }
  activeDlUid = null;
  for (const l of listeners) l();
});

function emit(): void {
  persistHistory();
  for (const l of listeners) l();
}

export function cancelDownloadItem(id: string): void {
  cancelledIds.add(id);
  const ctrl = downloadControllers.get(id);
  if (ctrl) {
    ctrl.abort();
    downloadControllers.delete(id);
  }
  patchItem(id, {
    status: "cancelled",
    path: null,
    speedBps: 0,
    etaSecs: null,
    error: "Cancelled",
    finishedAt: Date.now(),
  });
}

export async function pickDefaultDownloadFolder(): Promise<string | null> {
  if (!hasTauriDesktopCommands()) return null;
  try {
    const chosen = await invoke<string | null>("pick_save_folder");
    if (chosen) {
      updatePrivacyPrefs({ defaultDownloadFolder: chosen });
    }
    return chosen;
  } catch (err) {
    emitUiHint(
      "Folder dialog failed",
      toUserErrorMessage(err, "Could not open folder picker."),
      "warning"
    );
    return null;
  }
}

function getSnapshot(): DownloadItem[] {
  return [...itemsState];
}

function addItem(item: DownloadItem): void {
  itemsState.unshift(item);
  if (itemsState.length > MAX_HISTORY) {
    // Drop oldest finished items first so active downloads remain visible.
    for (let i = itemsState.length - 1; i >= 0 && itemsState.length > MAX_HISTORY; i -= 1) {
      if (itemsState[i].status !== "downloading") {
        const [evicted] = itemsState.splice(i, 1);
        if (evicted) {
          retryMeta.delete(evicted.id);
          if (!pendingBatchIds.has(evicted.id)) {
            cancelledIds.delete(evicted.id);
          }
        }
      }
    }
  }
  emit();
}

function patchItem(id: string, patch: Partial<DownloadItem>): void {
  const idx = itemsState.findIndex((i) => i.id === id);
  if (idx === -1) return;
  itemsState[idx] = { ...itemsState[idx], ...patch };
  emit();
}

function hasTauriDesktopCommands(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !isAndroidClient()
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(new Error("Could not read file data."));
    reader.readAsDataURL(blob);
  });
}

function triggerBrowserBlobDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function formatEta(secs: number | null): string {
  if (secs === null || !Number.isFinite(secs) || secs < 0) return "Calculating...";
  if (secs < 1) return "< 1s left";
  if (secs < 60) return `${Math.ceil(secs)}s left`;
  const m = Math.floor(secs / 60);
  const s = Math.ceil(secs % 60);
  return `${m}m ${s}s left`;
}

export function useDownloads(): DownloadItem[] {
  const [items, setItems] = useState<DownloadItem[]>(() => getSnapshot());
  useEffect(() => {
    const onUpdate = () => setItems(getSnapshot());
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);
  return items;
}

export function clearFinishedDownloads(): void {
  for (let i = itemsState.length - 1; i >= 0; i -= 1) {
    if (itemsState[i].status !== "downloading") {
      const removed = itemsState.splice(i, 1)[0];
      cancelledIds.delete(removed.id);
      retryMeta.delete(removed.id);
    }
  }
  emit();
}

export function canRetryDownloadItem(id: string): boolean {
  return retryMeta.has(id);
}

export async function retryDownloadItem(id: string): Promise<void> {
  const saved = retryMeta.get(id);
  if (!saved) return;
  const idx = itemsState.findIndex((i) => i.id === id);
  if (idx !== -1 && itemsState[idx].status !== "downloading") {
    itemsState.splice(idx, 1);
    retryMeta.delete(id);
    cancelledIds.delete(id);
    emit();
  }
  await startAttachmentDownload(saved.attachment, saved.ctx);
}

export async function openDownloadItem(item: DownloadItem): Promise<void> {
  if (item.status !== "completed") return;
  if (isAndroidClient()) {
    if (!item.uri) {
      emitUiHint("Cannot open file", "Saved file link unavailable.", "warning");
      return;
    }
    if (item.mimeType === "application/vnd.android.package-archive") {
      emitUiHint(
        "Open from Downloads",
        "App update files cannot be opened directly from here. Open it from your device's Downloads app.",
        "warning"
      );
      return;
    }
    const ok = getAndroidBridge()?.openSavedFile?.(
      item.uri,
      item.mimeType || "application/octet-stream"
    );
    if (!ok) {
      emitUiHint("Cannot open file", "No app available to open this file.", "warning");
    }
    return;
  }
  if (!item.path || !hasTauriDesktopCommands()) return;
  try {
    await invoke("open_downloaded_file", { path: item.path });
  } catch (err) {
    emitUiHint("Cannot open file", toUserErrorMessage(err, "File unavailable."), "warning");
  }
}

export async function revealDownloadItem(item: DownloadItem): Promise<void> {
  if (item.status !== "completed") return;
  if (isAndroidClient()) {
    const ok = getAndroidBridge()?.openSavedFolder?.(Boolean(item.isImage));
    if (!ok) {
      emitUiHint(
        "Cannot open folder",
        item.isImage ? "Could not open Gallery." : "Could not open Downloads.",
        "warning"
      );
    }
    return;
  }
  if (!item.path || !hasTauriDesktopCommands()) return;
  try {
    await invoke("reveal_in_folder", { path: item.path });
  } catch (err) {
    emitUiHint("Cannot open folder", toUserErrorMessage(err, "Folder unavailable."), "warning");
  }
}

interface DownloadContext {
  uid: string;
  vaultKey: CryptoKey;
  conversationId?: string;
  peerUid?: string;
  group?: { id: string; myWrappedKey: WrappedGroupMemberKey | null };
  /** Optional already-decrypted blob so immediate single downloads avoid re-decrypting. */
  cachedBlob?: Blob;
  /** Silent mode skips individual completion toasts when batch-downloading. */
  silentToast?: boolean;
}

async function runSingleDownloadTask(
  itemId: string,
  attachment: AttachmentMeta,
  ctx: DownloadContext,
  target: { mode: "path"; path: string } | { mode: "folder"; folder: string } | { mode: "platform" },
  signal?: AbortSignal
): Promise<"completed" | "failed" | "cancelled"> {
  const startedAt = Date.now();
  const controller = new AbortController();
  downloadControllers.set(itemId, controller);
  const onParentAbort = () => {
    cancelDownloadItem(itemId);
  };
  if (signal) {
    if (signal.aborted) {
      cancelledIds.add(itemId);
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const isCancelled = () => cancelledIds.has(itemId) || controller.signal.aborted;
  const updateProgress = (done: number, total: number) => {
    if (isCancelled()) return;
    const safeTotal = Math.max(1, total || attachment.size || 1);
    const pct = Math.min(99, Math.round((done / safeTotal) * 100));
    const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    const speedBps = done / elapsedSec;
    const remaining = Math.max(0, safeTotal - done);
    const etaSecs = speedBps > 0 ? remaining / speedBps : null;
    patchItem(itemId, {
      bytesDone: done,
      size: safeTotal,
      progressPct: pct,
      speedBps,
      etaSecs,
    });
  };

  try {
    if (isCancelled()) {
      cancelledIds.delete(itemId);
      return "cancelled";
    }
    let blob: Blob;
    if (ctx.cachedBlob) {
      blob = ctx.cachedBlob;
      updateProgress(blob.size || attachment.size, blob.size || attachment.size);
    } else if (ctx.group) {
      blob = await downloadEncryptedGroupMedia(
        ctx.uid,
        ctx.vaultKey,
        ctx.group,
        attachment,
        updateProgress
      );
    } else if (ctx.conversationId && ctx.peerUid) {
      blob = await downloadEncryptedDmMedia(
        ctx.uid,
        ctx.vaultKey,
        ctx.conversationId,
        ctx.peerUid,
        attachment,
        updateProgress
      );
    } else {
      blob = await downloadEncryptedMedia(ctx.uid, ctx.vaultKey, attachment, updateProgress);
    }

    if (isCancelled()) {
      cancelledIds.delete(itemId);
      return "cancelled";
    }

    let savedPath: string | null = null;
    let savedName = attachment.name;
    let savedUri: string | null = null;
    let savedMime = blob.type || attachment.mimeType || "application/octet-stream";
    let savedIsImage = savedMime.startsWith("image/");
    let suppressToast = false;
    if (target.mode === "path" && hasTauriDesktopCommands()) {
      const b64 = await blobToBase64(blob);
      if (isCancelled()) {
        cancelledIds.delete(itemId);
        return "cancelled";
      }
      savedPath = await invoke<string>("save_bytes_to_path", {
        path: target.path,
        dataBase64: b64,
      });
    } else if (target.mode === "folder" && hasTauriDesktopCommands()) {
      const b64 = await blobToBase64(blob);
      if (isCancelled()) {
        cancelledIds.delete(itemId);
        return "cancelled";
      }
      savedPath = await invoke<string>("save_bytes_in_folder", {
        folder: target.folder,
        fileName: attachment.name,
        dataBase64: b64,
      });
    } else if (isAndroidClient()) {
      const bridge = getAndroidBridge();
      if (!bridge?.saveFileBase64WithUri && !bridge?.saveFileBase64) {
        throw new Error("Android storage bridge is unavailable.");
      }
      const b64 = await blobToBase64(blob);
      if (isCancelled()) {
        cancelledIds.delete(itemId);
        return "cancelled";
      }
      if (bridge.saveFileBase64WithUri) {
        const rawRes = bridge.saveFileBase64WithUri(attachment.name, savedMime, b64);
        if (!rawRes) {
          throw new Error("Could not save file on device.");
        }
        try {
          const parsed = JSON.parse(rawRes) as {
            ok?: boolean;
            uri?: string;
            displayName?: string;
            displayPath?: string;
            mimeType?: string;
            isImage?: boolean;
          };
          if (!parsed.ok) {
            throw new Error("Could not save file on device.");
          }
          savedUri = parsed.uri || null;
          savedName = parsed.displayName || attachment.name;
          savedPath =
            parsed.displayPath ||
            (savedIsImage ? `Pictures/Nexus/${savedName}` : `Downloads/Nexus/${savedName}`);
          savedMime = parsed.mimeType || savedMime;
          savedIsImage = Boolean(parsed.isImage ?? savedIsImage);
        } catch {
          throw new Error("Could not save file on device.");
        }
      } else {
        const ok = bridge.saveFileBase64!(attachment.name, savedMime, b64);
        if (!ok) {
          throw new Error("Could not save file on device.");
        }
        suppressToast = true; // legacy bridge already shows native Toast
        savedPath = savedIsImage
          ? `Pictures/Nexus/${attachment.name}`
          : `Downloads/Nexus/${attachment.name}`;
      }
    } else {
      triggerBrowserBlobDownload(blob, attachment.name);
      savedPath = null;
    }

    if (isCancelled()) {
      return "cancelled";
    }

    const totalSize = blob.size || attachment.size;
    retryMeta.delete(itemId);
    patchItem(itemId, {
      status: "completed",
      name: savedName,
      bytesDone: totalSize,
      size: totalSize,
      progressPct: 100,
      speedBps: 0,
      etaSecs: 0,
      path: savedPath,
      uri: savedUri,
      mimeType: savedMime,
      isImage: savedIsImage,
      finishedAt: Date.now(),
    });
    if (!ctx.silentToast && !suppressToast) {
      emitUiHint(
        "Download complete",
        `${savedName} · ${formatFileSize(totalSize)}`,
        "info"
      );
    }
    return "completed";
  } catch (err) {
    if (isCancelled()) {
      return "cancelled";
    }
    const msg = toUserErrorMessage(err, "Download failed.");
    patchItem(itemId, {
      status: "failed",
      path: null,
      speedBps: 0,
      etaSecs: null,
      error: msg,
      finishedAt: Date.now(),
    });
    if (!ctx.silentToast) {
      emitUiHint("Download failed", `${attachment.name} — ${msg}`, "warning");
    }
    return "failed";
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
    cancelledIds.delete(itemId);
    downloadControllers.delete(itemId);
  }
}

export async function startAttachmentDownload(
  attachment: AttachmentMeta,
  ctx: DownloadContext
): Promise<void> {
  const startEpoch = dlAuthEpoch;
  syncDownloadUid(ctx.uid);
  let target:
    | { mode: "path"; path: string }
    | { mode: "folder"; folder: string }
    | { mode: "platform" } = { mode: "platform" };

  if (hasTauriDesktopCommands()) {
    const defaultFolder = getPrivacyPrefs().defaultDownloadFolder;
    if (defaultFolder) {
      target = { mode: "folder", folder: defaultFolder };
    } else {
      try {
        const chosen = await invoke<string | null>("pick_save_path", {
          defaultName: attachment.name,
        });
        if (!chosen || startEpoch !== dlAuthEpoch) return;
        target = { mode: "path", path: chosen };
      } catch (err) {
        emitUiHint(
          "Save dialog failed",
          toUserErrorMessage(err, "Could not open save dialog."),
          "warning"
        );
        return;
      }
    }
  }
  if (startEpoch !== dlAuthEpoch) return;

  const itemId = `dl-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  retryMeta.set(itemId, { attachment, ctx: { ...ctx, cachedBlob: undefined } });
  addItem({
    id: itemId,
    name: attachment.name,
    size: Math.max(1, attachment.size),
    bytesDone: 0,
    progressPct: 0,
    speedBps: 0,
    etaSecs: null,
    status: "downloading",
    path:
      target.mode === "path"
        ? target.path
        : target.mode === "folder"
          ? formatPreviewPath(target.folder, attachment.name)
          : null,
    startedAt: Date.now(),
  });

  await runSingleDownloadTask(itemId, attachment, ctx, target);
}

export async function startBatchDownload(
  attachments: AttachmentMeta[],
  ctx: Omit<DownloadContext, "cachedBlob" | "silentToast">,
  signal?: AbortSignal
): Promise<void> {
  if (attachments.length === 0) return;
  if (attachments.length === 1) {
    await startAttachmentDownload(attachments[0], ctx);
    return;
  }

  const startEpoch = dlAuthEpoch;
  syncDownloadUid(ctx.uid);
  let target:
    | { mode: "folder"; folder: string }
    | { mode: "platform" } = { mode: "platform" };

  if (hasTauriDesktopCommands()) {
    const defaultFolder = getPrivacyPrefs().defaultDownloadFolder;
    if (defaultFolder) {
      target = { mode: "folder", folder: defaultFolder };
    } else {
      try {
        const chosenFolder = await invoke<string | null>("pick_save_folder");
        if (!chosenFolder || startEpoch !== dlAuthEpoch) return;
        target = { mode: "folder", folder: chosenFolder };
      } catch (err) {
        emitUiHint(
          "Folder dialog failed",
          toUserErrorMessage(err, "Could not open folder picker."),
          "warning"
        );
        return;
      }
    }
  }
  if (startEpoch !== dlAuthEpoch) return;

  const queued = attachments.map((att, idx) => {
    const id = `dl-${Date.now()}-${idx}-${Math.random().toString(16).slice(2)}`;
    retryMeta.set(id, { attachment: att, ctx });
    pendingBatchIds.add(id);
    addItem({
      id,
      name: att.name,
      size: Math.max(1, att.size),
      bytesDone: 0,
      progressPct: 0,
      speedBps: 0,
      etaSecs: null,
      status: "downloading",
      path: target.mode === "folder" ? formatPreviewPath(target.folder, att.name) : null,
      startedAt: Date.now(),
    });
    return { id, att };
  });

  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  for (const entry of queued) {
    pendingBatchIds.delete(entry.id);
    if (startEpoch !== dlAuthEpoch) {
      break;
    }
    if (signal?.aborted || cancelledIds.has(entry.id)) {
      cancelledIds.delete(entry.id);
      if (signal?.aborted) {
        patchItem(entry.id, {
          status: "cancelled",
          speedBps: 0,
          etaSecs: null,
          error: "Cancelled",
          finishedAt: Date.now(),
        });
      }
      cancelled += 1;
      continue;
    }
    const outcome = await runSingleDownloadTask(
      entry.id,
      entry.att,
      { ...ctx, silentToast: true },
      target,
      signal
    );
    if (outcome === "completed") succeeded += 1;
    else if (outcome === "cancelled") cancelled += 1;
    else failed += 1;
  }

  const canToast = !isAndroidClient() || Boolean(getAndroidBridge()?.saveFileBase64WithUri);
  if (!canToast) return;

  if (failed === 0 && cancelled === 0) {
    emitUiHint("Downloads complete", `Saved ${succeeded} files.`, "info");
  } else if (succeeded === 0 && failed === 0 && cancelled > 0) {
    emitUiHint(
      "Downloads cancelled",
      `Cancelled ${cancelled} file${cancelled === 1 ? "" : "s"}.`,
      "info"
    );
  } else {
    const parts: string[] = [];
    if (succeeded > 0) parts.push(`${succeeded} saved`);
    if (cancelled > 0) parts.push(`${cancelled} cancelled`);
    if (failed > 0) parts.push(`${failed} failed`);
    emitUiHint(
      failed > 0 ? "Download finished with errors" : "Downloads finished",
      parts.join(" · "),
      failed > 0 ? "warning" : "info"
    );
  }
}
