// 增强版 Diff 渲染：行内/并排切换、词级高亮、忽略空白 (-w)、语法高亮、Hunk/行级暂存与丢弃
import { useEffect, useMemo, useState } from "react";
import { Columns2, Rows2, RotateCcw, Plus, Minus, Sparkles, Space } from "lucide-react";
import type { CommitDetail } from "../lib/types";
import {
  buildHunkPatch,
  buildLinesPatch,
  buildSplitRows,
  parseUnifiedPatch,
  type PatchHunk,
  type PatchLine,
} from "../lib/patch";
import { computeWordDiff, type WordSegment } from "../lib/wordDiff";
import { detectLanguage, tokenizeLine, type SyntaxKind, type SyntaxLang } from "../lib/syntax";
import { useRepo } from "../stores/repo";
import { BinaryDiffView, isBinaryPatch } from "./BinaryDiffView";

export interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** 兼容导出：扁平解析 unified diff 文本 */
export function parsePatch(patch: string): DiffLine[] {
  const parsed = parseUnifiedPatch(patch);
  const out: DiffLine[] = [];
  for (const h of parsed.hunks) {
    out.push({ kind: "hunk", oldNo: null, newNo: null, text: h.header });
    for (const l of h.lines) {
      out.push({ kind: l.kind, oldNo: l.oldNo, newNo: l.newNo, text: l.raw });
    }
  }
  return out;
}

const KIND_CLASS: Record<PatchLine["kind"], string> = {
  add: "border-l-add/70 bg-add-bg text-add",
  del: "border-l-del/70 bg-del-bg text-del",
  ctx: "border-l-transparent text-ink",
  meta: "border-l-transparent text-faint italic",
};

const SYN_COLOR: Record<SyntaxKind, string | undefined> = {
  plain: undefined,
  keyword: "var(--syn-kw)",
  string: "var(--syn-str)",
  comment: "var(--syn-cmt)",
  number: "var(--syn-num)",
  type: "var(--syn-type)",
};

/** 对单行代码同时应用词级高亮（背景）与语法高亮（前景） */
function CodeContent({
  text,
  lang,
  wordSegs,
  kind,
}: {
  text: string;
  lang: SyntaxLang;
  wordSegs?: WordSegment[];
  kind: PatchLine["kind"];
}) {
  if (kind === "meta") return <>{text}</>;
  const wordBg =
    kind === "add"
      ? "var(--diff-add-word-bg)"
      : kind === "del"
        ? "var(--diff-del-word-bg)"
        : undefined;

  if (wordSegs && wordSegs.length > 0 && wordBg) {
    return (
      <>
        {wordSegs.map((seg, i) => {
          const toks = tokenizeLine(seg.text, lang);
          const inner = toks.map((t, j) => {
            const color = SYN_COLOR[t.kind];
            return color ? (
              <span key={j} style={{ color }}>
                {t.text}
              </span>
            ) : (
              <span key={j}>{t.text}</span>
            );
          });
          return seg.changed ? (
            <span
              key={i}
              className="rounded-[2px]"
              style={{ backgroundColor: wordBg }}
            >
              {inner}
            </span>
          ) : (
            <span key={i}>{inner}</span>
          );
        })}
      </>
    );
  }

  const toks = tokenizeLine(text, lang);
  return (
    <>
      {toks.map((t, j) => {
        const color = SYN_COLOR[t.kind];
        return color ? (
          <span key={j} style={{ color }}>
            {t.text}
          </span>
        ) : (
          <span key={j}>{t.text}</span>
        );
      })}
    </>
  );
}

/** 预计算 hunk 内相邻 del/add 块的逐行词级差异映射（行索引 → WordSegment[]） */
function computeHunkWordMap(lines: PatchLine[]): Map<number, WordSegment[]> {
  const map = new Map<number, WordSegment[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delIndices: number[] = [];
    while (i < lines.length && lines[i].kind === "del") delIndices.push(i++);
    const addIndices: number[] = [];
    while (i < lines.length && lines[i].kind === "add") addIndices.push(i++);
    const pairs = Math.min(delIndices.length, addIndices.length);
    for (let k = 0; k < pairs; k++) {
      const dIdx = delIndices[k];
      const aIdx = addIndices[k];
      const { oldSegs, newSegs } = computeWordDiff(lines[dIdx].content, lines[aIdx].content);
      map.set(dIdx, oldSegs);
      map.set(aIdx, newSegs);
    }
  }
  return map;
}

export interface DiffViewProps {
  patch: string;
  filePath?: string | null;
  /** 工作区局部暂存模式：提供后在每个 hunk 顶部展示暂存/取消暂存/丢弃按钮并支持行级选中 */
  partialMode?: "unstaged" | "staged";
  /** 是否显示「忽略空白 (-w)」开关（stash 只读 diff 等不支持重拉的场景可关掉） */
  showIgnoreWhitespace?: boolean;
}

export function DiffView({
  patch,
  filePath,
  partialMode,
  showIgnoreWhitespace = true,
}: DiffViewProps) {
  const diffMode = useRepo((s) => s.diffMode);
  const diffWordHighlight = useRepo((s) => s.diffWordHighlight);
  const diffIgnoreWhitespace = useRepo((s) => s.diffIgnoreWhitespace);
  const setDiffMode = useRepo((s) => s.setDiffMode);
  const setDiffWordHighlight = useRepo((s) => s.setDiffWordHighlight);
  const setDiffIgnoreWhitespace = useRepo((s) => s.setDiffIgnoreWhitespace);
  const applyWorktreePatch = useRepo((s) => s.applyWorktreePatch);
  const openDialog = useRepo((s) => s.openDialog);

  const parsed = useMemo(() => parseUnifiedPatch(patch), [patch]);
  const lang = useMemo(() => detectLanguage(filePath), [filePath]);

  // 行级选中：只在一个 hunk 内生效（hunkIdx -> 选中的行下标集合）
  const [selection, setSelection] = useState<{
    hunkIdx: number;
    lines: Set<number>;
    anchor: number;
  } | null>(null);
  const [applying, setApplying] = useState(false);

  // patch 变化后清空行选中
  useEffect(() => {
    setSelection(null);
  }, [patch]);

  const canPartial = Boolean(partialMode) && !diffIgnoreWhitespace && parsed.hunks.length > 0;
  const partialDisabledReason = diffIgnoreWhitespace
    ? "忽略空白（-w）模式下暂不支持分块/行级操作，请先关闭忽略空白"
    : undefined;

  const toggleLineSelect = (hunk: PatchHunk, lineIdx: number, shiftKey: boolean) => {
    if (!canPartial) return;
    const line = hunk.lines[lineIdx];
    if (!line || (line.kind !== "add" && line.kind !== "del")) return;

    setSelection((prev) => {
      if (shiftKey && prev && prev.hunkIdx === hunk.index) {
        const lo = Math.min(prev.anchor, lineIdx);
        const hi = Math.max(prev.anchor, lineIdx);
        const next = new Set(prev.lines);
        for (let i = lo; i <= hi; i++) {
          const k = hunk.lines[i]?.kind;
          if (k === "add" || k === "del") next.add(i);
        }
        return { hunkIdx: hunk.index, lines: next, anchor: prev.anchor };
      }
      if (prev && prev.hunkIdx === hunk.index) {
        const next = new Set(prev.lines);
        if (next.has(lineIdx)) next.delete(lineIdx);
        else next.add(lineIdx);
        return next.size > 0 ? { hunkIdx: hunk.index, lines: next, anchor: lineIdx } : null;
      }
      return { hunkIdx: hunk.index, lines: new Set([lineIdx]), anchor: lineIdx };
    });
  };

  const runApply = async (
    hunkIdx: number,
    cached: boolean,
    reverse: boolean,
    useSelected: boolean,
    toastText: string,
  ) => {
    if (applying) return;
    const p = useSelected && selection && selection.hunkIdx === hunkIdx
      ? buildLinesPatch(parsed, hunkIdx, selection.lines, reverse)
      : buildHunkPatch(parsed, hunkIdx);
    if (!p) return;
    setApplying(true);
    try {
      const ok = await applyWorktreePatch(p, cached, reverse, toastText);
      if (ok) setSelection(null);
    } finally {
      setApplying(false);
    }
  };

  const confirmDiscard = (hunkIdx: number, useSelected: boolean, count?: number) => {
    openDialog({
      title: useSelected ? `丢弃选中的 ${count} 行改动？` : "丢弃该代码块改动？",
      message: "工作区中对应的改动将被永久撤销，无法通过 Git 找回。",
      actions: [
        {
          label: "确认丢弃",
          kind: "danger",
          run: async () => {
            await runApply(
              hunkIdx,
              false,
              true,
              useSelected,
              useSelected ? `已丢弃 ${count} 行改动` : "已丢弃代码块改动",
            );
          },
        },
      ],
    });
  };

  return (
    <div className="overflow-hidden rounded-xl border border-brd bg-bg">
      {/* Diff 控制条：行内/并排 · 词级高亮 · 忽略空白 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-brd-soft bg-panel/70 px-2.5 py-1.5">
        <div className="flex items-center gap-0.5 rounded-md bg-panel2 p-0.5">
          <button
            onClick={() => setDiffMode("unified")}
            className={
              "flex h-5 items-center gap-1 rounded-[4px] px-2 text-[0.65625rem] transition-colors " +
              (diffMode === "unified"
                ? "bg-panel font-medium text-ink shadow-xs"
                : "text-dim hover:text-ink")
            }
            title="行内对比（Unified）"
          >
            <Rows2 size={11} aria-hidden />
            行内
          </button>
          <button
            onClick={() => setDiffMode("split")}
            className={
              "flex h-5 items-center gap-1 rounded-[4px] px-2 text-[0.65625rem] transition-colors " +
              (diffMode === "split"
                ? "bg-panel font-medium text-ink shadow-xs"
                : "text-dim hover:text-ink")
            }
            title="并排对比（Side-by-Side）"
          >
            <Columns2 size={11} aria-hidden />
            并排
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={() => setDiffWordHighlight(!diffWordHighlight)}
            className={
              "flex h-6 items-center gap-1 rounded-md px-2 text-[0.65625rem] transition-colors " +
              (diffWordHighlight
                ? "bg-accent-soft font-medium text-accent-ink"
                : "text-dim hover:bg-hover hover:text-ink")
            }
            title="切换行内词级差异高亮"
          >
            <Sparkles size={10} aria-hidden />
            词级
          </button>
          {showIgnoreWhitespace && (
            <button
              onClick={() => void setDiffIgnoreWhitespace(!diffIgnoreWhitespace)}
              className={
                "flex h-6 items-center gap-1 rounded-md px-2 text-[0.65625rem] transition-colors " +
                (diffIgnoreWhitespace
                  ? "bg-accent-soft font-medium text-accent-ink"
                  : "text-dim hover:bg-hover hover:text-ink")
              }
              title="忽略空白字符差异（git diff -w）"
            >
              <Space size={11} aria-hidden />
              忽略空白
            </button>
          )}
        </div>
      </div>

      {/* Diff 内容区 */}
      <div className="select-text overflow-x-auto font-mono text-[0.6875rem] leading-[1.7]">
        {parsed.hunks.length === 0 ? (
          <div className="p-3 font-sans text-xs text-faint">
            {diffIgnoreWhitespace ? "忽略空白后无差异" : "无文本变更"}
          </div>
        ) : (
          parsed.hunks.map((hunk) => (
            <HunkBlock
              key={hunk.index}
              hunk={hunk}
              mode={diffMode}
              lang={lang}
              wordHighlight={diffWordHighlight}
              partialMode={partialMode}
              canPartial={canPartial}
              partialDisabledReason={partialDisabledReason}
              isNewFile={parsed.isNewFile}
              applying={applying}
              selectedLines={selection?.hunkIdx === hunk.index ? selection.lines : null}
              onToggleLine={(lineIdx, shiftKey) => toggleLineSelect(hunk, lineIdx, shiftKey)}
              onClearSelection={() => setSelection(null)}
              onStage={(useSel) =>
                void runApply(
                  hunk.index,
                  true,
                  false,
                  useSel,
                  useSel ? `已暂存 ${selection?.lines.size ?? 0} 行` : "已暂存代码块",
                )
              }
              onUnstage={(useSel) =>
                void runApply(
                  hunk.index,
                  true,
                  true,
                  useSel,
                  useSel ? `已取消暂存 ${selection?.lines.size ?? 0} 行` : "已取消暂存代码块",
                )
              }
              onDiscard={(useSel) =>
                confirmDiscard(hunk.index, useSel, selection?.lines.size ?? 0)
              }
            />
          ))
        )}
      </div>
    </div>
  );
}

function HunkBlock({
  hunk,
  mode,
  lang,
  wordHighlight,
  partialMode,
  canPartial,
  partialDisabledReason,
  isNewFile,
  applying,
  selectedLines,
  onToggleLine,
  onClearSelection,
  onStage,
  onUnstage,
  onDiscard,
}: {
  hunk: PatchHunk;
  mode: "unified" | "split";
  lang: SyntaxLang;
  wordHighlight: boolean;
  partialMode?: "unstaged" | "staged";
  canPartial: boolean;
  partialDisabledReason?: string;
  isNewFile: boolean;
  applying: boolean;
  selectedLines: Set<number> | null;
  onToggleLine: (lineIdx: number, shiftKey: boolean) => void;
  onClearSelection: () => void;
  onStage: (useSel: boolean) => void;
  onUnstage: (useSel: boolean) => void;
  onDiscard: (useSel: boolean) => void;
}) {
  const wordMap = useMemo(
    () => (wordHighlight ? computeHunkWordMap(hunk.lines) : new Map<number, WordSegment[]>()),
    [hunk.lines, wordHighlight],
  );
  const splitRows = useMemo(
    () => (mode === "split" ? buildSplitRows(hunk.lines) : []),
    [hunk.lines, mode],
  );

  const selCount = selectedLines?.size ?? 0;

  return (
    <div className="min-w-full">
      {/* Hunk 头 + 局部暂存/丢弃操作条 */}
      <div className="flex items-center justify-between gap-2 border-y border-brd-soft bg-accent-soft px-3 py-1 text-[0.625rem] text-accent-ink">
        <span className="truncate whitespace-pre">{hunk.header}</span>
        {partialMode && (
          <div className="flex shrink-0 select-none items-center gap-1 font-sans">
            {selCount > 0 ? (
              <>
                {partialMode === "unstaged" ? (
                  <>
                    <button
                      disabled={!canPartial || applying}
                      title={partialDisabledReason ?? "仅暂存选中的行"}
                      onClick={() => onStage(true)}
                      className="flex h-5 items-center gap-1 rounded-[4px] bg-ok-soft px-1.5 text-[0.625rem] font-medium text-ok transition-colors hover:brightness-110 disabled:opacity-40"
                    >
                      <Plus size={10} aria-hidden />
                      暂存选中行 ({selCount})
                    </button>
                    {!isNewFile && (
                      <button
                        disabled={!canPartial || applying}
                        title={partialDisabledReason ?? "仅丢弃选中的行"}
                        onClick={() => onDiscard(true)}
                        className="flex h-5 items-center gap-1 rounded-[4px] bg-bad-soft px-1.5 text-[0.625rem] font-medium text-bad transition-colors hover:brightness-110 disabled:opacity-40"
                      >
                        <RotateCcw size={10} aria-hidden />
                        丢弃选中行
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    disabled={!canPartial || applying}
                    title={partialDisabledReason ?? "仅取消暂存选中的行"}
                    onClick={() => onUnstage(true)}
                    className="flex h-5 items-center gap-1 rounded-[4px] bg-warn-soft px-1.5 text-[0.625rem] font-medium text-warn transition-colors hover:brightness-110 disabled:opacity-40"
                  >
                    <Minus size={10} aria-hidden />
                    取消暂存选中行 ({selCount})
                  </button>
                )}
                <button
                  onClick={onClearSelection}
                  className="rounded-[4px] px-1.5 py-0.5 text-[0.625rem] text-dim transition-colors hover:bg-hover hover:text-ink"
                >
                  取消选中
                </button>
              </>
            ) : partialMode === "unstaged" ? (
              <>
                <button
                  disabled={!canPartial || applying}
                  title={partialDisabledReason ?? "暂存此代码块（点击行号可选中单行）"}
                  onClick={() => onStage(false)}
                  className="flex h-5 items-center gap-1 rounded-[4px] border border-ok/30 bg-panel/70 px-1.5 text-[0.625rem] font-medium text-ok transition-colors hover:bg-ok-soft disabled:opacity-40"
                >
                  <Plus size={10} aria-hidden />
                  暂存块
                </button>
                {!isNewFile && (
                  <button
                    disabled={!canPartial || applying}
                    title={partialDisabledReason ?? "丢弃此代码块改动"}
                    onClick={() => onDiscard(false)}
                    className="flex h-5 items-center gap-1 rounded-[4px] border border-bad/30 bg-panel/70 px-1.5 text-[0.625rem] font-medium text-bad transition-colors hover:bg-bad-soft disabled:opacity-40"
                  >
                    <RotateCcw size={10} aria-hidden />
                    丢弃块
                  </button>
                )}
              </>
            ) : (
              <button
                disabled={!canPartial || applying}
                title={partialDisabledReason ?? "取消暂存此代码块（点击行号可选中单行）"}
                onClick={() => onUnstage(false)}
                className="flex h-5 items-center gap-1 rounded-[4px] border border-warn/30 bg-panel/70 px-1.5 text-[0.625rem] font-medium text-warn transition-colors hover:bg-warn-soft disabled:opacity-40"
              >
                <Minus size={10} aria-hidden />
                取消暂存块
              </button>
            )}
          </div>
        )}
      </div>

      {/* Unified 模式 */}
      {mode === "unified" ? (
        <div className="w-fit min-w-full">
          {hunk.lines.map((l, idx) => {
            const selectable = canPartial && (l.kind === "add" || l.kind === "del");
            const isSel = Boolean(selectedLines?.has(idx));
            const prefix = l.kind === "meta" ? "" : l.raw.slice(0, 1);
            return (
              <div
                key={idx}
                className={
                  "flex whitespace-pre border-l-2 " +
                  (isSel ? "border-l-accent ring-1 ring-inset ring-accent/30 " : "") +
                  KIND_CLASS[l.kind]
                }
              >
                <span
                  onClick={selectable ? (e) => onToggleLine(idx, e.shiftKey) : undefined}
                  title={selectable ? "点击选中该行进行局部暂存/丢弃（Shift 范围选）" : undefined}
                  className={
                    "tnum flex w-9 shrink-0 select-none items-center justify-end border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-[0.625rem] text-faint opacity-70 " +
                    (selectable ? "cursor-pointer hover:bg-accent-soft hover:text-accent-ink hover:opacity-100 " : "") +
                    (isSel ? "!bg-accent-soft !text-accent-ink !opacity-100" : "")
                  }
                >
                  {l.oldNo ?? ""}
                </span>
                <span
                  onClick={selectable ? (e) => onToggleLine(idx, e.shiftKey) : undefined}
                  title={selectable ? "点击选中该行进行局部暂存/丢弃（Shift 范围选）" : undefined}
                  className={
                    "tnum flex w-9 shrink-0 select-none items-center justify-end border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-[0.625rem] text-faint opacity-70 " +
                    (selectable ? "cursor-pointer hover:bg-accent-soft hover:text-accent-ink hover:opacity-100 " : "") +
                    (isSel ? "!bg-accent-soft !text-accent-ink !opacity-100" : "")
                  }
                >
                  {l.newNo ?? ""}
                </span>
                <span className="pl-2 pr-4">
                  {prefix && <span className="select-none opacity-65">{prefix}</span>}
                  <CodeContent
                    text={l.kind === "meta" ? l.raw : l.content}
                    lang={lang}
                    wordSegs={wordMap.get(idx)}
                    kind={l.kind}
                  />
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        /* Side-by-Side 并排模式 */
        <div className="min-w-[540px]">
          {splitRows.map((row, rIdx) => {
            const left = row.left;
            const right = row.right;
            const leftSelectable = canPartial && left?.kind === "del" && row.leftIdx !== null;
            const rightSelectable = canPartial && right?.kind === "add" && row.rightIdx !== null;
            const leftSel = row.leftIdx !== null && Boolean(selectedLines?.has(row.leftIdx));
            const rightSel = row.rightIdx !== null && Boolean(selectedLines?.has(row.rightIdx));

            let leftWordSegs: WordSegment[] | undefined;
            let rightWordSegs: WordSegment[] | undefined;
            if (wordHighlight && left?.kind === "del" && right?.kind === "add") {
              const wd = computeWordDiff(left.content, right.content);
              leftWordSegs = wd.oldSegs;
              rightWordSegs = wd.newSegs;
            }

            return (
              <div key={rIdx} className="grid grid-cols-2 border-b border-brd-soft/30 last:border-b-0">
                {/* 左侧（旧版本） */}
                <div
                  className={
                    "flex min-w-0 border-r border-brd-soft/80 border-l-2 " +
                    (left
                      ? (leftSel ? "border-l-accent ring-1 ring-inset ring-accent/30 " : "") +
                        KIND_CLASS[left.kind]
                      : "border-l-transparent bg-panel2/30")
                  }
                >
                  <span
                    onClick={
                      leftSelectable
                        ? (e) => onToggleLine(row.leftIdx!, e.shiftKey)
                        : undefined
                    }
                    title={leftSelectable ? "点击选中该行（Shift 范围选）" : undefined}
                    className={
                      "tnum w-8 shrink-0 select-none border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-right text-[0.625rem] text-faint opacity-70 " +
                      (leftSelectable ? "cursor-pointer hover:bg-accent-soft hover:text-accent-ink hover:opacity-100 " : "") +
                      (leftSel ? "!bg-accent-soft !text-accent-ink !opacity-100" : "")
                    }
                  >
                    {left?.oldNo ?? ""}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                    {left ? (
                      <CodeContent
                        text={left.kind === "meta" ? left.raw : left.content}
                        lang={lang}
                        wordSegs={leftWordSegs}
                        kind={left.kind}
                      />
                    ) : (
                      ""
                    )}
                  </span>
                </div>

                {/* 右侧（新版本） */}
                <div
                  className={
                    "flex min-w-0 border-l-2 " +
                    (right
                      ? (rightSel ? "border-l-accent ring-1 ring-inset ring-accent/30 " : "") +
                        KIND_CLASS[right.kind]
                      : "border-l-transparent bg-panel2/30")
                  }
                >
                  <span
                    onClick={
                      rightSelectable
                        ? (e) => onToggleLine(row.rightIdx!, e.shiftKey)
                        : undefined
                    }
                    title={rightSelectable ? "点击选中该行（Shift 范围选）" : undefined}
                    className={
                      "tnum w-8 shrink-0 select-none border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-right text-[0.625rem] text-faint opacity-70 " +
                      (rightSelectable ? "cursor-pointer hover:bg-accent-soft hover:text-accent-ink hover:opacity-100 " : "") +
                      (rightSel ? "!bg-accent-soft !text-accent-ink !opacity-100" : "")
                    }
                  >
                    {right?.newNo ?? ""}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                    {right ? (
                      <CodeContent
                        text={right.kind === "meta" ? right.raw : right.content}
                        lang={lang}
                        wordSegs={rightWordSegs}
                        kind={right.kind}
                      />
                    ) : (
                      ""
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DetailDiff({
  detail,
  selectedFile,
}: {
  detail: CommitDetail;
  selectedFile: string | null;
}) {
  const fileStat = useMemo(
    () => (selectedFile ? detail.files.find((f) => f.path === selectedFile) ?? null : null),
    [detail.files, selectedFile],
  );
  const filePatch = useMemo(() => {
    if (!detail.patch || !selectedFile) return null;
    // 从整段 patch 中截取该文件的段落：按各段头部 `+++ b/<path>` 或 `--- a/<path>` 精确匹配
    const marker = "diff --git";
    const sections = detail.patch.split(marker).filter((s) => s.trim());
    const hit = sections.find((s) =>
      s
        .split("\n")
        .some((l) => l === "+++ b/" + selectedFile || l === "--- a/" + selectedFile),
    );
    return hit ? marker + hit : null;
  }, [detail.patch, selectedFile]);

  if (detail.patch === null) {
    return (
      <div className="rounded-lg border border-brd bg-panel2 p-3 text-xs text-faint">
        合并提交 — 无直接文件变更（父提交见上方）
      </div>
    );
  }
  if (selectedFile && (fileStat?.binary || isBinaryPatch(filePatch))) {
    return (
      <BinaryDiffView
        mode="commit"
        hash={detail.meta.id}
        path={selectedFile}
        oldPath={fileStat?.old_path}
      />
    );
  }
  if (!filePatch) return null;
  return <DiffView patch={filePatch} filePath={selectedFile} />;
}
