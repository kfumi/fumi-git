// 顶部动作栏：仓库切换下拉、分支下拉（左键切换 / 右键操作，↑↓ 计数）、远程动作、搜索、刷新、主题
import { useState } from "react";
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  ChevronDown,
  Download,
  GitBranch,
  LoaderCircle,
  Monitor,
  Moon,
  RotateCw,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { FilterBar } from "./FilterBar";
import {
  DETACHED_HINT,
  detachedHead,
  branchMenu as branchRowMenu,
  remoteMenu as remoteRowMenu,
} from "../lib/menus";
import { useRepo } from "../stores/repo";
import { useTheme } from "../theme";
import { useAppearance } from "../appearance";
import type { ThemeMode } from "../lib/types";

/** origin/feat/x → feat/x（远端名之后的剩余段） */
const stripRemote = (fullName: string) => fullName.split("/").slice(1).join("/");

const MODES: ThemeMode[] = ["dark", "light", "system"];

const THEME_ICON: Record<ThemeMode, typeof Moon> = {
  dark: Moon,
  light: Sun,
  system: Monitor,
};

export function Toolbar() {
  const meta = useRepo((s) => s.meta);
  const config = useRepo((s) => s.config);
  const summary = useRepo((s) => s.summary);
  const openRepo = useRepo((s) => s.openRepo);
  const pickAndOpenRepo = useRepo((s) => s.pickAndOpenRepo);
  const closeRepo = useRepo((s) => s.closeRepo);
  const filter = useRepo((s) => s.filter);
  const setFilter = useRepo((s) => s.setFilter);
  const remote = useRepo((s) => s.remote);
  const remotes = useRepo((s) => s.remotes);
  const refs = useRepo((s) => s.refs);
  const checkout = useRepo((s) => s.checkout);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const deleteBranchFlow = useRepo((s) => s.deleteBranchFlow);
  const renameBranchFlow = useRepo((s) => s.renameBranchFlow);
  const mergeBranchFlow = useRepo((s) => s.mergeBranchFlow);
  const copyText = useRepo((s) => s.copyText);
  const checkoutRemote = useRepo((s) => s.checkoutRemote);
  const pushToRemote = useRepo((s) => s.pushToRemote);
  const fetchRemoteFlow = useRepo((s) => s.fetchRemoteFlow);
  const deleteRemoteBranchFlow = useRepo((s) => s.deleteRemoteBranchFlow);
  const rebaseOntoFlow = useRepo((s) => s.rebaseOntoFlow);
  const setUpstreamFlow = useRepo((s) => s.setUpstreamFlow);
  const unsetUpstream = useRepo((s) => s.unsetUpstream);
  const pushBranchFlow = useRepo((s) => s.pushBranchFlow);
  const fetchForBranch = useRepo((s) => s.fetchForBranch);
  const pushToFlow = useRepo((s) => s.pushToFlow);
  const pushAllRemotesFlow = useRepo((s) => s.pushAllRemotesFlow);
  const refresh = useRepo((s) => s.refresh);
  const openSettings = useAppearance((s) => s.openSettings);
  const { mode, setMode } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // 推送下拉：{ 锚点 }，菜单挂在 caret 按钮下方
  const [pushMenu, setPushMenu] = useState<{ x: number; y: number } | null>(null);
  // 仓库切换下拉：同样挂在仓库名按钮下方
  const [repoMenu, setRepoMenu] = useState<{ x: number; y: number } | null>(null);
  // 分支下拉面板：挂在分支 chip 下方
  const [branchPanel, setBranchPanel] = useState<{ x: number; y: number } | null>(null);
  // 分支行右键操作菜单：{ 位置, 分支全名, 是否远程, tip }
  const [rowMenu, setRowMenu] = useState<
    { x: number; y: number; branch: string; tip: string; remote: boolean } | null
  >(null);

  if (!meta) return null;

  const run = async (op: "fetch" | "pull" | "push") => {
    setBusy(op);
    await remote(op);
    setBusy(null);
  };

  // 仓库切换菜单：最近仓库（当前仓库打勾置灰，与分支下拉同构；不跳过它，
  // 否则 N 个仓库只显示 N-1 条，容易被误读成「上限」）→ 打开新目录 → 关闭回欢迎页
  const repoMenuItems = (): MenuItem[] => {
    const items: MenuItem[] = [];
    for (const e of config?.recent_repos ?? []) {
      const current = e.path === meta.path;
      items.push({
        label: e.name,
        hint: current ? "当前仓库" : e.path,
        title: e.path,
        active: current,
        disabled: current,
        onSelect: () => void openRepo(e.path),
      });
    }
    if (items.length > 0) items.push({ kind: "separator" });
    items.push({ label: "打开仓库目录…", onSelect: () => void pickAndOpenRepo() });
    items.push({ kind: "separator" });
    items.push({ label: "关闭仓库", hint: "回到欢迎页", onSelect: closeRepo });
    return items;
  };

  // 推送去向菜单：当前上游置顶 + 其余远程 + 全部远程
  const pushMenuItems = (): MenuItem[] => {
    const upstreamRemote = summary?.upstream?.split("/")[0];
    const items: MenuItem[] = [];
    if (upstreamRemote) {
      items.push({
        label: `推送到 ${upstreamRemote}`,
        hint: "当前上游",
        onSelect: () => void run("push"),
      });
    } else {
      items.push({ label: "建立上游关联并推送…", onSelect: () => void pushToFlow() });
    }
    const others = remotes.filter((r) => r !== upstreamRemote);
    if (others.length > 0) {
      if (items.length > 0) items.push({ kind: "separator" });
      for (const r of others) {
        items.push({ label: `推送到 ${r}`, onSelect: () => void pushToFlow(r) });
      }
    }
    if (remotes.length > 1) {
      if (items.length > 0) items.push({ kind: "separator" });
      items.push({
        label: `推送到全部远程（${remotes.join("、")}）`,
        onSelect: () => void pushAllRemotesFlow(),
      });
    }
    return items;
  };

  // 分支右键动作集：与侧栏共用同一构建（lib/menus 单点定义），全量接线
  const localActions = {
    checkout: (b: string) => void checkout(b),
    mergeBranch: (r: string) => void mergeBranchFlow(r),
    createBranchFrom: (ref: string, label: string) => createBranchFlow({ ref, label }),
    copy: (text: string, label: string) => void copyText(text, label),
    renameBranch: (b: string) => renameBranchFlow(b),
    deleteBranch: (b: string) => void deleteBranchFlow(b),
    rebaseOnto: (r: string) => void rebaseOntoFlow(r),
    setUpstream: (b: string) => setUpstreamFlow(b),
    unsetUpstream: (b: string) => void unsetUpstream(b),
    pushBranch: (b: string) => void pushBranchFlow(b),
    fetchForBranch: (b: string) => void fetchForBranch(b),
  };
  const remoteActions = {
    checkout: localActions.checkout,
    mergeBranch: localActions.mergeBranch,
    createBranchFrom: localActions.createBranchFrom,
    copy: localActions.copy,
    rebaseOnto: localActions.rebaseOnto,
    checkoutRemote: (full: string, branch: string) => void checkoutRemote(full, branch),
    pushToRemote: (remote: string, branch: string) => void pushToRemote(remote, branch),
    fetch: (remote?: string) => void fetchRemoteFlow(remote),
    deleteRemoteBranch: (remote: string, branch: string) => void deleteRemoteBranchFlow(remote, branch),
  };

  // 分支下拉面板：本地 / 远程两组，左键行 = 切换，右键行 = 该分支操作菜单
  const branchPanelItems = (): MenuItem[] => {
    const locals = refs
      .filter((e) => e.kind === "branch")
      .sort((a, b) => a.name.localeCompare(b.name));
    const remoteRefs = refs
      .filter((e) => e.kind === "remote")
      .sort((a, b) => a.name.localeCompare(b.name));
    const localNames = new Set(locals.map((e) => e.name));
    const ab =
      summary && summary.ahead + summary.behind > 0
        ? ` ↑${summary.ahead} ↓${summary.behind}`
        : "";
    const items: MenuItem[] = [{ kind: "header", label: "本地分支" }];
    if (locals.length === 0) items.push({ label: "暂无本地分支", disabled: true });
    for (const e of locals) {
      const current = summary?.branch === e.name;
      items.push({
        label: e.name,
        active: current,
        disabled: current,
        hint: current ? `当前分支${ab}` : undefined,
        title: `${e.name} → ${e.tip.slice(0, 7)}`,
        onSelect: () => void checkout(e.name),
        onContextMenu: (x, y) => setRowMenu({ x, y, branch: e.name, tip: e.tip, remote: false }),
      });
    }
    if (remoteRefs.length > 0) {
      items.push({ kind: "separator" }, { kind: "header", label: "远程分支" });
      for (const e of remoteRefs) {
        items.push({
          label: e.name,
          title: `${e.name} → ${e.tip.slice(0, 7)}`,
          // 左键 = git switch 的 DWIM 显式化：同名本地分支直接切，否则弹「新建分支」预填短名、以其 tip 为起点
          onSelect: () => {
            const local = stripRemote(e.name);
            if (local && localNames.has(local)) void checkout(local);
            else createBranchFlow({ ref: e.tip, label: `远程分支 ${e.name}` }, local);
          },
          onContextMenu: (x, y) => setRowMenu({ x, y, branch: e.name, tip: e.tip, remote: true }),
        });
      }
    }
    items.push({ kind: "separator" });
    items.push({ label: "新建分支…", hint: "基于当前 HEAD", onSelect: () => createBranchFlow() });
    return items;
  };

  const rowMenuItems = (): MenuItem[] => {
    if (!rowMenu) return [];
    const detachedNow = detachedHead(summary) !== null;
    const localNames = new Set(refs.filter((e) => e.kind === "branch").map((e) => e.name));
    if (rowMenu.remote) {
      const branch = stripRemote(rowMenu.branch);
      return remoteRowMenu(
        {
          remote: rowMenu.branch.split("/")[0],
          branch,
          full: rowMenu.branch,
          hasLocal: localNames.has(branch),
          detached: detachedNow,
        },
        remoteActions,
      );
    }
    const entry = refs.find((e) => e.kind === "branch" && e.name === rowMenu.branch);
    return branchRowMenu(
      {
        name: rowMenu.branch,
        current: summary?.branch === rowMenu.branch,
        upstream: entry?.upstream ?? null,
        detached: detachedNow,
      },
      localActions,
    );
  };

  const doRefresh = async () => {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  };

  const ThemeIcon = THEME_ICON[mode];
  // 推送目标 = 上游远程（无上游时留空，由点击后的弹框引导）
  const pushTarget = summary?.upstream?.split("/")[0] ?? "";
  // 分离 HEAD：工具栏的同步类按钮全部禁用并给统一引导（ui-spec §4 矩阵）
  const detached = detachedHead(summary);

  return (
    <div className="etched flex h-[46px] shrink-0 items-center gap-1.5 border-b border-brd bg-panel px-3">
      <button
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setRepoMenu({ x: r.left, y: r.bottom + 4 });
        }}
        title={meta.path}
        aria-label="切换仓库"
        className="flex h-8 items-center gap-2 rounded-lg pl-1 pr-2 text-[0.8125rem] font-semibold transition-colors hover:bg-hover"
      >
        <span
          className="flex h-[19px] w-[19px] items-center justify-center rounded-[5px] border border-brd bg-panel2"
          aria-hidden
        >
          <span className="h-[6px] w-[6px] rounded-full bg-ok shadow-[0_0_0_3px_var(--ok-soft)]" />
        </span>
        <span className="min-w-0 max-w-[150px] truncate">{meta.name}</span>
        <ChevronDown
          size={11}
          aria-hidden
          className={"shrink-0 text-faint transition-transform duration-150 " + (repoMenu ? "rotate-180" : "")}
        />
      </button>
      {repoMenu && (
        <ContextMenu
          x={repoMenu.x}
          y={repoMenu.y}
          items={repoMenuItems()}
          onClose={() => setRepoMenu(null)}
        />
      )}
      {/* 分支 chip：点击展开下拉面板（本地/远程分支切换 + 操作），↑↓ 为与上游的差数 */}
      <button
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setBranchPanel({ x: r.left, y: r.bottom + 4 });
        }}
        title="切换分支"
        aria-label="切换分支"
        aria-haspopup="menu"
        className={
          "flex h-8 max-w-[260px] items-center gap-2 rounded-lg border bg-panel2 px-2.5 text-xs font-medium transition-colors " +
          (branchPanel
            ? "border-accent text-ink shadow-[0_0_0_3px_var(--accent-soft)]"
            : "border-brd hover:border-brd-strong")
        }
      >
        <GitBranch size={12} className="shrink-0 text-accent-ink" aria-hidden />
        <span className="min-w-0 truncate font-mono text-[0.71875rem]">
          {detached ? "HEAD（分离）" : (summary?.branch ?? meta.branch)}
        </span>
        {summary?.upstream && (summary.ahead > 0 || summary.behind > 0) && (
          <span className="tnum flex shrink-0 items-center gap-1.5 text-[0.65625rem] font-normal">
            {summary.ahead > 0 && (
              <span className="flex items-center text-ok">
                <ArrowUp size={9} aria-hidden /> {summary.ahead}
              </span>
            )}
            {summary.behind > 0 && (
              <span className="flex items-center text-warn">
                <ArrowDown size={9} aria-hidden /> {summary.behind}
              </span>
            )}
          </span>
        )}
        <ChevronDown
          size={11}
          aria-hidden
          className={"shrink-0 text-faint transition-transform duration-150 " + (branchPanel ? "rotate-180" : "")}
        />
      </button>
      {branchPanel && (
        <ContextMenu
          x={branchPanel.x}
          y={branchPanel.y}
          width={260}
          items={branchPanelItems()}
          onClose={() => setBranchPanel(null)}
        />
      )}
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          items={rowMenuItems()}
          onClose={() => setRowMenu(null)}
        />
      )}
      {/* 同步动作收进一枚分段控件：拉取 / 推送（分裂） / 抓取 视觉上同属一个动作组 */}
      <div className="ml-1 flex h-8 shrink-0 items-center rounded-lg border border-brd bg-panel2 p-0.5">
        <button
          disabled={busy !== null || detached !== null}
          onClick={() => void run("pull")}
          title={detached ? DETACHED_HINT : undefined}
          className="flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
        >
          {busy === "pull" ? (
            <LoaderCircle size={12} className="animate-spin" aria-hidden />
          ) : (
            <ArrowDownToLine size={12} aria-hidden />
          )}
          拉取
        </button>
        <div className="mx-0.5 h-3.5 w-px shrink-0 bg-brd" aria-hidden />
        {/* 推送 = 分裂按钮：主体推上游，caret 选远程（多远程仓库需要） */}
        <div className="relative flex h-6 items-center">
          <button
            disabled={busy !== null || detached !== null}
            onClick={() => void run("push")}
            title={detached ? DETACHED_HINT : pushTarget ? `推送到 ${pushTarget}` : "推送（尚未建立上游关联）"}
            className="flex h-6 items-center gap-1.5 rounded-l-md pl-2 pr-1.5 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            {busy === "push" ? (
              <LoaderCircle size={12} className="animate-spin" aria-hidden />
            ) : (
              <ArrowUpFromLine size={12} aria-hidden />
            )}
            推送
          </button>
          <button
            disabled={busy !== null || remotes.length === 0 || detached !== null}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setPushMenu({ x: r.left, y: r.bottom + 4 });
            }}
            title={detached ? DETACHED_HINT : "选择推送目标远程"}
            aria-label="选择推送目标远程"
            className="flex h-6 w-5 items-center justify-center rounded-r-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <ChevronDown size={10} aria-hidden />
          </button>
          {pushMenu && (
            <ContextMenu
              x={pushMenu.x}
              y={pushMenu.y}
              items={pushMenuItems()}
              onClose={() => setPushMenu(null)}
            />
          )}
        </div>
        <div className="mx-0.5 h-3.5 w-px shrink-0 bg-brd" aria-hidden />
        <button
          disabled={busy !== null || detached !== null}
          onClick={() => void run("fetch")}
          title={detached ? DETACHED_HINT : undefined}
          className="flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
        >
          {busy === "fetch" ? (
            <LoaderCircle size={12} className="animate-spin" aria-hidden />
          ) : (
            <Download size={12} aria-hidden />
          )}
          抓取
        </button>
      </div>
      {/* 图谱筛选与搜索同排：搜索过滤「已加载的」，筛选改「加载什么」 */}
      <div className="mx-1 h-4 w-px shrink-0 bg-brd-soft" aria-hidden />
      <FilterBar />
      <div className="ml-auto flex h-8 min-w-[200px] max-w-[280px] flex-1 items-center gap-2 rounded-lg border border-brd bg-panel2 px-2.5 text-xs text-faint transition-all focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
        <Search size={12} className="shrink-0 opacity-80" aria-hidden />
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="搜索提交信息 / 作者…"
          aria-label="搜索提交"
          className="w-full bg-transparent text-ink outline-none placeholder:text-faint"
        />
        {filter && (
          <button
            className="shrink-0 text-faint transition-colors hover:text-ink"
            aria-label="清空搜索"
            onClick={() => setFilter("")}
          >
            <X size={12} aria-hidden />
          </button>
        )}
      </div>
      <div className="mx-0.5 h-4 w-px shrink-0 bg-brd-soft" aria-hidden />
      <button
        className="btn-ghost icon-btn disabled:opacity-50"
        title="刷新"
        aria-label="刷新"
        disabled={refreshing}
        onClick={() => void doRefresh()}
      >
        {refreshing ? (
          <LoaderCircle size={13} className="animate-spin" aria-hidden />
        ) : (
          <RotateCw size={13} aria-hidden />
        )}
      </button>
      <button
        className="btn-ghost icon-btn"
        title={`主题：${mode === "dark" ? "深色" : mode === "light" ? "浅色" : "跟随系统"}`}
        aria-label="切换主题"
        onClick={() => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length])}
      >
        <ThemeIcon size={13} aria-hidden />
      </button>
      <button
        className="btn-ghost icon-btn"
        title="设置（字体 / 字号 / 缩放）"
        aria-label="设置"
        onClick={openSettings}
      >
        <Settings size={13} aria-hidden />
      </button>
    </div>
  );
}
