// ref 徽章：HEAD / 本地分支 / 远程 / 标签 四种样式（定稿见 ui-spec）。
// 根节点 display:contents —— 徽章直接参与外层 flex-wrap，装不下时逐个换行。
import { Cloud, GitBranch, Tag } from "lucide-react";
import type { CommitEntry } from "../lib/types";
import { classifyRef } from "../lib/refs";
import { useRepo } from "../stores/repo";

export function RefChips({ refs, max }: { refs: CommitEntry["refs"]; max?: number }) {
  const remotes = useRepo((s) => s.remotes);
  if (!refs.length) return null;
  const overflow = max && refs.length > max ? refs.length - max : 0;
  const shown = overflow ? refs.slice(0, max) : refs;
  return (
    <span className="contents">
      {shown.map((r) => {
        switch (classifyRef(r, remotes)) {
          case "head":
            return (
              <span
                key={r}
                className="flex h-[17px] shrink-0 items-center gap-1 rounded-[4px] bg-accent px-[6px] text-[0.59375rem] font-semibold tracking-wide text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)]"
              >
                HEAD
              </span>
            );
          case "remote":
            return (
              <span
                key={r}
                className="flex h-[17px] shrink-0 items-center gap-1 rounded-[4px] border border-brd bg-panel2/60 px-[6px] font-mono text-[0.59375rem] text-dim"
                title="远程分支"
              >
                <Cloud size={9} aria-hidden className="text-faint" />
                {r}
              </span>
            );
          case "tag":
            return (
              <span
                key={r}
                className="flex h-[17px] shrink-0 items-center gap-1 rounded-[4px] bg-warn-soft px-[6px] font-mono text-[0.59375rem] text-warn"
              >
                <Tag size={9} aria-hidden />
                {r.slice(4)}
              </span>
            );
          default:
            return (
              <span
                key={r}
                className="flex h-[17px] shrink-0 items-center gap-1 rounded-[4px] bg-accent-soft px-[6px] font-mono text-[0.59375rem] font-medium text-accent-ink"
              >
                <GitBranch size={9} aria-hidden />
                {r}
              </span>
            );
        }
      })}
      {overflow > 0 && (
        <span
          className="flex h-[17px] shrink-0 items-center rounded-[4px] border border-brd px-[5px] font-mono text-[0.59375rem] text-faint"
          title={`其余 ${overflow} 个引用：${refs.slice(max).join("、")}`}
        >
          +{overflow}
        </span>
      )}
    </span>
  );
}
