// 应用自动更新状态源（基于 @tauri-apps/plugin-updater + @tauri-apps/plugin-process）
import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  AUTO_CHECK_FOCUS_MIN_GAP_MS,
  AUTO_CHECK_INITIAL_DELAY_MS,
  AUTO_CHECK_INTERVAL_MS,
  AUTO_CHECK_RETRY_DELAYS_MS,
  classifyUpdaterError,
  shouldTriggerAutoCheck,
} from "../lib/updater";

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
  /** 最近一次后台静默检查失败的原因（不弹窗打扰，但供设置页与重试调度观测） */
  lastSilentError: string | null;
  checkedAt: number | null;
  /** 是否自动检查更新（默认开启） */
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
  /** 返回 true 表示本次检查成功拿到远端结果，false 表示跳过或请求失败 */
  checkForUpdates: (opts?: { silent?: boolean }) => Promise<boolean>;
  downloadAndInstall: () => Promise<void>;
  relaunchApp: () => Promise<void>;
}

let silentCheckInFlight = false;

export const useUpdater = create<UpdaterState>((set, get) => ({
  currentVersion: "0.1.0",
  status: "idle",
  availableVersion: null,
  releaseNotes: null,
  releaseDate: null,
  downloadedBytes: 0,
  totalBytes: null,
  error: null,
  lastSilentError: null,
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
    if (enabled) {
      const s = get();
      if (
        shouldTriggerAutoCheck({
          autoCheck: true,
          status: s.status,
          checkedAt: s.checkedAt,
          now: Date.now(),
          minGapMs: 0,
          force: true,
        })
      ) {
        void s.checkForUpdates({ silent: true });
      }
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
    if (curStatus === "checking" || curStatus === "downloading") return false;
    if (silent && silentCheckInFlight) return false;
    if (silent) {
      silentCheckInFlight = true;
    } else {
      set({
        status: "checking",
        error: null,
        lastSilentError: null,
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
          lastSilentError: null,
          checkedAt: Date.now(),
        });
        return true;
      }
      const isSkipped = silent && update.version === get().skippedVersion;
      set({
        status: "available",
        availableVersion: update.version,
        releaseNotes: update.body ?? null,
        releaseDate: update.date ?? null,
        pendingUpdate: update,
        error: null,
        lastSilentError: null,
        cardDismissed: isSkipped,
        checkedAt: Date.now(),
      });
      return true;
    } catch (err) {
      const msg = classifyUpdaterError(err);
      if (silent) {
        // 静默检查失败不打扰用户，但记录原因供重试与诊断
        set({ lastSilentError: msg });
        return false;
      }
      set({
        status: "error",
        error: msg,
        lastSilentError: null,
        checkedAt: Date.now(),
      });
      return false;
    } finally {
      if (silent) silentCheckInFlight = false;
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

/**
 * 启动应用级后台自动更新检测循环：
 * 1. 启动 2.5s 后首次静默检查，若遇瞬时网络失败按退避策略重试（30s → 2min）
 * 2. 每 2 小时定时后台静默轮询一次
 * 3. 窗口切回前台（focus / visibilitychange）且距上次检查 ≥ 30 分钟时自动补查
 * 4. 网络恢复（online）时立即补查之前失败或已过期的检查
 * 返回清理函数，供 App 卸载时释放所有定时器与事件监听。
 */
export function startAutoUpdateLoop(): () => void {
  let disposed = false;
  let retryIndex = 0;
  let retryTimer: number | null = null;

  const clearRetry = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const runSilent = (minGapMs: number, force = false, allowRetry = false) => {
    if (disposed) return;
    const u = useUpdater.getState();
    if (
      !shouldTriggerAutoCheck({
        autoCheck: u.autoCheck,
        status: u.status,
        checkedAt: u.checkedAt,
        now: Date.now(),
        minGapMs,
        force,
      })
    ) {
      return;
    }
    void u.checkForUpdates({ silent: true }).then((ok) => {
      if (disposed) return;
      if (ok) {
        retryIndex = 0;
        clearRetry();
        return;
      }
      const after = useUpdater.getState();
      if (
        allowRetry &&
        after.autoCheck &&
        after.lastSilentError &&
        retryIndex < AUTO_CHECK_RETRY_DELAYS_MS.length
      ) {
        const delay = AUTO_CHECK_RETRY_DELAYS_MS[retryIndex];
        retryIndex += 1;
        clearRetry();
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          runSilent(0, true, true);
        }, delay);
      }
    });
  };

  const startupTimer = window.setTimeout(() => {
    runSilent(0, true, true);
  }, AUTO_CHECK_INITIAL_DELAY_MS);

  const pollInterval = window.setInterval(() => {
    retryIndex = 0;
    runSilent(AUTO_CHECK_INTERVAL_MS, false, true);
  }, AUTO_CHECK_INTERVAL_MS);

  const onFocusOrVisible = () => {
    if (document.visibilityState === "hidden") return;
    runSilent(AUTO_CHECK_FOCUS_MIN_GAP_MS, false, false);
  };

  const onOnline = () => {
    const u = useUpdater.getState();
    if (u.lastSilentError) {
      retryIndex = 0;
      runSilent(0, true, true);
    } else {
      runSilent(AUTO_CHECK_FOCUS_MIN_GAP_MS, false, false);
    }
  };

  window.addEventListener("focus", onFocusOrVisible);
  document.addEventListener("visibilitychange", onFocusOrVisible);
  window.addEventListener("online", onOnline);

  return () => {
    disposed = true;
    window.clearTimeout(startupTimer);
    window.clearInterval(pollInterval);
    clearRetry();
    window.removeEventListener("focus", onFocusOrVisible);
    document.removeEventListener("visibilitychange", onFocusOrVisible);
    window.removeEventListener("online", onOnline);
  };
}
