// 右上：提交详情（元信息 + 文件列表，点击文件 → 右下 diff tab）
// 中栏「改动」tab：工作区（暂存/提交）
import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Folder,
  FolderOpen,
  FolderTree,
  GitCommitHorizontal,
  List,
  LoaderCircle,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useRepo, OPERATION_LABEL } from "../stores/repo";
import { aiErrorText, aiReady, useAi } from "../stores/ai";
import { useAppearance } from "../appearance";
import { ipc } from "../lib/ipc";
import { absTime, avatarColor } from "../lib/format";
import {
  buildFileTree,
  filterFileItems,
  flattenVisibleTree,
} from "../lib/fileTree";
import { bindRepoMenuActions, fileExternalMenu } from "../lib/menus";
import type { CommitSignature, FileEntry, FileStat } from "../lib/types";
import { RefChips } from "./RefChips";
import { ContextMenu, type MenuItem } from "./ContextMenu";

const ST_CLASS: Record<string, string> = {
  M: "bg-warn-soft text-warn",
  A: "bg-ok-soft text-ok",
  D: "bg-bad-soft text-bad",
  R: "bg-accent-soft text-accent-ink",
  U: "bg-bad-soft text-bad ring-1 ring-inset ring-bad/30",
};

/** 已暂存/未暂存整块折叠的持久化键（折叠的组名集合） */
const COLLAPSED_GROUPS_KEY = "fumigit.collapsed-work-groups";
/** 文件变更视图模式持久化键：flat | tree */
const FILE_VIEW_MODE_KEY = "fumigit.file-view-mode";

function loadFileViewMode(): "flat" | "tree" {
  try {
    return localStorage.getItem(FILE_VIEW_MODE_KEY) === "tree" ? "tree" : "flat";
  } catch {
    return "flat";
  }
}

function saveFileViewMode(mode: "flat" | "tree") {
  try {
    localStorage.setItem(FILE_VIEW_MODE_KEY, mode);
  } catch {
    // 持久化失败只影响下次启动的视图模式
  }
}

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) ?? "[]");
    return Array.isArray(raw) ? new Set(raw.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function StatusBadge({ s }: { s: string }) {
  return (
    <span
      className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[4px] font-mono text-[0.59375rem] font-semibold leading-none ${ST_CLASS[s] ?? ""}`}
      title={{ M: "修改", A: "新增", D: "删除", R: "重命名", U: "冲突" }[s]}
      aria-label={`状态 ${s}`}
    >
      {s}
    </span>
  );
}

/** 提取文件扩展名（不含点）；无扩展名或以点开头的隐藏文件返回 null */
function fileExtension(path: string): string | null {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1);
}

export function CommitDetailPanel() {
  const detail = useRepo((s) => s.detail);
  const detailLoading = useRepo((s) => s.detailLoading);
  const detailFile = useRepo((s) => s.detailFile);
  const openDetailFile = useRepo((s) => s.openDetailFile);
  const fileActions = bindRepoMenuActions(useRepo.getState).file;
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; file: FileStat } | null>(null);
  const [viewMode, setViewMode] = useState<"flat" | "tree">(loadFileViewMode);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const toggleViewMode = () => {
    const next = viewMode === "flat" ? "tree" : "flat";
    setViewMode(next);
    saveFileViewMode(next);
  };
  const toggleDir = (key: string) =>
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const detailTreeRows = useMemo(() => {
    if (!detail || viewMode !== "tree") return [];
    return flattenVisibleTree(buildFileTree(detail.files), collapsedDirs);
  }, [detail, viewMode, collapsedDirs]);
  if (!detail)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-panel text-faint">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2">
          {detailLoading ? (
            <LoaderCircle size={19} className="animate-spin" strokeWidth={1.5} aria-hidden />
          ) : (
            <GitCommitHorizontal size={19} strokeWidth={1.5} aria-hidden />
          )}
        </span>
        <span className="text-xs">{detailLoading ? "加载详情…" : "选择一个提交查看详情"}</span>
      </div>
    );
  const meta = detail.meta;
  const tint = avatarColor(meta.author_name);
  const totalAdd = detail.files.reduce((n, f) => n + (f.binary ? 0 : f.add), 0);
  const totalDel = detail.files.reduce((n, f) => n + (f.binary ? 0 : f.del), 0);
  return (
    <div
      id="detail-panel"
      tabIndex={-1}
      className="select-text h-full min-h-0 overflow-y-auto bg-panel p-4 pt-5 outline-none"
    >
      <h3 className="mb-2 pr-9 text-[0.875rem] font-semibold leading-snug tracking-[-0.01em]">
        {meta.subject}
      </h3>
      {detail.body && (
        <p className="mb-3 whitespace-pre-wrap border-l-2 border-brd pl-2.5 text-xs leading-relaxed text-dim">
          {detail.body}
        </p>
      )}
      {/* 作者 / 时间 / 提交号 */}
      <div className="mb-3.5 flex items-center gap-2.5 rounded-lg bg-panel2/60 p-2.5">
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-mono text-[0.6875rem] font-medium"
          style={{
            background: tint + "22",
            color: tint,
          }}
          aria-hidden
        >
          {meta.author_name.slice(0, 1)}
        </span>
        <div className="min-w-0">
          <div className="truncate text-xs font-medium text-ink">{meta.author_name}</div>
          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[0.625rem] text-faint">
            <span className="tnum" title={absTime(meta.time)}>
              {absTime(meta.time)}
            </span>
            <span aria-hidden>·</span>
            <span className="tnum" title={meta.id}>
              {meta.short_id.slice(0, 7)}
            </span>
          </div>
        </div>
      </div>
      {meta.refs.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          <RefChips refs={meta.refs} />
        </div>
      )}
      {detail.signature && <SignatureBadge sig={detail.signature} />}
      {meta.parents.length > 1 && (
        <p className="tnum mb-3 font-mono text-[0.65625rem] text-faint">
          父提交：{meta.parents.map((p) => p.slice(0, 7)).join("、")}
        </p>
      )}

      <div className="mb-1.5 flex items-center justify-between gap-2 px-1 text-[0.6875rem] font-medium text-faint">
        <span>变更文件</span>
        <div className="flex items-center gap-2">
          <span className="tnum font-mono text-[0.625rem] font-normal">
            {detail.files.length} 个 · <span className="text-ok">+{totalAdd}</span>{" "}
            <span className="text-bad">−{totalDel}</span>
          </span>
          <button
            onClick={toggleViewMode}
            title={viewMode === "tree" ? "切换为平铺列表" : "切换为目录树视图"}
            aria-label={viewMode === "tree" ? "切换为平铺列表" : "切换为目录树视图"}
            className="flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink"
          >
            {viewMode === "tree" ? <List size={12} aria-hidden /> : <FolderTree size={12} aria-hidden />}
          </button>
        </div>
      </div>
      <div className="space-y-0.5">
        {viewMode === "tree"
          ? detailTreeRows.map((row) =>
              row.kind === "dir" ? (
                <button
                  key={"dir:" + row.node.key}
                  onClick={() => toggleDir(row.node.key)}
                  style={{ paddingLeft: 8 + row.depth * 14 }}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
                >
                  {collapsedDirs.has(row.node.key) ? (
                    <ChevronRight size={11} className="shrink-0 text-faint" aria-hidden />
                  ) : (
                    <ChevronDown size={11} className="shrink-0 text-faint" aria-hidden />
                  )}
                  {collapsedDirs.has(row.node.key) ? (
                    <Folder size={12} className="shrink-0 text-faint" aria-hidden />
                  ) : (
                    <FolderOpen size={12} className="shrink-0 text-faint" aria-hidden />
                  )}
                  <span className="min-w-0 truncate font-mono text-[0.6875rem]">{row.node.name}</span>
                  <span className="tnum shrink-0 font-mono text-[0.59375rem] text-faint">
                    {row.node.files.length}
                  </span>
                </button>
              ) : (
                <FileRow
                  key={row.node.file.path + (row.node.file.old_path ?? "")}
                  file={row.node.file}
                  displayName={row.node.name}
                  indentPx={8 + row.depth * 14}
                  active={row.node.file.path === detailFile}
                  onClick={() => openDetailFile(row.node.file.path)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setFileMenu({ x: e.clientX, y: e.clientY, file: row.node.file });
                  }}
                />
              ),
            )
          : detail.files.map((f) => (
              <FileRow
                key={f.path + (f.old_path ?? "")}
                file={f}
                active={f.path === detailFile}
                onClick={() => openDetailFile(f.path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setFileMenu({ x: e.clientX, y: e.clientY, file: f });
                }}
              />
            ))}
      </div>
      {fileMenu && (
        <ContextMenu
          x={fileMenu.x}
          y={fileMenu.y}
          items={fileExternalMenu(fileMenu.file.path, fileMenu.file.status !== "D", {
            ...fileActions,
            fileBlame:
              fileMenu.file.status === "D"
                ? undefined
                : (p) => useRepo.getState().openFileBlame(p, detail.meta.id),
          })}
          onClose={() => setFileMenu(null)}
        />
      )}
    </div>
  );
}

export function FileRow({
  file,
  active,
  displayName,
  indentPx,
  onClick,
  onContextMenu,
}: {
  file: FileStat;
  active: boolean;
  displayName?: string;
  indentPx?: number;
  onClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      onClick={onClick}
      onContextMenu={onContextMenu}
      style={indentPx !== undefined ? { paddingLeft: indentPx } : undefined}
      title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
      className={
        "flex h-8 items-center gap-2 rounded-md px-2 text-xs transition-colors " +
        (onClick ? "cursor-pointer " : "") +
        (active ? "bg-accent-soft text-ink" : "hover:bg-hover")
      }
    >
      <StatusBadge s={file.status} />
      {file.old_path && !displayName && (
        <span className="max-w-[30%] shrink-0 truncate font-mono text-[0.65625rem] text-faint line-through">
          {file.old_path}
        </span>
      )}
      <span className="truncate font-mono text-[0.6875rem]">{displayName ?? file.path}</span>
      <span className="tnum ml-auto shrink-0 font-mono text-[0.625rem]">
        {file.binary ? (
          <span className="text-faint">二进制</span>
        ) : (
          <>
            <span className="text-ok">+{file.add}</span> <span className="text-bad">−{file.del}</span>
          </>
        )}
      </span>
    </div>
  );
}

// 中栏「改动」tab：工作区文件分组 + 暂存/提交操作（原右下面板整体迁入）
// 点击文件行 → 右栏展示该文件的工作区 diff
export function ChangesPanel() {
  const status = useRepo((s) => s.status);
  const stage = useRepo((s) => s.stage);
  const unstage = useRepo((s) => s.unstage);
  const commit = useRepo((s) => s.commit);
  const selectWorkFile = useRepo((s) => s.selectWorkFile);
  const workFile = useRepo((s) => s.workFile);
  const workStaged = useRepo((s) => s.workStaged);
  const abortOperation = useRepo((s) => s.abortOperation);
  const continueOperationFlow = useRepo((s) => s.continueOperationFlow);
  const skipOperationFlow = useRepo((s) => s.skipOperationFlow);
  const discardWorktreeFlow = useRepo((s) => s.discardWorktreeFlow);
  const discardStagedFlow = useRepo((s) => s.discardStagedFlow);
  const discardAllFlow = useRepo((s) => s.discardAllFlow);
  const addToGitignore = useRepo((s) => s.addToGitignore);
  const stashFlow = useRepo((s) => s.stashFlow);
  const openConflict = useRepo((s) => s.openConflict);
  const resolveTakeFlow = useRepo((s) => s.resolveTakeFlow);
  const markResolvedFlow = useRepo((s) => s.markResolvedFlow);
  const conflictPath = useRepo((s) => s.conflictView?.path ?? null);
  const [conflictMenu, setConflictMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  // 提交草稿与 amend 存在 repo store 中：多仓库标签页切换时各自保留草稿
  const message = useRepo((s) => s.commitDraft);
  const setMessage = useRepo((s) => s.setCommitDraft);
  const amend = useRepo((s) => s.commitAmend);
  const setAmend = useRepo((s) => s.setCommitAmend);
  const [noVerify, setNoVerify] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // AI 生成：流式状态在 ai store，草稿快照留在组件里（它只对本次生成有意义）
  const aiConfig = useAi((s) => s.config);
  const aiStatus = useAi((s) => s.status);
  const aiGenerate = useAi((s) => s.generate);
  const aiCancel = useAi((s) => s.cancel);
  const aiTruncated = useAi((s) => s.truncated);
  const pushToast = useRepo((s) => s.pushToast);
  const openSettings = useAppearance((s) => s.openSettings);
  const generating = aiStatus === "streaming";
  const aiOn = aiReady(aiConfig);
  /** 生成前的草稿；null = 当前没有可撤销的生成 */
  const [draftBeforeAi, setDraftBeforeAi] = useState<string | null>(null);
  // 已暂存/未暂存整块折叠；冲突组不折叠（操作进行中的紧迫态）
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsedGroups);
  // 视图模式（平铺 / 目录树）与快速路径过滤
  const [viewMode, setViewMode] = useState<"flat" | "tree">(loadFileViewMode);
  const [fileFilter, setFileFilter] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const toggleViewMode = () => {
    const next = viewMode === "flat" ? "tree" : "flat";
    setViewMode(next);
    saveFileViewMode(next);
  };
  const toggleDir = (key: string) =>
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const toggleGroup = (g: "staged" | "unstaged") =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      try {
        localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...next]));
      } catch {
        // 持久化失败只影响下次启动的展开状态
      }
      return next;
    });
  // 多选（VS Code 源代码管理风格）：选择只在一个分组内；u:/s: 前缀区分同名文件
  const [selected, setSelected] = useState<{
    group: "staged" | "unstaged";
    paths: Set<string>;
  } | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  // 工作区文件行右键菜单：{ 位置, 文件, 所在分组 }
  const [rowMenu, setRowMenu] = useState<{
    x: number;
    y: number;
    file: FileEntry;
    group: "staged" | "unstaged";
  } | null>(null);

  const rowKey = (group: "staged" | "unstaged", path: string) =>
    (group === "staged" ? "s:" : "u:") + path;

  const handleRowClick = (
    e: React.MouseEvent,
    file: FileEntry,
    group: "staged" | "unstaged",
    list: FileEntry[],
  ) => {
    const key = rowKey(group, file.path);
    // Ctrl/Cmd：toggle 所选（不开 diff）
    if (e.ctrlKey || e.metaKey) {
      setSelected((prev) => {
        const base = prev && prev.group === group ? prev : { group, paths: new Set<string>() };
        const paths = new Set(base.paths);
        if (paths.has(key)) paths.delete(key);
        else paths.add(key);
        return paths.size ? { group, paths } : null;
      });
      setAnchor(key);
      return;
    }
    // Shift：组内范围选择（自上次锚点）
    if (e.shiftKey && anchor?.startsWith(group === "staged" ? "s:" : "u:")) {
      const idxA = list.findIndex((f) => rowKey(group, f.path) === anchor);
      const idxB = list.findIndex((f) => rowKey(group, f.path) === key);
      if (idxA >= 0 && idxB >= 0) {
        const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
        const paths = new Set(list.slice(lo, hi + 1).map((f) => rowKey(group, f.path)));
        setSelected({ group, paths });
        return;
      }
    }
    // 普通点击：清空选择，保留「点击查看 diff」行为
    setSelected(null);
    setAnchor(key);
    void selectWorkFile(file.path, group === "staged");
  };

  // 状态刷新后修剪选择：已不在对应列表的文件移出所选
  useEffect(() => {
    if (!selected) return;
    const list = selected.group === "staged" ? status?.staged : status?.unstaged;
    const alive = new Set((list ?? []).map((f) => rowKey(selected.group, f.path)));
    const next = new Set([...selected.paths].filter((p) => alive.has(p)));
    if (next.size === 0) setSelected(null);
    else if (next.size !== selected.paths.size) setSelected({ group: selected.group, paths: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const rowMenuItems = (file: FileEntry, group: "staged" | "unstaged"): MenuItem[] => {
    const key = rowKey(group, file.path);
    // 右键的行在多选里 → 批量菜单（VS Code 行为：未选中的行则单选它）
    const multi =
      selected && selected.group === group && selected.paths.has(key) && selected.paths.size > 1;
    if (multi && status) {
      const files = (group === "staged" ? status.staged : status.unstaged).filter((f) =>
        selected.paths.has(rowKey(group, f.path)),
      );
      const n = files.length;
      const items: MenuItem[] = [];
      if (group === "staged") {
        items.push({
          label: `取消暂存所选（${n}）`,
          onSelect: () => {
            void unstage(files.map((f) => f.path));
            setSelected(null);
          },
        });
        items.push({
          label: `贮藏所选（${n}）…`,
          hint: "stash",
          onSelect: () => {
            stashFlow(files.map((f) => f.path));
            setSelected(null);
          },
        });
        items.push({
          label: `丢弃所选（${n}）…`,
          danger: true,
          onSelect: () => {
            discardStagedFlow(files);
            setSelected(null);
          },
        });
      } else {
        items.push({
          label: `暂存所选（${n}）`,
          onSelect: () => {
            void stage(files.map((f) => f.path));
            setSelected(null);
          },
        });
        items.push({
          label: `贮藏所选（${n}）…`,
          hint: "stash",
          onSelect: () => {
            stashFlow(files.map((f) => f.path));
            setSelected(null);
          },
        });
        if (files.every((f) => f.status === "A")) {
          items.push({
            label: `添加到 .gitignore（${n}）`,
            onSelect: () => {
              void addToGitignore(files.map((f) => f.path));
              setSelected(null);
            },
          });
        }
        items.push({ kind: "separator" });
        items.push({
          label: `丢弃所选（${n}）…`,
          danger: true,
          onSelect: () => {
            discardWorktreeFlow(files);
            setSelected(null);
          },
        });
      }
      return items;
    }

    const baseFileActions = bindRepoMenuActions(useRepo.getState).file;
    const isUntracked = file.status === "A" && group === "unstaged";
    const external = fileExternalMenu(file.path, file.status !== "D", {
      ...baseFileActions,
      fileHistory: isUntracked ? undefined : baseFileActions.fileHistory,
      fileBlame: isUntracked || file.status === "D" ? undefined : baseFileActions.fileBlame,
    });

    if (group === "staged") {
      return [
        ...external,
        { kind: "separator" },
        { label: "贮藏此文件…", hint: "stash", onSelect: () => stashFlow([file.path]) },
        { kind: "separator" },
        file.status === "A"
          ? { label: "丢弃新增文件…", danger: true, onSelect: () => discardStagedFlow([file]) }
          : {
              label: "丢弃改动（含暂存状态）…",
              danger: true,
              onSelect: () => discardStagedFlow([file]),
            },
      ];
    }

    // 未暂存组：状态 'A' = 未跟踪文件（提供「添加到 .gitignore」）
    if (file.status === "A") {
      const ext = fileExtension(file.path);
      const ignoreItems: MenuItem[] = [
        {
          label: `忽略此文件`,
          hint: file.path.split(/[\\/]/).pop(),
          onSelect: () => void addToGitignore([file.path]),
        },
      ];
      if (ext) {
        ignoreItems.push({
          label: `忽略同扩展名`,
          hint: `*.${ext}`,
          onSelect: () => void addToGitignore([`*.${ext}`]),
        });
      }
      return [
        ...external,
        { kind: "separator" },
        { label: "贮藏此文件…", hint: "stash -u", onSelect: () => stashFlow([file.path]) },
        { label: "添加到 .gitignore", submenu: ignoreItems },
        { kind: "separator" },
        { label: "删除文件…", danger: true, onSelect: () => discardWorktreeFlow([file]) },
      ];
    }

    return [
      ...external,
      { kind: "separator" },
      { label: "贮藏此文件…", hint: "stash", onSelect: () => stashFlow([file.path]) },
      { kind: "separator" },
      { label: "丢弃改动…", danger: true, onSelect: () => discardWorktreeFlow([file]) },
    ];
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        e.key === "Enter" &&
        e.ctrlKey &&
        message.trim() &&
        !submitting &&
        !generating
      ) {
        void doCommit();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  // 勾选 amend：信息框为空时预填 HEAD 原信息（不覆盖已输入内容）；失败保持空白由用户自填
  const toggleAmend = async (on: boolean) => {
    setAmend(on);
    if (on && !message.trim()) {
      try {
        setMessage(await ipc.getLastCommitMessage());
      } catch {
        // 空仓库等取不到 HEAD 信息的情况，静默跳过
      }
    }
  };

  // AI 生成：生成前快照原草稿（成功后「撤销生成」用它恢复）
  const startGenerate = async () => {
    if (generating) return;
    // 连续生成时保留最早那份快照：用户没动过手，「撤销」就该回到他自己写的东西，
    // 而不是回到上一次 AI 的产出。用户一旦编辑，onChange 已把快照清掉，这里会重新取。
    const snapshot = draftBeforeAi ?? message;
    setDraftBeforeAi(snapshot);
    setMessage("");
    const outcome = await aiGenerate(amend, (text) => {
      // 流式文本直接追加到草稿（从 store 读取最新值避免闭包陈旧）
      setMessage(useRepo.getState().commitDraft + text);
    });
    // 用户主动停止：保留已生成的部分，撤销入口仍在（否则「停止」等于白等）
    if (outcome === "cancelled") return;
    if (outcome === "error") {
      // 失败：恢复原草稿，避免留下半截文本
      setMessage(snapshot);
      setDraftBeforeAi(null);
      const err = useAi.getState().error;
      pushToast("err", err ? aiErrorText(err) : "生成失败");
    }
  };

  const undoGenerate = () => {
    if (draftBeforeAi === null) return;
    setMessage(draftBeforeAi);
    setDraftBeforeAi(null);
  };

  const doCommit = async () => {
    setSubmitting(true);
    const ok = await commit(message, amend, noVerify);
    setSubmitting(false);
    if (ok) {
      setMessage("");
      setAmend(false);
      setNoVerify(false);
      setDraftBeforeAi(null);
    }
  };

  if (!status)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-panel text-faint">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2">
          <LoaderCircle size={19} className="animate-spin" strokeWidth={1.5} aria-hidden />
        </span>
        <span className="text-xs">加载工作区…</span>
      </div>
    );
  // amend 允许零暂存（纯信息修正）；普通提交必须有已暂存改动
  const canCommit = (amend || status.staged.length > 0) && message.trim().length > 0;
  // 生成需要素材：普通提交看暂存区；amend 在暂存区为空时以被修正的提交为素材
  const canGenerate = amend || status.staged.length > 0;
  const total = status.staged.length + status.unstaged.length + status.unmerged.length;
  const filteredUnmerged = filterFileItems(status.unmerged, fileFilter);
  const filteredStaged = filterFileItems(status.staged, fileFilter);
  const filteredUnstaged = filterFileItems(status.unstaged, fileFilter);
  const filteredTotal =
    filteredUnmerged.length + filteredStaged.length + filteredUnstaged.length;
  const stagedTreeRows =
    viewMode === "tree"
      ? flattenVisibleTree(buildFileTree(filteredStaged), collapsedDirs, 0, "staged:")
      : [];
  const unstagedTreeRows =
    viewMode === "tree"
      ? flattenVisibleTree(buildFileTree(filteredUnstaged), collapsedDirs, 0, "unstaged:")
      : [];

  const renderWorkGroupFiles = (
    group: "staged" | "unstaged",
    files: FileEntry[],
    treeRows: ReturnType<typeof flattenVisibleTree<FileEntry>>,
  ) => {
    const isStaged = group === "staged";
    const actionLabel = isStaged ? "取消暂存" : "暂存";
    const dirActionLabel = isStaged ? "取消暂存目录" : "暂存目录";
    const runSingle = (path: string) => (isStaged ? void unstage([path]) : void stage([path]));
    const runDir = (dirFiles: FileEntry[]) => {
      const paths = dirFiles.map((f) => f.path);
      if (isStaged) void unstage(paths);
      else void stage(paths);
    };
    const renderFile = (f: FileEntry, displayName?: string, indentPx?: number) => (
      <WorkRow
        key={(isStaged ? "s" : "u") + f.path}
        file={f}
        displayName={displayName}
        indentPx={indentPx}
        active={workFile === f.path && workStaged === isStaged}
        selected={
          !!selected && selected.group === group && selected.paths.has(rowKey(group, f.path))
        }
        onSelect={(e) => handleRowClick(e, f, group, files)}
        actionLabel={actionLabel}
        onAction={() => runSingle(f.path)}
        onContextMenu={(e) => {
          e.preventDefault();
          const key = rowKey(group, f.path);
          if (!selected || selected.group !== group || !selected.paths.has(key)) {
            setSelected({ group, paths: new Set([key]) });
          }
          setAnchor(key);
          setRowMenu({ x: e.clientX, y: e.clientY, file: f, group });
        }}
      />
    );

    if (viewMode !== "tree") {
      return files.map((f) => renderFile(f));
    }
    return treeRows.map((row) => {
      if (row.kind === "dir") {
        const dirKey = `${group}:${row.node.key}`;
        const collapsed = collapsedDirs.has(dirKey);
        return (
          <div
            key={"dir:" + dirKey}
            onClick={() => toggleDir(dirKey)}
            style={{ paddingLeft: 8 + row.depth * 14 }}
            className="group flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-xs text-dim transition-colors hover:bg-hover hover:text-ink"
          >
            {collapsed ? (
              <ChevronRight size={11} className="shrink-0 text-faint" aria-hidden />
            ) : (
              <ChevronDown size={11} className="shrink-0 text-faint" aria-hidden />
            )}
            {collapsed ? (
              <Folder size={12} className="shrink-0 text-faint" aria-hidden />
            ) : (
              <FolderOpen size={12} className="shrink-0 text-faint" aria-hidden />
            )}
            <span className="min-w-0 truncate font-mono text-[0.6875rem]" title={row.node.key}>
              {row.node.name}
            </span>
            <span className="tnum shrink-0 font-mono text-[0.59375rem] text-faint">
              {row.node.files.length}
            </span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                runDir(row.node.files);
              }}
              className="invisible shrink-0 rounded px-1 py-0.5 text-[0.625rem] text-faint transition-colors group-hover:visible hover:text-accent-ink"
            >
              {dirActionLabel}
            </button>
          </div>
        );
      }
      return renderFile(row.node.file, row.node.name, 8 + row.depth * 14);
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      {status.operation && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warn/20 bg-warn-soft px-4 py-2 text-xs">
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-warn" aria-hidden />
          <span className="font-medium text-warn">{OPERATION_LABEL[status.operation].progress}</span>
          {status.unmerged.length > 0 ? (
            <span className="text-dim">
              {status.unmerged.length} 个冲突文件，点开处理后暂存提交；或中止操作
            </span>
          ) : (
            <span className="text-dim">冲突已全部标记解决</span>
          )}
          {status.unmerged.length === 0 && (
            <button
              onClick={() => void continueOperationFlow()}
              className="shrink-0 rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-accent-ink transition-colors hover:bg-hover"
            >
              {OPERATION_LABEL[status.operation].cont}
            </button>
          )}
          {status.operation === "rebase" && (
            <button
              onClick={() => void skipOperationFlow()}
              title="丢弃这一步的改动，继续变基后面的提交"
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-warn transition-colors hover:bg-hover"
            >
              跳过本次提交
            </button>
          )}
          <button
            onClick={() => void abortOperation()}
            className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[0.6875rem] text-bad transition-colors hover:bg-bad-soft"
          >
            中止
          </button>
        </div>
      )}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-brd-soft px-4 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <h4 className="shrink-0 text-[0.75rem] font-semibold text-ink">工作区</h4>
          <span className="truncate font-mono text-[0.625rem] text-faint">{status.branch}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {total > 0 && (
            <button
              onClick={toggleViewMode}
              title={viewMode === "tree" ? "切换为平铺列表" : "切换为目录树视图"}
              aria-label={viewMode === "tree" ? "切换为平铺列表" : "切换为目录树视图"}
              className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
            >
              {viewMode === "tree" ? (
                <List size={13} aria-hidden />
              ) : (
                <FolderTree size={13} aria-hidden />
              )}
            </button>
          )}
          {total > 0 && (
            <span className="tnum shrink-0 rounded-[4px] border border-brd bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-dim">
              {fileFilter.trim() ? `${filteredTotal}/${total}` : total}
            </span>
          )}
        </div>
      </div>
      {total > 0 && (
        <div className="shrink-0 border-b border-brd-soft px-3 py-1.5">
          <div className="flex h-7 items-center gap-1.5 rounded-md border border-brd bg-panel2/60 px-2 focus-within:border-accent/60">
            <Search size={11} className="shrink-0 text-faint" aria-hidden />
            <input
              type="text"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder="过滤改动文件路径…"
              aria-label="过滤改动文件路径"
              className="min-w-0 flex-1 bg-transparent text-[0.6875rem] text-ink outline-none placeholder:text-faint"
            />
            {fileFilter && (
              <button
                onClick={() => setFileFilter("")}
                title="清空过滤"
                aria-label="清空过滤"
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-faint hover:bg-hover hover:text-ink"
              >
                <X size={10} aria-hidden />
              </button>
            )}
          </div>
        </div>
      )}
      {total === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 pb-16 text-faint">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-ok/25 bg-ok-soft">
            <CircleCheck size={19} className="text-ok" aria-hidden />
          </span>
          <p className="text-xs">工作区是干净的</p>
        </div>
      ) : filteredTotal === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 pb-16 text-xs text-faint">
          <span>没有匹配「{fileFilter.trim()}」的改动文件</span>
          <button
            onClick={() => setFileFilter("")}
            className="text-[0.6875rem] text-accent-ink hover:underline"
          >
            清空过滤
          </button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {filteredUnmerged.length > 0 && (
            <>
              <GroupLabel color="bg-bad" label="冲突" count={filteredUnmerged.length} />
              {status.unmerged.length > 1 && <ConflictAiBatchStrip />}
              {filteredUnmerged.map((f) => (
                <WorkRow
                  key={"c" + f.path}
                  file={f}
                  active={conflictPath === f.path}
                  onSelect={() => void openConflict(f.path)}
                  actionLabel="标记已解决"
                  onAction={() => void markResolvedFlow(f.path)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setConflictMenu({ x: e.clientX, y: e.clientY, path: f.path });
                  }}
                />
              ))}
            </>
          )}
          {filteredStaged.length > 0 && (
            <>
              <GroupLabel
                color="bg-ok"
                label="已暂存"
                count={filteredStaged.length}
                actionLabel="全部取消暂存"
                onAction={() => void unstage(filteredStaged.map((f) => f.path))}
                collapsed={collapsedGroups.has("staged")}
                onToggle={() => toggleGroup("staged")}
              />
              {!collapsedGroups.has("staged") &&
                renderWorkGroupFiles("staged", filteredStaged, stagedTreeRows)}
            </>
          )}
          {filteredUnstaged.length > 0 && (
            <>
              <GroupLabel
                color="bg-warn"
                label="未暂存"
                count={filteredUnstaged.length}
                actionLabel="全部暂存"
                onAction={() => void stage(filteredUnstaged.map((f) => f.path))}
                collapsed={collapsedGroups.has("unstaged")}
                onToggle={() => toggleGroup("unstaged")}
              />
              {!collapsedGroups.has("unstaged") &&
                renderWorkGroupFiles("unstaged", filteredUnstaged, unstagedTreeRows)}
            </>
          )}
        </div>
      )}
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          items={rowMenuItems(rowMenu.file, rowMenu.group)}
          onClose={() => setRowMenu(null)}
        />
      )}
      {conflictMenu && (
        <ContextMenu
          x={conflictMenu.x}
          y={conflictMenu.y}
          items={[
            { label: "打开三方冲突解决视图", onSelect: () => void openConflict(conflictMenu.path) },
            { kind: "separator" },
            {
              label: "整文件采用我方（Ours）",
              onSelect: () => void resolveTakeFlow(conflictMenu.path, true),
            },
            {
              label: "整文件采用对方（Theirs）",
              onSelect: () => void resolveTakeFlow(conflictMenu.path, false),
            },
            {
              label: "标记为已解决",
              hint: "git add",
              onSelect: () => void markResolvedFlow(conflictMenu.path),
            },
            { kind: "separator" },
            ...fileExternalMenu(
              conflictMenu.path,
              true,
              bindRepoMenuActions(useRepo.getState).file,
            ),
          ]}
          onClose={() => setConflictMenu(null)}
        />
      )}
      <div className="shrink-0 border-t border-brd-soft bg-panel px-3 pb-3 pt-2.5">
        {/* 提交卡片：极简聚焦输入框 */}
        <div className="overflow-hidden rounded-xl border border-brd bg-bg/70 transition-all focus-within:border-accent/60 focus-within:bg-bg focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
          <div className="flex items-center justify-between gap-2 border-b border-brd-soft px-3 py-1.5 text-[0.65625rem] text-faint">
            <span className="shrink-0 font-medium">{amend ? "修正提交信息" : "提交信息"}</span>
            <div className="flex min-w-0 items-center gap-2">
              {draftBeforeAi !== null && !generating && (
                <button
                  onClick={undoGenerate}
                  title="恢复到生成前的草稿"
                  className="shrink-0 rounded px-1 py-0.5 text-[0.59375rem] tracking-normal text-accent-ink transition-colors hover:bg-hover"
                >
                  撤销生成
                </button>
              )}
              {aiTruncated && !generating && (
                <span
                  className="shrink-0 text-[0.59375rem] tracking-normal text-warn"
                  title="改动过多，只把前面若干个文件发给了模型"
                >
                  已截断
                </span>
              )}
              <button
                onClick={() => {
                  if (generating) void aiCancel();
                  else if (!aiOn) openSettings();
                  else void startGenerate();
                }}
                // 未配置时**不**禁用：点击直接打开设置，这是唯一的发现入口
                disabled={!generating && aiOn && !canGenerate}
                title={
                  generating
                    ? "停止生成"
                    : !aiConfig
                      ? "AI 提交信息生成未配置，点击打开设置"
                      : !aiConfig.enabled
                        ? "AI 提交信息生成未启用，点击打开设置"
                        : !aiConfig.has_key
                          ? "未配置 API 密钥，点击打开设置"
                          : !canGenerate
                            ? "先暂存要提交的文件"
                            : "根据已暂存改动生成提交信息"
                }
                className="btn-ghost !h-6 shrink-0 !px-2 text-[0.59375rem] tracking-normal"
              >
                {generating ? (
                  <>
                    <Square size={10} aria-hidden />
                    停止
                  </>
                ) : (
                  <>
                    <Sparkles size={11} aria-hidden />
                    生成
                  </>
                )}
              </button>
              <span className="shrink-0 font-mono tracking-normal">{status.branch}</span>
            </div>
          </div>
          <textarea
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              // 用户一旦自己改，就不再是「AI 的产出」，撤销入口随之消失
              if (draftBeforeAi !== null) setDraftBeforeAi(null);
            }}
            readOnly={generating}
            rows={3}
            placeholder={generating ? "正在生成…" : "描述这次改动…"}
            className={
              "w-full resize-none bg-transparent px-3 py-2 text-xs leading-relaxed text-ink outline-none placeholder:text-faint" +
              (generating ? " cursor-default text-dim" : "")
            }
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <label
            className={
              "flex cursor-pointer items-center gap-1.5 text-[0.625rem] transition-colors " +
              (amend ? "text-accent-ink" : "text-faint hover:text-dim")
            }
          >
            <input
              type="checkbox"
              checked={amend}
              onChange={(e) => void toggleAmend(e.target.checked)}
              className="accent-accent"
            />
            修正上一次提交
          </label>
          <label
            title="跳过 pre-commit 与 commit-msg 钩子校验（git commit --no-verify）"
            className={
              "flex cursor-pointer items-center gap-1.5 text-[0.625rem] transition-colors " +
              (noVerify ? "text-warn" : "text-faint hover:text-dim")
            }
          >
            <input
              type="checkbox"
              checked={noVerify}
              onChange={(e) => setNoVerify(e.target.checked)}
              className="accent-accent"
            />
            跳过校验（--no-verify）
          </label>
          {amend && (
            <span className="truncate text-[0.59375rem] text-faint">已推送的提交修正后需强推</span>
          )}
        </div>
        <div className="mt-2 flex items-center gap-2">
          <button
            disabled={!canCommit || submitting || generating}
            onClick={() => void doCommit()}
            className="btn-primary h-8 shrink-0 px-3"
          >
            <span className="flex items-center gap-1.5">
              {submitting ? (
                <LoaderCircle size={12} className="animate-spin" aria-hidden />
              ) : (
                <Check size={13} aria-hidden />
              )}
              {amend ? "修正上次提交" : `提交到 ${status.branch}`}
            </span>
            <span className="flex items-center gap-0.5 font-mono text-[0.5625rem] font-normal opacity-65">
              Ctrl
              <span className="rounded-[3px] border border-current/25 bg-current/10 px-1">↵</span>
            </span>
          </button>
          <span className="tnum ml-auto shrink-0 font-mono text-[0.59375rem] text-faint">
            已暂存 {status.staged.length}
          </span>
          {total > 0 && !status.operation && (
            <button
              onClick={() => discardAllFlow()}
              title="丢弃全部工作区改动（不可恢复）"
              className="shrink-0 text-[0.625rem] text-bad transition-colors hover:opacity-75"
            >
              全部丢弃
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function WorkRow({
  file,
  active,
  selected,
  displayName,
  indentPx,
  onSelect,
  actionLabel,
  onAction,
  onContextMenu,
}: {
  file: FileEntry;
  active: boolean;
  /** 多选选中（bg-sel）；与 active（diff 查看中）可同时成立 */
  selected?: boolean;
  displayName?: string;
  indentPx?: number;
  onSelect: (e: React.MouseEvent) => void;
  actionLabel: string;
  onAction: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      onClick={onSelect}
      onContextMenu={onContextMenu}
      style={indentPx !== undefined ? { paddingLeft: indentPx } : undefined}
      className={
        "group flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-xs transition-colors " +
        (selected || active ? "bg-accent-soft text-ink" : "hover:bg-hover")
      }
    >
      <StatusBadge s={file.status} />
      <span
        className="min-w-0 truncate font-mono text-[0.6875rem] text-dim"
        title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
      >
        {displayName ?? file.path}
      </span>
      {/* 悬停出现但始终占位（invisible→visible），避免出现/消失挤压路径文本造成行跳动；
          紧跟文件名而非推到行尾——中栏很宽时行尾按钮与文件归属难以对上 */}
      <button
        onClick={(e) => {
          e.stopPropagation();
          onAction();
        }}
        className="invisible shrink-0 rounded px-1 py-0.5 text-[0.65625rem] text-faint transition-colors group-hover:visible hover:text-accent-ink"
      >
        {actionLabel}
      </button>
    </div>
  );
}

/**
 * 冲突组的「AI 处理全部」条：只在有多个冲突文件时出现。
 *
 * 与单文件入口共用同一套机制（生成 → 内存建议 → 审阅 → 应用），区别只在
 * 它是**串行逐文件**跑、单文件失败隔离。不提供「一键全部应用 + 标记已解决」：
 * 那等于让模型静默改写多个文件，违背「危险动作必须显式确认」的既有原则。
 */
function ConflictAiBatchStrip() {
  const ai = useRepo((s) => s.conflictAi);
  const suggestAll = useRepo((s) => s.suggestAllConflictsAi);
  const cancel = useRepo((s) => s.cancelConflictAi);
  const suggestions = useRepo((s) => s.conflictSuggestions);
  const aiConfig = useAi((s) => s.config);
  const openSettings = useAppearance((s) => s.openSettings);
  const ready = aiReady(aiConfig);
  const count = Object.keys(suggestions).length;

  return (
    <div className="mx-2 mb-1 flex items-center gap-2 rounded-lg border border-brd-soft bg-panel2/50 px-2 py-1.5 text-[0.625rem]">
      <Sparkles size={10} aria-hidden className="shrink-0 text-accent-ink" />
      {ai.loading ? (
        <span className="min-w-0 flex-1 truncate text-faint">
          {ai.batch
            ? `正在处理 ${Math.min(ai.batch.done + 1, ai.batch.total)}/${ai.batch.total}`
            : "正在生成…"}
          {ai.path ? ` · ${ai.path}` : ""}
        </span>
      ) : ai.failures.length > 0 ? (
        <span
          className="min-w-0 flex-1 truncate text-bad"
          title={ai.failures.map((f) => `${f.path}：${f.message}`).join("\n")}
        >
          {ai.failures.length} 个文件失败
        </span>
      ) : count > 0 ? (
        <span className="min-w-0 flex-1 truncate text-faint">
          {count} 个文件已有建议，逐个打开核对后应用
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate text-faint">
          为全部冲突文件生成取舍建议（逐个处理，失败不影响其它文件）
        </span>
      )}
      {ai.loading ? (
        <button
          className="btn-ghost !h-5 shrink-0 !px-1.5 text-[0.59375rem]"
          onClick={() => void cancel()}
        >
          <Square size={9} aria-hidden />
          停止
        </button>
      ) : (
        <button
          className="btn-ghost !h-5 shrink-0 !px-1.5 text-[0.59375rem]"
          title={ready ? "为全部冲突文件生成建议" : "AI 未配置，点击打开设置"}
          onClick={() => {
            if (!ready) openSettings();
            else void suggestAll();
          }}
        >
          <Sparkles size={10} aria-hidden />
          全部生成
        </button>
      )}
    </div>
  );
}

function GroupLabel({
  color,
  label,
  count,
  actionLabel,
  onAction,
  collapsed,
  onToggle,
}: {
  color: string;
  label: string;
  count: number;
  /** 批量动作（悬停组头出现）：全部暂存 / 全部取消暂存 */
  actionLabel?: string;
  onAction?: () => void;
  /** 整块折叠（已暂存/未暂存）；不传 onToggle = 永远展开（冲突组） */
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  const labelArea = (
    <>
      {onToggle ? (
        collapsed ? (
          <ChevronRight size={11} aria-hidden className="shrink-0 text-faint" />
        ) : (
          <ChevronDown size={11} aria-hidden className="shrink-0 text-faint" />
        )
      ) : (
        // 不可折叠的组（冲突）用隐身 chevron 占位，色点左缘对齐
        <ChevronRight size={11} aria-hidden className="invisible shrink-0" />
      )}
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${color}`} aria-hidden />
      <span>{label}</span>
      <span className="tnum font-mono text-[0.59375rem] font-normal tracking-normal text-faint">
        {count}
      </span>
    </>
  );
  return (
    <div className="group sticky top-0 z-10 flex items-center gap-1.5 border-b border-brd-soft bg-panel/95 px-2 py-1.5 text-[0.625rem] font-semibold tracking-[0.08em] text-dim backdrop-blur-sm">
      {onToggle ? (
        <button
          onClick={onToggle}
          aria-expanded={!collapsed}
          className="flex min-w-0 items-center gap-1.5 text-left transition-colors hover:text-ink"
        >
          {labelArea}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{labelArea}</span>
      )}
      {/* 批量动作紧跟分组名/计数，不再被 flex-1 推到组头行尾 */}
      {actionLabel && onAction && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onAction();
          }}
          title={actionLabel}
          className="invisible shrink-0 rounded px-1 py-0.5 text-[0.59375rem] font-normal tracking-normal text-faint transition-colors group-hover:visible hover:text-accent-ink"
        >
          {actionLabel}
        </button>
      )}
      <span className="flex-1" aria-hidden />
    </div>
  );
}

const SIG_META: Record<
  string,
  { label: string; tone: "ok" | "warn" | "bad" }
> = {
  G: { label: "已验证签名", tone: "ok" },
  U: { label: "签名有效（未验证信任）", tone: "warn" },
  X: { label: "签名已过期", tone: "warn" },
  Y: { label: "签名密钥已过期", tone: "warn" },
  E: { label: "无法验证签名（缺少公钥）", tone: "warn" },
  B: { label: "签名无效", tone: "bad" },
  R: { label: "签名密钥已吊销", tone: "bad" },
};

function SignatureBadge({ sig }: { sig: CommitSignature }) {
  const info = SIG_META[sig.status] ?? { label: `签名状态 ${sig.status}`, tone: "warn" as const };
  const toneClass =
    info.tone === "ok"
      ? "border-ok/25 bg-ok-soft text-ok"
      : info.tone === "bad"
        ? "border-bad/25 bg-bad-soft text-bad"
        : "border-warn/25 bg-warn-soft text-warn";
  const Icon = info.tone === "ok" ? ShieldCheck : info.tone === "bad" ? ShieldX : ShieldAlert;
  const tipParts = [info.label];
  if (sig.signer) tipParts.push(`签名者：${sig.signer}`);
  if (sig.key) tipParts.push(`密钥：${sig.key}`);
  return (
    <div
      title={tipParts.join("\n")}
      className={`mb-3 inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-[0.65625rem] ${toneClass}`}
    >
      <Icon size={12} className="shrink-0" aria-hidden />
      <span className="shrink-0 font-medium">{info.label}</span>
      {sig.signer && (
        <span className="truncate font-mono text-[0.625rem] opacity-80">{sig.signer}</span>
      )}
      {sig.key && (
        <span className="tnum shrink-0 font-mono text-[0.59375rem] opacity-70">
          {sig.key.slice(-8)}
        </span>
      )}
    </div>
  );
}
