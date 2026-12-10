// 添加远程仓库对话框（名称 + URL）
import { useEffect, useState } from "react";
import { Cloud, LoaderCircle } from "lucide-react";
import { useRepo } from "../stores/repo";

export function RemoteDialog() {
  const open = useRepo((s) => s.remoteDialogOpen);
  const close = useRepo((s) => s.closeRemoteDialog);
  const addRemote = useRepo((s) => s.addRemote);
  const remotes = useRepo((s) => s.remotes);

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(remotes.includes("origin") ? "upstream" : "origin");
    setUrl("");
    setBusy(false);
    setError(null);
  }, [open, remotes]);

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

  if (!open) return null;

  const trimmedName = name.trim();
  const trimmedUrl = url.trim();
  const nameErr = !trimmedName
    ? "远程名不能为空"
    : trimmedName.startsWith("-") || /\s/.test(trimmedName)
      ? "远程名不能含空白或以 - 开头"
      : remotes.includes(trimmedName)
        ? `远程 ${trimmedName} 已存在`
        : null;
  const canSubmit = !nameErr && Boolean(trimmedUrl) && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const err = await addRemote(trimmedName, trimmedUrl);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="添加远程仓库"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="dialog-in w-[440px] rounded-[14px] border border-brd bg-panel p-5 shadow-card">
        <div className="flex items-center gap-2">
          <Cloud size={15} className="text-accent-ink" aria-hidden />
          <h3 className="text-[0.875rem] font-semibold tracking-[-0.01em] text-ink">
            添加远程仓库
          </h3>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-dim">
          为当前仓库关联一个远程地址（<code className="font-mono">git remote add</code>）。
        </p>

        <label className="mt-4 block text-[0.6875rem] text-faint">远程名称</label>
        <input
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          placeholder="origin / upstream"
          disabled={busy}
          className="mt-1 h-9 w-full rounded-lg border border-brd bg-panel2 px-3 font-mono text-xs text-ink outline-none placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
        />

        <label className="mt-3.5 block text-[0.6875rem] text-faint">仓库地址（URL）</label>
        <input
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canSubmit) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git"
          autoFocus
          disabled={busy}
          className="mt-1 h-9 w-full rounded-lg border border-brd bg-panel2 px-3 font-mono text-xs text-ink outline-none placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
        />

        {(nameErr && name.length > 0 ? nameErr : error) && (
          <p className="mt-3 rounded-md border border-bad/20 bg-bad-soft px-2.5 py-2 text-xs text-bad">
            {nameErr && name.length > 0 ? nameErr : error}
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
            添加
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
