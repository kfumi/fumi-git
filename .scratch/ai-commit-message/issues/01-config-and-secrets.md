# 01 — 后端：AI 配置结构与系统凭据库

**What to build:** 让 AI 相关配置可持久化，密钥进系统凭据库。

`src-tauri/src/config.rs` 的 `AppConfig` 增 `pub ai: AiConfig`（结构体已带 `#[serde(default)]`，
旧配置文件缺字段时自动取 `Default`）。`AiConfig { enabled: bool, provider: String, base_url: String,
model: String, language: String }`，默认 `false` / `"anthropic"` / `""` / `"claude-sonnet-5-5"` / `"auto"`。
**不存密钥**。

新增 `src-tauri/src/secrets.rs`：`keyring` v3，服务名 `com.fumigit.app`，
账户名 `ai-api-key:<provider>`，提供 `get(provider)` / `set(provider, key)` / `delete(provider)`。
读取顺序 keyring → 环境变量 `FUMIGIT_AI_API_KEY` → 无。keyring 不可用时返回明确错误文案，不 panic。

`Cargo.toml` 按平台声明 keyring 后端（windows-native / apple-native / sync-secret-service）。

**Blocked by:** 无

**Status:** done

- [x] `AppConfig` 旧文件（无 `ai` 字段）加载后取默认值；写入后往返一致
- [x] `AiConfig` 默认值：未启用、anthropic、空 base_url、claude-sonnet-5-5、auto
- [x] `secrets::set` / `get` / `delete` 往返；`get` 在不存在时返回 `None` 而不是错误
- [x] 环境变量 `FUMIGIT_AI_API_KEY` 在 keyring 无值时生效
- [x] `cargo test -- --test-threads=1` 全绿

**Comments**
- 2026-11-26 完成。`AiConfig` 加进 `AppConfig`（`#[serde(default)]` 已在结构体上，旧配置零迁移）；`secrets.rs` 用 keyring v3，按平台在 `[target.'cfg(...)'.dependencies]` 分别声明后端（windows-native / apple-native / sync-secret-service）。读取顺序 keyring → `FUMIGIT_AI_API_KEY` → 无。
- 单测：`ai_config_defaults_and_roundtrip`（旧配置取默认 + 往返 + 断言配置文件里不出现 `api_key`）、`account_name_shape`、`env_var_is_used_as_fallback`、`empty_key_is_delete_not_store`。
- 说明：真实凭据库读写**不进单测**（会污染开发机系统状态），只测不需要凭据库的分支。
