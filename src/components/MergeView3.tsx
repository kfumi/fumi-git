// 三栏合并视图（我方 | 结果 | 对方）—— 冲突解决弹窗的唯一主体（右栏不再承载冲突视图）。
// 数据源：store 的 conflictView（三方版本）+ conflictChoices（选区）；选区即写工作区（不 add）。
// 布局：每个区域一张三列网格、列模板一致 → 跨区域列对齐；单一滚动容器，免滚动同步。
// clean 区默认无底色（仅一侧改动的结果列给 accent 淡底提示来源）；冲突区三方 bad-soft 打底，
// 我方列 del 色、对方列 add 色，中央列未决显示占位、已决显示所选内容。
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Check, ChevronDown, ChevronUp, FileEdit, Sparkles, Square, X } from "lucide-react";
import { useRepo } from "../stores/repo";
import { aiReady, useAi } from "../stores/ai";
import { useAppearance } from "../appearance";
import { aiConflictEligibility, choiceLabel } from "../lib/aiConflict";
import {
  merge3,
  regionResultLines,
  type ConflictRegion,
  type MergeChoice,
  type MergeRegion,
} from "../lib/merge3";
import type { ConflictSuggestion } from "../lib/types";

/** 头部工具条：冲突徽标 + 路径 + 文件级动作 + 关闭弹窗 */
export function ConflictHeaderBar() {
  const cv = useRepo((s) => s.conflictView);
  const resolveTakeFlow = useRepo((s) => s.resolveTakeFlow);
  const markResolvedFlow = useRepo((s) => s.markResolvedFlow);
  const openConflictInEditor = useRepo((s) => s.openConflictInEditor);
  const closeConflictDialog = useRepo((s) => s.closeConflictDialog);
  if (!cv) return null;
  return (
    <div className="etched flex h-10 shrink-0 items-center gap-2 border-b border-brd bg-panel px-3">
      <span className="rounded-[4px] bg-bad-soft px-1.5 py-0.5 font-mono text-[0.5625rem] font-medium tracking-wide text-bad">
        冲突
      </span>
      <span className="truncate font-mono text-[0.6875rem]" title={cv.path}>
        {cv.path}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
          title="整个文件采用我方版本并标记已解决"
          onClick={() => void resolveTakeFlow(cv.path, true)}
        >
          <ArrowLeftRight size={11} aria-hidden />
          采用我方
        </button>
        <button
          className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
          title="整个文件采用对方版本并标记已解决"
          onClick={() => void resolveTakeFlow(cv.path, false)}
        >
          <ArrowLeftRight size={11} aria-hidden className="rotate-180" />
          采用对方
        </button>
        <button
          className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
          title="在系统默认应用中打开，手动编辑后回来标记已解决"
          onClick={() => void openConflictInEditor(cv.path)}
        >
          <FileEdit size={11} aria-hidden />
          编辑器打开
        </button>
        <button
          className="btn-primary !h-6 !px-2 text-[0.65625rem]"
          title="把该文件加入暂存区，标记冲突已解决"
          onClick={() => void markResolvedFlow(cv.path)}
        >
          <Check size={11} aria-hidden />
          标记已解决
        </button>
        <button
          onClick={closeConflictDialog}
          aria-label="关闭冲突解决弹窗"
          className="ml-1 rounded-md p-1 text-faint transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}

/** 三栏主体：冲突导航条 + 滚动区。 */
export function MergeView3() {
  const cv = useRepo((s) => s.conflictView);
  const choicesMap = useRepo((s) => s.conflictChoices);
  const choose = useRepo((s) => s.chooseConflictSide);
  const suggestionsMap = useRepo((s) => s.conflictSuggestions);
  const conflictAi = useRepo((s) => s.conflictAi);
  const suggestAi = useRepo((s) => s.suggestConflictAi);
  const applySuggestions = useRepo((s) => s.applyConflictSuggestions);
  const discardSuggestions = useRepo((s) => s.discardConflictSuggestions);
  const cancelAi = useRepo((s) => s.cancelConflictAi);
  const aiConfig = useAi((s) => s.config);
  const openSettings = useAppearance((s) => s.openSettings);
  const file = useMemo(
    () =>
      cv?.merged ??
      (cv?.versions ? merge3(cv.versions.base, cv.versions.ours, cv.versions.theirs) : null),
    [cv?.merged, cv?.versions],
  );
  const conflicts = useMemo(
    () => file?.regions.filter((r): r is ConflictRegion => r.kind === "conflict") ?? [],
    [file],
  );
  const [cur, setCur] = useState(0);
  const regionRefs = useRef(new Map<number, HTMLDivElement>());

  if (!cv || !file) return null;
  const pathChoices = choicesMap[cv.path] ?? {};
  const resolved = conflicts.filter((c) => pathChoices[c.index]).length;
  const focusIndex = conflicts.length > 0 ? conflicts[Math.min(cur, conflicts.length - 1)].index : -1;
  const suggestions = suggestionsMap[cv.path] ?? [];
  const eligible = aiConflictEligibility(file);
  const aiOn = aiReady(aiConfig);
  const generating = conflictAi.loading && conflictAi.path === cv.path;
  const anyLoading = conflictAi.loading;
  const suggestionByIndex = new Map(suggestions.map((s) => [s.index, s]));

  // 结果列各行号：随选区变化（两者都要会变长），逐区累计
  const resultStarts: number[] = [];
  let acc = 1;
  for (const r of file.regions) {
    resultStarts.push(acc);
    acc += regionResultLines(r, r.kind === "conflict" ? pathChoices[r.index] : undefined).length;
  }

  const goto = (i: number) => {
    if (conflicts.length === 0) return;
    const t = ((i % conflicts.length) + conflicts.length) % conflicts.length;
    setCur(t);
    regionRefs.current.get(conflicts[t].index)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-brd px-3 text-[0.65625rem]">
        {conflicts.length === 0 ? (
          <span className="text-faint">没有冲突区，改动已全部自动合并</span>
        ) : (
          <>
            <span className="font-medium text-bad">
              冲突 {Math.min(cur + 1, conflicts.length)}/{conflicts.length}
            </span>
            <span className="text-faint">
              已解决 {resolved}/{conflicts.length}
            </span>
          </>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <button
            className="icon-btn disabled:opacity-40"
            aria-label="上一个冲突"
            disabled={conflicts.length === 0}
            onClick={() => goto(cur - 1)}
          >
            <ChevronUp size={13} aria-hidden />
          </button>
          <button
            className="icon-btn disabled:opacity-40"
            aria-label="下一个冲突"
            disabled={conflicts.length === 0}
            onClick={() => goto(cur + 1)}
          >
            <ChevronDown size={13} aria-hidden />
          </button>
        </div>
      </div>
      {conflicts.length > 0 && (
        <ConflictAiBar
          path={cv.path}
          eligible={eligible}
          aiOn={aiOn}
          generating={generating}
          anyLoading={anyLoading}
          suggestionCount={suggestions.length}
          onSuggest={() => {
            if (!aiOn) openSettings();
            else void suggestAi(cv.path);
          }}
          onCancel={() => void cancelAi()}
          onApply={() => void applySuggestions(cv.path)}
          onDiscard={() => discardSuggestions(cv.path)}
        />
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="min-w-[680px] pb-2">
          {file.regions.map((r, i) =>
            r.kind === "clean" ? (
              <CleanRegionBlock key={i} region={r} resultStart={resultStarts[i]} />
            ) : (
              <ConflictRegionBlock
                key={i}
                region={r}
                resultStart={resultStarts[i]}
                choice={pathChoices[r.index]}
                suggestion={suggestionByIndex.get(r.index)}
                focused={r.index === focusIndex}
                oursMissing={file.oursMissing}
                theirsMissing={file.theirsMissing}
                onChoose={(idx, ch) => void choose(cv.path, idx, ch)}
                refCb={(el) => {
                  if (el) regionRefs.current.set(r.index, el);
                  else regionRefs.current.delete(r.index);
                }}
              />
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * AI 建议条：生成入口 + 审阅动作。
 *
 * 刻意把「生成」和「应用」分成两步：建议只进内存，用户看得到每个区选了哪侧、
 * 为什么这么选，点「应用」才写盘。这样丢弃建议不需要任何 git 操作，
 * 也不会出现「模型静默重写了文件」这种事后无法重建心智模型的情况。
 */
function ConflictAiBar({
  path,
  eligible,
  aiOn,
  generating,
  anyLoading,
  suggestionCount,
  onSuggest,
  onCancel,
  onApply,
  onDiscard,
}: {
  path: string;
  eligible: { ok: true } | { ok: false; reason: string };
  aiOn: boolean;
  generating: boolean;
  anyLoading: boolean;
  suggestionCount: number;
  onSuggest: () => void;
  onCancel: () => void;
  onApply: () => void;
  onDiscard: () => void;
}) {
  const disabled = !eligible.ok;
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-brd bg-panel2/50 px-3 text-[0.65625rem]">
      <Sparkles size={11} aria-hidden className="shrink-0 text-accent-ink" />
      <span className="shrink-0 text-dim">AI 建议</span>
      {!eligible.ok ? (
        <span className="min-w-0 truncate text-faint" title={eligible.reason}>
          {eligible.reason}
        </span>
      ) : generating ? (
        <span className="min-w-0 truncate text-faint">正在生成建议…（可随时停止）</span>
      ) : suggestionCount > 0 ? (
        <span className="min-w-0 truncate text-faint">
          已生成 {suggestionCount} 条建议，逐区核对后再应用
        </span>
      ) : (
        <span className="min-w-0 truncate text-faint">
          让模型为每个冲突区选一侧；结果只作建议，不会自动写盘
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {generating ? (
          <button
            className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
            title="停止生成"
            onClick={onCancel}
          >
            <Square size={10} aria-hidden />
            停止
          </button>
        ) : (
          <button
            className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
            title={
              !aiOn
                ? "AI 未配置，点击打开设置"
                : disabled
                  ? eligible.reason
                  : suggestionCount > 0
                    ? "重新生成建议（会覆盖当前这批）"
                    : "为这个文件的全部冲突区生成取舍建议"
            }
            disabled={aiOn && (disabled || anyLoading)}
            onClick={onSuggest}
          >
            <Sparkles size={11} aria-hidden />
            {suggestionCount > 0 ? "重新生成" : "生成建议"}
          </button>
        )}
        {suggestionCount > 0 && !generating && (
          <>
            <button
              className="btn-primary !h-6 !px-2 text-[0.65625rem]"
              title="把建议写入工作区文件（不会自动标记已解决）"
              onClick={onApply}
            >
              <Check size={11} aria-hidden />
              应用
            </button>
            <button
              className="btn-ghost !h-6 !px-2 text-[0.65625rem]"
              title={`丢弃这个文件的 AI 建议（不影响已选区）`}
              onClick={onDiscard}
            >
              丢弃
            </button>
          </>
        )}
      </div>
      {/* path 只用于 title，避免长路径撑开条 */}
      <span className="sr-only">{path}</span>
    </div>
  );
}

function CleanRegionBlock({
  region,
  resultStart,
}: {
  region: Extract<MergeRegion, { kind: "clean" }>;
  resultStart: number;
}) {
  const rows = Math.max(region.lines.length, region.ours.lines.length, region.theirs.lines.length);
  // 仅一侧改动时给结果列淡底：提示这段是自动合并进来的
  const hint = region.changedBy === "ours" || region.changedBy === "theirs";
  return (
    <div className="grid grid-cols-3">
      {Array.from({ length: rows }, (_, row) => (
        <Fragment key={row}>
          <LineCell
            num={row < region.ours.lines.length ? region.ours.start + row : null}
            text={region.ours.lines[row]}
          />
          <LineCell
            num={resultStart + row}
            text={region.lines[row]}
            cellClass={hint ? "bg-accent-soft/50" : undefined}
          />
          <LineCell
            num={row < region.theirs.lines.length ? region.theirs.start + row : null}
            text={region.theirs.lines[row]}
          />
        </Fragment>
      ))}
    </div>
  );
}

function ConflictRegionBlock({
  region,
  resultStart,
  choice,
  focused,
  oursMissing,
  theirsMissing,
  suggestion,
  onChoose,
  refCb,
}: {
  region: ConflictRegion;
  resultStart: number;
  choice: MergeChoice | undefined;
  focused: boolean;
  oursMissing: boolean;
  theirsMissing: boolean;
  /** AI 对这一区的建议；未生成时为 undefined */
  suggestion: ConflictSuggestion | undefined;
  onChoose: (index: number, choice: MergeChoice) => void;
  refCb: (el: HTMLDivElement | null) => void;
}) {
  const chosen = choice ? regionResultLines(region, choice) : null;
  const rows = Math.max(region.ours.lines.length, region.theirs.lines.length, chosen?.length ?? 0, 1);
  const chosenLabel = choice ? choiceLabel(choice) : "";
  // 建议只在「还没采纳」时提示：已选区与建议一致就不再打扰
  const showSuggestion = !!suggestion && suggestion.choice !== choice;
  return (
    <div
      ref={refCb}
      className={`bg-bad-soft ${focused ? "ring-1 ring-inset ring-bad/40" : ""}`}
    >
      {/* 操作条：左「采用我方」· 中央状态（未决时给「两者都要」）· 右「采用对方」 */}
      <div className="grid grid-cols-3 items-center border-b border-bad/25 bg-panel2/70 text-[0.65625rem]">
        <button
          className="justify-self-start whitespace-nowrap rounded px-1.5 py-0.5 text-accent-ink transition-colors hover:bg-hover"
          title="这一区采用我方内容"
          onClick={() => onChoose(region.index, "ours")}
        >
          采用我方 →
        </button>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <span className="whitespace-nowrap font-medium text-bad">冲突 {region.index + 1}</span>
          {choice ? (
            <span className="whitespace-nowrap text-faint">已采用{chosenLabel}</span>
          ) : (
            <button
              className="whitespace-nowrap rounded px-1.5 py-0.5 text-accent-ink transition-colors hover:bg-hover"
              title="保留双方内容（我方在前）"
              onClick={() => onChoose(region.index, "both")}
            >
              两者都要
            </button>
          )}
        </div>
        <button
          className="justify-self-end whitespace-nowrap rounded px-1.5 py-0.5 text-accent-ink transition-colors hover:bg-hover"
          title="这一区采用对方内容"
          onClick={() => onChoose(region.index, "theirs")}
        >
          ← 采用对方
        </button>
      </div>
      {showSuggestion && (
        // 建议条：AI 的取舍只作为「提示 + 一键采纳」，不自动改变选区
        <div className="flex items-start gap-2 border-b border-bad/20 bg-accent-soft/40 px-2 py-1 text-[0.625rem]">
          <Sparkles size={10} aria-hidden className="mt-0.5 shrink-0 text-accent-ink" />
          <span className="shrink-0 text-accent-ink">
            建议采用{choiceLabel(suggestion.choice)}
          </span>
          {suggestion.reason && (
            <span className="min-w-0 flex-1 text-dim">{suggestion.reason}</span>
          )}
          <button
            className="shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-accent-ink transition-colors hover:bg-hover"
            title={`采纳建议：采用${choiceLabel(suggestion.choice)}`}
            onClick={() => onChoose(region.index, suggestion.choice)}
          >
            采纳
          </button>
        </div>
      )}
      <div className="grid grid-cols-3">
        {/* 我方列（显式定位：中央列可能纵向跨行） */}
        {oursMissing ? (
          <MissingCell column={1} rows={rows} text="（我方没有此文件）" />
        ) : (
          region.ours.lines.map((line, row) => (
            <div key={`o${row}`} style={{ gridColumn: 1, gridRow: row + 1 }}>
              <LineCell num={region.ours.start + row} text={line} cellClass="bg-del-bg" textClass="text-del" />
            </div>
          ))
        )}
        {/* 中央结果列 */}
        {chosen ? (
          <div
            style={{ gridColumn: 2, gridRow: `1 / span ${rows}` }}
            className="min-w-0 border-x border-bad/25 bg-ok/5"
          >
            {chosen.map((line, row) => (
              <div key={row} className="flex">
                <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[0.625rem] leading-[1.55] text-faint tnum">
                  {resultStart + row}
                </span>
                <span className="min-w-0 flex-1 select-text whitespace-pre-wrap break-all pr-2 font-mono text-[0.71875rem] leading-[1.55] text-dim">
                  {line || "\u00A0"}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div
            style={{ gridColumn: 2, gridRow: `1 / span ${rows}` }}
            className="flex flex-col items-center justify-center gap-0.5 border-x border-bad/25 bg-panel2/60 px-3 text-center"
          >
            <span className="text-[0.65625rem] font-medium text-bad">未解决</span>
            <span className="text-[0.625rem] text-faint">在上方选一侧，或两者都要</span>
          </div>
        )}
        {/* 对方列 */}
        {theirsMissing ? (
          <MissingCell column={3} rows={rows} text="（对方没有此文件）" />
        ) : (
          region.theirs.lines.map((line, row) => (
            <div key={`t${row}`} style={{ gridColumn: 3, gridRow: row + 1 }}>
              <LineCell num={region.theirs.start + row} text={line} cellClass="bg-add-bg" textClass="text-add" />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function MissingCell({ column, rows, text }: { column: 1 | 3; rows: number; text: string }) {
  return (
    <div
      style={{ gridColumn: column, gridRow: `1 / span ${rows}` }}
      className="flex items-center justify-center border-x border-bad/25 px-3"
    >
      <span className="text-[0.65625rem] text-faint">{text}</span>
    </div>
  );
}

function LineCell({
  num,
  text,
  cellClass,
  textClass,
}: {
  num: number | null;
  text: string | undefined;
  cellClass?: string;
  textClass?: string;
}) {
  return (
    <div className={`flex min-w-0 ${cellClass ?? ""}`}>
      <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[0.625rem] leading-[1.55] text-faint tnum">
        {num ?? ""}
      </span>
      <span
        className={`min-w-0 flex-1 select-text overflow-hidden whitespace-pre-wrap break-all pr-2 font-mono text-[0.71875rem] leading-[1.55] ${textClass ?? "text-dim"}`}
      >
        {text || "\u00A0"}
      </span>
    </div>
  );
}

/**
 * 冲突解决弹窗：点改动 tab 冲突组的文件行时打开（合并原 ConflictDialog 浅壳）。
 * 内容与选区按路径持久，关了再开不丢。
 */
export function ConflictDialog() {
  const open = useRepo((s) => s.conflictDialogOpen);
  const cv = useRepo((s) => s.conflictView);
  const close = useRepo((s) => s.closeConflictDialog);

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
