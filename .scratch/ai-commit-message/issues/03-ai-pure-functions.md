# 03 — 后端：AI 纯函数（提示词 / 请求 / SSE / 错误 / 语言 / 截断）

**What to build:** `src-tauri/src/ai.rs` 的全部纯逻辑，不联网、可直测。

- `build_prompt(ctx) -> String`：`PromptCtx { subjects, files, patch, truncated, amend, amend_with_staged, language }`。
  结构：任务说明 → 语言要求 → 最近 subject 风格样例（无则省略整段）→ 文件清单（状态字母 + 路径 +
  增删）→ patch（截断时附明确标记）→ 输出约束（只输出提交信息、不加代码围栏、首行 subject）。
- `build_request(cfg, key, prompt) -> (String url, Vec<(String,String)> headers, serde_json::Value body)`：
  - anthropic：`POST {base|https://api.anthropic.com}/v1/messages`，`x-api-key` + `anthropic-version: 2023-06-01`，body 含 `model/max_tokens/stream/system/messages`
  - openai：`POST {base|https://api.openai.com/v1}/chat/completions`，`Authorization: Bearer`，body 含 `model/stream/messages`
  - base_url 归一：去尾斜杠；用户填了完整路径（已含 `/v1` 或 `/v1/messages`）时不重复拼接
- `parse_sse_line(provider, line) -> Option<SseEvent>`，`SseEvent { Delta(String) | Done }`：
  Anthropic `content_block_delta` → `delta.text`；OpenAI `choices[0].delta.content` → 文本，
  `data: [DONE]` → `Done`。非 `data:` 行、心跳、`message_start` 等一律 `None`。
- `classify_status(code, body) -> AiError`：401/403 → Auth、429 → RateLimited、5xx → Api、
  其它非 2xx → Api（message 带服务商返回的错误摘要，截断到合理长度）。
- `detect_language(subjects) -> "zh" | "en"`：CJK 字符占非空白字符比例 > 0.3 判 zh。
- `truncate_patch(patch, budget) -> (String, bool)`：按 `diff --git ` 分块累加，超出 budget 即停并
  返回 `true`；至少保留第一块（即使单块超预算也保留其前若干行，并标记截断）。

**Blocked by:** 无

**Status:** done

- [x] `build_prompt` 含最近 subject、文件清单、patch；无历史时不出现风格样例段且不报错
- [x] `build_prompt` 在 `truncated` 时含明确截断标记；`amend` 两种情形文案不同
- [x] `build_request` 两家 URL、鉴权头、body 关键字段正确；base_url 为空时用官方默认
- [x] `build_request` 对已含 `/v1` 的自定义 base_url 不重复拼接
- [x] `parse_sse_line`：Anthropic delta、OpenAI delta、`[DONE]`、非 data 行、非法 JSON 不 panic
- [x] `classify_status`：401/403/429/500/其它 4xx
- [x] `detect_language`：中文仓库 → zh，英文仓库 → en，空列表 → en
- [x] `truncate_patch`：未超预算原样返回 `false`；超预算截断且 `true`；单块超预算也保留首块
- [x] `cargo test -- --test-threads=1` 全绿

**Comments**
- 2026-11-26 完成。除计划的纯函数外，另加 `file_line`（文件清单行格式化）与 `AiChunk::from_error`（错误→推送载荷）。
- `build_request` 返回 `HttpRequest { url, headers, body }`；`endpoint()` 处理了「用户填的 base 已经指向具体端点」的三种形态（含 `/chat/completions`、含 `/messages`、含 `/v1`）。
- `stream_completion` 的取消用 `tokio::select!` 挂 150ms 定时器：模型卡住不出字时「停止」也能立刻生效，不必等下一个 chunk 或 120s 超时。
- 单测 17 条，含**真实 socket** 的四个回环用例（起一次性 TCP 服务回 SSE，不 mock HTTP 客户端）：Anthropic 流、OpenAI 流 + `[DONE]`、预置取消标志、401 → `AiError::Auth`。
