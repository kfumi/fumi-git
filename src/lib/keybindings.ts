// 统一快捷键注册表、按键规范化、匹配与冲突检测纯函数。
// 存储格式统一使用 `Ctrl+Shift+Alt+<Key>`（Ctrl 自动兼容 macOS Command/Meta）。

export type ShortcutScope = "global" | "graph";

export type ShortcutGroup = "全局工作台" | "视图与操作" | "提交图谱导航";

export type ShortcutActionId =
  | "commandPalette"
  | "commandLog"
  | "openSettings"
  | "refreshRepo"
  | "focusSearch"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "tabChanges"
  | "tabHistory"
  | "newBranch"
  | "openReflog"
  | "graphPrev"
  | "graphNext"
  | "graphJumpHead"
  | "graphQuickSearch"
  | "graphToggleDetail";

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  description: string;
  group: ShortcutGroup;
  scope: ShortcutScope;
  defaultBinding: string;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  // 全局工作台
  {
    id: "commandPalette",
    label: "快速命令面板",
    description: "打开或关闭命令面板（切换仓库、分支与快捷操作）",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+K",
  },
  {
    id: "commandLog",
    label: "Git 命令日志",
    description: "展开或收起底部实时 Git 命令日志抽屉",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+`",
  },
  {
    id: "openSettings",
    label: "打开设置",
    description: "打开应用与仓库设置中心",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+,",
  },
  {
    id: "refreshRepo",
    label: "刷新仓库",
    description: "手动刷新当前仓库提交图谱与工作区状态",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+R",
  },
  {
    id: "focusSearch",
    label: "聚焦搜索框",
    description: "将焦点定位到顶部提交搜索框",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+F",
  },
  {
    id: "zoomIn",
    label: "放大界面",
    description: "按 10% 步进放大界面缩放比例",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+=",
  },
  {
    id: "zoomOut",
    label: "缩小界面",
    description: "按 10% 步进缩小界面缩放比例",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+-",
  },
  {
    id: "zoomReset",
    label: "还原界面缩放",
    description: "将界面缩放比例恢复为 100%",
    group: "全局工作台",
    scope: "global",
    defaultBinding: "Ctrl+0",
  },

  // 视图与操作
  {
    id: "tabChanges",
    label: "切换到「改动」",
    description: "切到工作区改动与提交面板",
    group: "视图与操作",
    scope: "global",
    defaultBinding: "Ctrl+1",
  },
  {
    id: "tabHistory",
    label: "切换到「历史」",
    description: "切到提交图谱主视图",
    group: "视图与操作",
    scope: "global",
    defaultBinding: "Ctrl+2",
  },
  {
    id: "newBranch",
    label: "新建分支",
    description: "打开新建分支对话框",
    group: "视图与操作",
    scope: "global",
    defaultBinding: "Ctrl+Shift+N",
  },
  {
    id: "openReflog",
    label: "打开操作记录（Reflog）",
    description: "打开 Reflog 后悔药弹窗",
    group: "视图与操作",
    scope: "global",
    defaultBinding: "Ctrl+Shift+H",
  },

  // 提交图谱导航（仅历史页非输入态生效）
  {
    id: "graphPrev",
    label: "选择上一条提交",
    description: "在提交图谱中向上移动选中提交",
    group: "提交图谱导航",
    scope: "graph",
    defaultBinding: "ArrowUp",
  },
  {
    id: "graphNext",
    label: "选择下一条提交",
    description: "在提交图谱中向下移动选中提交",
    group: "提交图谱导航",
    scope: "graph",
    defaultBinding: "ArrowDown",
  },
  {
    id: "graphJumpHead",
    label: "定位到 HEAD",
    description: "在提交图谱中跳转到当前 HEAD 所在提交",
    group: "提交图谱导航",
    scope: "graph",
    defaultBinding: "G",
  },
  {
    id: "graphQuickSearch",
    label: "快速搜索",
    description: "在提交图谱中直接聚焦搜索框",
    group: "提交图谱导航",
    scope: "graph",
    defaultBinding: "/",
  },
  {
    id: "graphToggleDetail",
    label: "打开 / 聚焦提交详情",
    description: "确保右侧提交详情面板展开并聚焦",
    group: "提交图谱导航",
    scope: "graph",
    defaultBinding: "Enter",
  },
];

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  "全局工作台",
  "视图与操作",
  "提交图谱导航",
];

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

function normalizeKeyToken(key: string): string {
  if (!key) return "";
  if (key === " ") return "Space";
  if (key === "+") return "=";
  if (key === "_") return "-";
  if (key.length === 1) return key.toUpperCase();
  // 标准化常见导航键
  const lower = key.toLowerCase();
  if (lower === "arrowup" || lower === "up") return "ArrowUp";
  if (lower === "arrowdown" || lower === "down") return "ArrowDown";
  if (lower === "arrowleft" || lower === "left") return "ArrowLeft";
  if (lower === "arrowright" || lower === "right") return "ArrowRight";
  if (lower === "enter" || lower === "return") return "Enter";
  if (lower === "escape" || lower === "esc") return "Escape";
  if (lower === "backspace") return "Backspace";
  if (lower === "delete") return "Delete";
  if (lower === "home") return "Home";
  if (lower === "end") return "End";
  if (lower === "pageup") return "PageUp";
  if (lower === "pagedown") return "PageDown";
  if (lower === "tab") return "Tab";
  return key;
}

/** 规范化快捷键字符串（修饰键按 Ctrl / Alt / Shift 固定顺序排列） */
export function normalizeShortcut(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // 处理主键本身为 "+" 的情况（如 "ctrl++" 或 "+"）
  let source = trimmed;
  let plusKey = false;
  if (source === "+") {
    return "=";
  }
  if (source.endsWith("++")) {
    source = source.slice(0, -1);
    plusKey = true;
  }
  const parts = source
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (plusKey) parts.push("+");
  if (parts.length === 0) return "";
  let ctrl = false;
  let alt = false;
  let shift = false;
  let mainKey = "";
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === "ctrl" || low === "control" || low === "cmd" || low === "meta" || low === "mod") {
      ctrl = true;
    } else if (low === "alt" || low === "option") {
      alt = true;
    } else if (low === "shift") {
      shift = true;
    } else {
      mainKey = normalizeKeyToken(p);
    }
  }
  if (!mainKey) return "";
  const out: string[] = [];
  if (ctrl) out.push("Ctrl");
  if (alt) out.push("Alt");
  if (shift) out.push("Shift");
  out.push(mainKey);
  return out.join("+");
}

/** 将 KeyboardEvent 转为规范快捷键串；纯修饰键或 Escape 返回 null */
export function eventToShortcut(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): string | null {
  if (MODIFIER_KEYS.has(e.key) || e.key === "Escape") return null;
  const mainKey = normalizeKeyToken(e.key);
  if (!mainKey) return null;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  // 对于单字符标点（如 `+` / `?` / `/`），按键盘物理特性可能伴随 Shift，
  // 只有字母、数字、导航键或与 Ctrl/Alt 组合时才保留 Shift
  const needsShift =
    e.shiftKey &&
    (e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      /^[A-Z0-9]$/.test(mainKey) ||
      mainKey.length > 1);
  if (needsShift) parts.push("Shift");
  parts.push(mainKey);
  return parts.join("+");
}

/** 判断 KeyboardEvent 是否命中目标快捷键 */
export function matchesShortcut(
  e: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  },
  binding: string,
): boolean {
  const expected = normalizeShortcut(binding);
  if (!expected) return false;
  const actual = eventToShortcut(e);
  if (!actual) return false;
  return actual === expected;
}

const DISPLAY_KEY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "↵",
  Space: "Space",
  Backspace: "⌫",
  Delete: "Del",
};

/** 拆分为界面键帽数组（用于 <kbd> 渲染） */
export function formatShortcutParts(binding: string): string[] {
  const norm = normalizeShortcut(binding);
  if (!norm) return [];
  return norm.split("+").map((p) => DISPLAY_KEY_LABELS[p] ?? p);
}

/** 在指定作用域内查找是否存在快捷键冲突 */
export function findShortcutConflict(
  bindings: Record<ShortcutActionId, string>,
  targetId: ShortcutActionId,
  candidate: string,
): ShortcutDefinition | null {
  const norm = normalizeShortcut(candidate);
  if (!norm) return null;
  const targetDef = SHORTCUT_DEFINITIONS.find((d) => d.id === targetId);
  if (!targetDef) return null;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === targetId) continue;
    // 同作用域或任意一方是全局快捷键时视为冲突
    const sameScope =
      def.scope === targetDef.scope || def.scope === "global" || targetDef.scope === "global";
    if (!sameScope) continue;
    if (normalizeShortcut(bindings[def.id]) === norm) {
      return def;
    }
  }
  return null;
}

/** 判断事件目标是否处于可编辑控件内（输入框/文本框/下拉/contenteditable） */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function defaultBindingsMap(): Record<ShortcutActionId, string> {
  const map = {} as Record<ShortcutActionId, string>;
  for (const def of SHORTCUT_DEFINITIONS) {
    map[def.id] = def.defaultBinding;
  }
  return map;
}
