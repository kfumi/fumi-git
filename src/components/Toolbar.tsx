// 顶部动作栏：仓库切换下拉、分支下拉（左键切换 / 右键操作，↑↓ 计数）、远程动作、搜索、刷新、主题
import { useState } from "react";
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  ChevronDown,
  Command,
  Download,
  GitBranch,
  History,
  LoaderCircle,
  Monitor,
  Moon,
  RotateCw,
  Search,
  Settings,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { FilterBar } from "./FilterBar";
import { OpenTargetButton } from "./OpenTargetButton";
import { ToolbarUpdatePill } from "./UpdateNotification";
import {
  bindRepoMenuActions,
  DETACHED_HINT,
  detachedHead,
  branchMenu as branchRowMenu,
  remoteMenu as remoteRowMenu,
  repoMenu as buildRepoMenu,
} from "../lib/menus";
import { splitRemoteRef } from "../lib/refs";
import { useRepo } from "../stores/repo";
import { useCommandLog } from "../stores/commandLog";
import { useTheme } from "../theme";
import { useAppearance } from "../appearance";
import type { ThemeMode } from "../lib/types";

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
  const openCloneDialog = useRepo((s) => s.openCloneDialog);
  const pickAndInitRepo = useRepo((s) => s.pickAndInitRepo);
  const closeRepo = useRepo((s) => s.closeRepo);
  const filter = useRepo((s) => s.filter);
  const setFilter = useRepo((s) => s.setFilter);
  const logFilter = useRepo((s) => s.logFilter);
  const setLogFilter = useRepo((s) => s.setLogFilter);
  const jumpToCommitHash = useRepo((s) => s.jumpToCommitHash);
  const openReflog = useRepo((s) => s.openReflog);
  const openCommandPalette = useRepo((s) => s.openCommandPalette);
  const setMainTab = useRepo((s) => s.setMainTab);
  const remote = useRepo((s) => s.remote);
  const remotes = useRepo((s) => s.remotes);
  const refs = useRepo((s) => s.refs);
  const checkout = useRepo((s) => s.checkout);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const copyRemoteUrl = useRepo((s) => s.copyRemoteUrl);
  const pushToFlow = useRepo((s) => s.pushToFlow);
  const pushAllRemotesFlow = useRepo((s) => s.pushAllRemotesFlow);
  const forcePushFlow = useRepo((s) => s.forcePushFlow);
  const refresh = useRepo((s) => s.refresh);
  const openSettings = useAppearance((s) => s.openSettings);
  const cmdLogOpen = useCommandLog((s) => s.open);
  const cmdLogUnreadErrors = useCommandLog((s) => s.unreadErrors);
  const toggleCmdLog = useCommandLog((s) => s.toggle);
  const { mode, setMode } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // 搜索模式：当前页前端过滤 / 全量信息 (--grep) / 代码增删 (-S) / 代码正则 (-G) / 哈希直达
  type SearchMode = "local" | "grep" | "pickaxe" | "pickaxe-regex" | "hash";
  const [searchMode, setSearchMode] = useState<SearchMode>("local");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchModeMenu, setSearchModeMenu] = useState<{ x: number; y: number } | null>(null);
  // 拉取下拉：{ 锚点 }，提供快进拉取 / 拉取并变基
  const [pullMenu, setPullMenu] = useState<{ x: number; y: number } | null>(null);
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

  const run = async (op: "fetch" | "pull" | "pull-rebase" | "push") => {
    setBusy(op);
    await remote(op);
    setBusy(null);
  };

  // 仓库切换菜单：最近仓库（当前仓库打勾置灰）→ 复制 Git 地址（无远程时整项缺席）
  // → 打开新目录 → 关闭回欢迎页；条目、分组与禁用规则单点定义在 lib/menus.ts
  const repoMenuItems = (): MenuItem[] =>
    buildRepoMenu(
      {
        recent: config?.recent_repos ?? [],
        currentPath: meta.path,
        remotes,
      },
      {
        openRepo: (path) => void openRepo(path),
        pickAndOpenRepo: () => void pickAndOpenRepo(),
        openCloneDialog,
        pickAndInitRepo: () => void pickAndInitRepo(),
        closeRepo,
        copyRemoteUrl: (remote) => void copyRemoteUrl(remote),
      },
    );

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
    if (upstreamRemote) {
      items.push({ kind: "separator" });
      items.push({
        label: "安全强推到上游…",
        hint: "--force-with-lease",
        danger: true,
        onSelect: () => forcePushFlow(),
      });
    }
    return items;
  };

  // 分支右键动作集：由 lib/menus 单点绑定 store，与侧栏 / 图谱共用，消除漏接漂移
  const { branch: localActions, remote: remoteActions } = bindRepoMenuActions(useRepo.getState);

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
            const [, local] = splitRemoteRef(e.name, remotes);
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
      const [remote, branch] = splitRemoteRef(rowMenu.branch, remotes);
      return remoteRowMenu(
        {
          remote,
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
    <div className="flex shrink-0 flex-wrap items-center gap-x-1 border-b border-brd bg-panel px-2.5 xl:flex-nowrap">
      {/* 组 1：仓库切换 + 分支切换 + 同步动作（始终在第一行左侧） */}
      <div className="order-1 flex h-11 min-w-0 items-center gap-1">
        <button
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setRepoMenu({ x: r.left, y: r.bottom + 6 });
          }}
          title={meta.path}
          aria-label="切换仓库"
          className="flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-[0.8125rem] font-semibold text-ink transition-colors hover:bg-hover"
        >
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok shadow-[0_0_0_3px_var(--ok-soft)]"
            aria-hidden
          />
          <span className="min-w-0 max-w-[140px] truncate">{meta.name}</span>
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
            setBranchPanel({ x: r.left, y: r.bottom + 6 });
          }}
          title="切换分支"
          aria-label="切换分支"
          aria-haspopup="menu"
          className={
            "flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors " +
            (branchPanel
              ? "border-accent/60 bg-accent-soft text-ink"
              : "border-brd-soft bg-panel2/80 text-ink hover:border-brd hover:bg-panel2")
          }
        >
          <GitBranch size={12} className="shrink-0 text-accent-ink" aria-hidden />
          <span className="min-w-0 truncate font-mono text-[0.71875rem]">
            {detached ? "HEAD（分离）" : (summary?.branch ?? meta.branch)}
          </span>
          {summary?.upstream && (summary.ahead > 0 || summary.behind > 0) && (
            <span className="tnum flex shrink-0 items-center gap-1 text-[0.65625rem] font-normal">
              {summary.ahead > 0 && (
                <span className="flex items-center text-ok">
                  <ArrowUp size={9} aria-hidden />
                  {summary.ahead}
                </span>
              )}
              {summary.behind > 0 && (
                <span className="flex items-center text-warn">
                  <ArrowDown size={9} aria-hidden />
                  {summary.behind}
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
        <div className="mx-1 h-3.5 w-px shrink-0 bg-brd-soft" aria-hidden />
        {/* 同步动作：极简无框动作组；极窄屏自动隐藏文字保留图标与 tooltip */}
        <div className="flex h-7 shrink-0 items-center gap-0.5">
          {/* 拉取 = 分裂按钮：主体快进拉取，caret 可选拉取并变基（pull --rebase） */}
          <div className="relative flex h-7 items-center">
            <button
              disabled={busy !== null || detached !== null}
              onClick={() => void run("pull")}
              title={detached ? DETACHED_HINT : "拉取（--ff-only）"}
              className="flex h-7 items-center gap-1.5 rounded-l-md pl-2 pr-1 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              {busy === "pull" || busy === "pull-rebase" ? (
                <LoaderCircle size={12} className="animate-spin" aria-hidden />
              ) : (
                <ArrowDownToLine size={12} aria-hidden />
              )}
              <span className="hidden sm:inline">拉取</span>
            </button>
            <button
              disabled={busy !== null || detached !== null}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setPullMenu({ x: r.left, y: r.bottom + 6 });
              }}
              title={detached ? DETACHED_HINT : "选择拉取方式"}
              aria-label="选择拉取方式"
              className="flex h-7 w-4 items-center justify-center rounded-r-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              <ChevronDown size={10} aria-hidden />
            </button>
            {pullMenu && (
              <ContextMenu
                x={pullMenu.x}
                y={pullMenu.y}
                items={[
                  {
                    label: "快进拉取（默认）",
                    hint: "--ff-only",
                    onSelect: () => void run("pull"),
                  },
                  {
                    label: "拉取并变基",
                    hint: "--rebase",
                    onSelect: () => void run("pull-rebase"),
                  },
                ]}
                onClose={() => setPullMenu(null)}
              />
            )}
          </div>
          {/* 推送 = 分裂按钮：主体推上游，caret 选远程（多远程仓库需要） */}
          <div className="relative flex h-7 items-center">
            <button
              disabled={busy !== null || detached !== null}
              onClick={() => void run("push")}
              title={detached ? DETACHED_HINT : pushTarget ? `推送到 ${pushTarget}` : "推送（尚未建立上游关联）"}
              className="flex h-7 items-center gap-1.5 rounded-l-md pl-2 pr-1 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              {busy === "push" ? (
                <LoaderCircle size={12} className="animate-spin" aria-hidden />
              ) : (
                <ArrowUpFromLine size={12} aria-hidden />
              )}
              <span className="hidden sm:inline">推送</span>
            </button>
            <button
              disabled={busy !== null || remotes.length === 0 || detached !== null}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setPushMenu({ x: r.left, y: r.bottom + 6 });
              }}
              title={detached ? DETACHED_HINT : "选择推送目标远程"}
              aria-label="选择推送目标远程"
              className="flex h-7 w-4 items-center justify-center rounded-r-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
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
          <button
            disabled={busy !== null || detached !== null}
            onClick={() => void run("fetch")}
            title={detached ? DETACHED_HINT : "抓取远程"}
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            {busy === "fetch" ? (
              <LoaderCircle size={12} className="animate-spin" aria-hidden />
            ) : (
              <Download size={12} aria-hidden />
            )}
            <span className="hidden sm:inline">抓取</span>
          </button>
        </div>
      </div>

      {/* 组 2：图谱筛选 + 搜索框。宽屏（>=1280px）单排居中；窄屏自动折到第二行完整展示，不被挤成箭头 */}
      <div className="order-3 flex h-9 w-full min-w-0 items-center gap-1 border-t border-brd-soft xl:order-2 xl:h-11 xl:w-auto xl:flex-1 xl:border-t-0">
        <div className="mx-1 hidden h-3.5 w-px shrink-0 bg-brd-soft xl:block" aria-hidden />
        <FilterBar />
      {(() => {
        const modeLabel: Record<SearchMode, string> = {
          local: "当前页",
          grep: "全量信息",
          pickaxe: "代码增删",
          "pickaxe-regex": "代码正则",
          hash: "哈希",
        };
        const modePlaceholder: Record<SearchMode, string> = {
          local: "搜索提交信息 / 作者…",
          grep: "全量搜索提交信息，回车确认…",
          pickaxe: "搜索增删代码片段 (-S)，回车…",
          "pickaxe-regex": "正则搜索改动行 (-G)，回车…",
          hash: "输入提交哈希，回车直达…",
        };
        const serverActive =
          Boolean(logFilter.grep) ||
          Boolean(logFilter.pickaxe) ||
          Boolean(logFilter.pickaxe_regex);
        const inputVal = searchMode === "local" ? filter : searchDraft;
        const runServerSearch = () => {
          const q = searchDraft.trim();
          if (searchMode === "hash") {
            if (q) void jumpToCommitHash(q);
            return;
          }
          setMainTab("history");
          if (searchMode === "grep") {
            void setLogFilter({ grep: q || null, pickaxe: null, pickaxe_regex: null });
          } else if (searchMode === "pickaxe") {
            void setLogFilter({ pickaxe: q || null, pickaxe_regex: null, grep: null });
          } else if (searchMode === "pickaxe-regex") {
            void setLogFilter({ pickaxe_regex: q || null, pickaxe: null, grep: null });
          }
        };
        const clearSearch = () => {
          if (searchMode === "local") {
            setFilter("");
          } else {
            setSearchDraft("");
            if (logFilter.grep || logFilter.pickaxe || logFilter.pickaxe_regex) {
              void setLogFilter({ grep: null, pickaxe: null, pickaxe_regex: null });
            }
          }
        };
        const selectMode = (m: SearchMode) => {
          setSearchMode(m);
          if (m === "local" && (logFilter.grep || logFilter.pickaxe || logFilter.pickaxe_regex)) {
            void setLogFilter({ grep: null, pickaxe: null, pickaxe_regex: null });
          }
        };
        return (
          <div
            className={
              "ml-auto flex h-7 min-w-[160px] max-w-[310px] flex-1 items-center gap-1.5 rounded-lg border px-1.5 text-xs text-faint transition-all focus-within:border-accent/60 focus-within:bg-bg focus-within:shadow-[0_0_0_3px_var(--accent-soft)] " +
              (serverActive
                ? "border-accent/40 bg-accent-soft/50"
                : "border-transparent bg-panel2/80 hover:border-brd")
            }
          >
            <button
              type="button"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setSearchModeMenu({ x: r.left, y: r.bottom + 6 });
              }}
              title="切换搜索模式"
              className="flex h-5 shrink-0 items-center gap-0.5 rounded-[5px] bg-panel/80 px-1.5 text-[0.625rem] font-medium text-dim transition-colors hover:bg-panel3 hover:text-ink"
            >
              {modeLabel[searchMode]}
              <ChevronDown size={9} aria-hidden />
            </button>
            <Search size={12} className="shrink-0 opacity-65" aria-hidden />
            <input
              id="fumigit-graph-search"
              value={inputVal}
              onChange={(e) => {
                if (searchMode === "local") setFilter(e.target.value);
                else setSearchDraft(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && searchMode !== "local") {
                  e.preventDefault();
                  runServerSearch();
                }
              }}
              placeholder={modePlaceholder[searchMode]}
              aria-label="搜索提交"
              className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-faint"
            />
            {(inputVal || serverActive) && (
              <button
                className="shrink-0 text-faint transition-colors hover:text-ink"
                aria-label="清空搜索"
                onClick={clearSearch}
              >
                <X size={12} aria-hidden />
              </button>
            )}
            {searchModeMenu && (
              <ContextMenu
                x={searchModeMenu.x}
                y={searchModeMenu.y}
                items={[
                  {
                    label: "当前页过滤",
                    hint: "即时",
                    checked: searchMode === "local",
                    onSelect: () => selectMode("local"),
                  },
                  {
                    label: "全量提交信息",
                    hint: "--grep",
                    checked: searchMode === "grep",
                    onSelect: () => selectMode("grep"),
                  },
                  {
                    label: "代码增删内容",
                    hint: "-S pickaxe",
                    checked: searchMode === "pickaxe",
                    onSelect: () => selectMode("pickaxe"),
                  },
                  {
                    label: "代码正则变更",
                    hint: "-G regex",
                    checked: searchMode === "pickaxe-regex",
                    onSelect: () => selectMode("pickaxe-regex"),
                  },
                  {
                    label: "提交哈希直达",
                    hint: "rev-parse",
                    checked: searchMode === "hash",
                    onSelect: () => selectMode("hash"),
                  },
                ]}
                onClose={() => setSearchModeMenu(null)}
              />
            )}
          </div>
        );
      })()}
      </div>

      {/* 组 3：右侧工具图标组（窄屏留在第一行最右端，始终完整可见不被裁切） */}
      <div className="order-2 ml-auto flex h-11 shrink-0 items-center gap-1 xl:order-3 xl:ml-0">
        <div className="mx-0.5 hidden h-4 w-px shrink-0 bg-brd-soft xl:block" aria-hidden />
        <button
          type="button"
          onClick={openCommandPalette}
          title="命令面板（Ctrl+K）"
          aria-label="命令面板（Ctrl+K）"
          className="btn-ghost icon-btn"
        >
          <Command size={13} aria-hidden />
        </button>
        <OpenTargetButton />
        <button
          className="btn-ghost icon-btn"
          title="操作记录（Reflog 后悔药）"
          aria-label="操作记录（Reflog）"
          onClick={openReflog}
        >
          <History size={13} aria-hidden />
        </button>
        <button
          className={
            "btn-ghost icon-btn relative " +
            (cmdLogOpen ? "!bg-accent-soft !text-accent-ink" : "")
          }
          title="Git 命令日志（Ctrl+`）"
          aria-label="Git 命令日志"
          aria-pressed={cmdLogOpen}
          onClick={toggleCmdLog}
        >
          <Terminal size={13} aria-hidden />
          {cmdLogUnreadErrors > 0 && !cmdLogOpen && (
            <span
              className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-bad"
              aria-hidden
            />
          )}
        </button>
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
        <ToolbarUpdatePill />
        <button
          className="btn-ghost icon-btn"
          title="设置（字体 / 字号 / 缩放）"
          aria-label="设置"
          onClick={() => openSettings()}
        >
          <Settings size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}
