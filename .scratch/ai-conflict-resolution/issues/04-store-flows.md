# 04 — store：建议生成、应用、丢弃、批量与取消

**What to build:** `src/stores/repo.ts` 增加冲突建议的状态与动作。**建议只进内存，应用才写盘。**

**Blocked by:** 02、03

**Status:** done

- [x] 状态：`conflictSuggestions`（按路径）、`conflictAi`（path / loading / batch / failures）
- [x] `suggestConflictAi(path)`：资格判定 → 分批请求 → 合并建议 → 写内存；**不写盘、不改选区**
- [x] `suggestAllConflictsAi()`：串行逐文件，单文件 try/catch 隔离，汇总失败
- [x] `applyConflictSuggestions(path)`：建议并进选区 → 一次 `buildMergedContent` → 一次写盘；
      应用后清掉该文件建议；**不 add、不 continue**
- [x] 应用前重读磁盘，与 `conflictView.result` 不一致先弹确认
- [x] `discardConflictSuggestions(path?)`：纯内存操作，不影响已选区
- [x] `cancelConflictAi()`：推进 `conflictAiSeq` 代次 + 通知后端取消
- [x] `pruneViews` 清理路径不再冲突的建议；换仓库 / 关仓库清空
- [x] 打桩 IPC 单测覆盖以上全部分支
