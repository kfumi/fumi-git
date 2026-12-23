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
  /** 内存持有 Update 句柄，供 downloadAndInstall 调用 */
  pendingUpdate: Update | null;
  hydrateVersion: () => Promise<void>;
  checkForUpdates: () => Promise<void>;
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
  pendingUpdate: null,

  hydrateVersion: async () => {
    try {
      const v = await getVersion();
      if (v) set({ currentVersion: v });
    } catch {
      // 纯浏览器 dev 环境保留默认版本号
    }
  },

  checkForUpdates: async () => {
    if (get().status === "checking" || get().status === "downloading") return;
    set({
      status: "checking",
      error: null,
      downloadedBytes: 0,
      totalBytes: null,
    });
    try {
      const update = await check();
      if (!update) {
        set({
          status: "up-to-date",
          availableVersion: null,
          releaseNotes: null,
          releaseDate: null,
          pendingUpdate: null,
          checkedAt: Date.now(),
        });
        return;
      }
      set({
        status: "available",
        availableVersion: update.version,
        releaseNotes: update.body ?? null,
        releaseDate: update.date ?? null,
        pendingUpdate: update,
        checkedAt: Date.now(),
      });
    } catch (err) {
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
          set({ status: "ready" });
        }
      });
      set({ status: "ready" });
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
