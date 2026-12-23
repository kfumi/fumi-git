// 全局快捷键状态源：合并默认键位与用户自定义覆盖，即时持久化到 localStorage。
import { create } from "zustand";
import {
  defaultBindingsMap,
  normalizeShortcut,
  SHORTCUT_DEFINITIONS,
  type ShortcutActionId,
} from "../lib/keybindings";

const STORAGE_KEY = "fumigit.keybindings.v1";

type BindingOverrides = Partial<Record<ShortcutActionId, string>>;

function loadOverrides(): BindingOverrides {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!raw || typeof raw !== "object") return {};
    const validIds = new Set<string>(SHORTCUT_DEFINITIONS.map((d) => d.id));
    const out: BindingOverrides = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (validIds.has(k) && typeof v === "string") {
        const norm = normalizeShortcut(v);
        if (norm) out[k as ShortcutActionId] = norm;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveOverrides(overrides: BindingOverrides) {
  try {
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    }
  } catch {
    // 持久化失败不影响当前会话生效
  }
}

function mergeBindings(overrides: BindingOverrides): Record<ShortcutActionId, string> {
  return { ...defaultBindingsMap(), ...overrides };
}

interface KeybindingsState {
  overrides: BindingOverrides;
  bindings: Record<ShortcutActionId, string>;
  setBinding: (id: ShortcutActionId, combo: string) => void;
  resetBinding: (id: ShortcutActionId) => void;
  resetAll: () => void;
}

const initialOverrides = loadOverrides();

export const useKeybindings = create<KeybindingsState>((set, get) => ({
  overrides: initialOverrides,
  bindings: mergeBindings(initialOverrides),

  setBinding: (id, combo) => {
    const norm = normalizeShortcut(combo);
    if (!norm) return;
    const def = SHORTCUT_DEFINITIONS.find((d) => d.id === id);
    const nextOverrides = { ...get().overrides };
    if (def && norm === normalizeShortcut(def.defaultBinding)) {
      delete nextOverrides[id];
    } else {
      nextOverrides[id] = norm;
    }
    saveOverrides(nextOverrides);
    set({ overrides: nextOverrides, bindings: mergeBindings(nextOverrides) });
  },

  resetBinding: (id) => {
    const nextOverrides = { ...get().overrides };
    delete nextOverrides[id];
    saveOverrides(nextOverrides);
    set({ overrides: nextOverrides, bindings: mergeBindings(nextOverrides) });
  },

  resetAll: () => {
    saveOverrides({});
    set({ overrides: {}, bindings: defaultBindingsMap() });
  },
}));
