// 冲突解决建议的前端纯函数（vitest 直测）。
//
// 职责边界：
// - 冲突区由 `merge3` 划分（唯一权威实现），这里只负责「把区转成可发送的载荷」
//   与「把模型的选择并进现有选区」；
// - 不拼提示词（那是 `src-tauri/src/ai.rs` 的事，见 AGENTS.md「AI 唯一入口」）；
// - 不写盘、不调 IPC。
//
// 一条硬规则：模型只能回答「选哪一侧」。它拿不到写文件的能力，也永远不该拿到。
import type { ConflictRegionInput, ConflictSuggestion } from "./types";
import type { ConflictRegion, MergeChoice, MergedFile } from "./merge3";

/** 每个冲突区随请求带上的上下文行数（上文取尾部、下文取头部） */
export const CONTEXT_LINES = 6;
/** 单次请求最多带的冲突区数：超了分批，不让一个巨型文件撑爆上下文 */
export const REGIONS_PER_REQUEST = 20;
/** 单文件参与 AI 建议的最大冲突行数；超过就拒绝，而不是悄悄截断 */
export const MAX_CONFLICT_LINES = 1200;

/** 这个文件是否适合交给 AI 处理；不适合时给出可直接展示的原因 */
export function aiConflictEligibility(file: MergedFile): { ok: true } | { ok: false; reason: string } {
  if (file.oursMissing || file.theirsMissing) {
    // modify/delete 类冲突的正确解是「保留文件」或「删除文件」，不是文本取舍
    return { ok: false, reason: "一侧删除了该文件，需要在文件级决定保留还是删除" };
  }
  if (file.conflictCount === 0) {
    return { ok: false, reason: "没有需要裁决的冲突区" };
  }
  let lines = 0;
  for (const r of file.regions) {
    if (r.kind !== "conflict") continue;
    lines += r.ours.lines.length + r.theirs.lines.length;
  }
  if (lines > MAX_CONFLICT_LINES) {
    return { ok: false, reason: `冲突内容过大（${lines} 行），请手动处理` };
  }
  return { ok: true };
}

/**
 * 把 merge3 的区模型转成发送载荷：只取冲突区，附带前后各若干行未改动上下文。
 *
 * 上下文取「相邻 clean 区」的行：结果列里紧邻冲突区的那几行，正是判断意图的依据
 * （变量是否已改名、函数签名是否已变）。冲突区之间相邻时上下文为空，这是正常的。
 */
export function regionsToInput(file: MergedFile, contextLines = CONTEXT_LINES): ConflictRegionInput[] {
  const out: ConflictRegionInput[] = [];
  for (let i = 0; i < file.regions.length; i++) {
    const region = file.regions[i];
    if (region.kind !== "conflict") continue;
    const before = file.regions[i - 1];
    const after = file.regions[i + 1];
    out.push({
      index: region.index,
      base: region.base.lines,
      ours: region.ours.lines,
      theirs: region.theirs.lines,
      context_before:
        before && before.kind === "clean" ? before.lines.slice(-contextLines) : [],
      context_after: after && after.kind === "clean" ? after.lines.slice(0, contextLines) : [],
    });
  }
  return out;
}

/** 把冲突区按单次请求上限切批（保持原顺序，index 不变） */
export function batchRegions(
  regions: ConflictRegionInput[],
  perRequest = REGIONS_PER_REQUEST,
): ConflictRegionInput[][] {
  if (perRequest <= 0 || regions.length <= perRequest) return [regions];
  const batches: ConflictRegionInput[][] = [];
  for (let i = 0; i < regions.length; i += perRequest) {
    batches.push(regions.slice(i, i + perRequest));
  }
  return batches;
}

/**
 * 建议 → 选区。只保留 index 在本次冲突区集合里的条目：
 * 模型偶尔会编造序号，或上一轮的旧建议混进来，这类条目一律丢弃。
 */
export function suggestionsToChoices(
  suggestions: readonly ConflictSuggestion[],
  validIndices: readonly number[],
): Record<number, MergeChoice> {
  const valid = new Set(validIndices);
  const out: Record<number, MergeChoice> = {};
  for (const s of suggestions) {
    if (!valid.has(s.index)) continue;
    out[s.index] = s.choice;
  }
  return out;
}

/** 合并多批建议（同 index 以先到的为准，与后端解析口径一致） */
export function mergeSuggestions(
  batches: readonly ConflictSuggestion[][],
): ConflictSuggestion[] {
  const seen = new Set<number>();
  const out: ConflictSuggestion[] = [];
  for (const batch of batches) {
    for (const s of batch) {
      if (seen.has(s.index)) continue;
      seen.add(s.index);
      out.push(s);
    }
  }
  return out;
}

/** 建议覆盖了哪些区、漏了哪些区（漏的区保持未决，磁盘上仍是合法冲突态） */
export function suggestionCoverage(
  suggestions: readonly ConflictSuggestion[],
  regions: readonly ConflictRegion[],
): { covered: number; missing: number[] } {
  const got = new Set(suggestions.map((s) => s.index));
  const missing = regions.map((r) => r.index).filter((i) => !got.has(i));
  return { covered: regions.length - missing.length, missing };
}

/** 选择的中文标签（与三栏视图的按钮文案同源，避免两处说法不一致） */
export function choiceLabel(choice: MergeChoice): string {
  if (choice === "ours") return "我方";
  if (choice === "theirs") return "对方";
  return "两者";
}
