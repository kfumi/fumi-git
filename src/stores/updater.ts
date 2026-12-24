// 应用自动更新状态源（基于 @tauri-apps/plugin-updater + @tauri-apps/plugin-process）
import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { classifyUpdaterError } from "../lib/updater";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "ready"
  | "error";

const AUTO_CHECK_KEY = "fumigit.auto-check-updates";
const SKIPPED_VERSION_KEY = "fumigit.skipped-update-version";

function loadAutoCheck(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_CHECK_KEY);
    return raw === null ? true : raw !== "false";
  } catch {
    return true;
  }
}

function loadSkippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY) || null;
  } catch {
    return null;
  }
}

interface UpdaterState {
  currentVersion: string;
  status: UpdateStatus;
  availableVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
  checkedAt: number | null;
  /** 是否在启动时静默自动检查更新（默认开启） */
  autoCheck: boolean;
  /** 用户选择「跳过此版本」的版本号 */
  skippedVersion: string | null;
  /** 本次会话中用户点「稍后」或「后台下载」收起了悬浮更新卡 */
  cardDismissed: boolean;
  /** 内存持有 Update 句柄，供 downloadAndInstall 调用 */
  pendingUpdate: Update | null;
  hydrateVersion: () => Promise<void>;
  setAutoCheck: (enabled: boolean) => void;
  dismissCard: () => void;
  reopenCard: () => void;
  skipCurrentVersion: () => void;
  checkForUpdates: (opts?: { silent?: boolean }) => Promise<void>;
  downloadAndInstall: () => Promise<void>;
  relaunchApp: () => Promise<void>;
}

export const useUpdater = create<UpdaterState>((set, get) => ({
  currentVersion: "0.1.0",
  status: "idle",
  availableVersion: null,
  releaseNotes: null,
  releaseDate: null,
  downloadedBytes: 0,
  totalBytes: null,
  error: null,
  checkedAt: null,
  autoCheck: loadAutoCheck(),
  skippedVersion: loadSkippedVersion(),
  cardDismissed: false,
  pendingUpdate: null,

  hydrateVersion: async () => {
    try {
      const v = await getVersion();
      if (v) set({ currentVersion: v });
    } catch {
      // 纯浏览器 dev 环境保留默认版本号
    }
  },

  setAutoCheck: (enabled) => {
    set({ autoCheck: enabled });
    try {
      localStorage.setItem(AUTO_CHECK_KEY, String(enabled));
    } catch {
      // ignore storage errors
    }
  },

  dismissCard: () => set({ cardDismissed: true }),

  reopenCard: () => set({ cardDismissed: false }),

  skipCurrentVersion: () => {
    const ver = get().availableVersion;
    set({ skippedVersion: ver, cardDismissed: true });
    try {
      if (ver) localStorage.setItem(SKIPPED_VERSION_KEY, ver);
    } catch {
      // ignore storage errors
    }
  },

  checkForUpdates: async (opts) => {
    const silent = opts?.silent ?? false;
    const curStatus = get().status;
    if (curStatus === "checking" || curStatus === "downloading") return;
    if (!silent) {
      set({
        status: "checking",
        error: null,
        downloadedBytes: 0,
        totalBytes: null,
      });
    }
    try {
      const update = await check();
      if (!update) {
        set({
          status: silent ? "idle" : "up-to-date",
          availableVersion: null,
          releaseNotes: null,
          releaseDate: null,
          pendingUpdate: null,
          error: null,
          checkedAt: Date.now(),
        });
        return;
      }
      const isSkipped = silent && update.version === get().skippedVersion;
      set({
        status: "available",
        availableVersion: update.version,
        releaseNotes: update.body ?? null,
        releaseDate: update.date ?? null,
        pendingUpdate: update,
        error: null,
        cardDismissed: isSkipped,
        checkedAt: Date.now(),
      });
    } catch (err) {
      if (silent) {
        // 静默检查失败绝不打扰用户
        return;
      }
      set({
        status: "error",
        error: classifyUpdaterError(err),
        checkedAt: Date.now(),
      });
    }
  },

  downloadAndInstall: async () => {
    const update = get().pendingUpdate;
    if (!update || get().status === "downloading") return;
    set({
      status: "downloading",
      error: null,
      downloadedBytes: 0,
      totalBytes: null,
    });
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          set({ totalBytes: event.data.contentLength ?? null, downloadedBytes: 0 });
        } else if (event.event === "Progress") {
          set((s) => ({ downloadedBytes: s.downloadedBytes + event.data.chunkLength }));
        } else if (event.event === "Finished") {
          set({ status: "ready", cardDismissed: false });
        }
      });
      set({ status: "ready", cardDismissed: false });
    } catch (err) {
      set({
        status: "error",
        error: classifyUpdaterError(err),
      });
    }
  },

  relaunchApp: async () => {
    try {
      await relaunch();
    } catch (err) {
      set({
        status: "error",
        error: classifyUpdaterError(err),
      });
    }
  },
}));
