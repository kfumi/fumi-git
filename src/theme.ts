import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ipc } from "./lib/ipc";
import type { ThemeMode } from "./lib/types";

export type AccentPreset = "mono" | "blue" | "emerald" | "amber" | "vermilion" | "violet";

export interface AccentOption {
  id: AccentPreset;
  label: string;
  /** 浅/深色下展示的色板代表色（mono 在 UI 上特殊渲染为黑白半圆） */
  swatch: string;
}

export const ACCENT_OPTIONS: AccentOption[] = [
  { id: "mono", label: "极简黑白", swatch: "#18181b" },
  { id: "blue", label: "精密钴蓝", swatch: "#3b82f6" },
  { id: "emerald", label: "翡翠松绿", swatch: "#10b981" },
  { id: "amber", label: "琥珀暖金", swatch: "#f59e0b" },
  { id: "vermilion", label: "朱砂赤印", swatch: "#e05238" },
  { id: "violet", label: "鸢尾冷紫", swatch: "#8b5cf6" },
];

const ACCENT_KEY = "fumigit.accent";
const VALID_ACCENTS = new Set<string>(ACCENT_OPTIONS.map((a) => a.id));

function loadSavedAccent(): AccentPreset {
  try {
    const raw = localStorage.getItem(ACCENT_KEY);
    return raw && VALID_ACCENTS.has(raw) ? (raw as AccentPreset) : "mono";
  } catch {
    return "mono";
  }
}

export const applyAccent = (accent: AccentPreset) => {
  if (typeof document === "undefined") return;
  if (accent === "mono") delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = accent;
};

const media =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

export const resolveMode = (mode: ThemeMode): "dark" | "light" =>
  mode === "system" ? (media?.matches ? "dark" : "light") : mode;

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
  if (typeof document !== "undefined") {
    document.documentElement.dataset.mode = resolved;
  }
  // Canvas 图谱按 resolved 重绘（深/浅色的连线透明度不同）；system 跟随 OS 切换时也要更新
  if (useTheme.getState().resolved !== resolved) useTheme.setState({ resolved });
  syncWindowTheme(mode);
};

media?.addEventListener("change", () => {
  if (useTheme.getState().mode === "system") applyMode("system");
});

const initialAccent = loadSavedAccent();
applyAccent(initialAccent);

interface ThemeState {
  mode: ThemeMode;
  /** 解析后的实际主题（system 已展开），Canvas 图谱据此选透明度 */
  resolved: "dark" | "light";
  /** 主题强调色预设（本地持久化） */
  accent: AccentPreset;
  /** 启动时从后端配置恢复（票 01：主题选择跨重启保留） */
  hydrate: (saved: ThemeMode) => void;
  setMode: (mode: ThemeMode) => void;
  setAccent: (accent: AccentPreset) => void;
}

export const useTheme = create<ThemeState>((set) => ({
  mode: "system",
  resolved: resolveMode("system"),
  accent: initialAccent,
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
  setAccent: (accent) => {
    applyAccent(accent);
    set({ accent });
    try {
      localStorage.setItem(ACCENT_KEY, accent);
    } catch {
      // 持久化失败不阻塞 UI
    }
  },
}));

export const THEME_LABELS: Record<ThemeMode, string> = {
  dark: "深色",
  light: "浅色",
  system: "跟随系统",
};
