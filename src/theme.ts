import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ipc } from "./lib/ipc";
import type { ThemeMode } from "./lib/types";

const media = window.matchMedia("(prefers-color-scheme: dark)");

export const resolveMode = (mode: ThemeMode): "dark" | "light" =>
  mode === "system" ? (media.matches ? "dark" : "light") : mode;

/** 原生窗口主题（标题栏颜色）跟随应用内主题；"system" 传 null 恢复跟随系统 */
const syncWindowTheme = (mode: ThemeMode) => {
  try {
    void getCurrentWindow()
      .setTheme(mode === "system" ? null : mode)
      .catch(() => {});
  } catch {
    // 纯浏览器 dev 无 Tauri 后端，跳过
  }
};

export const applyMode = (mode: ThemeMode) => {
  const resolved = resolveMode(mode);
  document.documentElement.dataset.mode = resolved;
  // Canvas 图谱按 resolved 重绘（深/浅色的连线透明度不同）；system 跟随 OS 切换时也要更新
  if (useTheme.getState().resolved !== resolved) useTheme.setState({ resolved });
  syncWindowTheme(mode);
};

media.addEventListener("change", () => {
  if (useTheme.getState().mode === "system") applyMode("system");
});

interface ThemeState {
  mode: ThemeMode;
  /** 解析后的实际主题（system 已展开），Canvas 图谱据此选透明度 */
  resolved: "dark" | "light";
  /** 启动时从后端配置恢复（票 01：主题选择跨重启保留） */
  hydrate: (saved: ThemeMode) => void;
  setMode: (mode: ThemeMode) => void;
}

export const useTheme = create<ThemeState>((set) => ({
  mode: "system",
  resolved: resolveMode("system"),
  hydrate: (saved) => {
    applyMode(saved);
    set({ mode: saved });
  },
  setMode: (mode) => {
    applyMode(mode);
    set({ mode });
    // 持久化失败不阻塞 UI（如 dev 浏览器无后端）
    void ipc.setTheme(mode).catch(() => {});
  },
}));

export const THEME_LABELS: Record<ThemeMode, string> = {
  dark: "深色",
  light: "浅色",
  system: "跟随系统",
};
