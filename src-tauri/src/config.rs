//! 应用配置（最近仓库、主题）的 JSON 持久化，存于系统应用配置目录。

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoEntry {
    pub path: String,
    pub name: String,
    pub last_opened: i64,
}

/// AI 提交信息生成配置。**密钥不在这里** —— 见 `secrets.rs`（系统凭据库）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AiConfig {
    pub enabled: bool,
    /// anthropic | openai
    pub provider: String,
    /// 自定义端点；空 = 服务商官方地址
    pub base_url: String,
    pub model: String,
    /// auto | zh | en
    pub language: String,
}

impl Default for AiConfig {
    fn default() -> Self {
        AiConfig {
            enabled: false,
            provider: "anthropic".into(),
            base_url: String::new(),
            model: "claude-sonnet-5-5".into(),
            language: "auto".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub recent_repos: Vec<RepoEntry>,
    /// dark | light | system
    pub theme: String,
    /// 界面字体覆盖（预设键，含义见前端 appearance.ts）；None = 默认栈
    pub ui_font: Option<String>,
    /// 等宽字体覆盖（预设键）；None = 默认栈
    pub mono_font: Option<String>,
    /// 字号比例（1.0 = 100%；root 字号 = 16px × 比例，只缩放文字不缩放间距）
    pub font_scale: f32,
    /// 界面缩放因子（webview setZoom；1.0 = 100%）
    pub zoom: f32,
    /// AI 提交信息生成（默认关闭）
    pub ai: AiConfig,
    /// 外部打开仓库的默认目标：vscode | cursor | file_explorer | terminal | git_bash
    pub default_open_target: String,
}

impl Default for AppConfig {
    fn default() -> Self {
        AppConfig {
            recent_repos: Vec::new(),
            theme: "system".into(),
            ui_font: None,
            mono_font: None,
            font_scale: 1.0,
            zoom: 1.0,
            ai: AiConfig::default(),
            default_open_target: "file_explorer".into(),
        }
    }
}

impl AppConfig {
    /// 校验并更新主题模式（dark | light | system）。
    pub fn set_theme(&mut self, mode: &str) -> Result<(), String> {
        if !matches!(mode, "dark" | "light" | "system") {
            return Err(format!("非法主题：{mode}"));
        }
        self.theme = mode.to_string();
        Ok(())
    }

    /// 校验并更新外观设置（字体/字号/缩放）；空白字体键归一为 None。
    pub fn set_appearance(
        &mut self,
        ui_font: Option<String>,
        mono_font: Option<String>,
        font_scale: f32,
        zoom: f32,
    ) -> Result<(), String> {
        if !(0.8..=1.4).contains(&font_scale) {
            return Err(format!("字号比例越界：{font_scale}"));
        }
        if !(0.5..=2.0).contains(&zoom) {
            return Err(format!("缩放比例越界：{zoom}"));
        }
        self.ui_font = ui_font.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        self.mono_font = mono_font.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        self.font_scale = font_scale;
        self.zoom = zoom;
        Ok(())
    }

    /// 校验并更新默认外部打开目标。
    pub fn set_default_open_target(&mut self, target: &str) -> Result<(), String> {
        let parsed = crate::open_target::OpenTarget::parse(target).map_err(|e| e.to_string())?;
        self.default_open_target = parsed.as_str().to_string();
        Ok(())
    }
}

pub fn load(path: &Path) -> AppConfig {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, cfg: &AppConfig) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec_pretty(cfg) {
        let _ = std::fs::write(path, json);
    }
}

/// 把 path 移到最近列表首位（去重，不设条数上限）。
///
/// 条目只有 path/name/时间戳，不截断也占不了多少配置体积；列表过长由欢迎页内滚承接，
/// 需要清理时用户在欢迎页逐条移除。
pub fn touch_recent(cfg: &mut AppConfig, path: &str, name: &str) {
    let now = now_millis();
    cfg.recent_repos.retain(|e| e.path != path);
    cfg.recent_repos.insert(
        0,
        RepoEntry {
            path: path.to_string(),
            name: name.to_string(),
            last_opened: now,
        },
    );
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_touch_recent() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.json");
        let mut cfg = AppConfig::default();
        touch_recent(&mut cfg, "D:/repos/demo", "demo");
        touch_recent(&mut cfg, "D:/repos/other", "other");
        touch_recent(&mut cfg, "D:/repos/demo", "demo");
        assert_eq!(cfg.recent_repos[0].path, "D:/repos/demo");
        assert_eq!(cfg.recent_repos.len(), 2);
        save(&p, &cfg);
        let loaded = load(&p);
        assert_eq!(loaded.theme, "system");
        assert_eq!(loaded.recent_repos.len(), 2);
        assert_eq!(loaded.recent_repos[1].name, "other");
    }

    #[test]
    fn recent_repos_keeps_all_entries() {
        let mut cfg = AppConfig::default();
        for i in 0..12 {
            touch_recent(&mut cfg, &format!("D:/repos/r{i}"), &format!("r{i}"));
        }
        // 超过旧上限 10 也不淘汰：全部保留，最新在前
        assert_eq!(cfg.recent_repos.len(), 12);
        assert_eq!(cfg.recent_repos[0].path, "D:/repos/r11");
        assert_eq!(cfg.recent_repos[11].path, "D:/repos/r0");
        // 重新打开旧条目只前置，不挤掉任何一条
        touch_recent(&mut cfg, "D:/repos/r0", "r0");
        assert_eq!(cfg.recent_repos.len(), 12);
        assert_eq!(cfg.recent_repos[0].path, "D:/repos/r0");
        assert_eq!(cfg.recent_repos[11].path, "D:/repos/r1");
    }

    #[test]
    fn appearance_fields_roundtrip_and_default() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.json");
        // 旧配置（无外观字段）加载 → 全部默认值
        std::fs::write(&p, r#"{"recent_repos":[],"theme":"dark"}"#).unwrap();
        let legacy = load(&p);
        assert_eq!(legacy.ui_font, None);
        assert_eq!(legacy.mono_font, None);
        assert_eq!(legacy.font_scale, 1.0);
        assert_eq!(legacy.zoom, 1.0);

        let mut cfg = legacy;
        cfg.ui_font = Some("yahei".into());
        cfg.mono_font = Some("cascadia".into());
        cfg.font_scale = 1.15;
        cfg.zoom = 1.2;
        save(&p, &cfg);
        let loaded = load(&p);
        assert_eq!(loaded.ui_font.as_deref(), Some("yahei"));
        assert_eq!(loaded.mono_font.as_deref(), Some("cascadia"));
        assert_eq!(loaded.font_scale, 1.15);
        assert_eq!(loaded.zoom, 1.2);
    }

    #[test]
    fn ai_config_defaults_and_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.json");
        // 旧配置（无 ai 字段）加载 → 默认值，且功能默认关闭
        std::fs::write(&p, r#"{"recent_repos":[],"theme":"dark"}"#).unwrap();
        let legacy = load(&p);
        assert!(!legacy.ai.enabled);
        assert_eq!(legacy.ai.provider, "anthropic");
        assert_eq!(legacy.ai.base_url, "");
        assert_eq!(legacy.ai.model, "claude-sonnet-5-5");
        assert_eq!(legacy.ai.language, "auto");

        let mut cfg = legacy;
        cfg.ai.enabled = true;
        cfg.ai.provider = "openai".into();
        cfg.ai.base_url = "http://localhost:11434/v1".into();
        cfg.ai.model = "qwen3".into();
        cfg.ai.language = "zh".into();
        save(&p, &cfg);
        let loaded = load(&p);
        assert!(loaded.ai.enabled);
        assert_eq!(loaded.ai.provider, "openai");
        assert_eq!(loaded.ai.base_url, "http://localhost:11434/v1");
        assert_eq!(loaded.ai.model, "qwen3");
        assert_eq!(loaded.ai.language, "zh");
        // 密钥绝不落进配置文件
        let raw = std::fs::read_to_string(&p).unwrap();
        assert!(!raw.contains("api_key"), "配置文件不应出现 api_key 字段");
    }

    #[test]
    fn default_open_target_defaults_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.json");
        std::fs::write(&p, r#"{"recent_repos":[],"theme":"dark"}"#).unwrap();
        let legacy = load(&p);
        assert_eq!(legacy.default_open_target, "file_explorer");

        let mut cfg = legacy;
        cfg.default_open_target = "vscode".into();
        save(&p, &cfg);
        let loaded = load(&p);
        assert_eq!(loaded.default_open_target, "vscode");
    }

    #[test]
    fn config_validation_rejects_invalid_and_normalizes_fonts() {
        let mut cfg = AppConfig::default();
        assert!(cfg.set_theme("dark").is_ok());
        assert_eq!(cfg.theme, "dark");
        assert!(cfg.set_theme("sepia").is_err());

        assert!(cfg.set_appearance(Some("  yahei ".into()), Some("   ".into()), 1.1, 1.25).is_ok());
        assert_eq!(cfg.ui_font.as_deref(), Some("yahei"));
        assert_eq!(cfg.mono_font, None);
        assert!(cfg.set_appearance(None, None, 0.5, 1.0).is_err());
        assert!(cfg.set_appearance(None, None, 1.0, 3.0).is_err());

        assert!(cfg.set_default_open_target("cursor").is_ok());
        assert_eq!(cfg.default_open_target, "cursor");
        assert!(cfg.set_default_open_target("notepad").is_err());
    }
}
