// 左侧栏：分支 / 贮藏 / 标签 / 远程。
// 仓库切换在工具栏左上角的下拉里（2026-10-24 移除本栏「仓库」分区）。
// 引用数据来自 store.refs（后端 for-each-ref 全量列表），不从图谱提交推导——
// 提交上的 ref 装饰只存在于已加载的分页内，tip 落在窗口外的分支/标签会整个丢失。
import { useMemo, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Cloud,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
} from "lucide-react";
import { useRepo } from "../stores/repo";
import { groupBranches, groupRemotes } from "../lib/refs";
import { relTime } from "../lib/format";
import { OPEN_TARGET_OPTIONS } from "../lib/openTargets";
import type { BranchSummary, StashEntry, SubmoduleEntry, WorktreeEntry } from "../lib/types";
import {
  bindRepoMenuActions,
  branchMenu as buildBranchMenu,
  remoteMenu as buildRemoteMenu,
  remoteGroupMenu as buildRemoteGroupMenu,
  tagMenu as buildTagMenu,
  worktreeMenu as buildWorktreeMenu,
  detachedHead,
  type BranchTarget,
  type RemoteTarget,
} from "../lib/menus";
import { ContextMenu, type MenuItem } from "./ContextMenu";

const GROUPS_KEY = "fumigit.expanded-branch-groups";
const REMOTE_GROUPS_KEY = "fumigit.expanded-remote-groups";
const REMOTE_SUBGROUPS_KEY = "fumigit.expanded-remote-subgroups";
// 顶层分区折叠集合：记录「折叠中」的分区 id（branches/stashes/tags/remotes），缺席 = 展开
const SECTIONS_KEY = "fumigit.sidebar-collapsed-sections";

function loadExpandedGroups(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? "[]");
    return Array.isArray(raw) ? new Set(raw.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function loadStringSet(key: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(raw) ? new Set(raw.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function persistStringSet(key: string, next: Set<string>) {
  try {
    localStorage.setItem(key, JSON.stringify([...next]));
  } catch {
    // 持久化失败只影响下次启动的展开状态
  }
}

export function Sidebar() {
  const refs = useRepo((s) => s.refs);
  const selectRefTip = useRepo((s) => s.selectRefTip);
  const summary = useRepo((s) => s.summary);
  // 分离 HEAD（无当前分支）：状态行 + 写操作禁用矩阵（ui-spec §4）
  const det = detachedHead(summary);
  const detached = det !== null;
  const remoteNames = useRepo((s) => s.remotes);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const openBranchPrune = useRepo((s) => s.openBranchPrune);
  const stashes = useRepo((s) => s.stashes);
  const stashView = useRepo((s) => s.stashView);
  const selectStash = useRepo((s) => s.selectStash);
  const stashFlow = useRepo((s) => s.stashFlow);
  const stashRestore = useRepo((s) => s.stashRestore);
  const stashDropFlow = useRepo((s) => s.stashDropFlow);
  const copyText = useRepo((s) => s.copyText);
  const copyRemoteUrl = useRepo((s) => s.copyRemoteUrl);
  const deleteTagFlow = useRepo((s) => s.deleteTagFlow);
  const deleteRemoteTagFlow = useRepo((s) => s.deleteRemoteTagFlow);
  const pushTagFlow = useRepo((s) => s.pushTagFlow);
  const pushAllTagsFlow = useRepo((s) => s.pushAllTagsFlow);
  const openRemoteDialog = useRepo((s) => s.openRemoteDialog);
  const editRemoteUrlFlow = useRepo((s) => s.editRemoteUrlFlow);
  const renameRemoteFlow = useRepo((s) => s.renameRemoteFlow);
  const removeRemoteFlow = useRepo((s) => s.removeRemoteFlow);
  const fetchRemoteFlow = useRepo((s) => s.fetchRemoteFlow);
  const commits = useRepo((s) => s.commits);
  const worktrees = useRepo((s) => s.worktrees);
  const openWorktree = useRepo((s) => s.openWorktree);
  const createWorktreeFlow = useRepo((s) => s.createWorktreeFlow);
  const submodules = useRepo((s) => s.submodules);
  const openRepo = useRepo((s) => s.openRepo);
  const updateSubmodule = useRepo((s) => s.updateSubmodule);
  const syncSubmodules = useRepo((s) => s.syncSubmodules);
  const openPathWith = useRepo((s) => s.openPathWith);
  // 子模块右键菜单
  const [submoduleMenu, setSubmoduleMenu] = useState<{
    x: number;
    y: number;
    entry: SubmoduleEntry;
  } | null>(null);
  // 分支右键菜单：{ 位置, 目标 }；菜单项由 lib/menus.ts 单点构造（ui-spec §4）
  const [branchMenu, setBranchMenu] = useState<{
    x: number;
    y: number;
    target: BranchTarget;
  } | null>(null);
  // 工作树右键菜单：{ 位置, 条目 }
  const [worktreeMenu, setWorktreeMenu] = useState<{
    x: number;
    y: number;
    entry: WorktreeEntry;
  } | null>(null);
  // 远程分支右键菜单：{ 位置, 目标 }
  const [remoteMenu, setRemoteMenu] = useState<{
    x: number;
    y: number;
    target: RemoteTarget;
  } | null>(null);
  // stash 条目右键菜单：{ 位置, 条目 }
  const [stashMenu, setStashMenu] = useState<{ x: number; y: number; entry: StashEntry } | null>(
    null,
  );
  // 标签右键菜单
  const [tagMenu, setTagMenu] = useState<{ x: number; y: number; name: string; tip: string } | null>(
    null,
  );
  // 远程分组（远端名本身）右键菜单
  const [remoteGroupMenu, setRemoteGroupMenu] = useState<{
    x: number;
    y: number;
    remote: string;
  } | null>(null);

  const stashMenuItems = (entry: StashEntry): MenuItem[] => [
    { label: "恢复并从列表移除", hint: "stash pop", onSelect: () => void stashRestore(entry.index, true) },
    { label: "恢复并保留副本", hint: "stash apply", onSelect: () => void stashRestore(entry.index, false) },
    { kind: "separator" },
    { label: "删除…", danger: true, onSelect: () => stashDropFlow(entry.index) },
  ];

  // 动作包：由 lib/menus 单点绑定 store，本地分支 / 远程分支 / 工作树共用
  const boundMenus = bindRepoMenuActions(useRepo.getState);
  const menuActions = { ...boundMenus.branch, ...boundMenus.remote };
  const worktreeActions = boundMenus.worktree;

  const openBranchMenu = (e: React.MouseEvent, name: string) => {
    e.preventDefault();
    setBranchMenu({
      x: e.clientX,
      y: e.clientY,
      target: {
        name,
        current: summary?.branch === name,
        upstream: upstreams.get(name) ?? null,
        detached,
      },
    });
  };

  const openRemoteMenu = (e: React.MouseEvent, remote: string, branch: string, full: string) => {
    e.preventDefault();
    setRemoteMenu({
      x: e.clientX,
      y: e.clientY,
      target: { remote, branch, full, hasLocal: branches.has(branch), detached },
    });
  };

  // 按后端给的 kind 直接分流；同名 ref（origin/main 与 main）各归各类，互不覆盖
  const { branches, remoteRefs, upstreams } = useMemo(() => {
    const b = new Map<string, string>(); // name -> tip commit id
    const r = new Map<string, string>();
    const u = new Map<string, string | null>(); // name -> 上游短名（04）
    for (const e of refs) {
      if (e.kind === "branch") {
        b.set(e.name, e.tip);
        u.set(e.name, e.upstream ?? null);
      } else if (e.kind === "remote") r.set(e.name, e.tip);
    }
    return { branches: b, remoteRefs: r, upstreams: u };
  }, [refs]);

  // 标签按创建时间倒序（新→旧）；同名不可能，但同刻创建的按名称兜底稳定排序
  const tagList = useMemo(
    () =>
      refs
        .filter((e) => e.kind === "tag")
        .sort((a, b) => b.time - a.time || a.name.localeCompare(b.name)),
    [refs],
  );

  // 分支按 "/" 前缀分组；折叠状态持久化到 localStorage
  const tree = useMemo(() => groupBranches(branches), [branches]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(loadExpandedGroups);
  const toggleGroup = (prefix: string) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(prefix)) next.delete(prefix);
      else next.add(prefix);
      try {
        localStorage.setItem(GROUPS_KEY, JSON.stringify([...next]));
      } catch {
        // 持久化失败只影响下次启动的展开状态
      }
      return next;
    });

  // 远程先按远端名分组，第二层复用分支式 "/" 分层；两层折叠状态各自持久化
  const remoteTree = useMemo(
    () => groupRemotes(remoteRefs.entries(), remoteNames),
    [remoteRefs, remoteNames],
  );
  const [expandedRemotes, setExpandedRemotes] = useState<Set<string>>(() =>
    loadStringSet(REMOTE_GROUPS_KEY),
  );
  const [expandedRemoteSubs, setExpandedRemoteSubs] = useState<Set<string>>(() =>
    loadStringSet(REMOTE_SUBGROUPS_KEY),
  );
  const toggleRemote = (remote: string) =>
    setExpandedRemotes((prev) => {
      const next = new Set(prev);
      if (next.has(remote)) next.delete(remote);
      else next.add(remote);
      persistStringSet(REMOTE_GROUPS_KEY, next);
      return next;
    });
  const toggleRemoteSub = (key: string) =>
    setExpandedRemoteSubs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      persistStringSet(REMOTE_SUBGROUPS_KEY, next);
      return next;
    });

  // 四个顶层分区共用一份折叠状态（默认全部展开）
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() =>
    loadStringSet(SECTIONS_KEY),
  );
  const sectionOpen = (id: string) => !collapsedSections.has(id);
  const toggleSection = (id: string) =>
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      persistStringSet(SECTIONS_KEY, next);
      return next;
    });

  return (
    <aside className="h-full min-h-0 overflow-y-auto bg-panel px-2 py-3">
      <SectionHeader
        className="pt-1"
        label="分支"
        count={branches.size}
        open={sectionOpen("branches")}
        onToggle={() => toggleSection("branches")}
        action={
          <div className="flex items-center gap-0.5">
            <button
              title="清理废弃分支…"
              aria-label="清理废弃分支"
              onClick={() => openBranchPrune()}
              className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
            >
              <Trash2 size={11} aria-hidden />
            </button>
            <button
              title="新建分支"
              aria-label="新建分支"
              onClick={() => createBranchFlow()}
              className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
            >
              <Plus size={12} aria-hidden />
            </button>
          </div>
        }
      />
      {sectionOpen("branches") && (
        <>
          {/* 分离 HEAD 状态行：点击定位该提交；写操作需先从此处新建分支 */}
          {det && (
            <button
              onClick={() => {
                const head = commits.find((c) => c.refs.includes("HEAD"));
                if (head) void selectRefTip(head.id);
              }}
              title="分离 HEAD：点击定位该提交；写操作需先从此处新建分支"
              className="flex h-7 w-full items-center gap-1.5 rounded-md border border-warn/20 bg-warn-soft px-2 text-left text-xs font-medium text-warn transition-colors hover:border-warn/35"
            >
              <GitBranch size={11} aria-hidden className="shrink-0" />
              <span className="truncate">HEAD（分离）→ {det.short}</span>
            </button>
          )}
          {tree.roots.map(([name, id]) => (
            <BranchRow
              key={name}
              name={name}
              fullName={name}
              tip={id}
              current={summary?.branch === name}
              summary={summary}
              onSelect={() => void selectRefTip(id)}
              onContextMenu={(e) => openBranchMenu(e, name)}
            />
          ))}
          {tree.groups.map(([prefix, members]) => {
            const open = expandedGroups.has(prefix);
            return (
              <div key={prefix}>
                <button
                  onClick={() => toggleGroup(prefix)}
                  aria-expanded={open}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                >
                  {open ? (
                    <ChevronDown size={11} aria-hidden className="shrink-0 text-faint" />
                  ) : (
                    <ChevronRight size={11} aria-hidden className="shrink-0 text-faint" />
                  )}
                  {open ? (
                    <FolderOpen size={11} aria-hidden className="shrink-0 text-faint" />
                  ) : (
                    <Folder size={11} aria-hidden className="shrink-0 text-faint" />
                  )}
                  <span className="truncate">{prefix}</span>
                  <span className="tnum ml-auto text-[0.625rem] text-faint">{members.length}</span>
                </button>
                {open &&
                  members.map(([rest, id]) => (
                    <BranchRow
                      key={prefix + "/" + rest}
                      name={rest}
                      fullName={prefix + "/" + rest}
                      tip={id}
                      indent
                      current={summary?.branch === prefix + "/" + rest}
                      summary={summary}
                      onSelect={() => void selectRefTip(id)}
                      onContextMenu={(e) => openBranchMenu(e, prefix + "/" + rest)}
                    />
                  ))}
              </div>
            );
          })}
        </>
      )}

      {branchMenu && (
        <ContextMenu
          x={branchMenu.x}
          y={branchMenu.y}
          items={buildBranchMenu(branchMenu.target, menuActions)}
          onClose={() => setBranchMenu(null)}
        />
      )}

      {remoteMenu && (
        <ContextMenu
          x={remoteMenu.x}
          y={remoteMenu.y}
          items={buildRemoteMenu(remoteMenu.target, menuActions)}
          onClose={() => setRemoteMenu(null)}
        />
      )}

      {/* 工作树：分支之后、贮藏之前——「这些分支此刻各挂在哪个目录」 */}
      <SectionHeader
        label="工作树"
        count={worktrees.length}
        open={sectionOpen("worktrees")}
        onToggle={() => toggleSection("worktrees")}
        action={
          <button
            title="新建工作树"
            aria-label="新建工作树"
            onClick={() => createWorktreeFlow()}
            className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
          >
            <Plus size={12} aria-hidden />
          </button>
        }
      />
      {sectionOpen("worktrees") && (
        <>
          {worktrees.length === 0 && (
            <p className="px-2 pb-1 text-[0.6875rem] text-faint">暂无工作树</p>
          )}
          {worktrees.map((w) => (
            <WorktreeRow
              key={w.path}
              entry={w}
              onSelect={() => void openWorktree(w.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                setWorktreeMenu({ x: e.clientX, y: e.clientY, entry: w });
              }}
            />
          ))}
        </>
      )}

      {worktreeMenu && (
        <ContextMenu
          x={worktreeMenu.x}
          y={worktreeMenu.y}
          items={buildWorktreeMenu(
            {
              path: worktreeMenu.entry.path,
              branch: worktreeMenu.entry.branch,
              current: worktreeMenu.entry.current,
              locked: worktreeMenu.entry.locked !== null,
              prunable: worktreeMenu.entry.prunable !== null,
            },
            worktreeActions,
          )}
          onClose={() => setWorktreeMenu(null)}
        />
      )}

      {submodules.length > 0 && (
        <>
          <SectionHeader
            label="子模块"
            count={submodules.length}
            open={sectionOpen("submodules")}
            onToggle={() => toggleSection("submodules")}
            action={
              <button
                title="初始化并更新全部子模块（git submodule update --init --recursive）"
                aria-label="更新全部子模块"
                onClick={() => void updateSubmodule()}
                className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
              >
                <RefreshCw size={11} aria-hidden />
              </button>
            }
          />
          {sectionOpen("submodules") && (
            <>
              {submodules.map((sub) => {
                const statusBadge =
                  sub.status === "uninitialized"
                    ? { text: "未初始化", cls: "bg-panel3 text-faint" }
                    : sub.status === "modified"
                      ? { text: "已偏离", cls: "bg-warn-soft text-warn" }
                      : sub.status === "conflict"
                        ? { text: "冲突", cls: "bg-bad-soft text-bad" }
                        : null;
                return (
                  <button
                    key={sub.path}
                    onDoubleClick={() => {
                      if (sub.status !== "uninitialized") void openRepo(sub.abs_path);
                    }}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      setSubmoduleMenu({ x: ev.clientX, y: ev.clientY, entry: sub });
                    }}
                    title={
                      `${sub.path} (${sub.short_id})` +
                      (sub.describe ? ` · ${sub.describe}` : "") +
                      (sub.url ? `\n${sub.url}` : "") +
                      (sub.status === "uninitialized"
                        ? "\n未初始化：右键执行「初始化并更新」"
                        : "\n双击在新标签页打开此子模块仓库")
                    }
                    className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                  >
                    <FolderGit2 size={11} aria-hidden className="shrink-0 text-faint" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[0.6875rem]">
                      {sub.path}
                    </span>
                    {statusBadge ? (
                      <span
                        className={`shrink-0 rounded px-1 py-0.5 text-[0.5625rem] font-medium leading-none ${statusBadge.cls}`}
                      >
                        {statusBadge.text}
                      </span>
                    ) : (
                      <span className="tnum shrink-0 font-mono text-[0.59375rem] text-faint">
                        {sub.short_id}
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          )}
          {submoduleMenu && (
            <ContextMenu
              x={submoduleMenu.x}
              y={submoduleMenu.y}
              items={[
                {
                  label: "在新标签页打开子模块",
                  hint:
                    submoduleMenu.entry.status === "uninitialized"
                      ? "先初始化"
                      : "双击",
                  disabled: submoduleMenu.entry.status === "uninitialized",
                  onSelect: () => void openRepo(submoduleMenu.entry.abs_path),
                },
                {
                  label: "用外部程序打开",
                  disabled: submoduleMenu.entry.status === "uninitialized",
                  submenu: OPEN_TARGET_OPTIONS.map((item) => ({
                    label: item.label,
                    onSelect: () =>
                      void openPathWith(submoduleMenu.entry.abs_path, item.value),
                  })),
                },
                { kind: "separator" },
                {
                  label: "初始化并更新此子模块",
                  hint: "update --init",
                  onSelect: () => void updateSubmodule(submoduleMenu.entry.path),
                },
                {
                  label: "更新全部子模块",
                  hint: "recursive",
                  onSelect: () => void updateSubmodule(),
                },
                {
                  label: "同步子模块地址",
                  hint: "sync",
                  onSelect: () => void syncSubmodules(submoduleMenu.entry.path),
                },
                { kind: "separator" },
                {
                  label: "复制子模块路径",
                  onSelect: () => void copyText(submoduleMenu.entry.abs_path, "子模块路径"),
                },
              ]}
              onClose={() => setSubmoduleMenu(null)}
            />
          )}
        </>
      )}

      <SectionHeader
        label="贮藏"
        count={stashes.length}
        open={sectionOpen("stashes")}
        onToggle={() => toggleSection("stashes")}
        action={
          <button
            title="贮藏全部改动"
            aria-label="贮藏全部改动"
            onClick={() => stashFlow()}
            className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
          >
            <Plus size={12} aria-hidden />
          </button>
        }
      />
      {sectionOpen("stashes") && (
        <>
          {stashes.length === 0 && (
            <p className="px-2 pb-1 text-[0.6875rem] text-faint">暂无贮藏</p>
          )}
          {stashes.map((e) => (
            <button
              key={e.index}
              onClick={() => void selectStash(e.index)}
              onContextMenu={(ev) => {
                ev.preventDefault();
                setStashMenu({ x: ev.clientX, y: ev.clientY, entry: e });
              }}
              title={e.message}
              className={
                "flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors " +
                (stashView?.index === e.index
                  ? "bg-accent-soft font-medium text-ink"
                  : "text-dim hover:bg-hover hover:text-ink")
              }
            >
              <Archive
                size={11}
                aria-hidden
                className={"shrink-0 " + (stashView?.index === e.index ? "text-accent-ink" : "text-faint")}
              />
              <span className="truncate">{e.message}</span>
              <span className="tnum ml-auto shrink-0 font-mono text-[0.59375rem] text-faint">
                {relTime(e.time)}
              </span>
            </button>
          ))}
        </>
      )}
      {stashMenu && (
        <ContextMenu
          x={stashMenu.x}
          y={stashMenu.y}
          items={stashMenuItems(stashMenu.entry)}
          onClose={() => setStashMenu(null)}
        />
      )}

      {tagList.length > 0 && (
        <>
          <SectionHeader
            label="标签"
            count={tagList.length}
            open={sectionOpen("tags")}
            onToggle={() => toggleSection("tags")}
          />
          {sectionOpen("tags") &&
            tagList.map(({ name, tip }) => (
              <button
                key={name}
                onClick={() => void selectRefTip(tip)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTagMenu({ x: e.clientX, y: e.clientY, name, tip });
                }}
                title={name + " → " + tip.slice(0, 7)}
                className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
              >
                <Tag size={11} aria-hidden className="shrink-0 text-warn/80" />
                <span className="truncate">{name}</span>
              </button>
            ))}
          {tagMenu && (
            <ContextMenu
              x={tagMenu.x}
              y={tagMenu.y}
              items={buildTagMenu(
                { name: tagMenu.name, tip: tagMenu.tip, remotes: remoteNames },
                {
                  jumpToTip: (tip) => void selectRefTip(tip),
                  createBranchFrom: (ref, label) => createBranchFlow({ ref, label }),
                  copy: (text, label) => void copyText(text, label),
                  pushTag: (remote, name) => void pushTagFlow(remote, name),
                  pushAllTags: (remote) => void pushAllTagsFlow(remote),
                  deleteTag: (name) => deleteTagFlow(name),
                  deleteRemoteTag: (remote, name) => deleteRemoteTagFlow(remote, name),
                },
              )}
              onClose={() => setTagMenu(null)}
            />
          )}
        </>
      )}

      <>
        <SectionHeader
          label="远程"
          count={remoteRefs.size}
          open={sectionOpen("remotes")}
          onToggle={() => toggleSection("remotes")}
          action={
            <button
              title="添加远程仓库"
              aria-label="添加远程仓库"
              onClick={openRemoteDialog}
              className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-accent-ink"
            >
              <Plus size={12} aria-hidden />
            </button>
          }
        />
        {sectionOpen("remotes") && remoteTree.length === 0 && remoteNames.length === 0 && (
          <p className="px-2 py-1 text-[0.6875rem] text-faint">暂无远程仓库</p>
        )}
        {sectionOpen("remotes") &&
          remoteTree.map(([remote, grouping]) => {
            const open = expandedRemotes.has(remote);
            const total =
              grouping.roots.length +
              grouping.groups.reduce((n, [, members]) => n + members.length, 0);
            return (
              <div key={remote}>
                <button
                  onClick={() => toggleRemote(remote)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setRemoteGroupMenu({ x: e.clientX, y: e.clientY, remote });
                  }}
                  aria-expanded={open}
                  title={remote}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                >
                    {open ? (
                      <ChevronDown size={11} aria-hidden className="shrink-0 text-faint" />
                    ) : (
                      <ChevronRight size={11} aria-hidden className="shrink-0 text-faint" />
                    )}
                    <Cloud size={11} aria-hidden className="shrink-0 text-faint" />
                    <span className="truncate">{remote}</span>
                    <span className="tnum ml-auto text-[0.625rem] text-faint">{total}</span>
                  </button>
                  {open &&
                    grouping.roots.map(([name, id]) => {
                      const full = name ? remote + "/" + name : remote;
                      const label = name === "" ? "(空)" : name;
                      return (
                        <button
                          key={full}
                          onClick={() => void selectRefTip(id)}
                          onContextMenu={(e) => openRemoteMenu(e, remote, name, full)}
                          title={full + " → " + id.slice(0, 7)}
                          className="flex h-7 w-full items-center gap-1.5 rounded-md py-0 pl-7 pr-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                        >
                          <Cloud size={11} aria-hidden className="shrink-0 text-faint" />
                          <span className="truncate">{label}</span>
                        </button>
                      );
                    })}
                  {open &&
                    grouping.groups.map(([prefix, members]) => {
                      const subKey = remote + "/" + prefix;
                      const subOpen = expandedRemoteSubs.has(subKey);
                      return (
                        <div key={subKey}>
                          <button
                            onClick={() => toggleRemoteSub(subKey)}
                            aria-expanded={subOpen}
                            title={subKey}
                            className="flex h-7 w-full items-center gap-1.5 rounded-md py-0 pl-7 pr-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                          >
                            {subOpen ? (
                              <ChevronDown size={11} aria-hidden className="shrink-0 text-faint" />
                            ) : (
                              <ChevronRight size={11} aria-hidden className="shrink-0 text-faint" />
                            )}
                            {subOpen ? (
                              <FolderOpen size={11} aria-hidden className="shrink-0 text-faint" />
                            ) : (
                              <Folder size={11} aria-hidden className="shrink-0 text-faint" />
                            )}
                            <span className="truncate">{prefix}</span>
                            <span className="tnum ml-auto text-[0.625rem] text-faint">
                              {members.length}
                            </span>
                          </button>
                          {subOpen &&
                            members.map(([rest, id]) => {
                              const full = remote + "/" + prefix + "/" + rest;
                              return (
                                <button
                                  key={full}
                                  onClick={() => void selectRefTip(id)}
                                  onContextMenu={(e) =>
                                    openRemoteMenu(e, remote, prefix + "/" + rest, full)
                                  }
                                  title={full + " → " + id.slice(0, 7)}
                                  className="flex h-7 w-full items-center gap-1.5 rounded-md py-0 pl-10 pr-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                                >
                                  <Cloud size={11} aria-hidden className="shrink-0 text-faint" />
                                  <span className="truncate">{rest}</span>
                                </button>
                              );
                            })}
                        </div>
                      );
                    })}
                </div>
              );
            })}
        {/* 刚添加但尚未 fetch 过引用的远程也要展示出来，便于右键抓取 / 修改 / 删除 */}
        {sectionOpen("remotes") &&
          remoteNames
            .filter((r) => !remoteTree.some(([name]) => name === r))
            .map((remote) => (
              <button
                key={remote}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRemoteGroupMenu({ x: e.clientX, y: e.clientY, remote });
                }}
                title={`${remote}（尚未抓取分支）`}
                className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
              >
                <Cloud size={11} aria-hidden className="shrink-0 text-faint" />
                <span className="truncate">{remote}</span>
                <span className="tnum ml-auto text-[0.625rem] text-faint">0</span>
              </button>
            ))}
        {remoteGroupMenu && (
          <ContextMenu
            x={remoteGroupMenu.x}
            y={remoteGroupMenu.y}
            items={buildRemoteGroupMenu(remoteGroupMenu.remote, {
              fetch: (r) => void fetchRemoteFlow(r),
              copyUrl: (r) => void copyRemoteUrl(r),
              editUrl: (r) => void editRemoteUrlFlow(r),
              rename: (r) => renameRemoteFlow(r),
              remove: (r) => removeRemoteFlow(r),
            })}
            onClose={() => setRemoteGroupMenu(null)}
          />
        )}
      </>
    </aside>
  );
}

// 顶层分区标题：chevron + 中文名 + 计数，点击标题行切换折叠；action（+ 按钮）折叠时仍可用
function SectionHeader({
  label,
  count,
  open,
  onToggle,
  action,
  className = "pt-4",
}: {
  label: string;
  count?: number;
  open: boolean;
  onToggle: () => void;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={"flex items-center justify-between gap-1 pr-0.5 pb-1 " + className}>
      <button
        onClick={onToggle}
        aria-expanded={open}
        className="group flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-hover"
      >
        {open ? (
          <ChevronDown size={10} aria-hidden className="shrink-0 text-faint" />
        ) : (
          <ChevronRight size={10} aria-hidden className="shrink-0 text-faint" />
        )}
        <span className="section-label">{label}</span>
        {count !== undefined && count > 0 && (
          <span className="tnum font-mono text-[0.5625rem] font-normal tracking-normal text-faint/75">
            {count}
          </span>
        )}
      </button>
      {action}
    </div>
  );
}

function BranchRow({
  name,
  fullName,
  tip,
  indent,
  current,
  summary,
  onSelect,
  onContextMenu,
}: {
  name: string;
  fullName: string;
  tip: string;
  indent?: boolean;
  current: boolean;
  summary: BranchSummary | null;
  onSelect: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      onClick={onSelect}
      onContextMenu={onContextMenu}
      title={fullName + " → " + tip.slice(0, 7)}
      className={
        "flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs transition-colors " +
        (indent ? "pl-7" : "pl-2") +
        (current
          ? " bg-accent-soft font-medium text-ink"
          : " text-dim hover:bg-hover hover:text-ink")
      }
    >
      <GitBranch
        size={11}
        aria-hidden
        className={"shrink-0 " + (current ? "text-accent-ink" : "text-faint")}
      />
      <span className="truncate">
        {name}
        {current && summary?.upstream && (summary.ahead > 0 || summary.behind > 0) && (
          <span className="tnum ml-1 text-[0.625rem]">
            {summary.ahead > 0 && <span className="text-ok">↑{summary.ahead}</span>}
            {summary.behind > 0 && <span className="text-warn">↓{summary.behind}</span>}
          </span>
        )}
      </span>
    </button>
  );
}

/** 路径的末段（目录名）；尾部斜杠先去掉再取 */
function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i === -1 ? trimmed : trimmed.slice(i + 1);
}

/** 工作树行：目录名 + 分支徽章 + 锁定/失效标记（ui-spec §4「侧栏工作树分区」） */
function WorktreeRow({
  entry,
  onSelect,
  onContextMenu,
}: {
  entry: WorktreeEntry;
  onSelect: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const name = baseName(entry.path) || entry.path;
  const stale = entry.prunable !== null;
  return (
    <button
      onClick={onSelect}
      onContextMenu={onContextMenu}
      title={
        entry.path +
        (entry.branch ? ` → ${entry.branch}` : entry.detached ? " → HEAD（分离）" : "") +
        (entry.locked !== null ? `\n锁定：${entry.locked || "（无原因）"}` : "") +
        (stale ? `\n失效：${entry.prunable}` : "")
      }
      className={
        "flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors " +
        (entry.current
          ? " bg-accent-soft font-medium text-ink"
          : " text-dim hover:bg-hover hover:text-ink") +
        (stale ? " opacity-60" : "")
      }
    >
      <Folder
        size={11}
        aria-hidden
        className={"shrink-0 " + (entry.current ? "text-accent-ink" : "text-faint")}
      />
      <span className="min-w-0 truncate">{name}</span>
      {entry.branch && (
        <span className="ml-auto max-w-[45%] shrink-0 truncate font-mono text-[0.625rem] text-faint">
          {entry.branch}
        </span>
      )}
      {entry.locked !== null && (
        <span
          title={entry.locked ? `锁定：${entry.locked}` : "已锁定"}
          className="shrink-0 rounded-[3px] bg-warn-soft px-1 text-[0.5625rem] leading-4 text-warn"
        >
          锁定
        </span>
      )}
      {stale && (
        <span
          title={entry.prunable ?? "目录已不存在"}
          className="shrink-0 rounded-[3px] bg-bad-soft px-1 text-[0.5625rem] leading-4 text-bad"
        >
          失效
        </span>
      )}
    </button>
  );
}

