// 逐行追溯（git blame --porcelain）弹窗：
// 时间热力色带 + 连续同提交分组 + 点击提交跳回主图谱定位 + 追溯父修订穿透重构/格式化。
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Crosshair,
  History,
  LoaderCircle,
  Search,
  UserCheck,
  X,
} from "lucide-react";
import { asGitError, ipc } from "../lib/ipc";
import type { BlameLine } from "../lib/types";
import { absTime, avatarColor, relTime } from "../lib/format";
import { useRepo } from "../stores/repo";

interface BlameStep {
  path: string;
  rev: string | null;
}

/** 计算行的时间热力不透明度（0.12 ~ 0.92）：越近期的改动越鲜亮 */
export function blameHeatAlpha(time: number, minTime: number, maxTime: number): number {
  if (time <= 0) return 0.12;
  if (maxTime <= minTime) return 0.55;
  const ratio = Math.max(0, Math.min(1, (time - minTime) / (maxTime - minTime)));
  return 0.14 + ratio * 0.78;
}

export function FileBlameDialog() {
  const target = useRepo((s) => s.fileBlameTarget);
  const close = useRepo((s) => s.closeFileBlame);
  const selectRefTip = useRepo((s) => s.selectRefTip);

  const [stack, setStack] = useState<BlameStep[]>([]);
  const [lines, setLines] = useState<BlameLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeCommit, setActiveCommit] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  // 外部打开目标变化时重置导航栈
  useEffect(() => {
    if (!target) {
      setStack([]);
      setLines([]);
      setActiveCommit(null);
      setQuery("");
      setError(null);
      return;
    }
    setStack([{ path: target.path, rev: target.rev ?? null }]);
    setActiveCommit(null);
    setQuery("");
  }, [target]);

  const current = stack[stack.length - 1] ?? null;

  // 当前栈顶变化时拉取 git blame --porcelain
  useEffect(() => {
    if (!current) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void ipc
      .getFileBlame(current.path, current.rev)
      .then((res) => {
        if (!cancelled) {
          setLines(res.lines);
          setLoading(false);
        }
      })
      .catch(async (e) => {
        if (!cancelled) {
          const err = await asGitError(e);
          setError(err.message);
          setLines([]);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [current]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [target, close]);

  const { minTime, maxTime } = useMemo(() => {
    let min = Number.POSITIVE_INFINITY;
    let max = 0;
    for (const l of lines) {
      if (l.uncommitted || l.author_time <= 0) continue;
      if (l.author_time < min) min = l.author_time;
      if (l.author_time > max) max = l.author_time;
    }
    return {
      minTime: Number.isFinite(min) ? min : 0,
      maxTime: max,
    };
  }, [lines]);

  const activeLine = useMemo(() => {
    if (!activeCommit) return null;
    return lines.find((l) => l.commit_id === activeCommit) ?? null;
  }, [lines, activeCommit]);

  const trimmedQuery = query.trim().toLowerCase();

  if (!target || !current) return null;

  const jumpToGraph = (commitId: string) => {
    close();
    void selectRefTip(commitId);
  };

  const tracePrevious = (line: BlameLine) => {
    if (!line.previous_commit) return;
    setActiveCommit(null);
    setStack((prev) => [
      ...prev,
      {
        path: line.previous_filename ?? line.filename ?? current.path,
        rev: line.previous_commit,
      },
    ]);
  };

  const goBack = () => {
    if (stack.length <= 1) return;
    setActiveCommit(null);
    setStack((prev) => prev.slice(0, -1));
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={`逐行追溯：${current.path}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex h-[min(800px,88vh)] w-[min(1220px,94vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        {/* 头部 */}
        <div className="etched flex h-11 shrink-0 items-center justify-between gap-3 border-b border-brd bg-panel px-4">
          <div className="flex min-w-0 items-center gap-2">
            {stack.length > 1 && (
              <button
                onClick={goBack}
                title="返回上一层追溯版本"
                className="btn-ghost !h-6 shrink-0 !px-2 text-[0.65625rem]"
              >
                <ArrowLeft size={11} aria-hidden />
                返回
              </button>
            )}
            <UserCheck size={14} className="shrink-0 text-accent-ink" aria-hidden />
            <span className="shrink-0 text-xs font-semibold text-ink">逐行追溯</span>
            <span className="truncate font-mono text-[0.6875rem] text-dim" title={current.path}>
              {current.path}
            </span>
            {current.rev && (
              <span className="tnum shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[0.625rem] text-accent-ink">
                @ {current.rev.slice(0, 7)}
              </span>
            )}
            {!loading && (
              <span className="tnum shrink-0 rounded-[4px] bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
                {lines.length} 行
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex h-7 w-[210px] items-center gap-1.5 rounded-md border border-brd bg-panel2/60 px-2 focus-within:border-accent/60">
              <Search size={11} className="shrink-0 text-faint" aria-hidden />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选代码 / 作者 / 提交…"
                className="min-w-0 flex-1 bg-transparent text-[0.6875rem] text-ink outline-none placeholder:text-faint"
              />
              {query && (
                <button
                  onClick={() => setQuery("")}
                  aria-label="清空筛选"
                  className="text-faint hover:text-ink"
                >
                  <X size={10} aria-hidden />
                </button>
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
        </div>

        {/* 选中提交上下文条：一键跳回图谱 / 追溯上一版 */}
        {activeLine && !activeLine.uncommitted && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-brd-soft bg-panel2/50 px-4 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="tnum shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[0.65625rem] font-medium text-accent-ink">
                {activeLine.short_id}
              </span>
              <span className="truncate font-medium text-ink" title={activeLine.summary}>
                {activeLine.summary}
              </span>
              <span className="shrink-0 text-[0.65625rem] text-faint">
                {activeLine.author} · {absTime(activeLine.author_time)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {activeLine.previous_commit && (
                <button
                  onClick={() => tracePrevious(activeLine)}
                  title="查看该提交之前的父版本追溯（穿透格式化或重构提交）"
                  className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
                >
                  <History size={11} aria-hidden />
                  追溯上一版
                </button>
              )}
              <button
                onClick={() => jumpToGraph(activeLine.commit_id)}
                title="关闭弹窗并在提交图谱中定位高亮此提交"
                className="btn-primary !h-6 !px-2.5 text-[0.65625rem]"
              >
                <Crosshair size={11} aria-hidden />
                在图谱中定位
              </button>
            </div>
          </div>
        )}

        {/* 主体：左侧提交元信息 + 热力色带 + 右侧源码 */}
        <div className="select-text min-h-0 flex-1 overflow-auto bg-bg/40 font-mono text-[0.71875rem] leading-[1.55]">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-16 font-sans text-xs text-faint">
              <LoaderCircle size={14} className="animate-spin" aria-hidden />
              正在加载逐行追溯…
            </div>
          ) : error ? (
            <div className="p-6 font-sans text-xs text-bad">{error}</div>
          ) : lines.length === 0 ? (
            <div className="p-6 font-sans text-xs text-faint">文件为空或无法追溯</div>
          ) : (
            <div className="min-w-max">
              {lines.map((line, idx) => {
                const prev = idx > 0 ? lines[idx - 1] : null;
                const sameAsPrev = prev?.commit_id === line.commit_id;
                const isSelected = activeCommit === line.commit_id;
                const matchesQuery =
                  !trimmedQuery ||
                  line.content.toLowerCase().includes(trimmedQuery) ||
                  line.author.toLowerCase().includes(trimmedQuery) ||
                  line.summary.toLowerCase().includes(trimmedQuery) ||
                  line.short_id.toLowerCase().includes(trimmedQuery);
                const heat = line.uncommitted
                  ? 0.08
                  : blameHeatAlpha(line.author_time, minTime, maxTime);
                const authorTint = avatarColor(line.author || "?");

                return (
                  <div
                    key={line.line_no}
                    onClick={() => setActiveCommit(line.commit_id)}
                    className={
                      "flex items-stretch border-b transition-colors " +
                      (sameAsPrev ? "border-transparent " : "border-brd-soft/60 ") +
                      (isSelected
                        ? "bg-sel-strong "
                        : "hover:bg-hover ") +
                      (matchesQuery ? "" : "opacity-30")
                    }
                  >
                    {/* 提交元信息槽（点击选中/双击跳图谱） */}
                    <div
                      onDoubleClick={() => {
                        if (!line.uncommitted) jumpToGraph(line.commit_id);
                      }}
                      title={
                        line.uncommitted
                          ? "当前工作区未提交的改动"
                          : `${line.short_id} · ${line.author}\n${absTime(line.author_time)}\n${line.summary}\n（双击在图谱中定位）`
                      }
                      className="flex w-[320px] shrink-0 select-none items-center gap-2 border-r border-brd-soft bg-panel/80 px-2.5 py-0.5 text-[0.65625rem]"
                    >
                      {/* 时间热力色带 */}
                      <span
                        aria-hidden
                        className="h-3.5 w-[3px] shrink-0 rounded-full"
                        style={{
                          backgroundColor: line.uncommitted
                            ? "var(--warn)"
                            : "var(--accent)",
                          opacity: heat,
                        }}
                      />
                      {!sameAsPrev ? (
                        <>
                          <span
                            className={
                              "tnum w-[52px] shrink-0 truncate " +
                              (line.uncommitted ? "text-warn" : "text-accent-ink")
                            }
                          >
                            {line.short_id}
                          </span>
                          <span
                            className="w-[72px] shrink-0 truncate font-sans"
                            style={{ color: line.uncommitted ? "var(--warn)" : authorTint }}
                          >
                            {line.author || "未提交"}
                          </span>
                          <span className="tnum w-[58px] shrink-0 truncate text-right font-sans text-[0.625rem] text-faint">
                            {line.author_time > 0 ? relTime(line.author_time) : "—"}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-sans text-dim">
                            {line.summary}
                          </span>
                        </>
                      ) : (
                        <span className="text-faint/30">│</span>
                      )}
                    </div>

                    {/* 行号 */}
                    <span className="tnum w-11 shrink-0 select-none border-r border-brd-soft bg-panel2/40 px-2 py-0.5 text-right text-[0.625rem] text-faint">
                      {line.line_no}
                    </span>

                    {/* 源码内容 */}
                    <pre className="m-0 flex-1 whitespace-pre px-3 py-0.5 text-ink">
                      {line.content || " "}
                    </pre>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
