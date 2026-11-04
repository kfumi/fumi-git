// 统一 diff 渲染：行号 + 增删着色（票 04）
import { useMemo } from "react";
import type { CommitDetail } from "../lib/types";

interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** 解析 unified diff 文本；只保留每个文件的 @@ 块（文件头由 FileList 呈现）。 */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  // 文件头（--- / +++）只出现在 hunk 之前；进入 hunk 后的 --- 行是删除内容
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git") || raw.startsWith("index ")) {
      inHunk = false;
      continue;
    }
    if (!inHunk && (raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      continue;
    }
    if (raw.startsWith("@@")) {
      inHunk = true;
      const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldNo = m ? Number(m[1]) : 0;
      newNo = m ? Number(m[2]) : 0;
      out.push({ kind: "hunk", oldNo: null, newNo: null, text: raw });
      continue;
    }
    if (raw.startsWith("+")) {
      out.push({ kind: "add", oldNo: null, newNo: newNo++, text: raw });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", oldNo: oldNo++, newNo: null, text: raw });
    } else if (raw.startsWith("\\")) {
      out.push({ kind: "meta", oldNo: null, newNo: null, text: raw });
    } else {
      out.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: raw });
    }
  }
  return out;
}

const KIND_CLASS: Record<DiffLine["kind"], string> = {
  add: "border-l-add/70 bg-add-bg text-add",
  del: "border-l-del/70 bg-del-bg text-del",
  ctx: "border-l-transparent",
  hunk: "border-l-transparent bg-accent-soft text-accent-ink",
  meta: "border-l-transparent text-faint italic",
};

export function DiffView({ patch }: { patch: string }) {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  return (
    <div className="select-text overflow-hidden rounded-lg border border-brd-soft bg-panel2/40 font-mono text-[0.6875rem] leading-[1.7]">
      <div className="w-fit min-w-full overflow-x-auto">
        {lines.map((l, i) =>
          l.kind === "hunk" ? (
            <div
              key={i}
              className="whitespace-pre border-y border-brd-soft bg-accent-soft px-3 py-0.5 text-[0.625rem] text-accent-ink"
            >
              {l.text}
            </div>
          ) : (
            <div key={i} className={"flex whitespace-pre border-l-2 " + KIND_CLASS[l.kind]}>
              <span className="tnum w-9 shrink-0 select-none border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-right text-[0.625rem] text-faint opacity-70">
                {l.oldNo ?? ""}
              </span>
              <span className="tnum w-9 shrink-0 select-none border-r border-brd-soft/70 bg-panel2/60 pr-1.5 text-right text-[0.625rem] text-faint opacity-70">
                {l.newNo ?? ""}
              </span>
              <span className="pl-2 pr-4">{l.text}</span>
            </div>
          ),
        )}
      </div>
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
  const filePatch = useMemo(() => {
    if (!detail.patch || !selectedFile) return null;
    // 从整段 patch 中截取该文件的段落：按各段头部 `+++ b/<path>` 精确匹配，避免前缀重名错配
    const marker = "diff --git";
    const sections = detail.patch.split(marker).filter((s) => s.trim());
    const hit = sections.find((s) => s.split("\n").some((l) => l === '+++ b/' + selectedFile));
    return hit ? marker + hit : null;
  }, [detail.patch, selectedFile]);

  if (detail.patch === null) {
    return (
      <div className="rounded-lg border border-brd bg-panel2 p-3 text-xs text-faint">
        合并提交 — 无直接文件变更（父提交见上方）
      </div>
    );
  }
  if (!filePatch) return null;
  return <DiffView patch={filePatch} />;
}
