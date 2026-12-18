// 通用对话框宿主（ui-spec §4）：渲染 store 的 dialog 槽位。
// 确认 / 多选去向（脏树拦截）/ 输入表单统一走这一个组件；Escape = 取消，Enter = 首个主/危险动作。
import { useEffect, useRef, useState } from "react";
import { useRepo } from "../stores/repo";
import type { DialogDesc } from "../stores/repo";

export function DialogHost() {
  const desc = useRepo((s) => s.dialog);
  const closeDialog = useRepo((s) => s.closeDialog);
  if (!desc) return null;
  return <DialogPanel key={desc.title + desc.actions.length} desc={desc} onClose={closeDialog} />;
}

function DialogPanel({ desc, onClose }: { desc: DialogDesc; onClose: () => void }) {
  const [input, setInput] = useState(desc.input?.initial ?? "");
  const [checked, setChecked] = useState(desc.checkbox?.initial ?? false);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const primary = desc.actions.find((a) => a.kind === "primary");

  // 输入即时校验（表单场景）；submit 错误单独展示，二者取先
  const [inputError, setInputError] = useState<string | null>(
    desc.input?.validate?.(desc.input?.initial ?? "") ?? null,
  );
  const error = inputError ?? submitError;

  useEffect(() => {
    if (desc.input) (desc.input.multiline ? areaRef.current : inputRef.current)?.select();
  }, [desc.input]);

  const run = async (action: DialogDesc["actions"][number]) => {
    if (busy || inputError) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await action.run(input, checked);
      if (r === false) return;
      if (typeof r === "string") {
        setSubmitError(r);
        return;
      }
      onClose();
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      } else if (e.key === "Enter" && primary && !(e.target instanceof HTMLTextAreaElement)) {
        // Enter 只绑定主动作，不绑定危险动作（多选/危险确认需显式点击）
        e.preventDefault();
        void run(primary);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desc, input, checked, busy, inputError]);

  return (
    <div
      // z-70：必须高于 ConflictDialog / SettingsDialog / WorktreeDialog 的 z-60。
      // 确认框会在这些弹窗**之上**发起（冲突弹窗里点「应用」触发外部修改确认就是这种），
      // 低于它们就会被完全遮住，看起来像按钮没反应。
      className="overlay-in fixed inset-0 z-[70] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog-in max-h-[70vh] w-[410px] overflow-y-auto rounded-2xl border border-brd bg-panel/95 p-5 shadow-card backdrop-blur-xl">
        <h3 className="text-[0.875rem] font-semibold tracking-[-0.01em] text-ink">{desc.title}</h3>
        {desc.message && (
          <p className="mt-2 text-xs leading-relaxed text-dim">{desc.message}</p>
        )}
        {desc.files && desc.files.length > 0 && (
          <div className="mt-3 max-h-[40vh] overflow-y-auto rounded-lg border border-brd-soft bg-panel2 p-2.5">
            {desc.files.map((f) => (
              <div key={f} className="truncate py-1 font-mono text-[0.6875rem] text-dim">
                {f}
              </div>
            ))}
          </div>
        )}
        {desc.input && !desc.input.multiline && (
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setSubmitError(null);
              setInputError(desc.input?.validate?.(e.target.value) ?? null);
            }}
            placeholder={desc.input.placeholder}
            className="mt-3 h-9 w-full rounded-lg border border-brd bg-panel2 px-3 text-xs text-ink outline-none transition-colors placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
          />
        )}
        {desc.input?.multiline && (
          <textarea
            ref={areaRef}
            value={input}
            rows={5}
            onChange={(e) => {
              setInput(e.target.value);
              setSubmitError(null);
              setInputError(desc.input?.validate?.(e.target.value) ?? null);
            }}
            placeholder={desc.input.placeholder}
            className="mt-3 w-full resize-y rounded-lg border border-brd bg-panel2 p-3 font-mono text-xs leading-relaxed text-ink outline-none transition-colors placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
          />
        )}
        {desc.checkbox && (
          <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-xs text-dim">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            {desc.checkbox.label}
          </label>
        )}
        {error && (
          <p className="mt-2.5 rounded-md border border-bad/20 bg-bad-soft px-2.5 py-2 text-xs leading-relaxed text-bad">
            {error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          {desc.actions.map((a, i) => (
            <button
              key={i}
              disabled={busy}
              onClick={() => void run(a)}
              className={
                "whitespace-nowrap " +
                (a.kind === "primary"
                  ? "btn-primary"
                  : a.kind === "danger"
                    ? "btn-danger"
                    : "btn-ghost") +
                (busy ? " pointer-events-none opacity-60" : "")
              }
            >
              {a.label}
            </button>
          ))}
          {desc.cancelLabel !== null && (
            <button className="btn-ghost whitespace-nowrap" disabled={busy} onClick={onClose}>
              {desc.cancelLabel ?? "取消"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
