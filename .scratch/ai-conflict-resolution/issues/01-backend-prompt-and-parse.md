# 01 — 后端：冲突提示词与建议解析（纯函数 + 非流式补全）

**What to build:** `src-tauri/src/ai.rs` 增加冲突解决建议的纯函数与一条非流式补全通道。
冲突区由前端划分好后传进来，后端不实现 diff3。

**Blocked by:** 无

**Status:** done

- [x] `ConflictRegionInput`（index / base / ours / theirs / context_before / context_after）可反序列化
- [x] `ConflictChoice`（ours / theirs / both）与 `ConflictSuggestion`（index / choice / reason）
- [x] `build_conflict_prompt`：列出全部区、三方内容、空侧占位、上下文；要求纯 JSON 输出
- [x] `parse_conflict_suggestions`：容忍围栏与说明文字；丢弃非法枚举 / 越界 index / 重复 index；
      只有完全无 JSON 才整体失败
- [x] `extract_json_object`：按花括号配对并跳过字符串内的括号
- [x] `ai::complete` + `extract_message_text`：非流式请求，兼容 Anthropic `content[]` 与 OpenAI `choices[0].message.content`
- [x] `AiError::NoConflicts` 变体（与既有 `{kind, message}` 形态一致）
- [x] `cargo test` 覆盖以上全部纯函数（真实 socket 只用于既有流式用例）
