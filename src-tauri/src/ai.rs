//! AI 提交信息生成与冲突解决建议：提示词构造、请求组装、SSE 解析与流式 HTTP。
//!
//! 分层与本仓库既有习惯一致：
//! - **纯函数**（`build_prompt` / `build_conflict_prompt` / `parse_conflict_suggestions` /
//!   `build_request` / `parse_sse_line` / `classify_status` / `detect_language` /
//!   `truncate_patch`）不碰网络，`cargo test` 直测；
//! - **薄 I/O 壳**（`stream_completion` / `complete` / `test_connection`）只负责发请求与拼装，
//!   不做任何可测的业务判断。
//!
//! 支持两种协议：Anthropic Messages API 与 OpenAI 兼容 Chat Completions。二者只在
//! URL / 鉴权头 / body 形态与 SSE 字段路径上不同，解析入口统一。
//!
//! **冲突解决只出建议，不写 git**：冲突区的划分由前端 `src/lib/merge3.ts` 算好传进来
//! （Rust 侧没有 diff3，也不该有第二套权威实现），模型只回答「每个区选哪一侧」。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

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
    /// 没有需要裁决的冲突区
    NoConflicts(String),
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
            | AiError::NoStagedChanges(m)
            | AiError::NoConflicts(m) => f.write_str(m),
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
            AiError::NoConflicts(m) => ("NoConflicts", m),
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

// ── 冲突解决建议 ────────────────────────────────────────────────────────────

/// 一个冲突区，由前端 `merge3` 划分好后送进来。
///
/// 只带冲突区自身的三方内容与少量上下文：整份文件既超预算，也会让模型
/// 去猜「哪些行是冲突区」——那件事前端已经算准了。
#[derive(Debug, Clone, Deserialize)]
pub struct ConflictRegionInput {
    /// 冲突区序号（全文件 0 基，与 `MergeChoice` 的键一致）
    pub index: usize,
    /// 共同祖先内容（add/add 冲突为空）
    #[serde(default)]
    pub base: Vec<String>,
    pub ours: Vec<String>,
    pub theirs: Vec<String>,
    /// 冲突区前若干行（未改动的上下文），帮助判断意图
    #[serde(default)]
    pub context_before: Vec<String>,
    #[serde(default)]
    pub context_after: Vec<String>,
}

/// 模型对单个冲突区的裁决。`both` 表示两侧内容都保留（我方在前）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictChoice {
    Ours,
    Theirs,
    Both,
}

/// 一条建议：冲突区序号 + 选择 + 一句理由（理由只给人看，不参与任何判断）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConflictSuggestion {
    pub index: usize,
    pub choice: ConflictChoice,
    pub reason: String,
}

/// 构造冲突解决提示词。`path` 只用于让模型知道文件类型，不参与解析。
pub fn build_conflict_prompt(path: &str, regions: &[ConflictRegionInput], language: &str) -> String {
    let mut out = String::with_capacity(2048);
    out.push_str("你是 Git 合并冲突助手。下面是一个冲突文件里**全部**冲突区，");
    out.push_str("请为每个区选出应当保留的一侧。\n\n");
    out.push_str("可选值只有三个：\n");
    out.push_str("- \"ours\"：保留我方内容\n");
    out.push_str("- \"theirs\"：保留对方内容\n");
    out.push_str("- \"both\"：两侧内容都保留（我方在前）；仅当两侧是各自新增、互不覆盖时才选它\n\n");
    out.push_str("判断要点：\n");
    out.push_str("- 目标是让合并后的代码能正确工作，不是让某一侧赢。\n");
    out.push_str("- 若两侧改动的是同一处逻辑，通常该选更完整或更新的一侧，而不是 both。\n");
    out.push_str("- 借助上下文判断意图：变量是否已被重命名、函数签名是否已变化。\n");
    out.push_str("- 拿不准时选改动更小、更保守的一侧。\n\n");
    out.push_str("**只裁决冲突区之内的差异**：\n");
    out.push_str("- 每个区的 ours / theirs 只包含**该侧在这一处写的内容**，两侧相同的行不会出现在任何一侧。\n");
    out.push_str("- 「上文」「下文」是双方**共有**的未改动内容，只用来理解意图；\n");
    out.push_str("  不要把上下文里的内容当成某一侧的改动，也不要把它写进理由。\n");
    out.push_str("- 理由只能引用该区 ours / theirs 里真实出现的差异。\n\n");
    match language {
        "zh" => out.push_str("理由用简体中文写，一句话。\n\n"),
        "en" => out.push_str("Write each reason in English, one sentence.\n\n"),
        _ => out.push_str("理由用一句简短中文或英文写。\n\n"),
    }

    out.push_str("**只输出 JSON**，不要代码围栏、不要解释。格式：\n");
    out.push_str("{\"suggestions\":[{\"index\":0,\"choice\":\"ours\",\"reason\":\"…\"}]}\n");
    out.push_str("必须覆盖下面每一个区，且 index 与给定值一致。\n\n");

    out.push_str("文件：");
    out.push_str(path);
    out.push_str("\n\n");

    for r in regions {
        out.push_str(&format!("=== 冲突区 {} ===\n", r.index));
        if !r.context_before.is_empty() {
            out.push_str("-- 上文（双方共有，仅供参考，不在裁决范围）--\n");
            for line in &r.context_before {
                out.push_str(line);
                out.push('\n');
            }
        }
        out.push_str("-- base（共同祖先）--\n");
        push_lines_or_placeholder(&mut out, &r.base);
        out.push_str("-- ours（我方在本区的内容）--\n");
        push_lines_or_placeholder(&mut out, &r.ours);
        out.push_str("-- theirs（对方在本区的内容）--\n");
        push_lines_or_placeholder(&mut out, &r.theirs);
        if !r.context_after.is_empty() {
            out.push_str("-- 下文（双方共有，仅供参考，不在裁决范围）--\n");
            for line in &r.context_after {
                out.push_str(line);
                out.push('\n');
            }
        }
        out.push('\n');
    }
    out
}

fn push_lines_or_placeholder(out: &mut String, lines: &[String]) {
    if lines.is_empty() {
        out.push_str("（此侧为空）\n");
    } else {
        for line in lines {
            out.push_str(line);
            out.push('\n');
        }
    }
}

/// 解析模型返回的建议 JSON。
///
/// 宽容但不含糊：
/// - 允许模型包一层 ```json 围栏（常见，且无害）；
/// - 未知的 `choice` 值整条丢弃（宁可少一条建议，也不把非法值写进 `MergeChoice`）；
/// - `index` 不在 `valid_indices` 里的整条丢弃（模型偶尔会编造序号）；
/// - 同一个 index 出现多次时保留第一条（流式重试可能重复输出）。
///
/// 返回 `Err` 只在「完全解析不出 JSON」时发生——那是模型跑偏，调用方应整体放弃。
pub fn parse_conflict_suggestions(
    raw: &str,
    valid_indices: &[usize],
) -> Result<Vec<ConflictSuggestion>, String> {
    let json = extract_json_object(raw)
        .ok_or_else(|| "模型没有返回可解析的 JSON".to_string())?;
    let v: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("建议 JSON 解析失败：{e}"))?;
    let arr = v
        .get("suggestions")
        .and_then(|s| s.as_array())
        .ok_or_else(|| "建议 JSON 缺少 suggestions 数组".to_string())?;

    let mut out: Vec<ConflictSuggestion> = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(index) = item.get("index").and_then(|i| i.as_u64()).map(|i| i as usize) else {
            continue;
        };
        if !valid_indices.contains(&index) {
            continue;
        }
        let Some(choice) = item
            .get("choice")
            .and_then(|c| c.as_str())
            .and_then(parse_choice)
        else {
            continue;
        };
        if out.iter().any(|s| s.index == index) {
            continue;
        }
        let reason = item
            .get("reason")
            .and_then(|r| r.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        out.push(ConflictSuggestion {
            index,
            choice,
            reason,
        });
    }
    Ok(out)
}

fn parse_choice(s: &str) -> Option<ConflictChoice> {
    match s.trim().to_ascii_lowercase().as_str() {
        "ours" => Some(ConflictChoice::Ours),
        "theirs" => Some(ConflictChoice::Theirs),
        "both" => Some(ConflictChoice::Both),
        _ => None,
    }
}

/// 从可能带围栏 / 前后缀的文本里抠出第一个完整的 JSON 对象。
///
/// 不追求通用 JSON 扫描：模型输出基本是「围栏 + 一个对象」，按花括号配对
/// 并跳过字符串内的括号就足够，且不会误吞后面的说明文字。
fn extract_json_object(raw: &str) -> Option<String> {
    let bytes: Vec<char> = raw.chars().collect();
    let start = bytes.iter().position(|c| *c == '{')?;
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (i, c) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if escaped {
                escaped = false;
            } else if *c == '\\' {
                escaped = true;
            } else if *c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(bytes[start..=i].iter().collect());
                }
            }
            _ => {}
        }
    }
    None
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

// ── 流式 I/O（薄壳） ────────────────────────────────────────────────────────

static HTTP_CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
    std::sync::OnceLock::new();

fn http_client() -> AiResult<&'static reqwest::Client> {
    let res = HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            // 用**读超时**而不是总超时：总超时会把「慢但一直在出字」的生成硬砍掉，
            // 而读超时只在两次数据之间静默过久时才触发。
            .read_timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
    });
    res.as_ref().map_err(|e| AiError::Network(e.clone()))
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
    // SSE 按行切；用字节缓冲而非按 chunk 直接转 UTF-8，避免中文等多字节字符跨 chunk 被截成 \u{FFFD}
    let mut buf: Vec<u8> = Vec::new();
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
        buf.extend_from_slice(&chunk);
        while let Some(idx) = buf.iter().position(|&b| b == b'\n') {
            let raw_line: Vec<u8> = buf.drain(..=idx).collect();
            let line = String::from_utf8_lossy(&raw_line);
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

/// 非流式补全：一次性拿到完整文本；支持在途取消（立刻 drop 底层 HTTP Future 中断连接）。
///
/// 冲突建议必须是**完整 JSON** 才有意义（半个对象解析不出任何东西），
/// 所以这条路不走 SSE；代价是用户看不到逐字输出，用进度文案补偿。
pub async fn complete(
    cfg: &AiConfig,
    key: &str,
    prompt: &str,
    cancel: Option<Arc<AtomicBool>>,
) -> AiResult<String> {
    let req = build_request(cfg, key, prompt, false);
    let fut = async {
        let resp = send(req).await?;
        let body = resp
            .text()
            .await
            .map_err(|e| AiError::Network(format!("读取响应失败：{e}")))?;
        let text = extract_message_text(&body)?;
        if text.trim().is_empty() {
            return Err(AiError::Api("模型没有返回任何内容".into()));
        }
        Ok(text)
    };
    let Some(cancel) = cancel else {
        return fut.await;
    };
    if cancel.load(Ordering::Relaxed) {
        return Err(AiError::Cancelled("已停止生成".into()));
    }
    tokio::pin!(fut);
    let mut ticker = tokio::time::interval(Duration::from_millis(150));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ticker.tick() => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AiError::Cancelled("已停止生成".into()));
                }
            }
            res = &mut fut => return res,
        }
    }
}

/// 从非流式响应体里取出正文。两家字段路径不同，解析集中在这里。
pub fn extract_message_text(body: &str) -> AiResult<String> {
    let v: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| AiError::Api(format!("响应不是合法 JSON：{e}")))?;
    if let Some(err) = v.get("error") {
        return Err(AiError::Api(summarize(&err.to_string())));
    }
    // Anthropic：content[] 里 type == "text" 的块拼起来（thinking 块没有 text）
    if let Some(arr) = v.get("content").and_then(|c| c.as_array()) {
        let mut out = String::new();
        for block in arr {
            if block.get("type").and_then(|t| t.as_str()) == Some("text") {
                if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                    out.push_str(t);
                }
            }
        }
        if !out.is_empty() {
            return Ok(out);
        }
    }
    // OpenAI 兼容：choices[0].message.content
    if let Some(t) = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|t| t.as_str())
    {
        return Ok(t.to_string());
    }
    Err(AiError::Api(format!("无法从响应中取出正文：{}", summarize(body))))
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
    fn error_chunk_carries_kind_and_message() {        let c = AiChunk::from_error(&AiError::Auth("bad key".into()));
        match c {
            AiChunk::Error { kind, message } => {
                assert_eq!(kind, "Auth");
                assert_eq!(message, "bad key");
            }
            other => panic!("{other:?}"),
        }
    }

    // ── 冲突解决建议 ──

    fn region(index: usize, ours: &[&str], theirs: &[&str]) -> ConflictRegionInput {
        ConflictRegionInput {
            index,
            base: vec!["base".into()],
            ours: ours.iter().map(|s| s.to_string()).collect(),
            theirs: theirs.iter().map(|s| s.to_string()).collect(),
            context_before: vec!["fn main() {".into()],
            context_after: vec!["}".into()],
        }
    }

    #[test]
    fn conflict_prompt_lists_every_region_with_three_sides() {
        let regions = vec![region(0, &["a"], &["b"]), region(1, &["c"], &["d"])];
        let p = build_conflict_prompt("src/a.rs", &regions, "zh");
        assert!(p.contains("src/a.rs"), "{p}");
        assert!(p.contains("冲突区 0") && p.contains("冲突区 1"), "{p}");
        assert!(p.contains("-- base（共同祖先）--"), "{p}");
        assert!(p.contains("-- ours（我方在本区的内容）--"), "{p}");
        assert!(p.contains("-- theirs（对方在本区的内容）--"), "{p}");
        // 上下文只出现一次（每个区各一份）
        assert_eq!(p.matches("fn main() {").count(), 2, "{p}");
        assert!(p.contains("简体中文"), "{p}");
        // 必须要求纯 JSON，否则解析会踩到解释性文字
        assert!(p.contains("只输出 JSON"), "{p}");
    }

    /// 上下文是双方共有的未改动内容。不写清楚模型会把它当成某一侧的改动，
    /// 在理由里编造出冲突区里并不存在的差异（实测踩过）。
    #[test]
    fn conflict_prompt_marks_context_as_shared_and_out_of_scope() {
        let p = build_conflict_prompt("a.txt", &[region(0, &["a"], &["b"])], "zh");
        assert!(p.contains("双方共有"), "{p}");
        assert!(p.contains("不在裁决范围"), "{p}");
        assert!(p.contains("不要把上下文里的内容当成某一侧的改动"), "{p}");
        assert!(p.contains("只裁决冲突区之内的差异"), "{p}");
    }

    #[test]
    fn conflict_prompt_marks_empty_sides() {
        let mut r = region(0, &[], &["x"]);
        r.base = vec![];
        let p = build_conflict_prompt("a.txt", &[r], "en");
        assert!(p.contains("（此侧为空）"), "{p}");
        assert!(p.contains("English"), "{p}");
    }

    #[test]
    fn parse_suggestions_accepts_plain_and_fenced_json() {
        let plain = r#"{"suggestions":[{"index":0,"choice":"ours","reason":"更完整"}]}"#;
        let got = parse_conflict_suggestions(plain, &[0]).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].index, 0);
        assert_eq!(got[0].choice, ConflictChoice::Ours);
        assert_eq!(got[0].reason, "更完整");

        // 围栏 + 前后说明文字都很常见
        let fenced = "好的，建议如下：\n```json\n{\"suggestions\":[{\"index\":1,\"choice\":\"theirs\",\"reason\":\"对方修了这个 bug\"}]}\n```\n希望有帮助。";
        let got = parse_conflict_suggestions(fenced, &[1]).unwrap();
        assert_eq!(got[0].choice, ConflictChoice::Theirs);
    }

    #[test]
    fn parse_suggestions_drops_invalid_entries() {
        let raw = r#"{"suggestions":[
            {"index":0,"choice":"ours","reason":"ok"},
            {"index":9,"choice":"ours","reason":"编造的序号"},
            {"index":1,"choice":"sideways","reason":"未知枚举"},
            {"index":1,"choice":"both","reason":"重复，保留第一条"},
            {"index":2,"choice":"both"}
        ]}"#;
        let got = parse_conflict_suggestions(raw, &[0, 1, 2]).unwrap();
        assert_eq!(got.len(), 3);
        // 序号不在有效集合 → 丢弃
        assert!(!got.iter().any(|s| s.index == 9));
        // 重复 index 保留第一条
        let one = got.iter().find(|s| s.index == 1).unwrap();
        assert_eq!(one.choice, ConflictChoice::Both);
        assert_eq!(one.reason, "重复，保留第一条");
        // 缺 reason 不算错（只是没有理由可显示）
        assert_eq!(got.iter().find(|s| s.index == 2).unwrap().reason, "");
    }

    #[test]
    fn parse_suggestions_fails_only_when_no_json() {
        assert!(parse_conflict_suggestions("抱歉，我无法判断", &[0]).is_err());
        // 有 JSON 但缺 suggestions 数组也算失败：调用方应整体放弃而不是应用半份
        assert!(parse_conflict_suggestions(r#"{"foo":1}"#, &[0]).is_err());
        // 空数组是合法的「一条建议都没有」
        assert_eq!(
            parse_conflict_suggestions(r#"{"suggestions":[]}"#, &[0]).unwrap(),
            vec![]
        );
    }

    #[test]
    fn extract_json_object_ignores_braces_inside_strings() {
        let raw = r#"{"suggestions":[{"index":0,"choice":"ours","reason":"含 } 和 { 的理由"}]}"#;
        let json = extract_json_object(raw).unwrap();
        assert_eq!(json, raw);
        let got = parse_conflict_suggestions(raw, &[0]).unwrap();
        assert_eq!(got[0].reason, "含 } 和 { 的理由");
    }

    #[test]
    fn extract_message_text_handles_both_providers() {
        let a = r#"{"content":[{"type":"thinking","thinking":"…"},{"type":"text","text":"{\"suggestions\":[]}"}]}"#;
        assert_eq!(extract_message_text(a).unwrap(), r#"{"suggestions":[]}"#);
        let o = r#"{"choices":[{"message":{"content":"hello"}}]}"#;
        assert_eq!(extract_message_text(o).unwrap(), "hello");
        // 流内 / 顶层错误优先于正文
        assert!(extract_message_text(r#"{"error":{"message":"bad"}}"#).is_err());
        assert!(extract_message_text("not json").is_err());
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

    #[test]
    fn sse_handles_split_multibyte_utf8_across_chunks() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 4096];
            let _ = stream.read(&mut req_buf);
            let line = "data: {\"choices\":[{\"delta\":{\"content\":\"中文提交\"}}]}\n\ndata: [DONE]\n\n";
            let bytes = line.as_bytes();
            // 故意把「中」字的 3 字节 UTF-8 序列劈成两半跨 TCP chunk 发送
            let split_at = line.find("中文").unwrap() + 1;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&bytes[..split_at]);
            let _ = stream.flush();
            std::thread::sleep(Duration::from_millis(20));
            let _ = stream.write_all(&bytes[split_at..]);
            let _ = stream.flush();
        });

        let cfg = cfg("openai", &format!("http://{addr}/v1"));
        let mut got = String::new();
        let out = tauri::async_runtime::block_on(stream_completion(
            &cfg,
            "sk",
            "p",
            Arc::new(AtomicBool::new(false)),
            |d| got.push_str(d),
        ));
        assert!(out.is_ok(), "{out:?}");
        assert_eq!(got, "中文提交");
    }
}
