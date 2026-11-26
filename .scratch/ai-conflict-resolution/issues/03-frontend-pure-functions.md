# 03 — 前端纯函数：区 → 载荷、建议 → 选区

**What to build:** `src/lib/aiConflict.ts`，把 `merge3` 的区模型转成可发送载荷，并把模型建议并进选区。
全部纯函数，vitest 直测。

**Blocked by:** 无（与后端并行）

**Status:** done

- [x] `aiConflictEligibility`：modify/delete、无冲突区、冲突行数超上限 → 拒绝并给出原因
- [x] `regionsToInput`：只取冲突区；上下文取相邻 clean 区（上文尾部 / 下文头部）；
      相邻冲突区之间不跨取
- [x] `batchRegions`：按单次上限切批，保持顺序与 index
- [x] `suggestionsToChoices`：丢弃 index 不在有效集合里的条目
- [x] `mergeSuggestions`：多批合并，同 index 以先到的为准
- [x] `suggestionCoverage`：覆盖数与缺失区列表
- [x] `choiceLabel`：与三栏视图按钮文案同源
- [x] 不拼提示词、不调 IPC、不写盘
