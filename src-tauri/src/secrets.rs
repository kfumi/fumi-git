//! API 密钥的存取：系统凭据库优先，环境变量兜底。
//!
//! 密钥**永不**进 `config.json`（那是明文 JSON），也永不回传前端 —— 前端只能拿到
//! `has_key: bool`。读取顺序：
//!
//! 1. 系统凭据库（Windows 凭据管理器 / macOS Keychain / Linux Secret Service）
//! 2. 环境变量 `FUMIGIT_AI_API_KEY`（开发与 CI 用，无需污染本机凭据库）
//!
//! 凭据库不可用（例如 Linux 上没有 Secret Service）时不 panic：读返回 `None`、
//! 写返回可读错误，由命令层转成结构化 `AiError`。

use keyring::Entry;

const SERVICE: &str = "com.fumigit.app";
/// 环境变量兜底：与凭据库无关，任何平台都可用
pub const ENV_KEY: &str = "FUMIGIT_AI_API_KEY";

fn account(provider: &str) -> String {
    format!("ai-api-key:{provider}")
}

/// 读密钥：凭据库优先，其次环境变量。两者都没有返回 `None`。
///
/// 凭据库里的 `NoEntry` 与「后端不可用」都归为 `None` —— 对调用方来说两者语义相同
/// （没有可用的密钥），真正的错误留给写入侧报告。
pub fn get(provider: &str) -> Option<String> {
    let from_store = Entry::new(SERVICE, &account(provider))
        .ok()
        .and_then(|e| e.get_password().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if from_store.is_some() {
        return from_store;
    }
    std::env::var(ENV_KEY)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 写密钥。空串视为删除。
pub fn set(provider: &str, key: &str) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() {
        return delete(provider);
    }
    let entry = Entry::new(SERVICE, &account(provider))
        .map_err(|e| format!("无法访问系统凭据库：{e}"))?;
    entry
        .set_password(key)
        .map_err(|e| format!("保存密钥失败：{e}"))
}

/// 删除密钥。凭据库里本来就没有这一项时视为成功（幂等）。
pub fn delete(provider: &str) -> Result<(), String> {
    let entry = Entry::new(SERVICE, &account(provider))
        .map_err(|e| format!("无法访问系统凭据库：{e}"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        // 不存在 = 已经是目标状态
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("访问系统凭据库删除密钥失败：{e}")),
    }
}

/// 是否已有可用密钥（凭据库或环境变量）
pub fn has(provider: &str) -> bool {
    get(provider).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试只验证不需要真实凭据库的部分：账户名构造与空串语义。
    /// 真实读写会污染开发机的凭据库，因此不在单测里做（与「不 mock git」的取舍不同：
    /// 这里 mock 的代价比污染用户系统状态小得多）。
    #[test]
    fn account_name_shape() {
        assert_eq!(account("anthropic"), "ai-api-key:anthropic");
        assert_eq!(account("openai"), "ai-api-key:openai");
    }

    #[test]
    fn empty_key_is_delete_not_store() {
        // 空串走删除路径；即使凭据库不可用也应返回 Ok（幂等语义）
        let r = set("unit-test-provider", "   ");
        // 允许两种结果：删成功，或环境里根本没有该后端时给出可读错误
        if let Err(msg) = r {
            assert!(msg.contains("凭据库"), "错误文案应指向凭据库：{msg}");
        }
    }

    #[test]
    fn env_var_is_used_as_fallback() {
        // 用一个不可能存在于真实凭据库的 provider，确保只走环境变量分支
        let provider = "unit-test-env-only";
        // 仅当凭据库没有该条目时环境变量才生效；先尝试删除以保证干净
        let _ = delete(provider);
        std::env::set_var(ENV_KEY, "  env-secret  ");
        assert_eq!(get(provider).as_deref(), Some("env-secret"));
        assert!(has(provider));
        std::env::set_var(ENV_KEY, "   ");
        assert_eq!(get(provider), None, "空白环境变量等同未设置");
        std::env::remove_var(ENV_KEY);
    }
}
