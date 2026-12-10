// Reflog「后悔药」视图：展示 HEAD 指针移动历史，支持一键建分支或重置找回误删提交
import { useEffect, useMemo, useState } from "react";
import { Copy, GitBranch, History, LoaderCircle, RotateCcw, Search, X } from "lucide-react";
import { asGitError, ipc } from "../lib/ipc";
import type { ReflogEntry } from "../lib/types";
import { absTime, relTime } from "../lib/format";
import { useRepo } from "../stores/repo";

export function ReflogDialog() {
  const open = useRepo((s) => s.reflogOpen);
  const close = useRepo((s) => s.closeReflog);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const resetBranchTo = useRepo((s) => s.resetBranchTo);
  const copyText = useRepo((s) => s.copyText);

  const [entries, setEntries] = useState<ReflogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setQuery("");
    void ipc
      .getReflog(150)
      .then((list) => {
        if (!cancelled) {
          setEntries(list);
          setLoading(false);
        }
      })
      .catch(async (e) => {
        if (!cancelled) {
          const err = await asGitError(e);
          setError(err.message);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.action.toLowerCase().includes(q) ||
        e.selector.toLowerCase().includes(q) ||
        e.short_id.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q),
    );
  }, [entries, query]);

  if (!open) return null;

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="操作记录（Reflog）"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex h-[min(700px,84vh)] w-[min(860px,92vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        {/* 头部 */}
        <div className="etched flex h-11 shrink-0 items-center justify-between gap-3 border-b border-brd bg-panel px-4">
          <div className="flex items-center gap-2">
            <History size={14} className="text-accent-ink" aria-hidden />
            <span className="text-xs font-semibold text-ink">操作记录（Reflog 后悔药）</span>
            {!loading && (
              <span className="tnum rounded-[4px] bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
                {filtered.length} 条
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-[220px] items-center gap-1.5 rounded-md border border-brd bg-panel2 px-2 text-xs text-faint focus-within:border-accent">
              <Search size={11} aria-hidden />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选操作 / 哈希…"
                className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-faint"
              />
              {query && (
                <button onClick={() => setQuery("")} className="hover:text-ink" aria-label="清空">
                  <X size={11} aria-hidden />
                </button>
              )}
            </div>
            <button
              onClick={close}
              className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
              aria-label="关闭"
            >
              <X size={13} aria-hidden />
            </button>
          </div>
        </div>

        {/* 说明条 */}
        <div className="shrink-0 border-b border-brd-soft bg-panel2/40 px-4 py-2 text-[0.6875rem] text-dim">
          记录本地 HEAD 指针的每一次移动。误执行 <code className="font-mono">reset --hard</code>、误删分支或变基出错时，可一键从历史节点「新建分支」（最安全）或「重置到此」。
        </div>

        {/* 列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center gap-2 p-4 text-xs text-faint">
              <LoaderCircle size={13} className="animate-spin" aria-hidden />
              正在读取 Reflog…
            </div>
          ) : error ? (
            <div className="p-4 text-xs text-bad">{error}</div>
          ) : filtered.length === 0 ? (
            <div className="p-4 text-xs text-faint">
              {entries.length === 0 ? "暂无 Reflog 记录" : "没有匹配的记录"}
            </div>
          ) : (
            filtered.map((entry, idx) => (
              <div
                key={`${entry.selector}-${entry.id}-${idx}`}
                className="group flex items-center gap-2.5 border-b border-brd-soft px-4 py-2.5 text-xs transition-colors hover:bg-hover"
              >
                <span className="tnum w-[76px] shrink-0 rounded-[4px] bg-accent-soft px-1.5 py-0.5 text-center font-mono text-[0.625rem] font-medium text-accent-ink">
                  {entry.selector}
                </span>
                <span
                  className="tnum w-[58px] shrink-0 font-mono text-[0.65625rem] text-dim"
                  title={entry.id}
                >
                  {entry.short_id.slice(0, 7)}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink" title={entry.action}>
                  {entry.action}
                </span>
                <span
                  className="tnum shrink-0 font-mono text-[0.625rem] text-faint"
                  title={absTime(entry.time)}
                >
                  {relTime(entry.time)}
                </span>
                <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      createBranchFlow({ ref: entry.id, label: `${entry.selector} (${entry.short_id.slice(0, 7)})` });
                    }}
                    title="从此处新建分支（推荐，不改写当前分支）"
                    className="flex h-6 items-center gap-1 rounded-md border border-brd bg-panel px-2 text-[0.65625rem] text-ink transition-colors hover:border-accent hover:text-accent-ink"
                  >
                    <GitBranch size={11} aria-hidden />
                    建分支
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      resetBranchTo(entry.id);
                    }}
                    title="将当前分支重置到此节点…"
                    className="flex h-6 items-center gap-1 rounded-md border border-bad/30 bg-panel px-2 text-[0.65625rem] text-bad transition-colors hover:bg-bad-soft"
                  >
                    <RotateCcw size={11} aria-hidden />
                    重置
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText(entry.id, "提交哈希")}
                    title="复制完整哈希"
                    className="flex h-6 w-6 items-center justify-center rounded-md border border-brd bg-panel text-faint transition-colors hover:text-ink"
                  >
                    <Copy size={11} aria-hidden />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
