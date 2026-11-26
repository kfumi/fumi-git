// 冲突解决弹窗：点改动 tab 冲突组的文件行时打开（统一走弹窗，右栏不再承载冲突视图）。
// 视觉沿用 ui-spec 模态基元（遮罩 rgba(0,0,0,.45) + --panel 面板 + 圆角 10px + shadow-card），
// 不走 DialogHost（那是确认动作流）；内容与选区按路径持久，关了再开不丢。
import { useEffect } from "react";
import { useRepo } from "../stores/repo";
import { ConflictHeaderBar, MergeView3 } from "./MergeView3";

export function ConflictDialog() {
  const open = useRepo((s) => s.conflictDialogOpen);
  const cv = useRepo((s) => s.conflictView);
  const close = useRepo((s) => s.closeConflictDialog);

  // Escape 关闭（捕获阶段，避免内容区焦点拦截）；文件解决/操作结束时 conflictView 清空，弹窗随之消失。
  // 确认框（DialogHost，z 更高）打开时 Escape 归它：两个监听都挂在 window 捕获阶段，
  // 这里先注册会先执行，不挡住的话一次 Escape 会连冲突弹窗一起关掉。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (useRepo.getState().dialog) return;
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  if (!open || !cv) return null;
  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="冲突解决"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex h-[min(820px,88vh)] w-[min(1200px,94vw)] flex-col overflow-hidden rounded-[14px] border border-brd bg-panel shadow-card">
        <ConflictHeaderBar />
        {cv.loading ? (
          <p className="p-4 text-xs text-faint">加载三方内容…</p>
        ) : cv.versions ? (
          <MergeView3 />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="text-xs text-dim">无法按文本解析（可能是二进制文件）</p>
            <p className="text-[0.6875rem] text-faint">
              请用「编辑器打开」手动处理，完成后回来标记已解决。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
