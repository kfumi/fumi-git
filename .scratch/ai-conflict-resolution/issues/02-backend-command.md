# 02 — 后端：`suggest_conflict_resolutions` 命令

**What to build:** Tauri 命令层暴露一个只读的冲突建议接口，复用提交信息生成的前提检查与取消机制。

**Blocked by:** 01

**Status:** done

- [x] `commands::suggest_conflict_resolutions(request_id, path, regions)` → `Vec<ConflictSuggestion>`
- [x] 前提检查复用 `require_ready`（启用 + 模型 + 密钥）
- [x] 空冲突区直接返回 `AiError::NoConflicts`，不发请求
- [x] 取消标志登记进 `AppState.ai_cancels`（与提交信息生成共用一张表），结束必清理
- [x] 请求返回后若已取消，丢弃结果并返回 `Cancelled`
- [x] **不碰 `write_lock`、不写文件、不刷新仓库**
- [x] `lib.rs` 的 `invoke_handler` 注册
