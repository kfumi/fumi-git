// 单文件演进历史弹窗（git log --follow -- <path>）：左提交列表 + 右 DiffView
import { useEffect, useState } from "react";
import { FileClock, LoaderCircle, X } from "lucide-react";
import { asGitError, ipc } from "../lib/ipc";
import type { FileHistoryEntry } from "../lib/types";
import { absTime, relTime } from "../lib/format";
import { useRepo } from "../stores/repo";
import { DiffView } from "./DiffView";

export function FileHistoryDialog() {
  const filePath = useRepo((s) => s.fileHistoryPath);
  const close = useRepo((s) => s.closeFileHistory);
  const diffIgnoreWhitespace = useRepo((s) => s.diffIgnoreWhitespace);
  const selectRefTip = useRepo((s) => s.selectRefTip);

  const [entries, setEntries] = useState<FileHistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [patch, setPatch] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  // 打开或路径变更时拉取历史列表
  useEffect(() => {
    if (!filePath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setEntries([]);
    setActiveIdx(0);
    setPatch(null);

    void ipc
      .getFileHistory(filePath, 200)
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
  }, [filePath]);

  const activeEntry = entries[activeIdx] ?? null;

  // 选中条目或忽略空白开关变化时拉取该提交中该文件的 diff
  useEffect(() => {
    if (!filePath || !activeEntry) {
      setPatch(null);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    void ipc
      .getFileCommitDiff(activeEntry.commit.id, activeEntry.path, diffIgnoreWhitespace)
      .then((p) => {
        if (!cancelled) {
          setPatch(p);
          setDiffLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPatch(null);
          setDiffLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, activeEntry, diffIgnoreWhitespace]);

  useEffect(() => {
    if (!filePath) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [filePath, close]);

  if (!filePath) return null;

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={`文件历史：${filePath}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex h-[min(760px,86vh)] w-[min(1120px,92vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        {/* 头部 */}
        <div className="etched flex h-11 shrink-0 items-center justify-between gap-3 border-b border-brd bg-panel px-4">
          <div className="flex min-w-0 items-center gap-2">
            <FileClock size={14} className="shrink-0 text-accent-ink" aria-hidden />
            <span className="shrink-0 text-xs font-semibold text-ink">文件历史</span>
            <span className="truncate font-mono text-[0.6875rem] text-dim" title={filePath}>
              {filePath}
            </span>
            {!loading && (
              <span className="tnum shrink-0 rounded-[4px] bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
                {entries.length} 次提交
              </span>
            )}
          </div>
          <button
            onClick={close}
            className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
            aria-label="关闭"
            title="关闭"
          >
            <X size={13} aria-hidden />
          </button>
        </div>

        {/* 主体：左提交列表 + 右 Diff */}
        <div className="flex min-h-0 flex-1">
          {/* 左栏：提交列表 */}
          <div className="w-[340px] shrink-0 overflow-y-auto border-r border-brd bg-panel2/40">
            {loading ? (
              <div className="flex items-center gap-2 p-4 text-xs text-faint">
                <LoaderCircle size={13} className="animate-spin" aria-hidden />
                正在加载文件历史…
              </div>
            ) : error ? (
              <div className="p-4 text-xs text-bad">{error}</div>
            ) : entries.length === 0 ? (
              <div className="p-4 text-xs text-faint">此文件尚无提交记录（可能是未跟踪的新文件）</div>
            ) : (
              entries.map((entry, idx) => {
                const active = idx === activeIdx;
                const renamed = entry.path !== filePath;
                return (
                  <button
                    key={entry.commit.id + idx}
                    onClick={() => setActiveIdx(idx)}
                    className={
                      "relative flex w-full flex-col gap-1 border-b border-brd-soft px-3.5 py-2.5 text-left transition-colors " +
                      (active ? "bg-sel-strong" : "hover:bg-hover")
                    }
                  >
                    {active && (
                      <span
                        aria-hidden
                        className="absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-accent"
                      />
                    )}
                    <div className="truncate text-xs font-medium text-ink" title={entry.commit.subject}>
                      {entry.commit.subject}
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[0.625rem] text-faint">
                      <span className="truncate">{entry.commit.author_name}</span>
                      <span className="tnum shrink-0" title={absTime(entry.commit.time)}>
                        {relTime(entry.commit.time)} · {entry.commit.short_id.slice(0, 7)}
                      </span>
                    </div>
                    {renamed && (
                      <div
                        className="truncate font-mono text-[0.59375rem] text-accent-ink"
                        title={`当时路径：${entry.path}`}
                      >
                        原路径：{entry.path}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* 右栏：该提交的改动 diff */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-panel">
            {activeEntry && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-brd-soft bg-panel2/30 px-4 py-2 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-medium text-ink">{activeEntry.commit.subject}</div>
                  <div className="mt-0.5 font-mono text-[0.625rem] text-faint">
                    {activeEntry.commit.short_id.slice(0, 7)} · {activeEntry.commit.author_name} ·{" "}
                    {absTime(activeEntry.commit.time)}
                  </div>
                </div>
                <button
                  onClick={() => {
                    const id = activeEntry.commit.id;
                    close();
                    void selectRefTip(id);
                  }}
                  className="btn-ghost h-7 shrink-0 px-2.5 text-[0.6875rem]"
                >
                  在图谱中定位
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-auto p-3.5">
              {diffLoading ? (
                <div className="flex items-center gap-2 text-xs text-faint">
                  <LoaderCircle size={13} className="animate-spin" aria-hidden />
                  加载 diff…
                </div>
              ) : patch ? (
                <DiffView patch={patch} filePath={activeEntry?.path ?? filePath} />
              ) : (
                <p className="text-xs text-faint">
                  {activeEntry ? "无文本变更（可能是二进制或仅重命名）" : "选择左侧提交查看改动"}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
