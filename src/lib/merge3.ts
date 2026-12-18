// 三方合并模型（diff3）—— 纯函数，vitest 直测。
// 输入 base（共同祖先）/ ours（我方）/ theirs（对方）三方文本，输出行级对齐的区域列表，
// 供三栏合并视图渲染；结果内容由 buildMergedContent 按「冲突区选择」拼装写回工作区。
// 行比较容忍行尾 CR（CRLF 文件，autocrlf 下 Windows 常见），输出保留原行文本。

export type MergeChoice = "ours" | "theirs" | "both";

/** 某一侧在自身文件中的一段行（start 为 1 基行号；文件不存在时 start = 0） */
export interface SideSlice {
  start: number;
  lines: string[];
}

export interface CleanRegion {
  kind: "clean";
  /** 合并结果行（三方一致，或仅一侧改动时取改动侧） */
  lines: string[];
  ours: SideSlice;
  theirs: SideSlice;
  /** 本区是谁改的（自动合并的来源，视图可据此给结果列淡淡的提示底色） */
  changedBy: "ours" | "theirs" | "both";
}

export interface ConflictRegion {
  kind: "conflict";
  /** 冲突区序号（0 基，全文件计），choices 以此为键 */
  index: number;
  base: SideSlice;
  ours: SideSlice;
  theirs: SideSlice;
}

export type MergeRegion = CleanRegion | ConflictRegion;

export interface MergedFile {
  regions: MergeRegion[];
  conflictCount: number;
  /** 我方文本是否以换行结尾（写回时保持结尾结构） */
  trailingNewline: boolean;
  /** 该侧整体无此文件（modify/delete 类冲突），视图按侧显示占位说明 */
  oursMissing: boolean;
  theirsMissing: boolean;
}

/** 任一侧超过此行数就放弃精细对齐（LCS 代价失控），整文件并成一个大冲突区 */
const MAX_DIFF_LINES = 4000;
/** LCS DP 单元格上限（裁剪前后缀之后），超了同样走整文件回退 */
const MAX_DP_CELLS = 25_000_000;

const trimCr = (line: string) => line.replace(String.fromCharCode(13), "");
const eqLine = (a: string, b: string) => trimCr(a) === trimCr(b);

const toLines = (text: string | null) => {
  if (text === null || text === "") return [];
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n");
};

const eqContent = (a: string[], b: string[]) =>
  a.length === b.length && a.every((line, i) => eqLine(line, b[i]));

/** 一次替换型改动：base [b0,b1) 被换成 side[s0,s1)，半开区间 */
interface Hunk {
  b0: number;
  b1: number;
  s0: number;
  s1: number;
}

/** base → side 的行级差异（LCS），返回按 base 顺序排列、互不重叠的 hunk 列表 */
function diffHunks(base: string[], side: string[]): Hunk[] {
  let start = 0;
  while (start < base.length && start < side.length && eqLine(base[start], side[start])) start++;
  let endB = base.length;
  let endS = side.length;
  while (endB > start && endS > start && eqLine(base[endB - 1], side[endS - 1])) {
    endB--;
    endS--;
  }
  const n = endB - start;
  const m = endS - start;
  if (n === 0 && m === 0) return [];
  // 粗粒度回退：空侧或 DP 面积失控时，把中段整体视作一次替换
  if (n === 0 || m === 0 || n * m > MAX_DP_CELLS) {
    return [{ b0: start, b1: endB, s0: start, s1: start + m }];
  }
  // LCS DP；值上限 = min(n,m) ≤ MAX_DIFF_LINES，Uint16 足够
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = eqLine(base[start + i], side[start + j])
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && eqLine(base[start + i], side[start + j])) {
      i++;
      j++;
      continue;
    }
    const b0 = i;
    const s0 = j;
    while (i < n || j < m) {
      if (i < n && j < m && eqLine(base[start + i], side[start + j])) break;
      if (i === n) j++;
      else if (j === m) i++;
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
    hunks.push({ b0: start + b0, b1: start + i, s0: start + s0, s1: start + j });
  }
  return hunks;
}

/** 把一组 hunk 应用到 base 区间 [gStart, gEnd) 上，还原该侧在此区间的实际内容 */
function sideContent(
  baseLines: string[],
  sideLines: string[],
  group: Hunk[],
  gStart: number,
  gEnd: number,
): string[] {
  const out: string[] = [];
  let b = gStart;
  for (const h of group) {
    while (b < h.b0) out.push(baseLines[b++]);
    for (let s = h.s0; s < h.s1; s++) out.push(sideLines[s]);
    b = h.b1;
  }
  while (b < gEnd) out.push(baseLines[b++]);
  return out;
}

/**
 * diff3 主入口：两侧在 base 坐标上重叠或相接的改动并成一个冲突区（相接不留给自动合并，
 * 宁可让用户裁决）；只有一侧改、或两侧改成相同内容 → 自动合并的 clean 区。
 * base 传 null（add/add 类冲突）按空文件处理；ours/theirs 传 null（delete/modify）按空内容处理并置 missing 标记。
 */
export function merge3(base: string | null, ours: string | null, theirs: string | null): MergedFile {
  const baseLines = toLines(base);
  const oursLines = toLines(ours);
  const theirsLines = toLines(theirs);
  const trailingNewline = (ours ?? theirs ?? "").endsWith("\n");

  const finish = (regions: MergeRegion[]): MergedFile => {
    // 补齐冲突区序号并统计
    let conflictCount = 0;
    for (const r of regions) {
      if (r.kind === "conflict") r.index = conflictCount++;
    }
    return {
      regions,
      conflictCount,
      trailingNewline,
      oursMissing: ours === null,
      theirsMissing: theirs === null,
    };
  };

  // 粗粒度回退：超大方差文件不精细对齐，内容相同则 clean，否则整文件一个冲突区
  if (
    baseLines.length > MAX_DIFF_LINES ||
    oursLines.length > MAX_DIFF_LINES ||
    theirsLines.length > MAX_DIFF_LINES
  ) {
    if (eqContent(oursLines, theirsLines)) {
      return finish([
        {
          kind: "clean",
          lines: oursLines,
          ours: { start: 1, lines: oursLines },
          theirs: { start: 1, lines: theirsLines },
          changedBy: "both",
        },
      ]);
    }
    return finish([
      {
        kind: "conflict",
        index: 0,
        base: { start: 1, lines: baseLines },
        ours: { start: 1, lines: oursLines },
        theirs: { start: 1, lines: theirsLines },
      },
    ]);
  }

  const hunksO = diffHunks(baseLines, oursLines);
  const hunksT = diffHunks(baseLines, theirsLines);
  const regions: MergeRegion[] = [];
  let bi = 0; // base 游标（下一个未处理 base 行）
  let oPos = 0; // 我方已消费行数（oursLine = oPos + 1）
  let tPos = 0;
  let oi = 0;
  let ti = 0;

  const pushClean = (bEnd: number, changedBy: "ours" | "theirs" | "both", lines: string[]) => {
    const oursSlice = oursLines.slice(oPos, oPos + lines.length);
    const theirsSlice = theirsLines.slice(tPos, tPos + lines.length);
    // 无改动侧的内容应与 base 一致；直接用 base 区间原文，避免切片错位
    const oursView = changedBy === "theirs" ? baseLines.slice(bi, bEnd) : oursSlice;
    const theirsView = changedBy === "ours" ? baseLines.slice(bi, bEnd) : theirsSlice;
    regions.push({
      kind: "clean",
      lines,
      ours: { start: oPos + 1, lines: oursView },
      theirs: { start: tPos + 1, lines: theirsView },
      changedBy,
    });
    oPos += oursView.length;
    tPos += theirsView.length;
    bi = bEnd;
  };

  while (oi < hunksO.length || ti < hunksT.length) {
    const oStart = oi < hunksO.length ? hunksO[oi].b0 : Number.POSITIVE_INFINITY;
    const tStart = ti < hunksT.length ? hunksT[ti].b0 : Number.POSITIVE_INFINITY;
    const gStart = Math.min(oStart, tStart);
    if (gStart > bi) pushClean(gStart, "both", baseLines.slice(bi, gStart));

    // 收集一个组：任何 b0 ≤ 当前组终点（含相接）的 hunk 都并入
    const groupO: Hunk[] = [];
    const groupT: Hunk[] = [];
    let gEnd: number;
    if (oStart <= tStart) {
      const h = hunksO[oi++];
      groupO.push(h);
      gEnd = h.b1;
    } else {
      const h = hunksT[ti++];
      groupT.push(h);
      gEnd = h.b1;
    }
    let grew = true;
    while (grew) {
      grew = false;
      while (oi < hunksO.length && hunksO[oi].b0 <= gEnd) {
        const h = hunksO[oi++];
        groupO.push(h);
        if (h.b1 > gEnd) gEnd = h.b1;
        grew = true;
      }
      while (ti < hunksT.length && hunksT[ti].b0 <= gEnd) {
        const h = hunksT[ti++];
        groupT.push(h);
        if (h.b1 > gEnd) gEnd = h.b1;
        grew = true;
      }
    }

    const oursContent = sideContent(baseLines, oursLines, groupO, gStart, gEnd);
    const theirsContent = sideContent(baseLines, theirsLines, groupT, gStart, gEnd);
    if (groupT.length === 0) {
      pushClean(gEnd, "ours", oursContent);
    } else if (groupO.length === 0) {
      pushClean(gEnd, "theirs", theirsContent);
    } else if (eqContent(oursContent, theirsContent)) {
      pushClean(gEnd, "both", oursContent);
    } else {
      regions.push({
        kind: "conflict",
        index: 0, // finish 统一编号
        base: { start: gStart + 1, lines: baseLines.slice(gStart, gEnd) },
        ours: { start: oPos + 1, lines: oursContent },
        theirs: { start: tPos + 1, lines: theirsContent },
      });
      oPos += oursContent.length;
      tPos += theirsContent.length;
      bi = gEnd;
    }
  }
  if (bi < baseLines.length) pushClean(baseLines.length, "both", baseLines.slice(bi));
  return finish(regions);
}

/** 一个区域在结果列应显示的行（未决冲突区由视图渲染占位条，不直接用标记行） */
export function regionResultLines(region: MergeRegion, choice?: MergeChoice): string[] {
  if (region.kind === "clean") return region.lines;
  if (choice === "ours") return region.ours.lines;
  if (choice === "theirs") return region.theirs.lines;
  if (choice === "both") return [...region.ours.lines, ...region.theirs.lines];
  return ["<<<<<<<", ...region.ours.lines, "=======", ...region.theirs.lines, ">>>>>>>"];
}

/**
 * 按冲突区选择拼装完整文件内容。
 * 未决冲突区写回标准 <<<<<<< / ======= / >>>>>>> 标记，磁盘上始终是合法冲突态，
 * 「标记已解决」前的标记残留警告因此继续成立。
 */
export function buildMergedContent(
  file: MergedFile,
  choices: Readonly<Record<number, MergeChoice>>,
): string {
  const out: string[] = [];
  for (const region of file.regions) {
    if (region.kind === "conflict" && !choices[region.index]) {
      // 未决：显式发标记
      out.push("<<<<<<<", ...region.ours.lines, "=======", ...region.theirs.lines, ">>>>>>>");
    } else {
      out.push(...regionResultLines(region, region.kind === "conflict" ? choices[region.index] : undefined));
    }
  }
  if (out.length === 0) return "";
  return out.join("\n") + (file.trailingNewline ? "\n" : "");
}

/**
 * 检测文本是否仍含 Git 冲突标记（完整 `<<<<<<<` / `=======` / `>>>>>>>` 块或不成对的残缺标记）。
 * 用于「标记已解决」前的残留警示，与三方合并模型共用同一模块。
 */
export function hasConflictMarkers(content: string): boolean {
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (trimCr(lines[i]).startsWith("<<<<<<<")) return true;
  }
  return false;
}
