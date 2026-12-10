// 从 URL 克隆仓库对话框（独立模态组件，视觉与 WorktreeDialog 一致）
import { useEffect, useMemo, useState } from "react";
import { FolderOpen, GitFork, LoaderCircle } from "lucide-react";
import { ipc } from "../lib/ipc";
import { useRepo } from "../stores/repo";

/** 从远程 URL 推断仓库目录名（支持 https://.../foo.git 与 git@host:org/foo.git） */
export function inferRepoNameFromUrl(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const seg = cleaned.split(/[/:]/).pop() ?? "";
  return seg.replace(/\.git$/i, "").trim();
}

export function CloneDialog() {
  const open = useRepo((s) => s.cloneDialog);
  const close = useRepo((s) => s.closeCloneDialog);
  const cloneRepo = useRepo((s) => s.cloneRepo);

  const [url, setUrl] = useState("");
  const [parentDir, setParentDir] = useState("");
  const [folderName, setFolderName] = useState("");
  const [folderTouched, setFolderTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrl("");
    setParentDir("");
    setFolderName("");
    setFolderTouched(false);
    setBusy(false);
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, busy, close]);

  const inferredName = useMemo(() => inferRepoNameFromUrl(url), [url]);
  const effectiveFolder = folderTouched ? folderName.trim() : inferredName;

  const fullDest = useMemo(() => {
    const base = parentDir.trim();
    if (!base) return "";
    if (!effectiveFolder) return base;
    const sep = base.includes("\\") ? "\\" : "/";
    const trimmed = base.replace(/[\\/]+$/, "");
    return `${trimmed}${sep}${effectiveFolder}`;
  }, [parentDir, effectiveFolder]);

  if (!open) return null;

  const pickParent = async () => {
    const dir = await ipc.pickDirectory("选择克隆的目标父目录");
    if (dir) {
      setParentDir(dir);
      setError(null);
    }
  };

  const canSubmit = Boolean(url.trim()) && Boolean(fullDest) && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const err = await cloneRepo(url.trim(), fullDest);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="从 URL 克隆仓库"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="dialog-in w-[460px] rounded-[14px] border border-brd bg-panel p-5 shadow-card">
        <h3 className="text-[0.875rem] font-semibold tracking-[-0.01em] text-ink">
          从 URL 克隆仓库
        </h3>
        <p className="mt-2 text-xs leading-relaxed text-dim">
          输入远程仓库地址并选择本地存放目录，克隆完成后会自动打开仓库。
        </p>

        <label className="mt-4 block text-[0.6875rem] text-faint">仓库地址（URL）</label>
        <div className="mt-1 flex items-center gap-2 rounded-lg border border-brd bg-panel2 px-2.5 focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
          <GitFork size={12} className="shrink-0 text-faint" aria-hidden />
          <input
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setError(null);
            }}
            placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git"
            autoFocus
            disabled={busy}
            className="h-9 min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-faint"
          />
        </div>

        <label className="mt-3.5 block text-[0.6875rem] text-faint">目标父目录</label>
        <div className="mt-1 flex items-center gap-2">
          <input
            value={parentDir}
            onChange={(e) => {
              setParentDir(e.target.value);
              setError(null);
            }}
            placeholder="选择或输入本地存放目录"
            disabled={busy}
            className="h-9 min-w-0 flex-1 rounded-lg border border-brd bg-panel2 px-3 font-mono text-xs text-ink outline-none placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void pickParent()}
            className="btn-ghost h-9 shrink-0 px-2.5 text-xs"
            title="浏览目录"
          >
            <FolderOpen size={13} aria-hidden />
            浏览
          </button>
        </div>

        <label className="mt-3.5 block text-[0.6875rem] text-faint">文件夹名称</label>
        <input
          value={folderTouched ? folderName : inferredName}
          onChange={(e) => {
            setFolderTouched(true);
            setFolderName(e.target.value);
            setError(null);
          }}
          placeholder="根据仓库地址自动推断"
          disabled={busy}
          className="mt-1 h-9 w-full rounded-lg border border-brd bg-panel2 px-3 font-mono text-xs text-ink outline-none placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
        />

        {fullDest && (
          <p className="mt-2 truncate font-mono text-[0.65625rem] text-faint" title={fullDest}>
            克隆到：{fullDest}
          </p>
        )}

        {error && (
          <p className="mt-3 rounded-md border border-bad/20 bg-bad-soft px-2.5 py-2 text-xs leading-relaxed text-bad">
            {error}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void submit()}
            className="btn-primary whitespace-nowrap"
          >
            {busy && <LoaderCircle size={12} className="animate-spin" aria-hidden />}
            {busy ? "正在克隆…" : "克隆并打开"}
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
  );
}
