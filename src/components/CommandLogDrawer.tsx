// 底部可折叠「Git 命令日志」抽屉：只读展示每次 spawn 的真实 git 命令、耗时、退出码与 stderr
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Search,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useCommandLog } from "../stores/commandLog";
import { useRepo } from "../stores/repo";
import type { GitCommandLogEntry } from "../lib/types";
import { ContextMenu } from "./ContextMenu";

function formatClock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function CommandLogDrawer() {
  const open = useCommandLog((s) => s.open);
  const height = useCommandLog((s) => s.height);
  const entries = useCommandLog((s) => s.entries);
  const onlyErrors = useCommandLog((s) => s.onlyErrors);
  const search = useCommandLog((s) => s.search);
  const setOpen = useCommandLog((s) => s.setOpen);
  const setHeight = useCommandLog((s) => s.setHeight);
  const setOnlyErrors = useCommandLog((s) => s.setOnlyErrors);
  const setSearch = useCommandLog((s) => s.setSearch);
  const clear = useCommandLog((s) => s.clear);
  const copyText = useRepo((s) => s.copyText);

  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [dragging, setDragging] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; entry: GitCommandLogEntry } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const errorCount = useMemo(
    () => entries.reduce((n, e) => n + (e.success ? 0 : 1), 0),
    [entries],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (onlyErrors && e.success) return false;
      if (!q) return true;
      return (
        e.command.toLowerCase().includes(q) ||
        e.stderr.toLowerCase().includes(q)
      );
    });
  }, [entries, onlyErrors, search]);

  // 新条目进来时自动滚到底部（若用户已停在底部附近）
  useEffect(() => {
    const el = listRef.current;
    if (!open || !el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, filtered.length]);

  // 打开抽屉瞬间滚到最新一条
  useEffect(() => {
    const el = listRef.current;
    if (open && el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open]);

  if (!open) return null;

  const onDragStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    setDragging(true);
    const onMove = (ev: MouseEvent) => {
      setHeight(startH + (startY - ev.clientY));
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const toggleExpand = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      style={{ height }}
      className="relative flex shrink-0 flex-col border-t border-brd bg-panel"
    >
      {/* 顶部拖拽手柄（8px 命中区 + 1px 视觉线） */}
      <div
        onMouseDown={onDragStart}
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整命令日志高度"
        className="group absolute -top-1 left-0 right-0 z-10 h-2 cursor-row-resize"
      >
        <div
          className={
            "mt-1 h-px w-full transition-colors " +
            (dragging ? "bg-accent" : "bg-transparent group-hover:bg-accent")
          }
        />
      </div>

      {/* 抽屉头部 */}
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-brd-soft bg-panel2/60 px-3">
        <Terminal size={12} className="shrink-0 text-accent-ink" aria-hidden />
        <span className="text-xs font-medium text-ink">Git 命令日志</span>
        <span className="tnum rounded-[4px] bg-panel3 px-1.5 py-0.5 font-mono text-[0.625rem] text-dim">
          {entries.length}
        </span>
        {errorCount > 0 && (
          <span className="tnum rounded-[4px] bg-bad-soft px-1.5 py-0.5 font-mono text-[0.625rem] text-bad">
            {errorCount} 失败
          </span>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setOnlyErrors(!onlyErrors)}
            className={
              "flex h-6 items-center rounded-md px-2 text-[0.65625rem] transition-colors " +
              (onlyErrors
                ? "bg-bad-soft font-medium text-bad"
                : "text-dim hover:bg-hover hover:text-ink")
            }
            title="只显示失败的 git 命令"
          >
            仅失败
          </button>

          <div className="flex h-6 w-44 items-center gap-1 rounded-md border border-brd-soft bg-bg/70 px-1.5 text-[0.6875rem] focus-within:border-accent/60">
            <Search size={11} className="shrink-0 text-faint" aria-hidden />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="过滤命令或错误…"
              aria-label="过滤 Git 命令日志"
              className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-faint"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="清空过滤"
                className="text-faint hover:text-ink"
              >
                <X size={10} aria-hidden />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void clear()}
            disabled={entries.length === 0}
            title="清空日志"
            aria-label="清空日志"
            className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            <Trash2 size={12} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            title="关闭命令日志（Ctrl+`）"
            aria-label="关闭命令日志"
            className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      </div>

      {/* 日志列表 */}
      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-y-auto bg-bg/50 font-mono text-[0.6875rem]"
      >
        {filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-faint">
            {entries.length === 0 ? "尚未记录到 git 命令" : "没有匹配的日志条目"}
          </div>
        ) : (
          <div className="divide-y divide-brd-soft/60">
            {filtered.map((entry) => (
              <LogRow
                key={entry.id}
                entry={entry}
                // 失败且有 stderr 时默认展开，除非用户手动收起；成功带 stderr 时默认折叠
                expanded={
                  entry.stderr.length > 0 &&
                  (entry.success ? expanded.has(entry.id) : !expanded.has(entry.id))
                }
                onToggle={() => toggleExpand(entry.id)}
                onCopy={() => void copyText(entry.command, "命令")}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRowMenu({ x: e.clientX, y: e.clientY, entry });
                }}
              />
            ))}
          </div>
        )}
      </div>
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          items={[
            { label: "复制命令", onSelect: () => void copyText(rowMenu.entry.command, "命令") },
            ...(rowMenu.entry.stderr
              ? [
                  {
                    label: "复制错误输出",
                    onSelect: () => void copyText(rowMenu.entry.stderr, "错误输出"),
                  },
                ]
              : []),
            { kind: "separator" },
            { label: "清空日志", danger: true, onSelect: () => void clear() },
          ]}
          onClose={() => setRowMenu(null)}
        />
      )}
    </div>
  );
}

function LogRow({
  entry,
  expanded,
  onToggle,
  onCopy,
  onContextMenu,
}: {
  entry: GitCommandLogEntry;
  expanded: boolean;
  onToggle: () => void;
  onCopy: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const hasStderr = entry.stderr.length > 0;
  return (
    <div
      onContextMenu={onContextMenu}
      className={"group px-3 py-1.5 transition-colors hover:bg-hover " + (!entry.success ? "bg-bad-soft/35" : "")}
    >
      <div className="flex items-center gap-2">
        {hasStderr ? (
          <button
            type="button"
            onClick={onToggle}
            aria-label={expanded ? "折叠 stderr" : "展开 stderr"}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-faint hover:bg-hover hover:text-ink"
          >
            {expanded ? <ChevronDown size={11} aria-hidden /> : <ChevronRight size={11} aria-hidden />}
          </button>
        ) : (
          <span className="w-4 shrink-0" aria-hidden />
        )}
        <span
          className={
            "h-1.5 w-1.5 shrink-0 rounded-full " + (entry.success ? "bg-ok" : "bg-bad")
          }
          title={entry.success ? "成功" : "失败"}
          aria-hidden
        />
        <span className="tnum shrink-0 text-[0.625rem] text-faint">
          {formatClock(entry.timestamp)}
        </span>
        <span
          className="select-text min-w-0 flex-1 truncate text-ink"
          title={entry.cwd ? `${entry.command}\n目录：${entry.cwd}` : entry.command}
        >
          {entry.command}
        </span>
        {!entry.success && (
          <span className="tnum shrink-0 rounded-[4px] bg-bad-soft px-1.5 py-0.5 text-[0.59375rem] text-bad">
            exit {entry.exit_code ?? "?"}
          </span>
        )}
        <span className="tnum shrink-0 text-[0.625rem] text-faint">{entry.duration_ms}ms</span>
        <button
          type="button"
          onClick={onCopy}
          title="复制命令"
          aria-label="复制命令"
          className="invisible flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-panel2 hover:text-ink group-hover:visible"
        >
          <Copy size={11} aria-hidden />
        </button>
      </div>
      {hasStderr && expanded && (
        <pre
          className={
            "select-text mt-1.5 ml-6 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border px-2.5 py-1.5 text-[0.65625rem] leading-relaxed " +
            (entry.success
              ? "border-brd-soft bg-panel2/80 text-dim"
              : "border-bad/25 bg-bad-soft/60 text-bad")
          }
        >
          {entry.stderr}
        </pre>
      )}
    </div>
  );
}
