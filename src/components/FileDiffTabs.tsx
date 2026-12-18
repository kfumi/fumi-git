// 右下（历史 tab）：提交详情文件 diff —— 点击右上文件列表打开/切换，多 tab 可关闭
// 右栏（改动 tab）：工作区单文件 diff 面板，选中工作区文件时才出现
import { useState } from "react";
import { X, FileDiff } from "lucide-react";
import { useRepo } from "../stores/repo";
import { DiffView, DetailDiff } from "./DiffView";
import { BinaryDiffView, isBinaryPatch } from "./BinaryDiffView";
import { ContextMenu, type MenuItem } from "./ContextMenu";

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

export function FileDiffTabs() {
  const detail = useRepo((s) => s.detail);
  const loading = useRepo((s) => s.detailLoading);
  const openFiles = useRepo((s) => s.openFiles);
  const active = useRepo((s) => s.detailFile);
  const openDetailFile = useRepo((s) => s.openDetailFile);
  const closeDetailFile = useRepo((s) => s.closeDetailFile);
  const copyText = useRepo((s) => s.copyText);
  const revealFile = useRepo((s) => s.revealFile);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);

  // 父层只在 openFiles 非空时挂载本组件；detail 缺失（理论不可达）时安静退场
  if (!detail) return null;

  const tabMenuItems = (path: string): MenuItem[] => {
    const others = openFiles.filter((p) => p !== path);
    const stat = detail.files.find((f) => f.path === path);
    return [
      { label: "复制文件路径", onSelect: () => void copyText(path, "文件路径") },
      {
        label: "在资源管理器中定位",
        disabled: stat?.status === "D",
        onSelect: () => void revealFile(path),
      },
      { kind: "separator" },
      { label: "关闭标签页", onSelect: () => closeDetailFile(path) },
      {
        label: "关闭其他标签页",
        disabled: others.length === 0,
        onSelect: () => {
          for (const p of others) closeDetailFile(p);
        },
      },
      {
        label: "关闭全部标签页",
        onSelect: () => {
          for (const p of [...openFiles]) closeDetailFile(p);
        },
      },
    ];
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-brd-soft bg-panel pl-2.5 pr-9">
        {openFiles.map((path) => (
          <div
            key={path}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeDetailFile(path);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setTabMenu({ x: e.clientX, y: e.clientY, path });
            }}
            className={
              "flex h-7 shrink-0 items-center rounded-md pl-2.5 pr-1 text-[0.6875rem] transition-colors " +
              (path === active
                ? "bg-panel2 font-medium text-ink shadow-[inset_0_0_0_1px_var(--border)]"
                : "text-faint hover:bg-hover hover:text-dim")
            }
          >
            <button
              onClick={() => openDetailFile(path)}
              className="max-w-[150px] truncate font-mono"
              title={path}
            >
              {baseName(path)}
            </button>
            <button
              onClick={() => closeDetailFile(path)}
              className="ml-0.5 rounded p-0.5 transition-colors hover:bg-hover hover:text-ink"
              aria-label={`关闭 ${path}`}
              title="关闭"
            >
              <X size={10} aria-hidden />
            </button>
          </div>
        ))}
      </div>
      {tabMenu && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          items={tabMenuItems(tabMenu.path)}
          onClose={() => setTabMenu(null)}
        />
      )}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {loading ? (
          <p className="text-xs text-faint">加载 diff…</p>
        ) : active && detail.files.some((f) => f.path === active) ? (
          <DetailDiff detail={detail} selectedFile={active} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-faint">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2">
              <FileDiff size={19} strokeWidth={1.5} aria-hidden />
            </span>
            <span className="text-xs">点击上方文件查看 diff</span>
          </div>
        )}
      </div>
    </div>
  );
}

// 改动 tab 下右栏整体：选中工作区文件时的单文件 diff（父层保证 workFile 非空）
export function WorkDiffView() {
  const workFile = useRepo((s) => s.workFile);
  const workStaged = useRepo((s) => s.workStaged);
  const workDiff = useRepo((s) => s.workDiff);
  const loading = useRepo((s) => s.workDiffLoading);
  if (!workFile) return null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-brd-soft bg-panel py-0 pl-3 pr-9">
        <span
          className={
            "rounded-[4px] px-1.5 py-0.5 font-mono text-[0.5625rem] font-medium tracking-wide " +
            (workStaged ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn")
          }
        >
          {workStaged ? "已暂存" : "未暂存"}
        </span>
        <span className="truncate font-mono text-[0.6875rem]" title={workFile}>
          {workFile}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {loading ? (
          <p className="text-xs text-faint">加载 diff…</p>
        ) : workDiff && !isBinaryPatch(workDiff) ? (
          <DiffView
            patch={workDiff}
            filePath={workFile}
            partialMode={workStaged ? "staged" : "unstaged"}
          />
        ) : (
          <BinaryDiffView mode="worktree" staged={workStaged} path={workFile} />
        )}
      </div>
    </div>
  );
}

// stash 条目只读 diff（侧栏 stash 区点条目时整体替换右栏内容）
export function StashDiffView() {
  const stashView = useRepo((s) => s.stashView);
  const stashes = useRepo((s) => s.stashes);
  if (!stashView) return null;
  const entry = stashes.find((s) => s.index === stashView.index);

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-brd-soft bg-panel py-0 pl-3 pr-9">
        <span className="rounded-[4px] bg-accent-soft px-1.5 py-0.5 font-mono text-[0.5625rem] font-medium tracking-wide text-accent-ink">
          stash@{`{${stashView.index}}`}
        </span>
        <span className="truncate text-[0.6875rem] text-dim" title={entry?.message}>
          {entry?.message ?? "加载中…"}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {stashView.loading ? (
          <p className="text-xs text-faint">加载 diff…</p>
        ) : stashView.patch ? (
          <DiffView patch={stashView.patch} showIgnoreWhitespace={false} />
        ) : (
          <p className="text-xs text-faint">无文本变更（可能是二进制文件）</p>
        )}
      </div>
    </div>
  );
}
