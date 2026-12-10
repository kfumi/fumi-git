// 交互式变基 / 压缩提交（Squash & Interactive Rebase）可视化弹窗
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, GitPullRequestDraft, LoaderCircle, X } from "lucide-react";
import { asGitError, ipc } from "../lib/ipc";
import type { RebaseAction, RebaseCommit } from "../lib/types";
import { useRepo } from "../stores/repo";

interface DraftRow {
  commit: RebaseCommit;
  action: RebaseAction;
  message: string;
}

const ACTION_OPTIONS: ReadonlyArray<{ value: RebaseAction; label: string }> = [
  { value: "pick", label: "保留 (pick)" },
  { value: "reword", label: "改信息 (reword)" },
  { value: "squash", label: "合并并编辑 (squash)" },
  { value: "fixup", label: "合并丢信息 (fixup)" },
  { value: "drop", label: "丢弃 (drop)" },
];

const ACTION_TONE: Record<RebaseAction, string> = {
  pick: "border-brd bg-panel text-ink",
  reword: "border-accent/40 bg-accent-soft text-accent-ink",
  squash: "border-ok/40 bg-ok-soft text-ok",
  fixup: "border-warn/40 bg-warn-soft text-warn",
  drop: "border-bad/40 bg-bad-soft text-bad",
};

export function InteractiveRebaseDialog() {
  const onto = useRepo((s) => s.interactiveRebaseOnto);
  const close = useRepo((s) => s.closeInteractiveRebase);
  const runInteractiveRebase = useRepo((s) => s.runInteractiveRebase);

  const [rows, setRows] = useState<DraftRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!onto) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSubmitError(null);
    setRows([]);
    void ipc
      .getRebaseCommits(onto)
      .then((list) => {
        if (!cancelled) {
          setRows(list.map((c) => ({ commit: c, action: "pick", message: c.message })));
          setLoading(false);
        }
      })
      .catch(async (e) => {
        if (!cancelled) {
          const err = await asGitError(e);
          setLoadError(err.message);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [onto]);

  useEffect(() => {
    if (!onto) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onto, busy, close]);

  const validationError = useMemo(() => {
    if (rows.length === 0) return null;
    let seenKept = false;
    for (const r of rows) {
      if (r.action === "pick" || r.action === "reword") {
        seenKept = true;
        if (r.action === "reword" && !r.message.trim()) {
          return `提交 ${r.commit.short_id} 的改写信息不能为空`;
        }
      } else if (r.action === "squash" || r.action === "fixup") {
        if (!seenKept) {
          return "第一条保留的提交不能设为合并（squash / fixup）";
        }
        if (r.action === "squash" && !r.message.trim()) {
          return `提交 ${r.commit.short_id} 的合并信息不能为空`;
        }
      }
    }
    return null;
  }, [rows]);

  const stats = useMemo(() => {
    let keep = 0;
    let squash = 0;
    let drop = 0;
    for (const r of rows) {
      if (r.action === "drop") drop++;
      else if (r.action === "squash" || r.action === "fixup") squash++;
      else keep++;
    }
    return { keep, squash, drop };
  }, [rows]);

  if (!onto) return null;

  const moveRow = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= rows.length) return;
    setRows((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      return copy;
    });
    setSubmitError(null);
  };

  const changeAction = (idx: number, action: RebaseAction) => {
    setRows((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r;
        let nextMsg = r.message;
        // 切到 squash 且尚未拼接过前一条信息时，预填「上一条保留提交 + 当前提交」合并文本
        if (action === "squash" && r.action !== "squash") {
          const prevKept = prev
            .slice(0, idx)
            .reverse()
            .find((x) => x.action !== "drop");
          if (prevKept && !nextMsg.includes(prevKept.message.trim())) {
            nextMsg = `${prevKept.message.trim()}\n\n${r.commit.message.trim()}`;
          }
        } else if (action === "reword" && !nextMsg.trim()) {
          nextMsg = r.commit.message;
        }
        return { ...r, action, message: nextMsg };
      }),
    );
    setSubmitError(null);
  };

  const changeMessage = (idx: number, message: string) => {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, message } : r)));
    setSubmitError(null);
  };

  const submit = async () => {
    if (busy || loading || loadError || validationError || rows.length === 0) return;
    setBusy(true);
    setSubmitError(null);
    const err = await runInteractiveRebase(
      onto,
      rows.map((r) => ({
        id: r.commit.id,
        action: r.action,
        message: r.action === "reword" || r.action === "squash" ? r.message : null,
      })),
    );
    setBusy(false);
    if (err) setSubmitError(err);
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="交互式变基"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="dialog-in flex max-h-[82vh] w-[min(680px,92vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        {/* 头部 */}
        <div className="etched flex h-11 shrink-0 items-center justify-between gap-2 border-b border-brd bg-panel px-4">
          <div className="flex items-center gap-2">
            <GitPullRequestDraft size={14} className="text-accent-ink" aria-hidden />
            <span className="text-xs font-semibold text-ink">交互式变基（Squash / Reorder）</span>
            <span className="rounded-[4px] bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
              基底 {onto.slice(0, 7)}
            </span>
          </div>
          <button
            disabled={busy}
            onClick={close}
            className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            aria-label="关闭"
          >
            <X size={13} aria-hidden />
          </button>
        </div>

        {/* 提示条 */}
        <div className="shrink-0 border-b border-brd-soft bg-panel2/40 px-4 py-2 text-[0.6875rem] text-dim">
          按<strong className="font-medium text-ink">从旧到新</strong>依次重放。可调整顺序、合并碎提交（squash / fixup）、改写信息（reword）或丢弃（drop）；如遇冲突会自动进入冲突解决流程。
        </div>

        {/* 提交列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-faint">
              <LoaderCircle size={13} className="animate-spin" aria-hidden />
              正在加载可重放提交…
            </div>
          ) : loadError ? (
            <div className="rounded-lg border border-bad/20 bg-bad-soft p-3 text-xs text-bad">
              {loadError}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {rows.map((row, idx) => {
                const isDrop = row.action === "drop";
                const needsMsg = row.action === "reword" || row.action === "squash";
                return (
                  <div
                    key={row.commit.id}
                    className={
                      "rounded-lg border border-brd bg-panel2/60 p-2.5 transition-opacity " +
                      (isDrop ? "opacity-55" : "")
                    }
                  >
                    <div className="flex items-center gap-2">
                      {/* 上下移动 */}
                      <div className="flex shrink-0 flex-col gap-0.5">
                        <button
                          type="button"
                          disabled={idx === 0 || busy}
                          onClick={() => moveRow(idx, -1)}
                          title="上移（更早重放）"
                          className="flex h-4 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-30"
                        >
                          <ArrowUp size={10} aria-hidden />
                        </button>
                        <button
                          type="button"
                          disabled={idx === rows.length - 1 || busy}
                          onClick={() => moveRow(idx, 1)}
                          title="下移（更晚重放）"
                          className="flex h-4 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-30"
                        >
                          <ArrowDown size={10} aria-hidden />
                        </button>
                      </div>

                      {/* 动作选择 */}
                      <select
                        value={row.action}
                        disabled={busy}
                        onChange={(e) => changeAction(idx, e.target.value as RebaseAction)}
                        className={
                          "h-7 shrink-0 rounded-md border px-2 text-[0.6875rem] font-medium outline-none " +
                          ACTION_TONE[row.action]
                        }
                      >
                        {ACTION_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>

                      {/* 哈希 + 主题 */}
                      <span className="tnum shrink-0 font-mono text-[0.65625rem] text-faint">
                        {row.commit.short_id.slice(0, 7)}
                      </span>
                      <span
                        className={
                          "min-w-0 flex-1 truncate text-xs " +
                          (isDrop ? "text-faint line-through" : "text-ink")
                        }
                        title={row.commit.subject}
                      >
                        {row.commit.subject}
                      </span>
                    </div>

                    {needsMsg && (
                      <textarea
                        rows={3}
                        disabled={busy}
                        value={row.message}
                        onChange={(e) => changeMessage(idx, e.target.value)}
                        placeholder="输入新的提交信息…"
                        className="mt-2 w-full resize-y rounded-md border border-brd bg-panel p-2 font-mono text-[0.6875rem] leading-relaxed text-ink outline-none focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(validationError || submitError) && (
            <p className="mt-3 rounded-md border border-bad/20 bg-bad-soft px-3 py-2 text-xs text-bad">
              {validationError ?? submitError}
            </p>
          )}
        </div>

        {/* 底部操作条 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-brd bg-panel px-4 py-3">
          <span className="text-[0.6875rem] text-faint">
            {rows.length > 0
              ? `共 ${rows.length} 条：保留 ${stats.keep} · 合并 ${stats.squash} · 丢弃 ${stats.drop}`
              : ""}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || loading || Boolean(loadError) || Boolean(validationError) || rows.length === 0}
              onClick={() => void submit()}
              className="btn-primary whitespace-nowrap"
            >
              {busy && <LoaderCircle size={12} className="animate-spin" aria-hidden />}
              {busy ? "正在变基…" : "开始变基"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={close}
              className="btn-ghost whitespace-nowrap"
            >
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
