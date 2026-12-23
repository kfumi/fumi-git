// 废弃分支一键清理弹窗（Branch Pruner）：扫描远程上游已删除（[gone]）或已合入当前分支的本地分支，
// 支持按类型筛选、勾选与安全删除（未合入分支默认不勾，且删除前显式提示强制删除）。
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, GitBranch, LoaderCircle, RefreshCw, Trash2, X } from "lucide-react";
import { asGitError, ipc } from "../lib/ipc";
import type { BranchPruneCandidate, BranchPruneList } from "../lib/types";
import { absTime, relTime } from "../lib/format";
import { useRepo } from "../stores/repo";

type ReasonFilter = "all" | "gone" | "merged";

export function BranchPruneDialog() {
  const open = useRepo((s) => s.branchPruneOpen);
  const close = useRepo((s) => s.closeBranchPrune);
  const refresh = useRepo((s) => s.refresh);
  const pushToast = useRepo((s) => s.pushToast);

  const [data, setData] = useState<BranchPruneList | null>(null);
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ReasonFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const loadCandidates = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ipc.listPruneCandidates();
      setData(res);
      // 默认仅勾选已合入的安全候选，避免误删未合入的本地工作
      setSelected(new Set(res.candidates.filter((c) => !c.unmerged).map((c) => c.name)));
    } catch (e) {
      const err = await asGitError(e);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setFilter("all");
    void loadCandidates();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, deleting, close]);

  const visible = useMemo(() => {
    const list = data?.candidates ?? [];
    if (filter === "all") return list;
    if (filter === "gone") return list.filter((c) => c.reason === "gone" || c.reason === "both");
    return list.filter((c) => c.reason === "merged" || c.reason === "both");
  }, [data, filter]);

  const selectedCandidates = useMemo(() => {
    const list = data?.candidates ?? [];
    return list.filter((c) => selected.has(c.name));
  }, [data, selected]);

  const selectedUnmergedCount = useMemo(
    () => selectedCandidates.filter((c) => c.unmerged).length,
    [selectedCandidates],
  );

  if (!open) return null;

  const toggleOne = (name: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const allVisibleSelected =
    visible.length > 0 && visible.every((c) => selected.has(c.name));

  const toggleAllVisible = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const c of visible) next.delete(c.name);
      } else {
        for (const c of visible) next.add(c.name);
      }
      return next;
    });

  const handleDelete = async () => {
    if (selectedCandidates.length === 0 || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const safeNames = selectedCandidates.filter((c) => !c.unmerged).map((c) => c.name);
      const forceNames = selectedCandidates.filter((c) => c.unmerged).map((c) => c.name);

      let deletedCount = 0;
      const failures: string[] = [];

      if (safeNames.length > 0) {
        const res = await ipc.deleteBranches(safeNames, false);
        deletedCount += res.deleted.length;
        for (const f of res.failed) failures.push(`${f.name}：${f.message}`);
      }
      if (forceNames.length > 0) {
        const res = await ipc.deleteBranches(forceNames, true);
        deletedCount += res.deleted.length;
        for (const f of res.failed) failures.push(`${f.name}：${f.message}`);
      }

      await refresh();

      if (failures.length === 0) {
        pushToast("ok", `已清理 ${deletedCount} 个本地分支`);
        close();
      } else {
        pushToast(
          "err",
          `已删除 ${deletedCount} 个，${failures.length} 个失败`,
        );
        setError(failures.join("\n"));
        await loadCandidates();
      }
    } catch (e) {
      const err = await asGitError(e);
      setError(err.message);
    } finally {
      setDeleting(false);
    }
  };

  const totalCount = data?.candidates.length ?? 0;
  const goneCount =
    data?.candidates.filter((c) => c.reason === "gone" || c.reason === "both").length ?? 0;
  const mergedCount =
    data?.candidates.filter((c) => c.reason === "merged" || c.reason === "both").length ?? 0;

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="清理废弃分支"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deleting) close();
      }}
    >
      <div className="dialog-in flex max-h-[82vh] w-[min(680px,92vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        {/* 头部 */}
        <div className="etched flex h-11 shrink-0 items-center justify-between gap-3 border-b border-brd bg-panel px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Trash2 size={14} className="shrink-0 text-accent-ink" aria-hidden />
            <span className="shrink-0 text-xs font-semibold text-ink">清理废弃分支</span>
            {data && (
              <span className="truncate font-mono text-[0.65625rem] text-faint">
                基准：{data.base_ref}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => void loadCandidates()}
              disabled={loading || deleting}
              title="重新扫描"
              aria-label="重新扫描"
              className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
            </button>
            <button
              onClick={close}
              disabled={deleting}
              aria-label="关闭"
              title="关闭"
              className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              <X size={13} aria-hidden />
            </button>
          </div>
        </div>

        {/* 筛选条 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-brd-soft bg-panel2/40 px-4 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            {(
              [
                ["all", `全部 (${totalCount})`],
                ["gone", `远程已删除 (${goneCount})`],
                ["merged", `已合入 (${mergedCount})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setFilter(key)}
                className={
                  "rounded-md px-2 py-1 text-[0.6875rem] transition-colors " +
                  (filter === key
                    ? "bg-accent-soft font-medium text-accent-ink"
                    : "text-dim hover:bg-hover hover:text-ink")
                }
              >
                {label}
              </button>
            ))}
          </div>
          {visible.length > 0 && (
            <button
              onClick={toggleAllVisible}
              className="text-[0.6875rem] text-dim transition-colors hover:text-ink"
            >
              {allVisibleSelected ? "取消全选" : "全选当前"}
            </button>
          )}
        </div>

        {/* 列表主体 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-faint">
              <LoaderCircle size={14} className="animate-spin" aria-hidden />
              正在扫描本地分支…
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-faint">
              <GitBranch size={18} strokeWidth={1.5} aria-hidden />
              <span>当前没有可清理的废弃分支</span>
              <span className="text-[0.65625rem]">
                提示：先执行「抓取（Fetch）」可识别远程已删除的 [gone] 分支
              </span>
            </div>
          ) : (
            <div className="space-y-1">
              {visible.map((c) => (
                <CandidateRow
                  key={c.name}
                  candidate={c}
                  checked={selected.has(c.name)}
                  onToggle={() => toggleOne(c.name)}
                />
              ))}
            </div>
          )}
          {error && (
            <div className="mt-2 whitespace-pre-wrap rounded-lg border border-bad/25 bg-bad-soft px-3 py-2 text-[0.6875rem] text-bad">
              {error}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-brd bg-panel px-4 py-3">
          <div className="min-w-0 text-[0.6875rem] text-dim">
            {selectedUnmergedCount > 0 ? (
              <span className="flex items-center gap-1.5 text-warn">
                <AlertTriangle size={12} className="shrink-0" aria-hidden />
                包含 {selectedUnmergedCount} 个未合入分支，将使用强制删除（-D）
              </span>
            ) : (
              <span>已选择 {selectedCandidates.length} 个本地分支（当前分支与工作树分支已自动保护）</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleDelete()}
              disabled={selectedCandidates.length === 0 || deleting || loading}
              className="btn-danger h-8 px-3 text-xs whitespace-nowrap"
            >
              {deleting ? (
                <>
                  <LoaderCircle size={12} className="animate-spin" aria-hidden />
                  正在删除…
                </>
              ) : (
                <>删除所选（{selectedCandidates.length}）</>
              )}
            </button>
            <button
              onClick={close}
              disabled={deleting}
              className="btn-ghost h-8 px-3 text-xs whitespace-nowrap"
            >
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CandidateRow({
  candidate: c,
  checked,
  onToggle,
}: {
  candidate: BranchPruneCandidate;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={
        "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors " +
        (checked
          ? "border-accent/35 bg-sel-bg"
          : "border-transparent bg-panel2/40 hover:bg-hover")
      }
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="mt-1 shrink-0 accent-accent"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-mono text-xs font-medium text-ink">{c.name}</span>
          {(c.reason === "gone" || c.reason === "both") && (
            <span className="rounded bg-bad-soft px-1.5 py-0.5 text-[0.59375rem] font-medium text-bad">
              远程已删除
            </span>
          )}
          {(c.reason === "merged" || c.reason === "both") && (
            <span className="rounded bg-ok-soft px-1.5 py-0.5 text-[0.59375rem] font-medium text-ok">
              已合入
            </span>
          )}
          {c.unmerged && (
            <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[0.59375rem] font-medium text-warn">
              含未合入提交
            </span>
          )}
          {c.upstream && (
            <span className="truncate font-mono text-[0.625rem] text-faint">
              → {c.upstream}
            </span>
          )}
        </div>
        <div className="mt-1 flex items-center justify-between gap-2 text-[0.65625rem] text-dim">
          <span className="min-w-0 truncate" title={c.last_commit_subject}>
            <span className="mr-1.5 font-mono text-faint">{c.last_commit_id}</span>
            {c.last_commit_subject}
          </span>
          <span className="tnum shrink-0 font-mono text-[0.625rem] text-faint" title={absTime(c.last_time)}>
            {c.last_author} · {relTime(c.last_time)}
          </span>
        </div>
      </div>
    </label>
  );
}
