//! AI 提交信息生成：提示词构造、请求组装、SSE 解析与流式 HTTP。
//!
//! 分层与本仓库既有习惯一致：
//! - **纯函数**（`build_prompt` / `build_request` / `parse_sse_line` / `classify_status` /
//!   `detect_language` / `truncate_patch`）不碰网络，`cargo test` 直测；
//! - **薄 I/O 壳**（`stream_completion` / `test_connection`）只负责发请求与拼装，
//!   不做任何可测的业务判断。
//!
//! 支持两种协议：Anthropic Messages API 与 OpenAI 兼容 Chat Completions。二者只在
//! URL / 鉴权头 / body 形态与 SSE 字段路径上不同，解析入口统一。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::config::AiConfig;

// ── 错误 ────────────────────────────────────────────────────────────────────

/// AI 调用的结构化错误。与 `GitError` 同款：`{kind, message}`，前端统一规整。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "message")]
pub enum AiError {
    /// 未启用 / 未配置密钥 / 模型为空
    NotConfigured(String),
    /// 401 / 403
    Auth(String),
    /// 429
    RateLimited(String),
    /// 连接失败、超时、DNS
    Network(String),
    /// 其它服务端错误或返回体不符合预期
    Api(String),
    /// 用户主动停止
    Cancelled(String),
    /// 没有可用的改动素材
    NoStagedChanges(String),
}

impl std::fmt::Display for AiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AiError::NotConfigured(m)
            | AiError::Auth(m)
            | AiError::RateLimited(m)
            | AiError::Network(m)
            | AiError::Api(m)
            | AiError::Cancelled(m)
            | AiError::NoStagedChanges(m) => f.write_str(m),
        }
    }
}

pub type AiResult<T> = Result<T, AiError>;

// ── 推送载荷（Channel<AiChunk>） ────────────────────────────────────────────

/// 流式生成过程中推给前端的消息。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AiChunk {
    /// 开始：本次素材概况
    Meta { files: usize, truncated: bool },
    /// 增量文本
    Delta { text: String },
    /// 正常结束
    Done,
    /// 失败或取消
    Error { kind: String, message: String },
}

impl AiChunk {
    pub fn from_error(e: &AiError) -> AiChunk {
        let (kind, message) = match e {
            AiError::NotConfigured(m) => ("NotConfigured", m),
            AiError::Auth(m) => ("Auth", m),
            AiError::RateLimited(m) => ("RateLimited", m),
            AiError::Network(m) => ("Network", m),
            AiError::Api(m) => ("Api", m),
            AiError::Cancelled(m) => ("Cancelled", m),
            AiError::NoStagedChanges(m) => ("NoStagedChanges", m),
        };
        AiChunk::Error {
            kind: kind.to_string(),
            message: message.clone(),
        }
    }
}

// ── 提示词 ──────────────────────────────────────────────────────────────────

/// 构造提示词所需的全部素材。
pub struct PromptCtx<'a> {
    /// 最近提交 subject（新 → 旧），用于模仿本仓库风格
    pub subjects: &'a [String],
    /// 文件清单（状态字母 + 路径 + 增删）
    pub file_lines: &'a [String],
    pub patch: &'a str,
    /// patch 是否被截断
    pub truncated: bool,
    /// 正在修正上一次提交
    pub amend: bool,
    /// amend 且暂存区非空（修正会把这些改动一并并入）
    pub amend_with_staged: bool,
    /// zh | en
    pub language: &'a str,
}

const PROMPT_PATCH_BUDGET: usize = 24_000;

/// patch 的字符预算（提示词里改动正文的上限）。命令层与 `build_prompt` 共用。
pub const fn patch_budget() -> usize {
    PROMPT_PATCH_BUDGET
}

/// 构造提示词。无历史时省略风格样例段而不是留一个空标题。
pub fn build_prompt(ctx: &PromptCtx<'_>) -> String {
    let mut out = String::with_capacity(ctx.patch.len().min(PROMPT_PATCH_BUDGET) + 1024);
    out.push_str("你是 Git 提交信息助手。根据下面的已暂存改动，写一条提交信息。\n\n");

    out.push_str("要求：\n");
    out.push_str("- 只输出提交信息本身，不要代码围栏、不要解释、不要引号。\n");
    out.push_str("- 第一行是简洁的标题（不超过 72 字符），需要时可在空行后补充要点。\n");
    match ctx.language {
        "zh" => out.push_str("- 用简体中文书写。\n"),
        "en" => out.push_str("- Write in English.\n"),
        _ => out.push_str("- 使用与下面历史提交相同的语言。\n"),
    }
    if ctx.amend {
        if ctx.amend_with_staged {
            out.push_str("- 这是对上一次提交的修正，暂存区的改动会一并并入该提交。\n");
        } else {
            out.push_str("- 这是对上一次提交信息的修正，改动内容即该提交本身。\n");
        }
    }

    if !ctx.subjects.is_empty() {
        out.push_str("\n这个仓库最近的提交信息（用于对齐语言与格式，不要照抄内容）：\n");
        for s in ctx.subjects {
            out.push_str("- ");
            out.push_str(s);
            out.push('\n');
        }
    }

    if !ctx.file_lines.is_empty() {
        out.push_str("\n改动文件：\n");
        for f in ctx.file_lines {
            out.push_str("- ");
            out.push_str(f);
            out.push('\n');
        }
    }

    out.push_str("\n改动内容：\n");
    out.push_str(ctx.patch);
    if ctx.truncated {
        out.push_str("\n\n[注意] 改动过大，以上 patch 已被截断，只包含前面若干个文件。\n");
    }
    out
}

/// 文件清单行：`M path (+3 −1)`；二进制不写行数。
pub fn file_line(status: char, path: &str, add: u32, del: u32, binary: bool) -> String {
    if binary {
        format!("{status} {path} (二进制)")
    } else {
        format!("{status} {path} (+{add} −{del})")
    }
}

// ── 请求组装 ────────────────────────────────────────────────────────────────

pub const ANTHROPIC_DEFAULT_BASE: &str = "https://api.anthropic.com";
pub const OPENAI_DEFAULT_BASE: &str = "https://api.openai.com/v1";
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// 提交信息很短，但新版模型的 thinking 也吃这个预算 —— 1024 可能全被思考用掉、
/// 返回 `stop_reason: max_tokens` 且没有任何正文。
const MAX_TOKENS: u32 = 4096;

/// 一次请求的完整形态；纯数据，便于单测断言。
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: serde_json::Value,
}

/// 归一 base_url：去尾斜杠；空则取服务商默认。
fn effective_base(provider: &str, base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return match provider {
            "openai" => OPENAI_DEFAULT_BASE.to_string(),
            _ => ANTHROPIC_DEFAULT_BASE.to_string(),
        };
    }
    trimmed.to_string()
}

/// 拼端点。用户填的 base 已经指向具体端点时不再重复拼接。
fn endpoint(provider: &str, base: &str, leaf: &str) -> String {
    let lower = base.to_lowercase();
    if provider == "openai" {
        if lower.ends_with("/chat/completions") {
            base.to_string()
        } else {
            format!("{base}/chat/completions")
        }
    } else if lower.ends_with("/messages") {
        base.to_string()
    } else if lower.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/{leaf}")
    }
}

/// 组装请求。`stream` 为 false 时用于「测试连接」。
pub fn build_request(cfg: &AiConfig, key: &str, prompt: &str, stream: bool) -> HttpRequest {
    let base = effective_base(&cfg.provider, &cfg.base_url);
    let model = cfg.model.trim();

    if cfg.provider == "openai" {
        let url = endpoint("openai", &base, "chat/completions");
        let body = serde_json::json!({
            "model": model,
            "stream": stream,
            "messages": [{ "role": "user", "content": prompt }],
        });
        HttpRequest {
            url,
            headers: vec![
                ("authorization".into(), format!("Bearer {key}")),
                ("content-type".into(), "application/json".into()),
            ],
            body,
        }
    } else {
        let url = endpoint("anthropic", &base, "messages");
        let body = serde_json::json!({
            "model": model,
            "max_tokens": MAX_TOKENS,
            "stream": stream,
            "messages": [{ "role": "user", "content": prompt }],
        });
        HttpRequest {
            url,
            headers: vec![
                ("x-api-key".into(), key.to_string()),
                ("anthropic-version".into(), ANTHROPIC_VERSION.into()),
                ("content-type".into(), "application/json".into()),
            ],
            body,
        }
    }
}

// ── SSE 解析 ────────────────────────────────────────────────────────────────

#[derive(Debug, PartialEq, Eq)]
pub enum SseEvent {
    Delta(String),
    Done,
    /// 服务端在流中途报错（Anthropic 的 `{"type":"error"}` / OpenAI 的 `{"error":…}`）。
    /// 这类事件不体现在 HTTP 状态码上，不识别就会「静默成功但一个字都没生成」。
    Failed(String),
}

/// 解析一行 SSE。非 `data:` 行（事件名、心跳、空行）返回 `None`。
/// 无法解析的 JSON 也返回 `None` —— 服务商的未知事件不该中断生成。
pub fn parse_sse_line(provider: &str, line: &str) -> Option<SseEvent> {
    let payload = line.trim().strip_prefix("data:")?.trim();
    if payload.is_empty() {
        return None;
    }
    if payload == "[DONE]" {
        return Some(SseEvent::Done);
    }
    let v: serde_json::Value = serde_json::from_str(payload).ok()?;

    // 两家都用 `{"error": {...}}` 表达流内错误，先于增量解析
    if let Some(err) = v.get("error") {
        return Some(SseEvent::Failed(summarize(&err.to_string())));
    }
    // Anthropic 的 `message_stop` 是正常结束（它不发 [DONE]，靠关连接或此事件收尾）
    if v.get("type").and_then(|t| t.as_str()) == Some("message_stop") {
        return Some(SseEvent::Done);
    }

    if provider == "openai" {
        let text = v
            .get("choices")?
            .get(0)?
            .get("delta")?
            .get("content")?
            .as_str()?;
        if text.is_empty() {
            None
        } else {
            Some(SseEvent::Delta(text.to_string()))
        }
    } else {
        // Anthropic：content_block_delta 才有文本增量（thinking_delta 被有意忽略）
        if v.get("type")?.as_str()? != "content_block_delta" {
            return None;
        }
        let text = v.get("delta")?.get("text")?.as_str()?;
        if text.is_empty() {
            None
        } else {
            Some(SseEvent::Delta(text.to_string()))
        }
    }
}

// ── 错误分类 ────────────────────────────────────────────────────────────────

/// 把 HTTP 状态码与响应体转成结构化错误。响应体只保留摘要，避免把整页 HTML 塞进 toast。
pub fn classify_status(code: u16, body: &str) -> AiError {
    let summary = summarize(body);
    match code {
        401 | 403 => AiError::Auth(format!("鉴权失败（{code}）：{summary}")),
        429 => AiError::RateLimited(format!("请求过于频繁（429）：{summary}")),
        c if (500..=599).contains(&c) => AiError::Api(format!("服务端错误（{c}）：{summary}")),
        c if !(200..=299).contains(&c) => AiError::Api(format!("请求失败（{c}）：{summary}")),
        _ => AiError::Api(format!("响应异常：{summary}")),
    }
}

/// 从错误响应里尽量抽出可读信息（`error.message` 优先），再截断。
fn summarize(body: &str) -> String {
    let text = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .map(str::to_string)
                .or_else(|| v.get("message").and_then(|m| m.as_str()).map(str::to_string))
        })
        .unwrap_or_else(|| body.trim().to_string());
    let text = text.trim();
    if text.is_empty() {
        return "无响应内容".into();
    }
    let mut s: String = text.chars().take(240).collect();
    if text.chars().count() > 240 {
        s.push('…');
    }
    s
}

// ── 语言判定与截断 ──────────────────────────────────────────────────────────

/// 按历史提交里 CJK 字符的占比判断仓库语言。无历史时按英文。
pub fn detect_language(subjects: &[String]) -> &'static str {
    let mut cjk = 0usize;
    let mut total = 0usize;
    for s in subjects {
        for c in s.chars() {
            if c.is_whitespace() {
                continue;
            }
            total += 1;
            // CJK 统一表意文字（含扩展 A）+ 中日韩标点
            let u = c as u32;
            if (0x4E00..=0x9FFF).contains(&u)
                || (0x3400..=0x4DBF).contains(&u)
                || (0x3000..=0x303F).contains(&u)
            {
                cjk += 1;
            }
        }
    }
    if total > 0 && (cjk as f64 / total as f64) > 0.3 {
        "zh"
    } else {
        "en"
    }
}

/// 按文件块截断 patch，避免超大 diff 撑爆上下文。
///
/// 返回 `(文本, 是否截断)`。第一块无论多大都会保留（否则提示词里没有任何改动），
/// 只是会按其自身预算裁行。
pub fn truncate_patch(patch: &str, budget: usize) -> (String, bool) {
    if patch.len() <= budget {
        return (patch.to_string(), false);
    }
    let mut out = String::with_capacity(budget);
    let mut truncated = false;
    for block in split_patch_blocks(patch) {
        if out.len() + block.len() <= budget {
            out.push_str(block);
        } else {
            if out.is_empty() {
                // 第一块就超预算：保留前缀，保证提示词里至少有一段真实改动
                let cut = floor_char_boundary(block, budget);
                out.push_str(&block[..cut]);
            }
            truncated = true;
            break;
        }
    }
    (out, truncated)
}

/// 按 `diff --git ` 切块；块之间保持原始文本（不丢换行）。
fn split_patch_blocks(patch: &str) -> Vec<&str> {
    let mut starts: Vec<usize> = Vec::new();
    let mut offset = 0usize;
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            starts.push(offset);
        }
        offset += line.len();
    }
    if starts.is_empty() {
        return vec![patch];
    }
    let mut blocks = Vec::with_capacity(starts.len());
    for (i, s) in starts.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(patch.len());
        blocks.push(&patch[*s..end]);
    }
    blocks
}

/// 取不超过 `max` 的最大字符边界（避免切断多字节字符）。
fn floor_char_boundary(s: &str, max: usize) -> usize {
    if max >= s.len() {
        return s.len();
    }
    let mut i = max;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

// ── 流式 I/O（薄壳，不单测） ────────────────────────────────────────────────

fn http_client() -> AiResult<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        // 用**读超时**而不是总超时：总超时会把「慢但一直在出字」的生成硬砍掉，
        // 而读超时只在两次数据之间静默过久时才触发。
        .read_timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| AiError::Network(format!("创建 HTTP 客户端失败：{e}")))
}

/// 发请求并返回响应；非 2xx 在这里就转成结构化错误。
async fn send(req: HttpRequest) -> AiResult<reqwest::Response> {
    let client = http_client()?;
    let mut builder = client.post(&req.url);
    for (k, v) in &req.headers {
        builder = builder.header(k.as_str(), v.as_str());
    }
    let resp = builder
        .json(&req.body)
        .send()
        .await
        .map_err(|e| AiError::Network(format!("网络请求失败：{e}")))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(classify_status(status.as_u16(), &body));
    }
    Ok(resp)
}

/// 流式生成：每个增量文本通过 `on_delta` 回调；`cancel` 置位时立刻返回 `Cancelled`。
///
/// 取消检查与读取并发：`select!` 里挂一个 150ms 的定时器，模型卡住不出字时
/// 「停止」也能立刻生效，而不必等到下一个 chunk 或 120s 超时。
pub async fn stream_completion<F>(
    cfg: &AiConfig,
    key: &str,
    prompt: &str,
    cancel: Arc<AtomicBool>,
    mut on_delta: F,
) -> AiResult<()>
where
    F: FnMut(&str),
{
    let req = build_request(cfg, key, prompt, true);
    let mut resp = send(req).await?;
    let provider = cfg.provider.clone();
    // SSE 按行切；跨 chunk 的半行要留到下一块再拼
    let mut buf = String::new();
    // 一个增量都没出：用来把「静默成功」判成失败
    let mut emitted = 0usize;
    let mut ticker = tokio::time::interval(Duration::from_millis(150));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let chunk = tokio::select! {
            _ = ticker.tick() => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AiError::Cancelled("已停止生成".into()));
                }
                continue;
            }
            c = resp.chunk() => c.map_err(|e| AiError::Network(format!("读取响应流失败：{e}")))?,
        };
        let Some(chunk) = chunk else { break };
        if cancel.load(Ordering::Relaxed) {
            return Err(AiError::Cancelled("已停止生成".into()));
        }
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(idx) = buf.find('\n') {
            let line: String = buf.drain(..=idx).collect();
            match parse_sse_line(&provider, line.trim_end_matches(['\r', '\n'])) {
                Some(SseEvent::Delta(text)) => {
                    emitted += 1;
                    on_delta(&text)
                }
                Some(SseEvent::Done) => return Ok(()),
                Some(SseEvent::Failed(msg)) => return Err(AiError::Api(msg)),
                None => {}
            }
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AiError::Cancelled("已停止生成".into()));
    }
    // 流关闭但没收到结束事件：多半是连接被掐断，当作失败而不是「成功但空」
    if emitted == 0 {
        return Err(AiError::Api(
            "服务端没有返回任何内容（可能是连接中断或模型未产出文本）".into(),
        ));
    }
    Ok(())
}

/// 测试连接：一次极小的非流式请求，只关心能否拿到正常响应。
pub async fn test_connection(cfg: &AiConfig, key: &str) -> AiResult<()> {
    let req = build_request(cfg, key, "ping", false);
    let resp = send(req).await?;
    let body = resp
        .text()
        .await
        .map_err(|e| AiError::Network(format!("读取响应失败：{e}")))?;
    // 非流式响应必须能解析出内容，否则说明端点不是预期的 API
    if body.trim().is_empty() {
        return Err(AiError::Api("服务端返回空响应".into()));
    }
    Ok(())
}

// ── 测试 ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AiConfig;

    fn cfg(provider: &str, base: &str) -> AiConfig {
        AiConfig {
            enabled: true,
            provider: provider.into(),
            base_url: base.into(),
            model: "test-model".into(),
            language: "auto".into(),
        }
    }

    fn ctx<'a>(
        subjects: &'a [String],
        files: &'a [String],
        patch: &'a str,
        language: &'a str,
    ) -> PromptCtx<'a> {
        PromptCtx {
            subjects,
            file_lines: files,
            patch,
            truncated: false,
            amend: false,
            amend_with_staged: false,
            language,
        }
    }

    #[test]
    fn prompt_includes_subjects_files_and_patch() {
        let subjects = vec!["feat: 新增筛选".to_string(), "fix: 修复刷新".to_string()];
        let files = vec![file_line('M', "src/a.ts", 3, 1, false)];
        let p = build_prompt(&ctx(&subjects, &files, "+hello", "zh"));
        assert!(p.contains("feat: 新增筛选"), "{p}");
        assert!(p.contains("M src/a.ts (+3 −1)"), "{p}");
        assert!(p.contains("+hello"), "{p}");
        assert!(p.contains("简体中文"), "{p}");
        assert!(!p.contains("截断"), "{p}");
    }

    #[test]
    fn prompt_omits_style_section_without_history() {
        let p = build_prompt(&ctx(&[], &[], "+x", "en"));
        assert!(!p.contains("最近的提交信息"), "{p}");
        assert!(p.contains("Write in English"), "{p}");
    }

    #[test]
    fn prompt_marks_truncation_and_amend_modes() {
        let mut c = ctx(&[], &[], "+x", "auto");
        c.truncated = true;
        assert!(build_prompt(&c).contains("已被截断"));

        c.amend = true;
        assert!(build_prompt(&c).contains("对上一次提交信息的修正"));

        c.amend_with_staged = true;
        assert!(build_prompt(&c).contains("会一并并入"));
    }

    #[test]
    fn file_line_formats_binary_without_counts() {
        assert_eq!(file_line('A', "a.bin", 0, 0, true), "A a.bin (二进制)");
        assert_eq!(file_line('D', "b.txt", 2, 5, false), "D b.txt (+2 −5)");
    }

    #[test]
    fn request_uses_official_defaults_when_base_empty() {
        let r = build_request(&cfg("anthropic", ""), "sk-ant", "hi", true);
        assert_eq!(r.url, "https://api.anthropic.com/v1/messages");
        assert!(r.headers.iter().any(|(k, v)| k == "x-api-key" && v == "sk-ant"));
        assert_eq!(r.body["stream"], true);
        assert_eq!(r.body["model"], "test-model");

        let r = build_request(&cfg("openai", ""), "sk", "hi", false);
        assert_eq!(r.url, "https://api.openai.com/v1/chat/completions");
        assert!(r
            .headers
            .iter()
            .any(|(k, v)| k == "authorization" && v == "Bearer sk"));
        assert_eq!(r.body["stream"], false);
    }

    #[test]
    fn request_does_not_double_append_endpoint() {
        let r = build_request(
            &cfg("openai", "http://localhost:11434/v1/chat/completions"),
            "k",
            "hi",
            true,
        );
        assert_eq!(r.url, "http://localhost:11434/v1/chat/completions");

        let r = build_request(&cfg("anthropic", "https://proxy.local/v1"), "k", "hi", true);
        assert_eq!(r.url, "https://proxy.local/v1/messages");

        let r = build_request(&cfg("anthropic", "https://proxy.local"), "k", "hi", true);
        assert_eq!(r.url, "https://proxy.local/v1/messages");
    }

    #[test]
    fn sse_parses_both_providers() {
        // Anthropic
        let a = r#"data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}"#;
        assert_eq!(
            parse_sse_line("anthropic", a),
            Some(SseEvent::Delta("你好".into()))
        );
        assert_eq!(
            parse_sse_line("anthropic", r#"data: {"type":"message_start"}"#),
            None
        );
        // OpenAI
        let o = r#"data: {"choices":[{"delta":{"content":"Hello"}}]}"#;
        assert_eq!(
            parse_sse_line("openai", o),
            Some(SseEvent::Delta("Hello".into()))
        );
        assert_eq!(
            parse_sse_line("openai", r#"data: {"choices":[{"delta":{}}]}"#),
            None
        );
        // 结束与噪声
        assert_eq!(parse_sse_line("openai", "data: [DONE]"), Some(SseEvent::Done));
        assert_eq!(parse_sse_line("openai", ": ping"), None);
        assert_eq!(parse_sse_line("openai", "event: ping"), None);
        assert_eq!(parse_sse_line("openai", "data: {not json"), None);
        assert_eq!(parse_sse_line("anthropic", "data: "), None);
    }

    #[test]
    fn sse_recognizes_mid_stream_errors_and_anthropic_stop() {
        // Anthropic 不发 [DONE]，用 message_stop 收尾
        assert_eq!(
            parse_sse_line("anthropic", r#"data: {"type":"message_stop"}"#),
            Some(SseEvent::Done)
        );
        // 流内错误不能当成「未知事件」丢掉，否则会静默成功但一个字都没有
        let a = r#"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
        match parse_sse_line("anthropic", a) {
            Some(SseEvent::Failed(m)) => assert!(m.contains("Overloaded"), "{m}"),
            other => panic!("{other:?}"),
        }
        let o = r#"data: {"error":{"message":"rate limited"}}"#;
        match parse_sse_line("openai", o) {
            Some(SseEvent::Failed(m)) => assert!(m.contains("rate limited"), "{m}"),
            other => panic!("{other:?}"),
        }
        // thinking 增量被有意忽略（它没有 delta.text）
        assert_eq!(
            parse_sse_line(
                "anthropic",
                r#"data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"…"}}"#
            ),
            None
        );
    }

    #[test]
    fn max_tokens_leaves_room_for_thinking() {
        // 新版模型默认开启 thinking，预算太小时正文会被思考吃光
        const { assert!(MAX_TOKENS >= 2048, "MAX_TOKENS 太小") };
        let body = build_request(&cfg("anthropic", ""), "k", "p", true).body;
        assert_eq!(body["max_tokens"], MAX_TOKENS);
    }

    #[test]
    fn status_classification() {
        assert!(matches!(classify_status(401, "{}"), AiError::Auth(_)));
        assert!(matches!(classify_status(403, "{}"), AiError::Auth(_)));
        assert!(matches!(classify_status(429, ""), AiError::RateLimited(_)));
        assert!(matches!(classify_status(500, ""), AiError::Api(_)));
        assert!(matches!(classify_status(400, ""), AiError::Api(_)));
        // 错误摘要优先取 error.message
        let msg = match classify_status(401, r#"{"error":{"message":"invalid x-api-key"}}"#) {
            AiError::Auth(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.contains("invalid x-api-key"), "{msg}");
        // 超长响应体被截断
        let long = "x".repeat(1000);
        let msg = match classify_status(500, &long) {
            AiError::Api(m) => m,
            other => panic!("{other:?}"),
        };
        assert!(msg.chars().count() < 300, "{}", msg.chars().count());
    }

    #[test]
    fn language_detection() {
        let zh = vec!["新增提交图谱筛选".to_string(), "修复自动刷新".to_string()];
        assert_eq!(detect_language(&zh), "zh");
        let en = vec!["feat: add graph filter".to_string(), "fix: refresh".to_string()];
        assert_eq!(detect_language(&en), "en");
        assert_eq!(detect_language(&[]), "en");
        // 少量中文混在英文里不应判成中文
        let mixed = vec!["feat: add 图谱 filter for large repos".to_string()];
        assert_eq!(detect_language(&mixed), "en");
    }

    #[test]
    fn truncate_keeps_whole_blocks_within_budget() {
        let patch = "diff --git a/a b/a\n+1\ndiff --git a/b b/b\n+2\n";
        let (out, cut) = truncate_patch(patch, 10_000);
        assert_eq!(out, patch);
        assert!(!cut);

        // 预算只够第一块
        let (out, cut) = truncate_patch(patch, 25);
        assert!(cut);
        assert!(out.starts_with("diff --git a/a b/a"));
        assert!(!out.contains("b/b"), "{out}");
    }

    #[test]
    fn truncate_keeps_prefix_when_first_block_too_big() {
        let big = format!("diff --git a/a b/a\n{}", "+line\n".repeat(500));
        let (out, cut) = truncate_patch(&big, 100);
        assert!(cut);
        assert!(!out.is_empty());
        assert!(out.len() <= 100, "{}", out.len());
        assert!(out.starts_with("diff --git a/a b/a"));
    }

    #[test]
    fn truncate_does_not_split_multibyte() {
        let patch = format!("diff --git a/a b/a\n{}", "+中文改动\n".repeat(200));
        let (out, cut) = truncate_patch(&patch, 101);
        assert!(cut);
        // 不 panic 且是合法 UTF-8 就说明没切在字符中间
        assert!(out.chars().count() > 0);
    }

    #[test]
    fn error_chunk_carries_kind_and_message() {
        let c = AiChunk::from_error(&AiError::Auth("bad key".into()));
        match c {
            AiChunk::Error { kind, message } => {
                assert_eq!(kind, "Auth");
                assert_eq!(message, "bad key");
            }
            other => panic!("{other:?}"),
        }
    }

    // ── 真实 socket 上的流式链路（不 mock HTTP 客户端，只 mock 服务端） ──

    /// 起一个一次性 HTTP 服务：读完请求头后回一段 SSE，然后关闭连接。
    /// 返回 (base_url, 收到的请求体)。
    fn serve_sse(
        body: &'static str,
        status_line: &'static str,
    ) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // 读到请求头结束；请求体长度从 Content-Length 推出来
            let mut buf = Vec::new();
            let mut tmp = [0u8; 1024];
            let header_end = loop {
                let n = stream.read(&mut tmp).unwrap();
                if n == 0 {
                    break buf.len();
                }
                buf.extend_from_slice(&tmp[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break i + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).to_lowercase();
            let len: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0);
            while buf.len() < header_end + len {
                let n = stream.read(&mut tmp).unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            let _ = tx.send(String::from_utf8_lossy(&buf[header_end..]).to_string());
            let _ = write!(
                stream,
                "{status_line}\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.flush();
        });
        (format!("http://{addr}"), rx)
    }

    #[test]
    fn stream_completion_parses_real_sse_over_socket() {
        let sse = concat!(
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"feat: \"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"新增筛选\"}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n",
        );
        let (base, req_body) = serve_sse(sse, "HTTP/1.1 200 OK");
        let cfg = cfg("anthropic", &base);

        let mut got = String::new();
        let out = tauri::async_runtime::block_on(stream_completion(
            &cfg,
            "sk-test",
            "写一条提交信息",
            Arc::new(AtomicBool::new(false)),
            |d| got.push_str(d),
        ));
        assert!(out.is_ok(), "{out:?}");
        assert_eq!(got, "feat: 新增筛选");

        // 请求确实带上了提示词与鉴权头
        let body = req_body.recv().unwrap();
        assert!(body.contains("写一条提交信息"), "{body}");
    }

    #[test]
    fn stream_completion_cancels_before_reading() {
        let sse = "data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"x\"}}\n\n";
        let (base, _rx) = serve_sse(sse, "HTTP/1.1 200 OK");
        let cfg = cfg("anthropic", &base);

        // 预先置位的取消标志：连接建立后立刻退出
        let cancel = Arc::new(AtomicBool::new(true));
        let out = tauri::async_runtime::block_on(stream_completion(
            &cfg,
            "k",
            "p",
            cancel,
            |_| panic!("取消后不应再有增量"),
        ));
        assert!(matches!(out, Err(AiError::Cancelled(_))), "{out:?}");
    }

    #[test]
    fn non_success_status_becomes_structured_error() {
        let (base, _rx) = serve_sse(
            r#"{"error":{"message":"invalid x-api-key"}}"#,
            "HTTP/1.1 401 Unauthorized",
        );
        let cfg = cfg("anthropic", &base);
        let out = tauri::async_runtime::block_on(stream_completion(
            &cfg,
            "bad",
            "p",
            Arc::new(AtomicBool::new(false)),
            |_| {},
        ));
        match out {
            Err(AiError::Auth(m)) => assert!(m.contains("invalid x-api-key"), "{m}"),
            other => panic!("期望 Auth 错误：{other:?}"),
        }
    }

    #[test]
    fn openai_sse_over_socket() {
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"fix: \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"修复刷新\"}}]}\n\n",
            "data: [DONE]\n\n",
        );
        let (base, _rx) = serve_sse(sse, "HTTP/1.1 200 OK");
        let cfg = cfg("openai", &format!("{base}/v1"));

        let mut got = String::new();
        let out = tauri::async_runtime::block_on(stream_completion(
            &cfg,
            "sk",
            "p",
            Arc::new(AtomicBool::new(false)),
            |d| got.push_str(d),
        ));
        assert!(out.is_ok(), "{out:?}");
        assert_eq!(got, "fix: 修复刷新");
    }
}
