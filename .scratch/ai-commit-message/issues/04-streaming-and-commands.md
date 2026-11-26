# 04 — 后端：流式 HTTP、命令与 IPC 契约

**What to build:** 把纯函数接到网络上，并暴露给前端。

`src-tauri/src/ai.rs` 的 I/O 薄壳：
- `stream_completion(cfg, key, prompt, cancel, on_delta) -> Result<(), AiError>`：
  `reqwest` async（`rustls` 特性）+ `resp.chunk().await` 逐块按行切 SSE；
  每块检查 `cancel.load()`，置位即返回 `Cancelled`；connect 15s / 总 120s 超时。
- `test_connection(cfg, key) -> Result<(), AiError>`：一次 `max_tokens=8` 的非流式请求。

`src-tauri/src/commands.rs` 新增（三处同步：定义 → `lib.rs` 注册 → `ipc.ts`）：
- `get_ai_config() -> AiConfigView`（`AiConfig` + `has_key: bool`）
- `set_ai_config(cfg, api_key: Option<String>, clear_key: bool) -> Result<AiConfigView, AiError>`
  —— 密钥写入失败时整体失败，不留「配置存了密钥没存」的半状态
- `test_ai_connection() -> Result<(), AiError>`
- `generate_commit_message(request_id: u64, amend: bool, on_event: Channel<AiChunk>)`
  —— 内部取 `staged_diff` / `recent_subjects`（amend 空暂存时取 `commit_diff`），构造提示词，
  流式推送 `meta` → `delta`* → `done` / `error`
- `cancel_ai_generation(request_id: u64)`

`AppState` 增 `ai_cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>`；生成结束（成功 / 失败 / 取消）
一律从表里移除。**不取 `write_lock`**。

`AiError`：`NotConfigured | Auth | RateLimited | Network | Api | Cancelled | NoStagedChanges`，
serde adjacently tagged（`{kind, message}`），与 `GitError` 同款。
`AiChunk`：`{"type":"meta", files, truncated}` / `{"type":"delta", text}` / `{"type":"done"}` /
`{"type":"error", kind, message}`。

`src/lib/types.ts` 镜像四个类型，`AppConfig` 增 `ai`；`src/lib/ipc.ts` 加五个包装与 `asAiError`，
`generateCommitMessage` 用 `new Channel<AiChunk>()` 绑定回调。

**Blocked by:** 01, 02, 03

**Status:** done

- [x] 未启用 AI / 未配置 key 时 `generate_commit_message` 推 `error{NotConfigured}`，不发起请求
- [x] 无已暂存改动且非 amend 时推 `error{NoStagedChanges}`
- [x] 生成成功推送 `meta` → 至少一个 `delta` → `done`
- [x] 取消后在下个 chunk 边界停止，推 `error{Cancelled}` 且不再有 `delta`
- [x] `ai_cancels` 在结束后不残留（成功 / 失败 / 取消三条路径）
- [x] `set_ai_config` 的 `clear_key` 能删除凭据；`has_key` 随之为 false
- [x] `cargo test -- --test-threads=1` 全绿；`pnpm build` 类型检查通过

**Comments**
- 2026-11-26 完成。`AiConfigView` 用 `#[serde(flatten)]` 把配置摊平到顶层 + `has_key`，前端可以直接当 `AiConfig` 用；单测断言序列化结果里没有 `api_key`。
- `set_ai_config` 先写密钥再落配置：密钥失败即整体失败，不留半状态。
- `generate_commit_message` 结束时无条件清理 `ai_cancels`（成功 / 失败 / 取消三条路径共用同一段清理代码）。
- 取消语义：`Cancelled` **不写进 `error`**（否则设置页会一直挂着一条红字），前端把「停止」当正常收尾并保留已生成文本。
- 依赖：`reqwest 0.13`（`json` / `stream` / `rustls`，无 native-tls）+ `tokio`（`macros` / `time`）+ `keyring 3`。
