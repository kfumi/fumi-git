// 顶部多仓库标签页栏：快速切换已打开的多个仓库，各自保留滚动位置、筛选条件与提交草稿
import { FolderGit2, Plus, X } from "lucide-react";
import { useRepo } from "../stores/repo";

export function RepoTabBar() {
  const meta = useRepo((s) => s.meta);
  const summary = useRepo((s) => s.summary);
  const openTabs = useRepo((s) => s.openTabs);
  const switchTab = useRepo((s) => s.switchTab);
  const closeTab = useRepo((s) => s.closeTab);
  const pickAndOpenRepo = useRepo((s) => s.pickAndOpenRepo);

  if (!meta || openTabs.length === 0) return null;

  return (
    <div className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-brd bg-bg">
      {openTabs.map((tab) => {
        const active = tab.path === meta.path;
        const branch = active ? (summary?.branch ?? meta.branch) : tab.branch;
        return (
          <div
            key={tab.path}
            onMouseDown={(e) => {
              // 中键关闭标签页
              if (e.button === 1) {
                e.preventDefault();
                void closeTab(tab.path);
              }
            }}
            className={
              "group flex max-w-[240px] shrink-0 items-center border-r border-brd-soft pl-3 pr-1.5 text-xs transition-colors " +
              (active
                ? "bg-panel text-ink shadow-[inset_0_2px_0_var(--accent)]"
                : "text-dim hover:bg-panel/60 hover:text-ink")
            }
          >
            <button
              type="button"
              onClick={() => void switchTab(tab.path)}
              title={`${tab.name} — ${tab.path}`}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left"
            >
              <FolderGit2
                size={12}
                aria-hidden
                className={active ? "shrink-0 text-accent-ink" : "shrink-0 text-faint"}
              />
              <span className="truncate font-medium">{tab.name}</span>
              {branch && (
                <span className="max-w-[80px] shrink-0 truncate rounded bg-panel2 px-1 py-0.5 font-mono text-[0.5625rem] text-faint">
                  {branch.startsWith("(HEAD") ? "HEAD" : branch}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void closeTab(tab.path);
              }}
              title="关闭标签页"
              aria-label={`关闭仓库 ${tab.name}`}
              className={
                "ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink " +
                (active ? "opacity-70 hover:opacity-100" : "opacity-0 group-hover:opacity-100")
              }
            >
              <X size={11} aria-hidden />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => void pickAndOpenRepo()}
        title="打开另一个仓库到新标签页…"
        aria-label="打开新仓库标签页"
        className="flex h-full w-9 shrink-0 items-center justify-center text-faint transition-colors hover:bg-hover hover:text-ink"
      >
        <Plus size={13} aria-hidden />
      </button>
    </div>
  );
}
