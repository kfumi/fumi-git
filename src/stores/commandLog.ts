// Git 命令日志状态（独立于 repo store，不参与多仓库快照切换）
import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { GitCommandLogEntry } from "../lib/types";

const MAX_ENTRIES = 300;
const HEIGHT_KEY = "fumigit.cmdlog-height";
const MIN_H = 120;
const MAX_H = 480;

function loadHeight(): number {
  try {
    const n = Number(localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(n) && n >= MIN_H && n <= MAX_H ? n : 220;
  } catch {
    return 220;
  }
}

interface CommandLogState {
  open: boolean;
  height: number;
  entries: GitCommandLogEntry[];
  /** 抽屉关闭期间新产生的失败命令数（打开抽屉时清零） */
  unreadErrors: number;
  onlyErrors: boolean;
  search: string;

  hydrate: () => Promise<void>;
  append: (entry: GitCommandLogEntry) => void;
  clear: () => Promise<void>;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  setHeight: (h: number) => void;
  setOnlyErrors: (v: boolean) => void;
  setSearch: (q: string) => void;
}

export const useCommandLog = create<CommandLogState>((set, get) => ({
  open: false,
  height: loadHeight(),
  entries: [],
  unreadErrors: 0,
  onlyErrors: false,
  search: "",

  hydrate: async () => {
    try {
      const list = await ipc.getCommandLogs();
      set({ entries: list.slice(-MAX_ENTRIES) });
    } catch {
      // 日志拉取失败不阻塞主流程
    }
  },

  append: (entry) => {
    set((s) => {
      if (s.entries.some((e) => e.id === entry.id)) return s;
      const next =
        s.entries.length >= MAX_ENTRIES
          ? [...s.entries.slice(s.entries.length - MAX_ENTRIES + 1), entry]
          : [...s.entries, entry];
      return {
        entries: next,
        unreadErrors: !s.open && !entry.success ? s.unreadErrors + 1 : s.unreadErrors,
      };
    });
  },

  clear: async () => {
    set({ entries: [], unreadErrors: 0 });
    try {
      await ipc.clearCommandLogs();
    } catch {
      // ignore
    }
  },

  setOpen: (open) =>
    set((s) => ({
      open,
      unreadErrors: open ? 0 : s.unreadErrors,
    })),

  toggle: () => {
    const next = !get().open;
    get().setOpen(next);
  },

  setHeight: (h) => {
    const clamped = Math.min(MAX_H, Math.max(MIN_H, Math.round(h)));
    set({ height: clamped });
    try {
      localStorage.setItem(HEIGHT_KEY, String(clamped));
    } catch {
      // ignore
    }
  },

  setOnlyErrors: (onlyErrors) => set({ onlyErrors }),
  setSearch: (search) => set({ search }),
}));
