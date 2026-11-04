// 中栏：改动 / 历史 双 tab（GitHub Desktop 式）。历史默认——提交图谱是主角
import { FileDiff, GitBranch } from "lucide-react";
import { useRepo } from "../stores/repo";
import { GraphList } from "./GraphList";
import { ChangesPanel } from "./StagePanel";

export function MainArea() {
  const tab = useRepo((s) => s.mainTab);
  const setMainTab = useRepo((s) => s.setMainTab);
  const commitCount = useRepo((s) => s.commits.length);
  const logDone = useRepo((s) => s.logDone);
  const changeCount = useRepo((s) =>
    s.status ? s.status.staged.length + s.status.unstaged.length + s.status.unmerged.length : 0,
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="etched flex h-10 shrink-0 items-stretch gap-1 border-b border-brd bg-panel px-2.5">
        <TabBtn
          active={tab === "changes"}
          onClick={() => setMainTab("changes")}
          icon={<FileDiff size={13} aria-hidden />}
          label="改动"
          count={changeCount}
        />
        <TabBtn
          active={tab === "history"}
          onClick={() => setMainTab("history")}
          icon={<GitBranch size={13} aria-hidden />}
          label="历史"
          count={logDone ? commitCount : `${commitCount}+`}
        />
      </div>
      <div className="min-h-0 flex-1">
        {/* 两个 tab 都保持挂载：切回历史不丢图谱滚动位置 */}
        <div className={tab === "history" ? "h-full" : "hidden"}>
          <GraphList />
        </div>
        <div className={tab === "changes" ? "h-full" : "hidden"}>
          <ChangesPanel />
        </div>
      </div>
    </div>
  );
}

function TabBtn({
  active,
  onClick,
  icon,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  /** 计数；历史 tab 在未加载完时传「200+」表示还有更多 */
  count: number | string;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={
        "relative flex items-center gap-1.5 px-2.5 text-xs transition-colors " +
        (active ? "font-semibold text-ink" : "text-dim hover:text-ink")
      }
    >
      <span className={active ? "text-accent-ink" : "text-faint"}>{icon}</span>
      {label}
      <span
        className={
          "tnum font-mono text-[0.625rem] font-normal " +
          (active ? "text-accent-ink" : "text-faint")
        }
      >
        {count}
      </span>
      {/* 底部 2px 朱砂下划线：编辑器式 tab，比药丸底色更克制 */}
      {active && (
        <span
          aria-hidden
          className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-accent"
        />
      )}
    </button>
  );
}
