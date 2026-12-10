// Unified diff 结构化解析 + Hunk/行级局部 patch 构造 + Side-by-Side 行配对（纯函数）

export interface PatchLine {
  kind: "add" | "del" | "ctx" | "meta";
  oldNo: number | null;
  newNo: number | null;
  /** 原始行文本（含首字符 + / - / 空格，或 \ No newline...） */
  raw: string;
  /** 去掉首字符后的代码内容（meta 行保持原样） */
  content: string;
}

export interface PatchHunk {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchLine[];
}

export interface ParsedFilePatch {
  /** 文件头行（diff --git / index / new file mode / --- / +++ 等） */
  headerLines: string[];
  isNewFile: boolean;
  isDeletedFile: boolean;
  hunks: PatchHunk[];
}

export interface SplitRow {
  left: PatchLine | null;
  right: PatchLine | null;
  /** 原始 hunk 内行号索引，供行级选中 */
  leftIdx: number | null;
  rightIdx: number | null;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * 解析单文件（或多文件合并）unified diff 文本为结构化 hunk 列表。
 * 单文件场景（如 get_worktree_diff）直接保留文件头，供局部 patch 构造复用。
 */
export function parseUnifiedPatch(patch: string): ParsedFilePatch {
  const headerLines: string[] = [];
  const hunks: PatchHunk[] = [];
  let isNewFile = false;
  let isDeletedFile = false;

  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  // git diff 末尾常带一个尾部空行，避免把它当成多余的 ctx 空行
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let current: PatchHunk | null = null;
  let oldNo = 0;
  let newNo = 0;

  for (const raw of rawLines) {
    if (
      raw.startsWith("diff --git") ||
      raw.startsWith("index ") ||
      raw.startsWith("old mode ") ||
      raw.startsWith("new mode ") ||
      raw.startsWith("new file mode ") ||
      raw.startsWith("deleted file mode ") ||
      raw.startsWith("similarity index ") ||
      raw.startsWith("rename from ") ||
      raw.startsWith("rename to ") ||
      raw.startsWith("copy from ") ||
      raw.startsWith("copy to ")
    ) {
      current = null;
      if (raw.startsWith("new file mode ")) isNewFile = true;
      if (raw.startsWith("deleted file mode ")) isDeletedFile = true;
      headerLines.push(raw);
      continue;
    }

    if (!current && (raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      if (raw === "--- /dev/null") isNewFile = true;
      if (raw === "+++ /dev/null") isDeletedFile = true;
      headerLines.push(raw);
      continue;
    }

    const m = raw.match(HUNK_RE);
    if (m) {
      oldNo = Number(m[1]);
      const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
      newNo = Number(m[3]);
      const newCount = m[4] !== undefined ? Number(m[4]) : 1;
      current = {
        index: hunks.length,
        header: raw,
        oldStart: oldNo,
        oldCount,
        newStart: newNo,
        newCount,
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) continue;

    if (raw.startsWith("+")) {
      current.lines.push({
        kind: "add",
        oldNo: null,
        newNo: newNo++,
        raw,
        content: raw.slice(1),
      });
    } else if (raw.startsWith("-")) {
      current.lines.push({
        kind: "del",
        oldNo: oldNo++,
        newNo: null,
        raw,
        content: raw.slice(1),
      });
    } else if (raw.startsWith("\\")) {
      current.lines.push({
        kind: "meta",
        oldNo: null,
        newNo: null,
        raw,
        content: raw,
      });
    } else {
      current.lines.push({
        kind: "ctx",
        oldNo: oldNo++,
        newNo: newNo++,
        raw: raw.startsWith(" ") ? raw : " " + raw,
        content: raw.startsWith(" ") ? raw.slice(1) : raw,
      });
    }
  }

  return { headerLines, isNewFile, isDeletedFile, hunks };
}

/** 规范化文件头：只保留 `git apply` 需要的头行（过滤掉多文件无关行）。 */
function cleanFileHeader(headerLines: string[]): string[] {
  // 对单文件 diff，保留 diff --git / --- / +++ 及 mode 行即可
  return headerLines.filter(
    (l) =>
      l.startsWith("diff --git") ||
      l.startsWith("new file mode ") ||
      l.startsWith("deleted file mode ") ||
      l.startsWith("old mode ") ||
      l.startsWith("new mode ") ||
      l.startsWith("--- ") ||
      l.startsWith("+++ "),
  );
}

/** 构造单个完整 hunk 的可应用 patch 文本 */
export function buildHunkPatch(parsed: ParsedFilePatch, hunkIndex: number): string | null {
  const hunk = parsed.hunks[hunkIndex];
  if (!hunk) return null;
  const header = cleanFileHeader(parsed.headerLines);
  if (header.length === 0) return null;
  const body = hunk.lines.map((l) => l.raw);
  return [...header, hunk.header, ...body, ""].join("\n");
}

/**
 * 构造行级局部 patch：只对 hunk 中 `selectedIndices` 指定的增/删行生效。
 *
 * - `reverse = false`（正向：暂存未暂存改动 → `git apply --cached`）：
 *   - 选中的 `-` 保持 `-`，未选中的 `-` 转为上下文 ` `；
 *   - 选中的 `+` 保持 `+`，未选中的 `+` 丢弃。
 * - `reverse = true`（反向：取消暂存或丢弃工作区改动 → `git apply [--cached] --reverse`）：
 *   - 选中的 `+` 保持 `+`，未选中的 `+` 转为上下文 ` `；
 *   - 选中的 `-` 保持 `-`，未选中的 `-` 丢弃。
 */
export function buildLinesPatch(
  parsed: ParsedFilePatch,
  hunkIndex: number,
  selectedIndices: ReadonlySet<number>,
  reverse: boolean,
): string | null {
  const hunk = parsed.hunks[hunkIndex];
  if (!hunk) return null;
  const header = cleanFileHeader(parsed.headerLines);
  if (header.length === 0) return null;

  const outLines: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  let hasChange = false;
  let prevKept = false;

  for (let i = 0; i < hunk.lines.length; i++) {
    const line = hunk.lines[i];
    if (line.kind === "meta") {
      if (prevKept) outLines.push(line.raw);
      continue;
    }
    if (line.kind === "ctx") {
      outLines.push(line.raw);
      oldCount++;
      newCount++;
      prevKept = true;
      continue;
    }
    const sel = selectedIndices.has(i);
    if (!reverse) {
      if (line.kind === "del") {
        if (sel) {
          outLines.push(line.raw);
          oldCount++;
          hasChange = true;
        } else {
          outLines.push(" " + line.content);
          oldCount++;
          newCount++;
        }
        prevKept = true;
      } else {
        // add
        if (sel) {
          outLines.push(line.raw);
          newCount++;
          hasChange = true;
          prevKept = true;
        } else {
          prevKept = false;
        }
      }
    } else {
      // reverse apply: matches against post-image (newStart, newCount)
      if (line.kind === "add") {
        if (sel) {
          outLines.push(line.raw);
          newCount++;
          hasChange = true;
        } else {
          outLines.push(" " + line.content);
          oldCount++;
          newCount++;
        }
        prevKept = true;
      } else {
        // del
        if (sel) {
          outLines.push(line.raw);
          oldCount++;
          hasChange = true;
          prevKept = true;
        } else {
          prevKept = false;
        }
      }
    }
  }

  if (!hasChange) return null;

  const oldStart = oldCount === 0 ? 0 : hunk.oldStart;
  const newStart = newCount === 0 ? 0 : hunk.newStart;
  const hunkHeader = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  return [...header, hunkHeader, ...outLines, ""].join("\n");
}

/** 将一个 hunk 的行配对为并排（Side-by-Side）视图行。 */
export function buildSplitRows(lines: PatchLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.kind === "ctx") {
      rows.push({ left: l, right: l, leftIdx: i, rightIdx: i });
      i++;
      continue;
    }
    if (l.kind === "meta") {
      rows.push({ left: l, right: l, leftIdx: i, rightIdx: i });
      i++;
      continue;
    }
    // 收集连续的 del + add 块并左右对齐
    const dels: Array<{ line: PatchLine; idx: number }> = [];
    const adds: Array<{ line: PatchLine; idx: number }> = [];
    while (i < lines.length && lines[i].kind === "del") {
      dels.push({ line: lines[i], idx: i });
      i++;
    }
    while (i < lines.length && lines[i].kind === "add") {
      adds.push({ line: lines[i], idx: i });
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({
        left: dels[k]?.line ?? null,
        right: adds[k]?.line ?? null,
        leftIdx: dels[k]?.idx ?? null,
        rightIdx: adds[k]?.idx ?? null,
      });
    }
  }
  return rows;
}
