// 三份右键菜单的动作集（ui-spec §4「菜单条目组织」+ 2026-10-11「右键菜单对齐批次」增补
// + 2026-11-07「对齐 IDEA 分支菜单」增补）。
//
// 纯函数模块：只把「目标对象 + 可用动作」翻译成 MenuItem[]，不依赖 React、不读写 store，
// 也不碰 DOM —— 组件负责铺 MenuActions、记 {x, y, target} 并渲染 <ContextMenu>。
// 这样禁用规则与文案只有一处定义，且能像 refs.ts / lane.ts 一样被 vitest 直接断言。
//
// 后续工单逐步补齐动作（动作缺席即该项不出现，**不得留点了没反应的占位项**）：
//   03 远程分支检出/推送/抓取/删除远程分支 · 04 上游管理与推送抓取 · 05 新建标签
//   06 检出该修订（分离 HEAD）· 07 变基 · 08 与 HEAD 比较 · 09 修改提交信息
import type { MenuItem, MenuSeparator } from "../components/ContextMenu";
import type { LogFilter, OpenTarget, WorktreeEntry } from "./types";
import { OPEN_TARGET_OPTIONS } from "./openTargets";
import { splitRemoteRef } from "./refs";

/** 组件把 store 动作铺成这个包；指向具体对象的动作由调用方补上参数 */
export interface MenuActions {
  /** 检出本地分支 */
  checkout: (branch: string) => void;
  /** 把某个 ref（本地分支名或远程 ref 名）合并到当前分支 */
  mergeBranch: (ref: string) => void;
  /** 以某个 ref（提交 id / 分支名 / 远程 ref）为起点新建分支；label 用于对话框文案（如「分支 feat/x」） */
  createBranchFrom: (ref: string, label: string) => void;
  /** 复制文本到剪贴板（成功后 toast `<label>已复制`） */
  copy: (text: string, label: string) => void;
  /** 选中该提交并确保右栏详情打开 */
  showDetail: (commitId: string) => void;
  /** 复制该提交的完整信息（subject + body，按需拉取） */
  copyCommitMessage: (commitId: string) => void;
  /** 拣选（cherry-pick）该提交 */
  cherryPick: (commitId: string) => void;
  /** 反转提交（revert） */
  revert: (commitId: string) => void;
  /** 把当前分支重置到该提交 */
  resetTo: (commitId: string) => void;
  /** 重命名该分支 */
  renameBranch: (branch: string) => void;
  /** 删除该本地分支 */
  deleteBranch: (branch: string) => void;

  // ── 以下由后续工单接入；不传即对应菜单项不出现 ──
  /** 03：检出远程分支（建同名本地跟踪分支并检出） */
  checkoutRemote?: (fullRef: string, branch: string) => void;
  /** 03：把同名本地分支推到该远程 */
  pushToRemote?: (remote: string, branch: string) => void;
  /** 03 / 04：抓取；带远程名时只抓该远程，缺省抓全部 */
  fetch?: (remote?: string) => void;
  /** 03：删除远程分支 */
  deleteRemoteBranch?: (remote: string, branch: string) => void;
  /** 04：设置上游分支 */
  setUpstream?: (branch: string) => void;
  /** 04：取消上游关联 */
  unsetUpstream?: (branch: string) => void;
  /** 04：推送某个本地分支（无上游时走「建立上游关联并推送」） */
  pushBranch?: (branch: string) => void;
  /** 04：抓取某个本地分支对应的远程（无上游时全量抓取） */
  fetchForBranch?: (branch: string) => void;
  /** 05：在该提交上新建标签 */
  createTag?: (commitId: string) => void;
  /** 06：检出该修订（分离 HEAD） */
  checkoutCommit?: (commitId: string) => void;
  /** 07：把当前分支变基到某个 ref */
  rebaseOnto?: (ref: string) => void;
  /** 08：与 HEAD 比较 */
  compareWithHead?: (commitId: string) => void;
  /** 任意两提交比较：与当前选中提交比较 */
  compareWithSelected?: (commitId: string) => void;
  /** 交互式变基到此提交（重写 commitId..HEAD） */
  interactiveRebase?: (commitId: string) => void;
  /** 09：修改该提交的信息（仅 HEAD） */
  amendMessage?: (commitId: string) => void;
  /** 撤销该提交（仅 HEAD）：软重置到父提交，改动退回暂存区 */
  undoCommit?: (commitId: string) => void;
  /** 以该分支为起点新建工作树 */
  worktreeFrom?: (branch: string) => void;
}

/** 侧栏本地分支菜单需要的动作（后续工单接入的仍是可选，缺席即该项不出现） */
export type BranchMenuActions = Pick<
  MenuActions,
  | "checkout"
  | "mergeBranch"
  | "createBranchFrom"
  | "copy"
  | "renameBranch"
  | "deleteBranch"
  | "rebaseOnto"
  | "setUpstream"
  | "unsetUpstream"
  | "pushBranch"
  | "fetchForBranch"
  | "worktreeFrom"
>;

/** 侧栏远程分支菜单需要的动作 */
export type RemoteMenuActions = Pick<
  MenuActions,
  | "checkout"
  | "mergeBranch"
  | "createBranchFrom"
  | "copy"
  | "rebaseOnto"
  | "checkoutRemote"
  | "pushToRemote"
  | "fetch"
  | "deleteRemoteBranch"
>;

/** 历史列表提交菜单需要的动作（分支子菜单把本地 / 远程两套分支动作都摊开） */
export type CommitMenuActions = Pick<
  MenuActions,
  | "checkout"
  | "mergeBranch"
  | "createBranchFrom"
  | "copy"
  | "showDetail"
  | "copyCommitMessage"
  | "cherryPick"
  | "revert"
  | "resetTo"
  | "renameBranch"
  | "deleteBranch"
  | "checkoutRemote"
  | "pushToRemote"
  | "fetch"
  | "deleteRemoteBranch"
  | "setUpstream"
  | "unsetUpstream"
  | "pushBranch"
  | "fetchForBranch"
  | "worktreeFrom"
  | "compareWithHead"
  | "compareWithSelected"
  | "interactiveRebase"
  | "checkoutCommit"
  | "createTag"
  | "amendMessage"
  | "undoCommit"
  | "rebaseOnto"
>;

/** 侧栏本地分支行 */
export interface BranchTarget {
  /** 分支短名（含前缀，如 feat/login） */
  name: string;
  /** 是否当前分支 */
  current: boolean;
  /** 上游（`%(upstream:short)`；04 之后由 refs 提供，未提供视为未知） */
  upstream?: string | null;
  /** 分离 HEAD（无当前分支）：推送/抓取/合并/变基/重命名/删除/上游类动作一律禁用并提示 */
  detached: boolean;
}

/** 侧栏远程分支行 */
export interface RemoteTarget {
  /** 远程名（ref 名首段，如 origin） */
  remote: string;
  /** 去掉远程前缀的分支名（如 feat/login） */
  branch: string;
  /** 完整 ref 名（如 origin/feat/login） */
  full: string;
  /** 本地是否已有同名分支 */
  hasLocal: boolean;
  /** 分离 HEAD（无当前分支）：同步类动作禁用并提示 */
  detached: boolean;
}

/** 历史列表的提交行 */
export interface CommitTarget {
  id: string;
  /** 短 id（用于 hint / 文案） */
  short: string;
  /** 该提交上挂的本地分支名（按 refs 顺序） */
  branches: string[];
  /** 该提交上挂的远程 ref 全名（如 origin/feat/x），按 refs 顺序 */
  remoteBranches?: string[];
  /** 本地分支 → 上游短名；缺省视为未知（按无上游处理） */
  branchUpstreams?: Record<string, string | null>;
  /** 远程名列表（拆 remote ref 用；缺省按 ref 首段切） */
  remotes?: string[];
  /** 是否当前 HEAD 提交（无 HEAD 时 false） */
  isHead: boolean;
  /** 当前分支名；分离 HEAD 为 null */
  currentBranch: string | null;
  /** 分离 HEAD（无当前分支）：动态「合并 …」与「修改提交信息…」按 ui-spec §4 矩阵禁用 */
  detached: boolean;
  /** 当前图谱已选中的另一提交短哈希（与自身不同时展示「与 <short> 比较」） */
  selectedOtherShort?: string | null;
}

const SEPARATOR: MenuSeparator = { kind: "separator" };

/** 分离 HEAD 下写操作禁用时的统一提示（ui-spec §4 分离 HEAD 矩阵） */
export const DETACHED_HINT = "先从此处新建分支";

/**
 * 分离 HEAD 判定：后端 `current_branch()` 在分离态返回 `(HEAD detached at <短号>)`，
 * 这里按该格式解出短号（侧栏状态行与工具栏用）；不在分离态返回 null。
 */
export function detachedHead(summary: { branch: string } | null): { short: string } | null {
  const m = summary?.branch.match(/^\(HEAD detached at ([0-9a-f]+)\)$/);
  return m ? { short: m[1] } : null;
}

/** 按语义分组拼接，空组直接丢弃（不留悬空分隔线） */
function grouped(groups: MenuItem[][]): MenuItem[] {
  return groups
    .filter((g) => g.length > 0)
    .flatMap((g, i) => (i === 0 ? g : [SEPARATOR, ...g]));
}

/**
 * 单个本地分支的操作集（2026-11-07 按 IDEA 的 Git Branches 面板重排）：
 * 检出 → 从此处新建分支 → 变基 / 合并 → ── → 抓取 / 推送 / 上游 → ── →
 * 重命名 / 复制分支名 → ── → 删除（危险项独占末组，ui-spec §4「破坏性项沉底」）。
 * 侧栏本地分支右键菜单与提交行上的「分支 'x'」子菜单共用这一份，文案与禁用规则单点定义。
 */
export function localBranchOps(t: BranchTarget, a: BranchMenuActions): MenuItem[] {
  // 分离 HEAD：写操作禁用并统一提示（检出、新建分支、复制类不受影响）
  const off = t.detached ? DETACHED_HINT : undefined;
  const move: MenuItem[] = [
    {
      label: "检出",
      hint: t.current ? "当前分支" : "checkout",
      disabled: t.current,
      onSelect: () => a.checkout(t.name),
    },
    {
      label: "从此处新建分支…",
      onSelect: () => a.createBranchFrom(t.name, `分支 ${t.name}`),
    },
  ];
  if (a.worktreeFrom) {
    move.push({
      label: "在新建工作树中检出…",
      hint: t.detached ? undefined : "worktree",
      onSelect: () => a.worktreeFrom!(t.name),
    });
  }
  if (a.rebaseOnto) {
    move.push({
      label: "将当前分支变基到此分支…",
      hint: t.detached ? off : t.current ? "当前分支" : "rebase",
      disabled: t.current || t.detached,
      onSelect: () => a.rebaseOnto!(t.name),
    });
  }
  move.push({
    label: "合并到当前分支…",
    hint: t.detached ? off : t.current ? "当前分支" : undefined,
    disabled: t.current || t.detached,
    onSelect: () => a.mergeBranch(t.name),
  });

  const sync: MenuItem[] = [];
  if (a.fetchForBranch) {
    sync.push({
      label: "抓取",
      hint: off ?? "fetch",
      disabled: t.detached,
      onSelect: () => a.fetchForBranch!(t.name),
    });
  }
  if (a.pushBranch) {
    sync.push({
      label: "推送",
      hint: off,
      disabled: t.detached,
      onSelect: () => a.pushBranch!(t.name),
    });
  }
  const hasUpstream = Boolean(t.upstream);
  if (a.setUpstream) {
    sync.push({
      label: "设置上游分支…",
      hint: t.detached ? off : hasUpstream ? "已有 upstream" : undefined,
      disabled: hasUpstream || t.detached,
      onSelect: () => a.setUpstream!(t.name),
    });
  }
  if (a.unsetUpstream) {
    sync.push({
      label: "取消上游关联",
      hint: off,
      disabled: !hasUpstream || t.detached,
      onSelect: () => a.unsetUpstream!(t.name),
    });
  }

  // 改名与复制同属「不影响引用指向」的收尾组；删除是唯一破坏性项，独占末组
  const manage: MenuItem[] = [
    {
      label: "重命名…",
      hint: off,
      disabled: t.detached,
      onSelect: () => a.renameBranch(t.name),
    },
    { label: "复制分支名", onSelect: () => a.copy(t.name, "分支名") },
  ];

  const destroy: MenuItem[] = [
    {
      label: "删除…",
      hint: t.detached ? off : t.current ? "当前分支" : undefined,
      disabled: t.current || t.detached,
      danger: true,
      onSelect: () => a.deleteBranch(t.name),
    },
  ];

  return grouped([move, sync, manage, destroy]);
}

/**
 * 单个远程分支的操作集，顺序与本地分支同构（IDEA 的远程分支菜单同款排列）：
 * 检出 → 从此处新建分支 → 变基 / 合并 → ── → 抓取 / 推送 → ── → 复制分支名 →
 * ── → 删除远程分支（危险项独占末组）。
 */
export function remoteBranchOps(t: RemoteTarget, a: RemoteMenuActions): MenuItem[] {
  const off = t.detached ? DETACHED_HINT : undefined;
  const move: MenuItem[] = [
    {
      label: "检出",
      hint: t.hasLocal ? "本地已有同名分支" : "checkout",
      disabled: t.hasLocal || !a.checkoutRemote,
      onSelect: () => a.checkoutRemote?.(t.full, t.branch),
    },
    {
      label: "从此处新建分支…",
      onSelect: () => a.createBranchFrom(t.full, `远程分支 ${t.full}`),
    },
  ];
  if (a.rebaseOnto) {
    move.push({
      label: "将当前分支变基到此分支…",
      hint: off ?? "rebase",
      disabled: t.detached,
      onSelect: () => a.rebaseOnto!(t.full),
    });
  }
  move.push({
    label: "合并到当前分支…",
    hint: off,
    disabled: t.detached,
    onSelect: () => a.mergeBranch(t.full),
  });

  const sync: MenuItem[] = [];
  if (a.fetch) {
    sync.push({
      label: "抓取",
      hint: off ?? "fetch",
      disabled: t.detached,
      onSelect: () => a.fetch!(t.remote),
    });
  }
  if (a.pushToRemote) {
    sync.push({
      label: "推送",
      hint: t.detached ? off : t.hasLocal ? undefined : "无同名本地分支",
      disabled: !t.hasLocal || t.detached,
      onSelect: () => a.pushToRemote!(t.remote, t.branch),
    });
  }

  const manage: MenuItem[] = [];
  if (a.deleteRemoteBranch) {
    manage.push({
      label: "删除远程分支…",
      danger: true,
      onSelect: () => a.deleteRemoteBranch!(t.remote, t.branch),
    });
  }

  // 复制分支名属收尾组；删除远程分支是唯一破坏性项，独占末组
  const copy: MenuItem[] = [{ label: "复制分支名", onSelect: () => a.copy(t.full, "分支名") }];

  return grouped([move, sync, copy, manage]);
}

/** 侧栏「本地分支」右键菜单 */
export function branchMenu(t: BranchTarget, a: BranchMenuActions): MenuItem[] {
  return localBranchOps(t, a);
}

/** 侧栏「远程分支」右键菜单 */
export function remoteMenu(t: RemoteTarget, a: RemoteMenuActions): MenuItem[] {
  return remoteBranchOps(t, a);
}

/** 侧栏「工作树」分区的一行 */
export interface WorktreeTarget {
  /** 工作树目录（完整路径） */
  path: string;
  /** 该工作树检出的分支短名；分离 HEAD 为 null */
  branch: string | null;
  /** 是否当前打开的工作树 */
  current: boolean;
  /** 是否已锁定（locked 有值即锁定，原因可能为空串） */
  locked: boolean;
  /** 是否失效（目录已被删除，只能清理） */
  prunable: boolean;
}

export type WorktreeMenuActions = {
  openWorktree: (path: string) => void;
  /** 用外部程序打开该工作树目录 */
  openWorktreeWith?: (path: string, target: OpenTarget) => void;
  lockWorktree: (path: string) => void;
  unlockWorktree: (path: string) => void;
  removeWorktree: (path: string) => void;
  pruneWorktrees: () => void;
  copy: (text: string, label: string) => void;
};

/**
 * 工作树右键菜单（2026-11-26）：打开 → 用外部程序打开 → 复制路径 → ── → 锁定 / 解锁 → ── → 移除。
 * 失效条目只剩「清理失效条目…」——目录都不在了，检出与锁定没有意义。
 */
export function worktreeMenu(t: WorktreeTarget, a: WorktreeMenuActions): MenuItem[] {
  if (t.prunable) {
    return [{ label: "清理失效条目…", onSelect: () => a.pruneWorktrees() }];
  }
  const open: MenuItem[] = [
    {
      label: "打开",
      hint: t.current ? "当前工作树" : "open",
      disabled: t.current,
      onSelect: () => a.openWorktree(t.path),
    },
  ];
  if (a.openWorktreeWith) {
    open.push({
      label: "用外部程序打开",
      submenu: OPEN_TARGET_OPTIONS.map((item) => ({
        label: item.label,
        onSelect: () => a.openWorktreeWith!(t.path, item.value),
      })),
    });
  }
  open.push({ label: "复制路径", onSelect: () => a.copy(t.path, "路径") });
  const lock: MenuItem[] = t.locked
    ? [{ label: "解锁", hint: "unlock", onSelect: () => a.unlockWorktree(t.path) }]
    : [{ label: "锁定…", hint: "lock", onSelect: () => a.lockWorktree(t.path) }];
  const destroy: MenuItem[] = [
    {
      label: "移除…",
      hint: t.current ? "当前工作树" : t.locked ? "先解锁" : undefined,
      disabled: t.current || t.locked,
      danger: true,
      onSelect: () => a.removeWorktree(t.path),
    },
  ];
  return grouped([open, lock, destroy]);
}

/** 仓库切换下拉需要的动作 */
export type RepoMenuActions = {
  openRepo: (path: string) => void;
  pickAndOpenRepo: () => void;
  /** 从 URL 克隆仓库（可选；缺席时菜单项不出现） */
  openCloneDialog?: () => void;
  /** 初始化本地目录为 Git 仓库（可选；缺席时菜单项不出现） */
  pickAndInitRepo?: () => void;
  closeRepo: () => void;
  /** 读取该远程的地址并复制 */
  copyRemoteUrl: (remote: string) => void;
};

/** 仓库切换下拉的目标数据 */
export interface RepoMenuTarget {
  /** 最近仓库，顺序即展示顺序（当前仓库也在其中） */
  recent: { name: string; path: string }[];
  /** 当前仓库路径：打勾 + 置灰的那一条 */
  currentPath: string;
  /** 当前仓库的远程名；空数组 = 无远程（「复制 Git 地址」整项不出现） */
  remotes: string[];
}

/** origin 置顶，其余按名称排序：多远程时最常用的地址落在子菜单第一行 */
function originFirst(remotes: string[]): string[] {
  const rest = remotes.filter((r) => r !== "origin").sort((a, b) => a.localeCompare(b));
  return remotes.includes("origin") ? ["origin", ...rest] : rest;
}

/**
 * 「复制 Git 地址」条目：0 个远程 → 整项缺席（不留点了没反应的占位项）；
 * 1 个 → 直点复制，hint 出远程名；多个 → 一级子菜单，每行一个远程。
 * 菜单是同步纯函数，逐个远程拉 URL 既慢又可能失败，地址在点选后才取，
 * 因此 hint / title 里都不放 URL。
 */
function copyGitUrlItems(remotes: string[], a: RepoMenuActions): MenuItem[] {
  const sorted = originFirst(remotes);
  if (sorted.length === 0) return [];
  if (sorted.length === 1) {
    const only = sorted[0];
    return [{ label: "复制 Git 地址", hint: only, onSelect: () => a.copyRemoteUrl(only) }];
  }
  return [
    {
      label: "复制 Git 地址",
      submenu: sorted.map((r) => ({ label: r, onSelect: () => a.copyRemoteUrl(r) })),
    },
  ];
}

/**
 * 仓库切换下拉（工具栏左上角）：最近仓库（当前仓库也列，打勾 + 置灰 + hint「当前仓库」）
 * → ── → 复制 Git 地址（无远程时整组缺席）→ ── → 打开仓库目录… → ── → 关闭仓库。
 * 由 grouped() 拼接，空组自动丢弃，不留悬空分隔线。
 */
export function repoMenu(t: RepoMenuTarget, a: RepoMenuActions): MenuItem[] {
  const recent: MenuItem[] = t.recent.map((e) => {
    const current = e.path === t.currentPath;
    return {
      label: e.name,
      hint: current ? "当前仓库" : e.path,
      title: e.path,
      active: current,
      disabled: current,
      onSelect: () => a.openRepo(e.path),
    };
  });
  const open: MenuItem[] = [{ label: "打开仓库目录…", onSelect: a.pickAndOpenRepo }];
  if (a.openCloneDialog) {
    open.push({ label: "从 URL 克隆仓库…", onSelect: a.openCloneDialog });
  }
  if (a.pickAndInitRepo) {
    open.push({ label: "初始化为 Git 仓库…", onSelect: a.pickAndInitRepo });
  }
  const close: MenuItem[] = [{ label: "关闭仓库", hint: "回到欢迎页", onSelect: a.closeRepo }];
  return grouped([recent, copyGitUrlItems(t.remotes, a), open, close]);
}

/** 历史列表「提交」右键菜单 */
export function commitMenu(t: CommitTarget, a: CommitMenuActions): MenuItem[] {
  // 第一组：提交上挂的每个分支各开一个二级菜单（对齐 IDEA 的「分支 'x'」条目）——
  // 按位置思考时不必回侧栏找分支，展开就是该分支的全套基础操作。
  const refs: MenuItem[] = [];
  for (const b of t.branches) {
    const sub = localBranchOps(
      {
        name: b,
        current: b === t.currentBranch,
        upstream: t.branchUpstreams?.[b] ?? null,
        detached: t.detached,
      },
      a,
    );
    refs.push({ label: `分支 '${b}'`, hint: b === t.currentBranch ? "当前分支" : undefined, submenu: sub });
  }
  for (const full of t.remoteBranches ?? []) {
    const [remote, branch] = splitRemoteRef(full, t.remotes ?? []);
    const sub = remoteBranchOps(
      { remote, branch, full, hasLocal: t.branches.includes(branch), detached: t.detached },
      a,
    );
    refs.push({ label: `分支 '${full}'`, submenu: sub });
  }

  const inspect: MenuItem[] = [
    { label: "显示差异", onSelect: () => a.showDetail(t.id) },
    { label: "复制修订号", hint: t.short, onSelect: () => a.copy(t.id, "修订号") },
    { label: "复制提交信息", onSelect: () => a.copyCommitMessage(t.id) },
  ];

  const derive: MenuItem[] = [];
  if (a.compareWithHead) {
    derive.push({
      label: "与 HEAD 比较",
      hint: t.isHead ? "就是 HEAD" : undefined,
      disabled: t.isHead,
      onSelect: () => a.compareWithHead!(t.id),
    });
  }
  if (a.compareWithSelected && t.selectedOtherShort) {
    derive.push({
      label: `与 ${t.selectedOtherShort} 比较`,
      hint: "Ctrl+点击",
      onSelect: () => a.compareWithSelected!(t.id),
    });
  }
  if (a.checkoutCommit) {
    derive.push({
      label: "检出该修订…",
      hint: t.isHead ? "当前 HEAD" : "detached",
      disabled: t.isHead,
      onSelect: () => a.checkoutCommit!(t.id),
    });
  }
  derive.push({
    label: "从此处新建分支…",
    onSelect: () => a.createBranchFrom(t.id, `提交 ${t.short}`),
  });
  if (a.createTag) {
    derive.push({ label: "新建标签…", onSelect: () => a.createTag!(t.id) });
  }

  const rewrite: MenuItem[] = [
    { label: "拣选…", hint: "cherry-pick", onSelect: () => a.cherryPick(t.id) },
    { label: "反转提交…", hint: "revert", onSelect: () => a.revert(t.id) },
    {
      label: `将当前分支重置到此处…`,
      danger: true,
      onSelect: () => a.resetTo(t.id),
    },
  ];
  if (a.interactiveRebase) {
    rewrite.push({
      label: "交互式变基到此提交…",
      hint: t.detached ? DETACHED_HINT : t.isHead ? "当前 HEAD" : "rebase -i",
      disabled: t.isHead || t.detached,
      onSelect: () => a.interactiveRebase!(t.id),
    });
  }
  if (a.amendMessage) {
    rewrite.push({
      label: "修改提交信息…",
      hint: t.detached ? DETACHED_HINT : t.isHead ? undefined : "仅 HEAD",
      disabled: !t.isHead || t.detached,
      onSelect: () => a.amendMessage!(t.id),
    });
  }
  if (a.undoCommit) {
    rewrite.push({
      label: "撤销提交…",
      hint: t.detached ? DETACHED_HINT : t.isHead ? "soft reset" : "仅 HEAD",
      disabled: !t.isHead || t.detached,
      onSelect: () => a.undoCommit!(t.id),
    });
  }

  return grouped([refs, inspect, derive, rewrite]);
}

/** 侧栏「标签」条目右键菜单 */
export interface TagTarget {
  name: string;
  tip: string;
  remotes: string[];
}

export interface TagMenuActions {
  jumpToTip: (tip: string) => void;
  createBranchFrom: (ref: string, label: string) => void;
  copy: (text: string, label: string) => void;
  pushTag: (remote: string, name: string) => void;
  pushAllTags: (remote: string) => void;
  deleteTag: (name: string) => void;
  deleteRemoteTag: (remote: string, name: string) => void;
}

export function tagMenu(t: TagTarget, a: TagMenuActions): MenuItem[] {
  const sortedRemotes = originFirst(t.remotes);
  const nav: MenuItem[] = [
    { label: "定位到该提交", hint: t.tip.slice(0, 7), onSelect: () => a.jumpToTip(t.tip) },
    { label: "从此处新建分支…", onSelect: () => a.createBranchFrom(t.tip, `标签 ${t.name}`) },
    { label: "复制标签名", onSelect: () => a.copy(t.name, "标签名") },
  ];

  const sync: MenuItem[] = [];
  if (sortedRemotes.length === 1) {
    const r = sortedRemotes[0];
    sync.push(
      { label: "推送此标签", hint: r, onSelect: () => a.pushTag(r, t.name) },
      { label: "推送全部标签", hint: r, onSelect: () => a.pushAllTags(r) },
    );
  } else if (sortedRemotes.length > 1) {
    sync.push(
      {
        label: "推送此标签",
        submenu: sortedRemotes.map((r) => ({
          label: r,
          onSelect: () => a.pushTag(r, t.name),
        })),
      },
      {
        label: "推送全部标签",
        submenu: sortedRemotes.map((r) => ({
          label: r,
          onSelect: () => a.pushAllTags(r),
        })),
      },
    );
  }

  const destroy: MenuItem[] = [
    { label: "删除本地标签…", danger: true, onSelect: () => a.deleteTag(t.name) },
  ];
  if (sortedRemotes.length === 1) {
    const r = sortedRemotes[0];
    destroy.push({
      label: "删除远程标签…",
      hint: r,
      danger: true,
      onSelect: () => a.deleteRemoteTag(r, t.name),
    });
  } else if (sortedRemotes.length > 1) {
    destroy.push({
      label: "删除远程标签…",
      danger: true,
      submenu: sortedRemotes.map((r) => ({
        label: r,
        danger: true,
        onSelect: () => a.deleteRemoteTag(r, t.name),
      })),
    });
  }

  return grouped([nav, sync, destroy]);
}

/** 侧栏「远程」分组行右键菜单（针对远端名本身：抓取 / 复制地址 / 修改 URL / 重命名 / 删除） */
export interface RemoteGroupMenuActions {
  fetch: (remote: string) => void;
  copyUrl: (remote: string) => void;
  editUrl: (remote: string) => void;
  rename: (remote: string) => void;
  remove: (remote: string) => void;
}

export function remoteGroupMenu(remote: string, a: RemoteGroupMenuActions): MenuItem[] {
  return grouped([
    [
      { label: "抓取", hint: "fetch", onSelect: () => a.fetch(remote) },
      { label: "复制 Git 地址", onSelect: () => a.copyUrl(remote) },
    ],
    [
      { label: "修改远程地址…", onSelect: () => a.editUrl(remote) },
      { label: "重命名…", onSelect: () => a.rename(remote) },
    ],
    [
      { label: "删除远程…", danger: true, onSelect: () => a.remove(remote) },
    ],
  ]);
}

/** 工作区 / 提交详情 / 比较面板共用的文件外部打开、定位与历史菜单动作 */
export interface FileExternalMenuActions {
  reveal: (path: string) => void;
  openWith: (path: string, target: "vscode" | "cursor") => void;
  openDefault: (path: string) => void;
  fileHistory?: (path: string) => void;
  fileBlame?: (path: string) => void;
  filterGraphByPath?: (path: string) => void;
  copy: (text: string, label: string) => void;
}

/** 文件外部打开、定位、历史与复制路径菜单（StagePanel / ComparePanel 共用单点定义） */
export function fileExternalMenu(
  path: string,
  canOpen: boolean,
  a: FileExternalMenuActions,
): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: "在资源管理器中定位",
      disabled: !canOpen,
      onSelect: () => a.reveal(path),
    },
    {
      label: "用外部编辑器打开",
      disabled: !canOpen,
      submenu: [
        { label: "VS Code", onSelect: () => a.openWith(path, "vscode") },
        { label: "Cursor", onSelect: () => a.openWith(path, "cursor") },
        { label: "系统默认程序", onSelect: () => a.openDefault(path) },
      ],
    },
  ];
  if (a.fileHistory) {
    items.push({
      label: "查看此文件历史",
      onSelect: () => a.fileHistory!(path),
    });
  }
  if (a.fileBlame) {
    items.push({
      label: "逐行追溯（Blame）",
      hint: "git blame",
      onSelect: () => a.fileBlame!(path),
    });
  }
  if (a.filterGraphByPath) {
    const norm = path.replace(/\\/g, "/");
    const slash = norm.lastIndexOf("/");
    const dir = slash > 0 ? norm.slice(0, slash) : null;
    items.push({
      label: "按此文件过滤图谱",
      onSelect: () => a.filterGraphByPath!(norm),
    });
    if (dir) {
      items.push({
        label: `按目录过滤图谱（${dir}）`,
        onSelect: () => a.filterGraphByPath!(dir),
      });
    }
  }
  items.push({
    label: "复制文件路径",
    onSelect: () => a.copy(path, "文件路径"),
  });
  return items;
}

/**
 * 菜单动作绑定所需的最小 store 接口：
 * 由 `bindRepoMenuActions(useRepo.getState)` 一次接线，Toolbar / Sidebar / GraphList /
 * StagePanel / ComparePanel 共用，消除 120+ 重复 selector 与漏接动作漂移。
 */
export interface RepoMenuStore {
  selectedId: string | null;
  worktrees: WorktreeEntry[];
  checkout: (branch: string) => unknown;
  mergeBranchFlow: (ref: string) => unknown;
  createBranchFlow: (from?: { ref: string; label: string }, suggestName?: string) => void;
  copyText: (text: string, label: string) => unknown;
  select: (commitId: string) => unknown;
  copyCommitMessage: (commitId: string) => unknown;
  cherryPickFlow: (commitId: string) => unknown;
  revertFlow: (commitId: string) => unknown;
  resetBranchTo: (commitId: string) => void;
  renameBranchFlow: (branch: string) => void;
  deleteBranchFlow: (branch: string) => unknown;
  rebaseOntoFlow: (ref: string) => unknown;
  setUpstreamFlow: (branch: string) => void;
  unsetUpstream: (branch: string) => unknown;
  pushBranchFlow: (branch: string) => unknown;
  fetchForBranch: (branch: string) => unknown;
  createWorktreeFlow: (prefillBranch?: string) => void;
  checkoutRemote: (fullRef: string, branch: string) => unknown;
  pushToRemote: (remote: string, branch: string) => unknown;
  fetchRemoteFlow: (remote?: string) => unknown;
  deleteRemoteBranchFlow: (remote: string, branch: string) => unknown;
  createTagFlow: (commitId: string) => void;
  checkoutCommitFlow: (commitId: string) => unknown;
  compareWithHead: (commitId: string) => unknown;
  compareCommits: (base: string, head: string) => unknown;
  openInteractiveRebase: (onto: string) => void;
  amendMessageFlow: (commitId: string) => void;
  undoCommitFlow: (commitId: string) => void;
  openWorktree: (path: string) => unknown;
  openPathWith: (path: string, target: OpenTarget) => unknown;
  lockWorktreeFlow: (entry: WorktreeEntry) => void;
  unlockWorktree: (entry: WorktreeEntry) => unknown;
  removeWorktreeFlow: (entry: WorktreeEntry) => unknown;
  pruneWorktreesFlow: () => void;
  revealFile: (path: string) => unknown;
  openWorktreeFileWith: (path: string, target: OpenTarget) => unknown;
  openInEditor: (path: string) => unknown;
  openFileHistory: (path: string) => void;
  openFileBlame?: (path: string, rev?: string | null) => void;
  setMainTab: (tab: "changes" | "history") => void;
  setLogFilter: (patch: Partial<LogFilter>) => unknown;
}

export function bindRepoMenuActions(getState: () => RepoMenuStore): {
  branch: BranchMenuActions;
  remote: RemoteMenuActions;
  commit: CommitMenuActions;
  worktree: WorktreeMenuActions;
  file: FileExternalMenuActions;
} {
  const branch: BranchMenuActions = {
    checkout: (b) => void getState().checkout(b),
    mergeBranch: (ref) => void getState().mergeBranchFlow(ref),
    createBranchFrom: (ref, label) => getState().createBranchFlow({ ref, label }),
    copy: (text, label) => void getState().copyText(text, label),
    renameBranch: (b) => getState().renameBranchFlow(b),
    deleteBranch: (b) => void getState().deleteBranchFlow(b),
    rebaseOnto: (ref) => void getState().rebaseOntoFlow(ref),
    setUpstream: (b) => getState().setUpstreamFlow(b),
    unsetUpstream: (b) => void getState().unsetUpstream(b),
    pushBranch: (b) => void getState().pushBranchFlow(b),
    fetchForBranch: (b) => void getState().fetchForBranch(b),
    worktreeFrom: (b) => getState().createWorktreeFlow(b),
  };

  const remote: RemoteMenuActions = {
    checkout: branch.checkout,
    mergeBranch: branch.mergeBranch,
    createBranchFrom: branch.createBranchFrom,
    copy: branch.copy,
    rebaseOnto: branch.rebaseOnto,
    checkoutRemote: (full, b) => void getState().checkoutRemote(full, b),
    pushToRemote: (r, b) => void getState().pushToRemote(r, b),
    fetch: (r) => void getState().fetchRemoteFlow(r),
    deleteRemoteBranch: (r, b) => void getState().deleteRemoteBranchFlow(r, b),
  };

  const commit: CommitMenuActions = {
    ...branch,
    ...remote,
    showDetail: (id) => void getState().select(id),
    copyCommitMessage: (id) => void getState().copyCommitMessage(id),
    cherryPick: (id) => void getState().cherryPickFlow(id),
    revert: (id) => void getState().revertFlow(id),
    resetTo: (id) => getState().resetBranchTo(id),
    createTag: (id) => getState().createTagFlow(id),
    checkoutCommit: (id) => void getState().checkoutCommitFlow(id),
    compareWithHead: (id) => void getState().compareWithHead(id),
    compareWithSelected: (id) => {
      const sel = getState().selectedId;
      if (sel && sel !== id) void getState().compareCommits(id, sel);
    },
    interactiveRebase: (id) => getState().openInteractiveRebase(id),
    amendMessage: (id) => getState().amendMessageFlow(id),
    undoCommit: (id) => getState().undoCommitFlow(id),
  };

  const worktree: WorktreeMenuActions = {
    openWorktree: (p) => void getState().openWorktree(p),
    openWorktreeWith: (p, target) => void getState().openPathWith(p, target),
    lockWorktree: (p) => {
      const entry = getState().worktrees.find((w) => w.path === p);
      if (entry) getState().lockWorktreeFlow(entry);
    },
    unlockWorktree: (p) => {
      const entry = getState().worktrees.find((w) => w.path === p);
      if (entry) void getState().unlockWorktree(entry);
    },
    removeWorktree: (p) => {
      const entry = getState().worktrees.find((w) => w.path === p);
      if (entry) void getState().removeWorktreeFlow(entry);
    },
    pruneWorktrees: () => getState().pruneWorktreesFlow(),
    copy: branch.copy,
  };

  const file: FileExternalMenuActions = {
    reveal: (p) => void getState().revealFile(p),
    openWith: (p, target) => void getState().openWorktreeFileWith(p, target),
    openDefault: (p) => void getState().openInEditor(p),
    fileHistory: (p) => getState().openFileHistory(p),
    fileBlame: (p) => getState().openFileBlame?.(p),
    filterGraphByPath: (p) => {
      getState().setMainTab("history");
      void getState().setLogFilter({ path: p });
    },
    copy: branch.copy,
  };

  return { branch, remote, commit, worktree, file };
}
