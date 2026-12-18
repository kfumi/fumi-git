// 新建工作树对话框（ui-spec §4「新建工作树对话框」）。
// 独立组件，不走 DialogHost：后者只支持一个输入框，这里要「分支 + 路径」两个独立字段。
// 视觉沿用设置 / 冲突弹窗的模态基元；Escape / 点遮罩取消。
import { useEffect, useMemo, useState } from "react";
import { FolderOpen, GitBranch, LoaderCircle } from "lucide-react";
import { ipc } from "../lib/ipc";
import { useRepo, validateBranchName } from "../stores/repo";

/** 分支名 → 目录名片段：只保留安全字符，其余折成 -（路径仍是用户可改的预填值） */
function slug(branch: string): string {
  const s = branch
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return s || "worktree";
}

export function WorktreeDialog() {
  const open = useRepo((s) => s.worktreeDialog);
  const close = useRepo((s) => s.closeWorktreeDialog);
  const meta = useRepo((s) => s.meta);
  const refs = useRepo((s) => s.refs);
  const worktrees = useRepo((s) => s.worktrees);

  const [branch, setBranch] = useState("");
  const [path, setPath] = useState("");
  // 用户没手动改过路径时，路径跟随分支自动预填
  const [pathTouched, setPathTouched] = useState(false);
  const [openAfter, setOpenAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 每次打开都重置：上一次的输入不该带进下一次
  useEffect(() => {
    if (!open) return;
    setBranch(open.prefillBranch ?? "");
    setPathTouched(false);
    setOpenAfter(true);
    setBusy(false);
    setError(null);
  }, [open]);

  // Escape 关闭（执行中不关闭）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, busy, close]);

  const localBranches = useMemo(
    () => refs.filter((r) => r.kind === "branch").map((r) => r.name).sort(),
    [refs],
  );

  // 路径预填：同级目录 `<仓库名>-<分支 slug>`（仓库根的同级，避免落进仓库里）
  const suggestedPath = useMemo(() => {
    if (!meta) return "";
    const sep = meta.path.includes("\\") ? "\\" : "/";
    const parent = meta.path.slice(0, meta.path.lastIndexOf(sep));
    return `${parent}${sep}${meta.name}-${slug(branch || "worktree")}`;
  }, [meta, branch]);

  const shownPath = pathTouched ? path : suggestedPath;

  // 即时校验（git 仍是最终防线：分支被别处检出、路径已存在都由它兜底）
  const branchError = branch.trim() ? validateBranchName(branch) : "分支名不能为空";
  const occupied = useMemo(() => {
    const name = branch.trim();
    if (!name) return null;
    return worktrees.find((w) => !w.prunable && w.branch === name) ?? null;
  }, [branch, worktrees]);
  const pathError = shownPath.trim() ? null : "路径不能为空";
  const invalid =
    branchError ??
    (occupied ? `分支 ${branch.trim()} 已在 ${occupied.path} 检出` : null) ??
    pathError;

  if (!open) return null;

  const submit = async () => {
    if (invalid || busy) return;
    setBusy(true);
    setError(null);
    const target = shownPath.trim();
    const err = await useRepo.getState().addWorktree(target, branch.trim(), openAfter);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="新建工作树"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="dialog-in w-[460px] rounded-[14px] border border-brd bg-panel p-5 shadow-card">
        <h3 className="text-[0.875rem] font-semibold tracking-[-0.01em] text-ink">新建工作树</h3>
        <p className="mt-2 text-xs leading-relaxed text-dim">
          在另一个目录里检出分支，两个目录可以同时工作，互不影响当前打开的工作区。
        </p>

        <label className="mt-4 block text-[0.6875rem] text-faint">分支</label>
        <div className="mt-1 flex items-center gap-2 rounded-lg border border-brd bg-panel2 px-2.5 focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
          <GitBranch size={12} className="shrink-0 text-faint" aria-hidden />
          <input
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            list="worktree-branches"
            placeholder="feat/login"
            autoFocus
            className="h-9 min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-faint"
          />
        </div>
        <datalist id="worktree-branches">
          {localBranches.map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
        <p className="mt-1 text-[0.625rem] leading-relaxed text-faint">
          已存在的分支会直接检出到新目录；不存在的分支会从当前 HEAD 新建。
        </p>

        <label className="mt-3 block text-[0.6875rem] text-faint">路径</label>
        <div className="mt-1 flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-brd bg-panel2 px-2.5 focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
            <FolderOpen size={12} className="shrink-0 text-faint" aria-hidden />
            <input
              value={shownPath}
              onChange={(e) => {
                setPath(e.target.value);
                setPathTouched(true);
              }}
              placeholder="选择或输入一个空目录"
              className="h-9 min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-faint"
            />
          </div>
          <button
            onClick={() => {
              void (async () => {
                const dir = await ipc.pickDirectory("选择工作树目录");
                if (dir) {
                  setPath(dir);
                  setPathTouched(true);
                }
              })();
            }}
            className="btn-ghost h-9 shrink-0"
          >
            浏览…
          </button>
        </div>

        <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-dim">
          <input
            type="checkbox"
            checked={openAfter}
            onChange={(e) => setOpenAfter(e.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--accent)]"
          />
          建好后打开
        </label>

        {(invalid || error) && (
          <p className="mt-3 rounded-md border border-bad/20 bg-bad-soft px-2.5 py-2 text-xs leading-relaxed text-bad">
            {error ?? invalid}
          </p>
        )}

        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn-ghost" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className={"btn-primary " + (busy ? "pointer-events-none opacity-60" : "")}
            disabled={!!invalid || busy}
            onClick={() => void submit()}
          >
            {busy && <LoaderCircle size={12} className="animate-spin" aria-hidden />}
            新建工作树
          </button>
        </div>
      </div>
    </div>
  );
}
