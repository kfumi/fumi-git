//! git CLI 封装层 —— 唯一的 Git 后端（ADR：禁止引入 libgit2/gitoxide 作为行为源）。
//!
//! 所有 Git 读写都经过这里 spawn 真实 git 进程、解析 porcelain 输出，
//! 由此免费继承用户的 gitconfig、hooks、credential helper 与 SSH agent。
//! 测试使用真实 git 在临时目录构造夹具仓库，不 mock git 本身。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 结构化错误：前端据此渲染引导/指引，而不是裸报错。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "message")]
pub enum GitError {
    NotARepo(String),
    BareRepo(String),
    NoUpstream(String),
    NonFastForward(String),
    NothingToCommit(String),
    CommandFailed(String),
    Io(String),
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GitError::NotARepo(m)
            | GitError::BareRepo(m)
            | GitError::NoUpstream(m)
            | GitError::NonFastForward(m)
            | GitError::NothingToCommit(m)
            | GitError::CommandFailed(m)
            | GitError::Io(m) => write!(f, "{m}"),
        }
    }
}

impl From<std::io::Error> for GitError {
    fn from(e: std::io::Error) -> Self {
        GitError::Io(e.to_string())
    }
}

pub type GitResult<T> = Result<T, GitError>;

/// 单次 git 调用的完整输出（测试断言 stderr 用）。
pub struct GitOutput {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

/// 单次 git 子进程执行的只读审计日志（供前端「Git 命令日志」抽屉展示）。
#[derive(Debug, Clone, Serialize)]
pub struct GitCommandLogEntry {
    pub id: u64,
    /// unix 毫秒时间戳
    pub timestamp: i64,
    /// 工作目录（若有）
    pub cwd: Option<String>,
    /// 脱敏后的完整命令（git <args...>）
    pub command: String,
    /// 进程退出码；未能启动或被信号终止时为 None
    pub exit_code: Option<i32>,
    pub success: bool,
    /// 耗时（毫秒）
    pub duration_ms: u64,
    /// stderr（截断至上限，避免超大输出撑爆内存）
    pub stderr: String,
}

const CMD_LOG_CAPACITY: usize = 300;
const CMD_LOG_STDERR_LIMIT: usize = 4096;

type CommandLogEmitter = Box<dyn Fn(&GitCommandLogEntry) + Send + Sync>;

static CMD_LOG: OnceLock<Mutex<VecDeque<GitCommandLogEntry>>> = OnceLock::new();
static CMD_LOG_SEQ: AtomicU64 = AtomicU64::new(1);
static CMD_LOG_EMITTER: OnceLock<Mutex<Option<CommandLogEmitter>>> = OnceLock::new();

fn cmd_log_buf() -> &'static Mutex<VecDeque<GitCommandLogEntry>> {
    CMD_LOG.get_or_init(|| Mutex::new(VecDeque::with_capacity(CMD_LOG_CAPACITY)))
}

fn cmd_log_emitter() -> &'static Mutex<Option<CommandLogEmitter>> {
    CMD_LOG_EMITTER.get_or_init(|| Mutex::new(None))
}

/// 注册日志实时推送回调（由 lib.rs 在启动时绑定到 Tauri event）。
pub fn set_command_log_emitter(emitter: impl Fn(&GitCommandLogEntry) + Send + Sync + 'static) {
    if let Ok(mut slot) = cmd_log_emitter().lock() {
        *slot = Some(Box::new(emitter));
    }
}

/// 返回环形缓冲区中全部历史命令日志（旧 → 新）。
pub fn list_command_logs() -> Vec<GitCommandLogEntry> {
    cmd_log_buf()
        .lock()
        .map(|b| b.iter().cloned().collect())
        .unwrap_or_default()
}

/// 清空命令日志缓冲区。
pub fn clear_command_logs() {
    if let Ok(mut b) = cmd_log_buf().lock() {
        b.clear();
    }
}

/// 对可能内嵌凭据的 HTTP(S) URL 做脱敏：`https://user:pass@host/repo` → `https://***@host/repo`。
pub(crate) fn redact_credentials(s: &str) -> String {
    let mut out = s.to_string();
    for scheme in ["https://", "http://"] {
        let mut search_from = 0;
        while let Some(pos) = out[search_from..].find(scheme) {
            let start = search_from + pos + scheme.len();
            // 只在 authority 段（直到首个 '/' 或空白或引号）中查找 '@'
            let rest = &out[start..];
            let end_rel = rest
                .find(|c: char| c == '/' || c.is_whitespace() || c == '"' || c == '\'')
                .unwrap_or(rest.len());
            let authority = &rest[..end_rel];
            if let Some(at_rel) = authority.rfind('@') {
                out.replace_range(start..start + at_rel, "***");
                search_from = start + 4;
            } else {
                search_from = start + end_rel;
            }
        }
    }
    out
}

/// 把参数列表格式化为可读的命令行（带必要引号与凭据脱敏）。
pub(crate) fn format_git_command(args: &[&str]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push("git".to_string());
    for arg in args {
        let safe = redact_credentials(arg);
        if safe.is_empty()
            || safe
                .chars()
                .any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '\\')
        {
            let escaped = safe.replace('\\', "\\\\").replace('"', "\\\"");
            parts.push(format!("\"{escaped}\""));
        } else {
            parts.push(safe);
        }
    }
    parts.join(" ")
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    let trimmed = s.trim();
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…（已截断）", &trimmed[..end])
}

fn record_command_log(
    dir: Option<&Path>,
    args: &[&str],
    exit_code: Option<i32>,
    success: bool,
    duration_ms: u64,
    stderr: &str,
) {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let entry = GitCommandLogEntry {
        id: CMD_LOG_SEQ.fetch_add(1, Ordering::Relaxed),
        timestamp,
        cwd: dir.map(|d| d.to_string_lossy().into_owned()),
        command: format_git_command(args),
        exit_code,
        success,
        duration_ms,
        stderr: truncate_utf8(&redact_credentials(stderr), CMD_LOG_STDERR_LIMIT),
    };
    if let Ok(mut buf) = cmd_log_buf().lock() {
        if buf.len() >= CMD_LOG_CAPACITY {
            buf.pop_front();
        }
        buf.push_back(entry.clone());
    }
    if let Ok(slot) = cmd_log_emitter().lock() {
        if let Some(ref emit) = *slot {
            emit(&entry);
        }
    }
}

/// Windows release 构建本进程是 GUI 子系统（main.rs 的 windows_subsystem），没有控制台。
/// 此时 CreateProcess 会给每个 git.exe 新分配一个控制台窗口 —— 打开仓库时几十条命令就会
/// 闪几十个黑框。CREATE_NO_WINDOW 让子进程无窗口运行；stdout/stderr 本来就管道化，
/// 不依赖控制台，所以无副作用。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn spawn_git(dir: Option<&Path>, args: &[&str], stdin: Option<&str>) -> GitResult<GitOutput> {
    spawn_git_env(dir, args, stdin, &[])
}

fn spawn_git_env(
    dir: Option<&Path>,
    args: &[&str],
    stdin: Option<&str>,
    envs: &[(&str, &str)],
) -> GitResult<GitOutput> {
    use std::io::Write;
    let started = Instant::now();
    let mut cmd = Command::new("git");
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    // 路径原样输出（非 ASCII 不转义），所有子命令统一生效
    cmd.arg("-c").arg("core.quotepath=off");
    cmd.args(args)
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_OPTIONAL_LOCKS", "0");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = e.to_string();
            record_command_log(dir, args, None, false, started.elapsed().as_millis() as u64, &msg);
            return Err(GitError::Io(msg));
        }
    };
    if let Some(input) = stdin {
        child
            .stdin
            .take()
            .ok_or_else(|| GitError::Io("stdin 不可用".into()))?
            .write_all(input.as_bytes())?;
    }
    let out = child.wait_with_output()?;
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let success = out.status.success();
    record_command_log(
        dir,
        args,
        out.status.code(),
        success,
        started.elapsed().as_millis() as u64,
        &stderr,
    );
    Ok(GitOutput {
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr,
        success,
    })
}

/// 已打开的工作树仓库。路径恒为 `rev-parse --show-toplevel` 归一化的仓库根。
#[derive(Clone)]
pub struct GitRepo {
    /// `rev-parse --show-toplevel` 归一化的仓库根
    pub root: PathBuf,
    /// `rev-parse --absolute-git-dir`：MERGE_HEAD / rebase-merge 等中间态的锚点。
    /// linked worktree 下 `.git` 是**文件**而不是目录，所以必须问 git 要，不能硬拼 root/.git。
    pub gitdir: PathBuf,
    /// `rev-parse --git-common-dir` 归一化的绝对路径：公共 refs / packed-refs /
    /// `worktrees/**` 都住在这里。主仓下与 `gitdir` 相同；linked worktree 下是主仓的 `.git`。
    pub common_dir: PathBuf,
}

impl GitRepo {
    /// 打开目录：非仓库 / 裸仓库分别给出结构化错误。
    pub fn open(dir: &Path) -> GitResult<GitRepo> {
        if !dir.is_dir() {
            return Err(GitError::NotARepo(format!(
                "目录不存在：{}",
                dir.display()
            )));
        }
        // 一次调用拿三行：仓库根 + gitdir + 公共目录（子目录打开也正确；`--absolute-git-dir` 自 git 2.13 起可用）
        let out = spawn_git(
            Some(dir),
            &[
                "rev-parse",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
            ],
            None,
        )?;
        if out.success {
            let mut lines = out.stdout.lines().map(str::trim).filter(|l| !l.is_empty());
            let root = lines
                .next()
                .map(PathBuf::from)
                .ok_or_else(|| GitError::NotARepo("无法解析仓库根目录".into()))?;
            let gitdir = lines
                .next()
                .map(PathBuf::from)
                .unwrap_or_else(|| root.join(".git"));
            // `--git-common-dir` 是唯一不给绝对路径的：主仓下输出相对路径 `.git`，
            // 必须相对仓库根解析；linked worktree 下输出的已是绝对路径（relative 时 join 等价）。
            let common_dir = lines
                .next()
                .map(|p| {
                    let p = PathBuf::from(p);
                    if p.is_absolute() {
                        p
                    } else {
                        root.join(p)
                    }
                })
                .unwrap_or_else(|| gitdir.clone());
            return Ok(GitRepo {
                root,
                gitdir,
                common_dir,
            });
        }
        let bare = spawn_git(Some(dir), &["rev-parse", "--is-bare-repository"], None)?;
        if bare.success && bare.stdout.trim() == "true" {
            return Err(GitError::BareRepo(
                "裸仓库（bare repository）暂不支持，请打开包含工作区的仓库".into(),
            ));
        }
        Err(GitError::NotARepo(format!(
            "「{}」不是 git 仓库：可在终端执行 git init 后重试",
            dir.display()
        )))
    }

    /// 运行命令，失败时把 stderr 收进结构化错误。
    pub fn run(&self, args: &[&str]) -> GitResult<String> {
        let out = spawn_git(Some(&self.root), args, None)?;
        if !out.success {
            return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
        }
        Ok(out.stdout)
    }

    pub fn run_with_stdin(&self, args: &[&str], input: &str) -> GitResult<String> {
        let out = spawn_git(Some(&self.root), args, Some(input))?;
        if !out.success {
            return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
        }
        Ok(out.stdout)
    }

    pub fn run_ok(&self, args: &[&str]) -> bool {
        spawn_git(Some(&self.root), args, None)
            .map(|o| o.success)
            .unwrap_or(false)
    }

    pub fn current_branch(&self) -> String {
        if let Ok(b) = self.run(&["symbolic-ref", "--short", "HEAD"]) {
            return b.trim().to_string();
        }
        // 分离 HEAD
        match self.run(&["rev-parse", "--short", "HEAD"]) {
            Ok(h) => format!("(HEAD detached at {})", h.trim()),
            Err(_) => "(空仓库)".to_string(),
        }
    }

    pub fn head_exists(&self) -> bool {
        self.run_ok(&["rev-parse", "--verify", "-q", "HEAD"])
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoMeta {
    pub name: String,
    pub path: String,
    pub branch: String,
}

pub fn repo_meta(repo: &GitRepo) -> RepoMeta {
    let name = repo
        .root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo.root.to_string_lossy().into_owned());
    RepoMeta {
        name,
        path: repo.root.to_string_lossy().into_owned(),
        branch: repo.current_branch(),
    }
}

// ── 提交历史 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct CommitEntry {
    pub id: String,
    pub short_id: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    /// 作者时间（unix 秒）
    pub time: i64,
    pub subject: String,
    /// 装饰 ref：HEAD、分支名、origin/*、`tag:<name>`
    pub refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogPage {
    pub commits: Vec<CommitEntry>,
    /// 本页不足 limit 即历史已尽
    pub done: bool,
}

const LOG_FORMAT: &str =
    "%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e";

fn parse_decorations(d: &str) -> Vec<String> {
    let mut refs = Vec::new();
    if d.trim().is_empty() {
        return refs;
    }
    for part in d.split(", ") {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if let Some(b) = p.strip_prefix("HEAD -> ") {
            refs.push("HEAD".into());
            refs.push(b.to_string());
        } else if let Some(t) = p.strip_prefix("tag:") {
            // git 装饰输出为 `tag: v1.0`（冒号带空格），统一归一化为 `tag:v1.0`
            refs.push(format!("tag:{}", t.trim()));
        } else {
            refs.push(p.to_string()); // 分支名 / origin/*
        }
    }
    refs
}

fn parse_log_output(raw: &str) -> Vec<CommitEntry> {
    let mut commits = Vec::new();
    for record in raw.split('\x1e') {
        let record = record.trim_start_matches(['\n', '\r', ' ']);
        if record.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = record.split('\x1f').collect();
        if f.len() < 8 {
            continue;
        }
        commits.push(CommitEntry {
            id: f[0].trim().to_string(),
            short_id: f[1].trim().to_string(),
            parents: f[2]
                .split_whitespace()
                .map(|s| s.to_string())
                .collect(),
            author_name: f[3].to_string(),
            author_email: f[4].to_string(),
            time: f[5].trim().parse().unwrap_or(0),
            subject: f[6].to_string(),
            refs: parse_decorations(f[7]),
        });
    }
    commits
}

/// 日志侧筛选（前端「分支 / 提交者 / 日期」三块下拉）。
///
/// 刻意下推到 git 而不是客户端过滤：`--skip` / `--max-count` / `done` 全都在**过滤后**的
/// 集合上算，分页与空态才不会骗人；分支筛选顶掉默认视角，并发 lane 随之收窄。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LogFilter {
    /// 本地分支短名（后端按 `refs/heads/<name>` 校验后使用）；None = 默认视角
    /// （本地/远程分支 + 标签 + 游离 HEAD）
    #[serde(default)]
    pub branch: Option<String>,
    /// 提交者子串（姓名或邮箱，固定串匹配）；None = 不限
    #[serde(default)]
    pub author: Option<String>,
    /// 时间范围白名单：day / week / month；None = 全部时间
    #[serde(default)]
    pub since: Option<String>,
    /// 全量提交信息搜索（下推 git log --grep --fixed-strings -i）
    #[serde(default)]
    pub grep: Option<String>,
    /// 代码变更内容搜索（Pickaxe：下推 git log -S <str>）
    #[serde(default)]
    pub pickaxe: Option<String>,
    /// 代码变更正则搜索（Pickaxe：下推 git log -G <regex>）
    #[serde(default)]
    pub pickaxe_regex: Option<String>,
    /// 按文件或目录路径过滤（下推 git log ... -- <path>）
    #[serde(default)]
    pub path: Option<String>,
}

impl LogFilter {
    fn branch(&self) -> Option<&str> {
        self.branch.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    fn author(&self) -> Option<&str> {
        self.author.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    fn since(&self) -> Option<&str> {
        self.since.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    fn grep(&self) -> Option<&str> {
        self.grep.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    fn pickaxe(&self) -> Option<&str> {
        self.pickaxe.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    fn pickaxe_regex(&self) -> Option<&str> {
        self.pickaxe_regex
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn path(&self) -> Option<&str> {
        self.path.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }
}

/// 规整日志路径过滤参数：允许历史中已删除的文件/目录，仅拒绝越界与空字节。
fn normalize_filter_path(raw: &str) -> GitResult<String> {
    let cleaned = raw
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .trim_end_matches('/')
        .to_string();
    if cleaned.is_empty() {
        return Err(GitError::CommandFailed("路径过滤不能为空".into()));
    }
    if cleaned.contains('\0') {
        return Err(GitError::CommandFailed("路径包含非法字符".into()));
    }
    for seg in cleaned.split('/') {
        if seg == ".." {
            return Err(GitError::CommandFailed(format!(
                "不允许使用上级目录路径：{raw}"
            )));
        }
    }
    Ok(cleaned)
}

/// 时间范围白名单 → git 能解析的时间串（前端只传档位，不接受任意日期表达式）。
fn since_spec(range: &str) -> GitResult<&'static str> {
    match range {
        "day" => Ok("24 hours ago"),
        "week" => Ok("7 days ago"),
        "month" => Ok("1 month ago"),
        other => Err(GitError::CommandFailed(format!("非法时间范围：{other}"))),
    }
}

/// 分支筛选的 ref 解析：先拒绝空值与以 `-` 开头的值（否则会被当成 git 选项），
/// 再按 `refs/heads/<name>` 校验存在——用全名而非短名，避开与同名标签的歧义。
fn resolve_branch_ref(repo: &GitRepo, name: &str) -> GitResult<String> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed(format!("非法分支名：{name}")));
    }
    let full = format!("refs/heads/{name}");
    if !repo.run_ok(&["rev-parse", "--verify", "--quiet", &format!("{full}^{{commit}}")]) {
        return Err(GitError::CommandFailed(format!("分支不存在：{name}")));
    }
    Ok(full)
}

/// 按提交时间倒序的提交日志（`--date-order`：严格保证 children 恒排在 parent 之前，
/// 按 committer date 倒序排列，与 IDEA Git Log 一致——既不像 `--topo-order` 把合并分支整块抬前，
/// 也不像 `--author-date-order` 把 rebase 过的旧 author date 分支全部憋到共同祖先上方堆积）。
/// 无筛选 = 侧栏可见的全部引用（分支 / 远程分支 / 标签 + 游离 HEAD）；带筛选则收窄到对应子集。
pub fn get_log_filtered(
    repo: &GitRepo,
    skip: usize,
    limit: usize,
    filter: &LogFilter,
) -> GitResult<LogPage> {
    let skip_s = skip.to_string();
    let count = limit.to_string();
    let mut args: Vec<String> = vec![
        "log".to_string(),
        "--date-order".to_string(),
        format!("--skip={skip_s}"),
        format!("--max-count={count}"),
        format!("--format={LOG_FORMAT}"),
    ];
    // `--author` 默认按正则解释（`a.b` 会连 `axb` 一起命中），必须固定串匹配
    if let Some(a) = filter.author() {
        args.push("--fixed-strings".to_string());
        args.push(format!("--author={a}"));
    }
    if let Some(g) = filter.grep() {
        args.push("--fixed-strings".to_string());
        args.push("--regexp-ignore-case".to_string());
        args.push(format!("--grep={g}"));
    }
    if let Some(s) = filter.pickaxe() {
        args.push(format!("-S{s}"));
    }
    if let Some(re) = filter.pickaxe_regex() {
        args.push(format!("-G{re}"));
    }
    if let Some(r) = filter.since() {
        args.push(format!("--since={}", since_spec(r)?));
    }
    // 版本范围放最后（git 的 revision 参数位）
    match filter.branch() {
        Some(b) => args.push(resolve_branch_ref(repo, b)?),
        None => {
            // 只有侧栏会列出的引用（`refs/heads` / `refs/remotes` / `refs/tags`）才进图谱。
            // 不能用 `--all`：它连工具私有命名空间一起画——AI 代理的存档点
            // （`refs/cindy/savepoints/*`、`refs/codex/turn-diffs/*`）和 `refs/stash` 都不在
            // 侧栏出现、也没有 ref 徽章，进图谱只是无主 lane，把「所有分支」变成「所有 ref」。
            args.push("--branches".to_string());
            args.push("--remotes".to_string());
            args.push("--tags".to_string());
            // 游离 HEAD 不属于任何 ref，单独补上；空仓库还没有第一个提交，此时把 HEAD
            // 交给 git 会直接以 128 退出（`fatal: ambiguous argument 'HEAD'`），必须跳过。
            if repo.run_ok(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) {
                args.push("HEAD".to_string());
            }
        }
    }
    if let Some(raw_path) = filter.path() {
        let safe_path = normalize_filter_path(raw_path)?;
        args.push("--".to_string());
        args.push(safe_path);
    }
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let raw = repo.run(&argv)?;
    let commits = parse_log_output(&raw);
    let done = commits.len() < limit;
    Ok(LogPage { commits, done })
}

// ── 提交身份 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct UserIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// 本仓库解析出的提交身份（`user.name` / `user.email`，含全局配置继承），
/// 供「只看我的」筛选。未配置的项为 None，前端据此禁用该入口。
pub fn get_user_identity(repo: &GitRepo) -> UserIdentity {
    let get = |key: &str| {
        repo.run(&["config", "--get", "--default=", key])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    UserIdentity {
        name: get("user.name"),
        email: get("user.email"),
    }
}

// ── 仓库配置（提交身份 / .gitignore / Hooks 可视化）────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct RepoIdentityConfig {
    pub effective_name: Option<String>,
    pub effective_email: Option<String>,
    pub local_name: Option<String>,
    pub local_email: Option<String>,
    pub global_name: Option<String>,
    pub global_email: Option<String>,
}

fn read_git_config_key(repo: &GitRepo, scope: Option<&str>, key: &str) -> Option<String> {
    let args: Vec<&str> = match scope {
        Some(s) => vec!["config", s, "--get", "--default=", key],
        None => vec!["config", "--get", "--default=", key],
    };
    repo.run(&args)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn get_repo_identity_config(repo: &GitRepo) -> RepoIdentityConfig {
    RepoIdentityConfig {
        effective_name: read_git_config_key(repo, None, "user.name"),
        effective_email: read_git_config_key(repo, None, "user.email"),
        local_name: read_git_config_key(repo, Some("--local"), "user.name"),
        local_email: read_git_config_key(repo, Some("--local"), "user.email"),
        global_name: read_git_config_key(repo, Some("--global"), "user.name"),
        global_email: read_git_config_key(repo, Some("--global"), "user.email"),
    }
}

/// 设置当前仓库局部提交身份（传 None 或空串表示清除局部覆盖，回退到全局配置）。
pub fn set_repo_identity(
    repo: &GitRepo,
    name: Option<&str>,
    email: Option<&str>,
) -> GitResult<RepoIdentityConfig> {
    let apply = |key: &str, val: Option<&str>| -> GitResult<()> {
        let trimmed = val.map(str::trim).filter(|s| !s.is_empty());
        match trimmed {
            Some(v) => {
                repo.run(&["config", "--local", key, v])?;
            }
            None => {
                // `--unset-all` 在键本来不存在时返回退出码 5，属于预期无操作
                let out = spawn_git(Some(&repo.root), &["config", "--local", "--unset-all", key], None)?;
                if !out.success && !out.stderr.trim().is_empty() {
                    return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
                }
            }
        }
        Ok(())
    };
    apply("user.name", name)?;
    apply("user.email", email)?;
    Ok(get_repo_identity_config(repo))
}

#[derive(Debug, Clone, Serialize)]
pub struct GitignoreContent {
    pub path: String,
    pub exists: bool,
    pub content: String,
}

pub fn read_gitignore(repo: &GitRepo) -> GitResult<GitignoreContent> {
    let path = repo.root.join(".gitignore");
    let exists = path.is_file();
    let content = if exists {
        std::fs::read_to_string(&path)
            .map_err(|e| GitError::Io(format!("读取 .gitignore 失败：{e}")))?
    } else {
        String::new()
    };
    Ok(GitignoreContent {
        path: path.to_string_lossy().into_owned(),
        exists,
        content,
    })
}

pub fn write_gitignore(repo: &GitRepo, content: &str) -> GitResult<()> {
    let path = repo.root.join(".gitignore");
    std::fs::write(&path, content)
        .map_err(|e| GitError::Io(format!("写入 .gitignore 失败：{e}")))
}

#[derive(Debug, Clone, Serialize)]
pub struct HookEntry {
    pub name: String,
    pub path: String,
    pub enabled: bool,
    pub is_sample: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoHooksInfo {
    pub hooks_dir: String,
    pub configured_path: Option<String>,
    pub dir_exists: bool,
    pub hooks: Vec<HookEntry>,
}

fn resolve_hooks_dir(repo: &GitRepo) -> (PathBuf, Option<String>) {
    let configured = read_git_config_key(repo, None, "core.hooksPath");
    let dir = if let Some(ref raw) = configured {
        let p = PathBuf::from(raw);
        if p.is_absolute() {
            p
        } else {
            repo.root.join(p)
        }
    } else {
        repo.common_dir.join("hooks")
    };
    (dir, configured)
}

#[cfg(unix)]
fn is_hook_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_hook_executable(_meta: &std::fs::Metadata) -> bool {
    true
}

pub fn list_repo_hooks(repo: &GitRepo) -> GitResult<RepoHooksInfo> {
    let (hooks_dir, configured_path) = resolve_hooks_dir(repo);
    let dir_exists = hooks_dir.is_dir();
    let mut hooks = Vec::new();
    if dir_exists {
        let rd = std::fs::read_dir(&hooks_dir)
            .map_err(|e| GitError::Io(format!("读取 hooks 目录失败：{e}")))?;
        for entry in rd.flatten() {
            let meta = match entry.metadata() {
                Ok(m) if m.is_file() => m,
                _ => continue,
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_sample = name.ends_with(".sample");
            let enabled = !is_sample && is_hook_executable(&meta);
            hooks.push(HookEntry {
                name,
                path: entry.path().to_string_lossy().into_owned(),
                enabled,
                is_sample,
                size: meta.len(),
            });
        }
        hooks.sort_by(|a, b| {
            b.enabled
                .cmp(&a.enabled)
                .then_with(|| a.is_sample.cmp(&b.is_sample))
                .then_with(|| a.name.cmp(&b.name))
        });
    }
    Ok(RepoHooksInfo {
        hooks_dir: hooks_dir.to_string_lossy().into_owned(),
        configured_path,
        dir_exists,
        hooks,
    })
}

const HOOK_PREVIEW_MAX_BYTES: usize = 64 * 1024;

pub fn read_hook_preview(repo: &GitRepo, name: &str) -> GitResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed == "."
        || trimmed == ".."
    {
        return Err(GitError::CommandFailed(format!("非法钩子文件名：{name}")));
    }
    let (hooks_dir, _) = resolve_hooks_dir(repo);
    let target = hooks_dir.join(trimmed);
    let bytes = std::fs::read(&target)
        .map_err(|e| GitError::Io(format!("读取钩子脚本失败：{e}")))?;
    if bytes.len() > HOOK_PREVIEW_MAX_BYTES {
        let mut s = String::from_utf8_lossy(&bytes[..HOOK_PREVIEW_MAX_BYTES]).into_owned();
        s.push_str("\n\n…（文件超过 64 KB，已截断预览）");
        Ok(s)
    } else {
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

// ── 引用列表 ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RefKind {
    Branch,
    Remote,
    Tag,
}

#[derive(Debug, Clone, Serialize)]
pub struct RefEntry {
    /// 短名：本地分支 `main`、远程 ref `origin/main`、标签 `v1.0.0`
    pub name: String,
    pub kind: RefKind,
    /// tip 提交 id；附注标签已剥离到它所标注的提交
    pub tip: String,
    /// 创建时间（unix 秒；标签按此倒序）
    pub time: u32,
    /// 上游分支短名（如 `origin/main`）；远程 ref 与标签天然为空 → None
    pub upstream: Option<String>,
}

/// refname / objectname / 剥离后的 objectname / symref / 创建时间 / 上游短名
const REF_FORMAT: &str =
    "%(refname)%1f%(objectname)%1f%(*objectname)%1f%(symref)%1f%(creatordate:unix)%1f%(upstream:short)";

/// 全量引用（本地分支 / 远程分支 / 标签）。
///
/// 刻意与 `get_log` 的分页解耦：`get_log` 只在**已加载提交**的行上给 ref 装饰，
/// 侧栏若从提交推导引用，tip 落在分页窗口之外的老分支/老标签就整个不存在。
pub fn list_refs(repo: &GitRepo) -> GitResult<Vec<RefEntry>> {
    let raw = repo.run(&[
        "for-each-ref",
        &format!("--format={REF_FORMAT}"),
        "refs/heads",
        "refs/tags",
        "refs/remotes",
    ])?;
    let mut out = Vec::new();
    for line in raw.lines() {
        let mut f = line.split('\u{1f}');
        let full = f.next().unwrap_or_default();
        let objname = f.next().unwrap_or_default();
        let peeled = f.next().unwrap_or_default();
        let symref = f.next().unwrap_or_default();
        let time = f.next().unwrap_or_default();
        let upstream = f.next().unwrap_or_default();

        // 符号 ref（refs/remotes/<remote>/HEAD）只是指针，不是真实分支
        if full.is_empty() || !symref.is_empty() {
            continue;
        }
        // 附注标签的 objectname 是 tag 对象，须剥离到所标注的提交
        let tip = if peeled.is_empty() { objname } else { peeled };
        if tip.is_empty() {
            continue;
        }
        let (name, kind) = if let Some(n) = full.strip_prefix("refs/heads/") {
            (n, RefKind::Branch)
        } else if let Some(n) = full.strip_prefix("refs/remotes/") {
            (n, RefKind::Remote)
        } else if let Some(n) = full.strip_prefix("refs/tags/") {
            (n, RefKind::Tag)
        } else {
            continue;
        };
        out.push(RefEntry {
            name: name.to_string(),
            kind,
            tip: tip.to_string(),
            time: time.parse().unwrap_or(0),
            upstream: (!upstream.is_empty()).then(|| upstream.to_string()),
        });
    }
    Ok(out)
}

// ── 提交详情与 diff ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct FileStat {
    pub path: String,
    /// 重命名前的路径（仅 R 状态）
    pub old_path: Option<String>,
    /// M / A / D / R
    pub status: char,
    pub add: u32,
    pub del: u32,
    pub binary: bool,
}

/// GPG / SSH 提交签名校验信息（来自 `git show --format=%G? / %GS / %GK`）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CommitSignature {
    /// `%G?` 单字符状态码：G(有效) / B(无效) / U(有效但未知信任) / X(签名过期) / Y(密钥过期) / R(吊销) / E(无法校验)
    pub status: String,
    /// `%GS` 签名者（可能为空）
    pub signer: String,
    /// `%GK` 密钥 ID（可能为空）
    pub key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitDetail {
    pub meta: CommitEntry,
    pub body: String,
    pub files: Vec<FileStat>,
    /// 统一 diff 原文；合并提交为 None（展示父引用）
    pub patch: Option<String>,
    /// 提交签名校验结果；无签名（`%G?` == `N` 或空）为 None
    pub signature: Option<CommitSignature>,
}

/// numstat 的重命名路径 → (新路径, 旧路径)。
///
/// git 有三种形态，只有第一种能靠「以 `{` 开头」识别：
///
/// | 输入 | 含义 |
/// |---|---|
/// | `old.txt => new.txt` | 根目录改名，整条路径都变 |
/// | `src/{aaa.txt => bbb.txt}` | 同目录改名，公共前缀 `src/` 在花括号外 |
/// | `src/{old => new}/f.txt` | 目录改名，公共后缀 `/f.txt` 在花括号外 |
///
/// 后两种的花括号**不在行首**，所以必须先在整条路径里找 `{...}` 段，
/// 再用段外的前缀/后缀还原两侧的完整路径。
fn split_rename_path(p: &str) -> Option<(String, String)> {
    // 形态 2/3：花括号包住变化的那一段
    if let (Some(open), Some(close)) = (p.find('{'), p.find('}')) {
        if open < close {
            let prefix = &p[..open];
            let suffix = &p[close + 1..];
            let inner = &p[open + 1..close];
            if let Some((o, n)) = inner.split_once(" => ") {
                return Some((
                    format!("{prefix}{n}{suffix}"),
                    format!("{prefix}{o}{suffix}"),
                ));
            }
        }
    }
    // 形态 1：整条路径 `old => new`（无花括号）
    p.split_once(" => ")
        .map(|(o, n)| (n.to_string(), o.to_string()))
}

fn parse_numstat(raw: &str) -> Vec<FileStat> {
    let mut files = Vec::new();
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let mut it = line.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (it.next(), it.next(), it.next()) else {
            continue;
        };
        let (add, del, binary) = match (a.parse::<u32>(), d.parse::<u32>()) {
            (Ok(x), Ok(y)) => (x, y, false),
            _ => (0, 0, true),
        };
        let (path, old_path, status) = match split_rename_path(p) {
            Some((new, old)) => (new, Some(old), 'R'),
            None => (p.to_string(), None, 'M'),
        };
        files.push(FileStat {
            path,
            old_path,
            status,
            add,
            del,
            binary,
        });
    }
    files
}

/// 提交详情：LOG_FORMAT 的 8 个字段 + 签名 3 字段（%G? / %GS / %GK）+ body
/// （body 放最后一格，用 `split_once` 切，正文里出现分隔符也不会被切开）。
const DETAIL_FORMAT: &str =
    "%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1f%G?%x1f%GS%x1f%GK%x1e%x1f%b";

/// `show -s --format=DETAIL_FORMAT` → (元信息, body, 签名)；元信息复用 `get_log` 的解析。
fn parse_detail_head_with_sig(
    raw: &str,
) -> GitResult<(CommitEntry, String, Option<CommitSignature>)> {
    let (meta_part, rest) = raw
        .split_once('\u{1e}')
        .ok_or_else(|| GitError::CommandFailed("提交详情格式异常".into()))?;
    let meta = parse_log_output(&format!("{meta_part}\u{1e}"))
        .pop()
        .ok_or_else(|| GitError::CommandFailed("提交不存在".into()))?;
    let fields: Vec<&str> = meta_part
        .trim_start_matches(['\n', '\r', ' '])
        .split('\x1f')
        .collect();
    let signature = if fields.len() >= 11 {
        let status = fields[8].trim();
        if status.is_empty() || status == "N" {
            None
        } else {
            Some(CommitSignature {
                status: status.to_string(),
                signer: fields[9].trim().to_string(),
                key: fields[10].trim().to_string(),
            })
        }
    } else {
        None
    };
    let body = rest
        .strip_prefix('\u{1f}')
        .unwrap_or(rest)
        .trim()
        .to_string();
    Ok((meta, body, signature))
}

#[cfg(test)]
fn parse_detail_head(raw: &str) -> GitResult<(CommitEntry, String)> {
    let (meta, body, _) = parse_detail_head_with_sig(raw)?;
    Ok((meta, body))
}

/// `--format= --raw --numstat [--patch] -M` 的输出 → (files, patch)
///
/// 段序（实测）：`:` 开头的 raw 段 → numstat 段 → （可选）patch 段，`git diff` 同序。
/// `--raw` 的记录形态：`:oldmode newmode oldsha newsha <STATUS>\t<path>`，重命名是
/// `R100\t<source>\t<destination>`（源在前、目标在后 —— 同一个 diff 的 patch 段里
/// 写着 `rename from <source> / rename to <destination>`），而 numstat 的重命名形态是
/// `0\t0\t<source> => <destination>`（目标也在后，与 raw 同向），既有 `parse_numstat`
/// 两种形态都能处理。
///
/// 所以按**目标路径**建索引：先用 numstat 定文件顺序与计数，再用 raw 覆盖权威
/// status / 原路径。patch 段在最后，按首个 `diff --git` 行切出 —— hunk 正文行首
/// 只会是 ` `、`+`、`-`、`@`、`\` 或 diff 头，因此正文里以 `:` 开头的行不会被
/// 误当成 raw 段。
fn parse_show_raw_numstat_patch(raw: &str) -> (Vec<FileStat>, Option<String>) {
    let patch_at = raw.lines().position(|l| l.starts_with("diff --git "));
    let (body, patch) = match patch_at {
        Some(i) => {
            let mut it = raw.lines();
            let head: Vec<&str> = it.by_ref().take(i).collect();
            (
                head.join("\n"),
                Some(raw.lines().skip(i).collect::<Vec<_>>().join("\n")),
            )
        }
        None => (raw.to_string(), None),
    };
    let numstat_part: String = body
        .lines()
        .filter(|l| !l.starts_with(':'))
        .collect::<Vec<_>>()
        .join("\n");
    let mut files = parse_numstat(&numstat_part);
    // `--raw` 是权威：status 字母 + 重命名的原路径
    let mut raw_map = std::collections::HashMap::new();
    for line in body.lines().filter(|l| l.starts_with(':')) {
        let (meta, paths) = match line[1..].split_once('\t') {
            Some(v) => v,
            None => continue,
        };
        let status = meta
            .rsplit(' ')
            .next()
            .and_then(|s| s.chars().next())
            .unwrap_or('M');
        // 单路径记录只有一段；重命名 / 拷贝是 `<source>\t<destination>`
        let (old_path, new_path) = match paths.split_once('\t') {
            Some((src, dst)) => (Some(src.to_string()), dst.to_string()),
            None => (None, paths.to_string()),
        };
        raw_map.insert(new_path, (status, old_path));
    }
    for f in &mut files {
        if let Some((st, old)) = raw_map.get(&f.path) {
            f.status = *st;
            if old.is_some() {
                f.old_path = old.clone();
            }
        }
    }
    (files, patch)
}

/// 读取单条提交的元信息（与 `get_log` 共用日志格式与解析，供详情与比较复用）。
fn commit_meta(repo: &GitRepo, hash: &str) -> GitResult<CommitEntry> {
    let raw = repo.run(&[
        "show",
        "-s",
        &format!("--format={LOG_FORMAT}"),
        hash,
    ])?;
    parse_log_output(&raw)
        .pop()
        .ok_or_else(|| GitError::CommandFailed("提交不存在".into()))
}

#[cfg(test)]
pub fn get_commit_detail(repo: &GitRepo, hash: &str) -> GitResult<CommitDetail> {
    get_commit_detail_opts(repo, hash, false)
}

pub fn get_commit_detail_opts(
    repo: &GitRepo,
    hash: &str,
    ignore_whitespace: bool,
) -> GitResult<CommitDetail> {
    let safe = hash.trim();
    if safe.is_empty() || !safe.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    // 元信息 + 签名 + 正文：一次 show 拿全
    let meta_raw = repo.run(&["show", "-s", &format!("--format={DETAIL_FORMAT}"), safe])?;
    let (meta, body, signature) = parse_detail_head_with_sig(&meta_raw)?;
    // 文件统计 + patch 合成一次输出（--raw 权威 status/原路径，numstat 给计数）。
    // 合并提交不产出 patch（保持现状语义：patch = None），因此连 --patch 都不传。
    let is_merge = meta.parents.len() > 1;
    let mut args: Vec<&str> = vec!["show", "--format=", "--raw", "--numstat", "-M"];
    if !is_merge {
        args.push("--patch");
        if ignore_whitespace {
            args.push("-w");
        }
    }
    args.push(safe);
    let raw = repo.run(&args)?;
    let (files, patch) = parse_show_raw_numstat_patch(&raw);
    // 非合并提交即使无文件变更也与改造前同形（patch = Some("")）：只有合并提交是 None，
    // 前端据此渲染「合并提交 — 无直接文件变更」文案
    let patch = match patch {
        Some(p) => Some(p),
        None if !is_merge => Some(String::new()),
        None => None,
    };
    Ok(CommitDetail {
        meta,
        body,
        files,
        patch,
        signature,
    })
}

/// 两个提交的比较结果：`base..head` 的元信息、文件统计与统一 diff。
#[derive(Debug, Clone, Serialize)]
pub struct CompareResult {
    pub base: CommitEntry,
    pub head: CommitEntry,
    pub files: Vec<FileStat>,
    /// 统一 diff 原文；无差异（patch 为空）为 None
    pub patch: Option<String>,
}

/// 比较任意两个提交（不限于 HEAD）。两端接受十六进制提交 id；`HEAD` / `@` 按调用瞬间的 HEAD 解析
/// （右栏「与 HEAD 比较」的 base 就是字面量 `HEAD`，这样基准永远是当前 HEAD 而不是某个旧 id）。
#[cfg(test)]
pub fn get_compare(repo: &GitRepo, base: &str, head: &str) -> GitResult<CompareResult> {
    get_compare_opts(repo, base, head, false)
}

pub fn get_compare_opts(
    repo: &GitRepo,
    base: &str,
    head: &str,
    ignore_whitespace: bool,
) -> GitResult<CompareResult> {
    let base = resolve_compare_ref(repo, base)?;
    let head = resolve_compare_ref(repo, head)?;
    let range = format!("{base}..{head}");
    // 统计 + 权威 status + patch 一次拿全（`diff` 与 `show` 段序一致：raw → numstat → patch；
    // 无差异时整段输出为空 → patch: None，与改造前同形）
    let mut args = vec!["diff", "--raw", "--numstat", "--patch"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.push(&range);
    let raw = repo.run(&args)?;
    let (files, patch) = parse_show_raw_numstat_patch(&raw);
    Ok(CompareResult {
        base: commit_meta(repo, &base)?,
        head: commit_meta(repo, &head)?,
        files,
        patch,
    })
}

// ── 工作区状态 / 暂存 / 提交 ────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub path: String,
    pub old_path: Option<String>,
    /// M / A / D / R
    pub status: char,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoStatus {
    pub staged: Vec<FileEntry>,
    pub unstaged: Vec<FileEntry>,
    /// 合并冲突（未合入）文件；非空即存在冲突
    pub unmerged: Vec<FileEntry>,
    /// 进行中的多提交操作（merge / cherry-pick / revert）
    pub operation: Option<Operation>,
    pub branch: String,
}

/// `status --porcelain=v2 --branch` 头部里我们用得到的两项。
pub(crate) struct StatusHeads {
    /// `# branch.head`：常规分支为分支名，分离 HEAD 为 `(detached)`，缺失为 None
    pub head: Option<String>,
    /// `# branch.upstream`：只在有效上游时出现
    pub upstream: Option<String>,
}

/// `# branch.ab +N -M` → (ahead, behind)；无有效上游时该行不出现 → None。
fn parse_branch_ab(raw: &str) -> Option<(u32, u32)> {
    for rec in raw.split('\0') {
        if let Some(rest) = rec.strip_prefix("# branch.ab ") {
            // 形如 `+1 -0`
            let mut it = rest.split_whitespace();
            let a = it.next()?.trim_start_matches('+').parse().ok()?;
            let b = it.next()?.trim_start_matches('-').parse().ok()?;
            return Some((a, b));
        }
    }
    None
}

/// `status --porcelain=v2 --branch -z` → (staged, unstaged, unmerged, heads)
///
/// 记录形态（实测）：
///   `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
///   `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>` + NUL + 原路径
///   `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
///   `? <path>` / `! <path>` / `# branch.*`
fn parse_status_v2(raw: &str) -> (Vec<FileEntry>, Vec<FileEntry>, Vec<FileEntry>, StatusHeads) {
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut unmerged = Vec::new();
    let mut heads = StatusHeads {
        head: None,
        upstream: None,
    };
    let mut it = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(rec) = it.next() {
        if let Some(name) = rec.strip_prefix("# branch.head ") {
            heads.head = Some(name.trim().to_string());
            continue;
        }
        if let Some(up) = rec.strip_prefix("# branch.upstream ") {
            heads.upstream = Some(up.trim().to_string());
            continue;
        }
        if rec.starts_with("# branch.") {
            continue; // branch.oid / branch.ab 等
        }
        let tag = rec.chars().next().unwrap_or(' ');
        // XY 两字符：X = index 侧，Y = worktree 侧，'.' 表示未修改
        let xy_at = match tag {
            '1' | '2' | 'u' => 2usize,
            '?' | '!' => {
                if tag == '!' {
                    continue; // 未传 --ignored 不会出现；出现即忽略
                }
                let path = rec[2..].to_string();
                unstaged.push(FileEntry {
                    path,
                    old_path: None,
                    status: 'A',
                });
                continue;
            }
            _ => continue,
        };
        let mut chars = rec[xy_at..].chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        // 路径按字段宽度切（path 可能含空格）：1 记录 9 段、2 记录 10 段、u 记录 11 段
        let arity = match tag {
            '1' => 9,
            '2' => 10,
            _ => 11,
        };
        let mut f = rec.splitn(arity, ' ');
        for _ in 0..arity - 1 {
            f.next();
        }
        let path = f.next().unwrap_or_default().to_string();
        if path.is_empty() {
            continue;
        }
        // 重命名：紧随其后的 NUL 段是原路径（与既有 v1 解析同构）
        let old_path = if tag == '2' && (x == 'R' || x == 'C' || y == 'R' || y == 'C') {
            it.next().map(|s| s.to_string())
        } else {
            None
        };
        if tag == 'u' {
            unmerged.push(FileEntry {
                path,
                old_path,
                status: 'U',
            });
            continue;
        }
        if x != '.' {
            staged.push(FileEntry {
                path: path.clone(),
                old_path: old_path.clone(),
                status: x,
            });
        }
        if y != '.' {
            unstaged.push(FileEntry {
                path,
                old_path,
                status: y,
            });
        }
    }
    (staged, unstaged, unmerged, heads)
}

/// `# branch.head` → 与改造前 `current_branch()` 逐字相同的 `branch` 字符串。
fn branch_from_heads(repo: &GitRepo, heads: &StatusHeads) -> String {
    match heads.head.as_deref() {
        // 分离 HEAD：`<short>` 的长度由 git 的 core.abbrev 决定，不能自己截 oid，回退问一次 git
        Some("(detached)") => repo
            .run(&["rev-parse", "--short", "HEAD"])
            .map(|h| format!("(HEAD detached at {})", h.trim()))
            .unwrap_or_else(|_| "(空仓库)".to_string()),
        Some(name) => name.to_string(),
        None => repo.current_branch(),
    }
}

pub fn get_status(repo: &GitRepo) -> GitResult<RepoStatus> {
    // 一次调用拿全：三组文件 + 分支头 + 上游（+ ahead/behind）。
    // `--untracked-files=all` 必须显式传：默认的 `normal` 会把未跟踪目录折叠成
    // 一条 `? dir/`（如 `.zcode/`），改动列表就只剩一个无法查看 diff 的目录行。
    let raw = repo.run(&[
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "-z",
    ])?;
    let (staged, unstaged, unmerged, heads) = parse_status_v2(&raw);
    Ok(RepoStatus {
        staged,
        unstaged,
        unmerged,
        operation: read_operation(repo),
        branch: branch_from_heads(repo, &heads),
    })
}

/// 工作区文件 diff：staged=true 读已暂存改动（`diff --cached`），否则未暂存（`diff`）。
/// 只取单个文件的 patch 文本，供右栏 diff 面板直接渲染。
#[cfg(test)]
pub fn worktree_diff(repo: &GitRepo, staged: bool, path: &str) -> GitResult<String> {
    worktree_diff_opts(repo, staged, path, false)
}

pub fn worktree_diff_opts(
    repo: &GitRepo,
    staged: bool,
    path: &str,
    ignore_whitespace: bool,
) -> GitResult<String> {
    let safe = path.trim();
    if safe.is_empty() {
        return Err(GitError::CommandFailed("文件路径为空".into()));
    }
    if staged {
        let mut args = vec!["diff", "--cached"];
        if ignore_whitespace {
            args.push("-w");
        }
        args.extend(["--", safe]);
        return repo.run(&args);
    }
    let mut args = vec!["diff"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.extend(["--", safe]);
    let patch = repo.run(&args)?;
    if !patch.is_empty() {
        return Ok(patch);
    }
    // 未跟踪文件在 index 里没有基线，`diff` 恒为空。以 /dev/null 为源生成
    // 「整文件新增」的 patch；`--no-index` 有差异时退出码为 1，属正常结果。
    if repo
        .run(&["ls-files", "--error-unmatch", "--", safe])
        .is_ok()
    {
        return Ok(patch); // 已跟踪但确实无文本变更（如仅权限变化）
    }
    let out = spawn_git(
        Some(&repo.root),
        &[
            "diff",
            "--no-index",
            "--no-color",
            "--no-ext-diff",
            "--",
            "/dev/null",
            safe,
        ],
        None,
    )?;
    if out.stdout.is_empty() && !out.success {
        return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
    }
    Ok(out.stdout)
}

/// 二进制 / 图片文件单侧信息（变更前或变更后）。
#[derive(Debug, Clone, Serialize)]
pub struct BinarySide {
    /// 文件字节大小
    pub size: u64,
    /// 可预览图片且未超限时为 `data:<mime>;base64,...`，其余为 None
    pub data_url: Option<String>,
}

/// 图片与二进制文件的 Diff 数据（前后字节大小 + 图片预览 data URL）。
#[derive(Debug, Clone, Serialize)]
pub struct BinaryDiffInfo {
    pub path: String,
    pub is_image: bool,
    pub mime: Option<String>,
    pub old: Option<BinarySide>,
    pub new: Option<BinarySide>,
    /// 任一侧图片超过预览上限（8 MiB）而跳过编码时为 true
    pub too_large: bool,
}

const MAX_IMAGE_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;

/// 按扩展名判定是否为可预览图片并返回 MIME 类型。
pub(crate) fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// 标准 RFC 4648 Base64 编码（无外部依赖，供图片 data URL 使用）。
pub(crate) fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// 读取 git 子进程原始字节输出（不经 UTF-8 转换，避免破坏二进制文件）。
fn spawn_git_bytes(dir: &Path, args: &[&str]) -> GitResult<Option<Vec<u8>>> {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .arg("-c")
        .arg("core.quotepath=off")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Ok(None);
    }
    Ok(Some(out.stdout))
}

/// 读取 git 对象（如 `HEAD:path`、`:path`、`<hash>^:old_path`）的体积与可选图片 data URL。
fn read_git_blob_side(
    repo: &GitRepo,
    spec: &str,
    mime: Option<&str>,
) -> GitResult<(Option<BinarySide>, bool)> {
    let size_bytes = match spawn_git_bytes(&repo.root, &["cat-file", "-s", spec])? {
        Some(b) => b,
        None => return Ok((None, false)),
    };
    let size = String::from_utf8_lossy(&size_bytes)
        .trim()
        .parse::<u64>()
        .unwrap_or(0);
    let Some(m) = mime else {
        return Ok((Some(BinarySide { size, data_url: None }), false));
    };
    if size > MAX_IMAGE_PREVIEW_BYTES {
        return Ok((Some(BinarySide { size, data_url: None }), true));
    }
    let raw = match spawn_git_bytes(&repo.root, &["cat-file", "-p", spec])? {
        Some(b) => b,
        None => return Ok((Some(BinarySide { size, data_url: None }), false)),
    };
    let data_url = format!("data:{m};base64,{}", base64_encode(&raw));
    Ok((
        Some(BinarySide {
            size,
            data_url: Some(data_url),
        }),
        false,
    ))
}

/// 读取工作区磁盘文件的体积与可选图片 data URL。
fn read_worktree_file_side(
    repo: &GitRepo,
    rel_path: &str,
    mime: Option<&str>,
) -> GitResult<(Option<BinarySide>, bool)> {
    let full = repo.root.join(rel_path);
    let meta = match std::fs::metadata(&full) {
        Ok(m) if m.is_file() => m,
        _ => return Ok((None, false)),
    };
    let size = meta.len();
    let Some(m) = mime else {
        return Ok((Some(BinarySide { size, data_url: None }), false));
    };
    if size > MAX_IMAGE_PREVIEW_BYTES {
        return Ok((Some(BinarySide { size, data_url: None }), true));
    }
    let raw = std::fs::read(&full)?;
    let data_url = format!("data:{m};base64,{}", base64_encode(&raw));
    Ok((
        Some(BinarySide {
            size,
            data_url: Some(data_url),
        }),
        false,
    ))
}

/// 工作区二进制/图片文件 Diff（staged: HEAD vs index；unstaged: index vs worktree）。
pub fn get_worktree_binary_diff(
    repo: &GitRepo,
    staged: bool,
    path: &str,
) -> GitResult<BinaryDiffInfo> {
    let safe = validate_repo_path(path)?;
    let mime = image_mime_for_path(&safe);
    let (old, old_big) = if staged {
        read_git_blob_side(repo, &format!("HEAD:{safe}"), mime)?
    } else {
        read_git_blob_side(repo, &format!(":{safe}"), mime)?
    };
    let (new, new_big) = if staged {
        read_git_blob_side(repo, &format!(":{safe}"), mime)?
    } else {
        read_worktree_file_side(repo, &safe, mime)?
    };
    Ok(BinaryDiffInfo {
        path: safe,
        is_image: mime.is_some(),
        mime: mime.map(str::to_string),
        old,
        new,
        too_large: old_big || new_big,
    })
}

/// 指定提交中的二进制/图片文件 Diff（`<hash>^:<old_path>` vs `<hash>:<path>`）。
pub fn get_commit_binary_diff(
    repo: &GitRepo,
    hash: &str,
    path: &str,
    old_path: Option<&str>,
) -> GitResult<BinaryDiffInfo> {
    let safe_hash = hash.trim();
    if safe_hash.is_empty() || !safe_hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    let safe_path = validate_repo_path(path)?;
    let safe_old = match old_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => validate_repo_path(p)?,
        None => safe_path.clone(),
    };
    let mime = image_mime_for_path(&safe_path).or_else(|| image_mime_for_path(&safe_old));
    let (old, old_big) = read_git_blob_side(repo, &format!("{safe_hash}^:{safe_old}"), mime)?;
    let (new, new_big) = read_git_blob_side(repo, &format!("{safe_hash}:{safe_path}"), mime)?;
    Ok(BinaryDiffInfo {
        path: safe_path,
        is_image: mime.is_some(),
        mime: mime.map(str::to_string),
        old,
        new,
        too_large: old_big || new_big,
    })
}

/// 应用单个 patch（供 Hunk / 行级暂存、取消暂存、丢弃使用）。
/// - `cached = true, reverse = false`：暂存（`git apply --cached`）
/// - `cached = true, reverse = true`：取消暂存（`git apply --cached --reverse`）
/// - `cached = false, reverse = true`：丢弃工作区改动（`git apply --reverse`）
pub fn apply_patch(repo: &GitRepo, patch: &str, cached: bool, reverse: bool) -> GitResult<()> {
    if patch.trim().is_empty() {
        return Err(GitError::CommandFailed("patch 内容为空".into()));
    }
    let mut args = vec!["apply", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    repo.run_with_stdin(&args, patch)?;
    Ok(())
}

/// 将若干忽略规则追加到仓库根 `.gitignore`（自动去重，保留已有换行风格）。
pub fn add_to_gitignore(repo: &GitRepo, patterns: &[String]) -> GitResult<()> {
    let cleaned: Vec<String> = patterns
        .iter()
        .map(|p| p.trim().replace('\\', "/"))
        .filter(|p| !p.is_empty())
        .collect();
    if cleaned.is_empty() {
        return Err(GitError::CommandFailed("忽略规则为空".into()));
    }
    let path = repo.root.join(".gitignore");
    let existing = if path.exists() {
        std::fs::read_to_string(&path)
            .map_err(|e| GitError::Io(format!("读取 .gitignore 失败：{e}")))?
    } else {
        String::new()
    };
    let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let existing_lines: std::collections::HashSet<&str> =
        existing.lines().map(|l| l.trim()).collect();

    let mut to_add: Vec<String> = Vec::new();
    let mut seen_new: std::collections::HashSet<String> = std::collections::HashSet::new();
    for p in cleaned {
        if !existing_lines.contains(p.as_str()) && seen_new.insert(p.clone()) {
            to_add.push(p);
        }
    }
    if to_add.is_empty() {
        return Ok(());
    }
    let mut out = existing;
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    for p in to_add {
        out.push_str(&p);
        out.push_str(eol);
    }
    std::fs::write(&path, out).map_err(|e| GitError::Io(format!("写入 .gitignore 失败：{e}")))?;
    Ok(())
}

/// 从远程 URL 克隆仓库到本地目标路径（不需要当前已打开仓库）。
pub fn clone_repo(url: &str, dest: &Path) -> GitResult<PathBuf> {
    let safe_url = url.trim();
    if safe_url.is_empty() {
        return Err(GitError::CommandFailed("仓库地址不能为空".into()));
    }
    if safe_url.starts_with('-') {
        return Err(GitError::CommandFailed("仓库地址不能以 - 开头".into()));
    }
    let dest_str = dest.to_string_lossy();
    if dest_str.trim().is_empty() {
        return Err(GitError::CommandFailed("目标路径不能为空".into()));
    }
    if dest.exists() {
        let non_empty = std::fs::read_dir(dest)
            .map(|mut it| it.next().is_some())
            .unwrap_or(true);
        if non_empty {
            return Err(GitError::CommandFailed(format!(
                "目标目录已存在且非空：{}",
                dest.display()
            )));
        }
    }
    let out = spawn_git(None, &["clone", "--", safe_url, dest_str.as_ref()], None)?;
    if !out.success {
        return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
    }
    Ok(dest.to_path_buf())
}

/// 将指定本地目录初始化为 Git 仓库（`git init`）。
pub fn init_repo(dir: &Path) -> GitResult<()> {
    if !dir.is_dir() {
        return Err(GitError::Io(format!("目录不存在：{}", dir.display())));
    }
    let out = spawn_git(Some(dir), &["init"], None)?;
    if !out.success {
        return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
    }
    Ok(())
}

// ── 图谱与历史进阶：Hash 直达 / 文件历史 / 交互式变基 / Reflog ────────────────

/// 将用户输入的前缀哈希 / 引用解析为完整提交哈希（供搜索框按 Hash 直达）。
pub fn resolve_commit_hash(repo: &GitRepo, rev: &str) -> GitResult<String> {
    let safe = rev.trim();
    if safe.is_empty() || safe.starts_with('-') {
        return Err(GitError::CommandFailed("请输入有效的提交哈希".into()));
    }
    let spec = format!("{safe}^{{commit}}");
    let out = spawn_git(Some(&repo.root), &["rev-parse", "--verify", "--quiet", &spec], None)?;
    if !out.success {
        return Err(GitError::CommandFailed(format!("找不到提交：{safe}")));
    }
    Ok(out.stdout.trim().to_string())
}

/// 单文件历史条目：提交元信息 + 该提交中此文件的路径（跨重命名跟踪）。
#[derive(Debug, Clone, Serialize)]
pub struct FileHistoryEntry {
    pub commit: CommitEntry,
    pub path: String,
}

/// 获取单个文件的演进历史（`git log --follow -- <path>`）。
pub fn get_file_history(
    repo: &GitRepo,
    path: &str,
    limit: usize,
) -> GitResult<Vec<FileHistoryEntry>> {
    let safe = path.trim();
    if safe.is_empty() {
        return Err(GitError::CommandFailed("文件路径为空".into()));
    }
    let count = limit.clamp(1, 500).to_string();
    // 用 0x1d（Group Separator，区别于 LOG_FORMAT 内部使用的 0x1e/0x1f）标记每条提交开头，
    // 随后 --name-only 输出该提交里文件的实际路径（含重命名前路径）
    let fmt = format!("--format=%x1d{LOG_FORMAT}");
    let raw = repo.run(&[
        "log",
        "--follow",
        &format!("--max-count={count}"),
        &fmt,
        "--name-only",
        "--",
        safe,
    ])?;
    let mut entries = Vec::new();
    for block in raw.split('\x1d') {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let mut lines = block.lines();
        let Some(header) = lines.next() else {
            continue;
        };
        let parsed = parse_log_output(header);
        let Some(commit) = parsed.into_iter().next() else {
            continue;
        };
        let file_at_commit = lines
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or(safe)
            .to_string();
        entries.push(FileHistoryEntry {
            commit,
            path: file_at_commit,
        });
    }
    Ok(entries)
}

/// 获取某次提交中单个文件的 diff patch（供文件历史弹窗按提交查看变更）。
pub fn get_file_commit_diff(
    repo: &GitRepo,
    hash: &str,
    path: &str,
    ignore_whitespace: bool,
) -> GitResult<String> {
    let safe_hash = hash.trim();
    if safe_hash.is_empty() || !safe_hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    let safe_path = path.trim();
    if safe_path.is_empty() {
        return Err(GitError::CommandFailed("文件路径为空".into()));
    }
    let mut args = vec!["show", "--format=", "--patch", "-M"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.extend([safe_hash, "--", safe_path]);
    repo.run(&args)
}

/// 交互式变基待重放提交（按从旧到新排列，含完整提交信息供 reword/squash 预填）。
#[derive(Debug, Clone, Serialize)]
pub struct RebaseCommit {
    pub id: String,
    pub short_id: String,
    pub subject: String,
    pub message: String,
    pub author_name: String,
    pub time: i64,
}

/// 列出 `<onto>..HEAD` 中待交互式变基的线性提交（按 `--reverse` 从旧到新）。
pub fn get_rebase_commits(repo: &GitRepo, onto: &str) -> GitResult<Vec<RebaseCommit>> {
    let safe = onto.trim();
    if safe.is_empty() || !safe.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法基底提交哈希".into()));
    }
    let range = format!("{safe}..HEAD");
    // 确认 onto 是 HEAD 的祖先
    if !repo.run_ok(&["merge-base", "--is-ancestor", safe, "HEAD"]) {
        return Err(GitError::CommandFailed(
            "所选提交不是当前 HEAD 的祖先，无法在此之上交互式变基".into(),
        ));
    }
    // 范围内有合并提交时拒绝（避免线性重放破坏合并拓扑）
    let merges = repo.run(&["rev-list", "--merges", &range])?;
    if !merges.trim().is_empty() {
        return Err(GitError::CommandFailed(
            "所选范围内包含合并提交，暂不支持交互式变基".into(),
        ));
    }
    let raw = repo.run(&[
        "log",
        "--reverse",
        "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%B%x1e",
        &range,
    ])?;
    let mut out = Vec::new();
    for rec in raw.split('\x1e') {
        let rec = rec.trim_matches(|c| c == '\n' || c == '\r');
        if rec.is_empty() {
            continue;
        }
        let mut parts = rec.splitn(6, '\x1f');
        let (Some(id), Some(short_id), Some(author_name), Some(time_s), Some(subject), Some(msg)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            continue;
        };
        out.push(RebaseCommit {
            id: id.to_string(),
            short_id: short_id.to_string(),
            author_name: author_name.to_string(),
            time: time_s.parse().unwrap_or(0),
            subject: subject.to_string(),
            message: msg.trim_end().to_string(),
        });
    }
    if out.is_empty() {
        return Err(GitError::CommandFailed("当前 HEAD 与所选提交之间没有可重放的提交".into()));
    }
    Ok(out)
}

#[derive(Debug, Clone, Deserialize)]
pub struct RebaseTodoItem {
    pub id: String,
    /// pick | reword | squash | fixup | drop
    pub action: String,
    pub message: Option<String>,
}

/// 将路径转为 POSIX 正斜杠格式（供 Git 内置 sh 的 GIT_SEQUENCE_EDITOR / exec 使用）。
fn to_sh_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    s.strip_prefix("//?/").unwrap_or(&s).to_string()
}

/// 执行非交互式的「交互式变基」：支持 pick / reword / squash / fixup / drop 与重排顺序。
///
/// 通过将 todo 写入 `.git/fumigit-rebase/todo`，以 `GIT_SEQUENCE_EDITOR="cp <todo>"`
/// 注入原生 `git rebase -i <onto>`；需要改写提交信息的 reword / squash 通过
/// `exec git commit --amend --allow-empty -F "<msg-file>"` 完成，永不阻塞等待外部编辑器，
/// 遇到冲突时自然进入 FumiGit 既有冲突解决流（`continue_operation` / `abort_operation`）。
pub fn interactive_rebase(
    repo: &GitRepo,
    onto: &str,
    items: &[RebaseTodoItem],
) -> GitResult<String> {
    let safe_onto = onto.trim();
    if safe_onto.is_empty() || !safe_onto.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法基底提交哈希".into()));
    }
    if items.is_empty() {
        return Err(GitError::CommandFailed("变基任务列表为空".into()));
    }

    // 校验首个非 drop 项不得是 squash / fixup
    let mut seen_kept = false;
    for item in items {
        let id = item.id.trim();
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(GitError::CommandFailed(format!("非法提交哈希：{id}")));
        }
        match item.action.as_str() {
            "pick" | "reword" => seen_kept = true,
            "drop" => {}
            "squash" | "fixup" => {
                if !seen_kept {
                    return Err(GitError::CommandFailed(
                        "第一条保留的提交不能设为合并（squash / fixup）".into(),
                    ));
                }
            }
            other => {
                return Err(GitError::CommandFailed(format!("不支持的变基动作：{other}")));
            }
        }
    }

    let work_dir = repo.gitdir.join("fumigit-rebase");
    let _ = std::fs::remove_dir_all(&work_dir);
    std::fs::create_dir_all(&work_dir)
        .map_err(|e| GitError::Io(format!("创建变基临时目录失败：{e}")))?;

    let mut todo_lines = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let id = item.id.trim();
        match item.action.as_str() {
            "pick" => todo_lines.push(format!("pick {id}")),
            "drop" => todo_lines.push(format!("drop {id}")),
            "fixup" => todo_lines.push(format!("fixup {id}")),
            "reword" => {
                let msg = item.message.as_deref().unwrap_or("").trim();
                if msg.is_empty() {
                    return Err(GitError::CommandFailed("改写（reword）的提交信息不能为空".into()));
                }
                let msg_path = work_dir.join(format!("msg-{idx}.txt"));
                std::fs::write(&msg_path, msg)
                    .map_err(|e| GitError::Io(format!("写入提交信息失败：{e}")))?;
                let sh_msg = to_sh_path(&msg_path).replace('\'', "'\\''");
                todo_lines.push(format!("pick {id}"));
                todo_lines.push(format!(
                    "exec git commit --amend --allow-empty -F '{sh_msg}'"
                ));
            }
            "squash" => {
                let msg = item.message.as_deref().unwrap_or("").trim();
                if msg.is_empty() {
                    return Err(GitError::CommandFailed("合并（squash）的提交信息不能为空".into()));
                }
                let msg_path = work_dir.join(format!("msg-{idx}.txt"));
                std::fs::write(&msg_path, msg)
                    .map_err(|e| GitError::Io(format!("写入提交信息失败：{e}")))?;
                let sh_msg = to_sh_path(&msg_path).replace('\'', "'\\''");
                todo_lines.push(format!("fixup {id}"));
                todo_lines.push(format!(
                    "exec git commit --amend --allow-empty -F '{sh_msg}'"
                ));
            }
            _ => unreachable!(),
        }
    }

    let todo_path = work_dir.join("todo");
    std::fs::write(&todo_path, todo_lines.join("\n") + "\n")
        .map_err(|e| GitError::Io(format!("写入变基指令失败：{e}")))?;

    let sh_todo = to_sh_path(&todo_path).replace('\'', "'\\''");
    let seq_editor = format!("cp '{sh_todo}'");
    let out = spawn_git_env(
        Some(&repo.root),
        &["rebase", "-i", safe_onto],
        None,
        &[("GIT_SEQUENCE_EDITOR", &seq_editor), ("GIT_EDITOR", "true")],
    )?;

    if out.success {
        let _ = std::fs::remove_dir_all(&work_dir);
        return Ok("交互式变基已完成".into());
    }
    // 遇到冲突：保留 work_dir（以便 --continue 时后续 exec 仍可读 msg-*.txt）
    if read_operation(repo) == Some(Operation::Rebase) {
        return Ok("交互式变基遇到冲突，请解决冲突后继续或中止".into());
    }
    let _ = std::fs::remove_dir_all(&work_dir);
    Err(GitError::CommandFailed(out.stderr.trim().to_string()))
}

/// Reflog 条目（`git reflog show`）：指针移动历史，供「后悔药」找回误删分支或误 reset。
#[derive(Debug, Clone, Serialize)]
pub struct ReflogEntry {
    pub id: String,
    pub short_id: String,
    /// 例如 `HEAD@{0}`、`HEAD@{1}`
    pub selector: String,
    /// 操作描述（如 `reset: moving to ...`、`commit: ...`）
    pub action: String,
    /// 提交/操作时间戳（unix 秒）
    pub time: i64,
}

/// 读取 HEAD 的 reflog 记录（空仓库或尚无 reflog 时返回空列表）。
pub fn get_reflog(repo: &GitRepo, limit: usize) -> GitResult<Vec<ReflogEntry>> {
    let count = limit.clamp(1, 500).to_string();
    let out = spawn_git(
        Some(&repo.root),
        &[
            "reflog",
            "show",
            "--format=%H%x1f%h%x1f%gd%x1f%gs%x1f%ct",
            "-n",
            &count,
        ],
        None,
    )?;
    if !out.success {
        // 空仓库无 HEAD 时 reflog 返回非零，视为空列表
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    for line in out.stdout.lines() {
        let mut parts = line.splitn(5, '\x1f');
        let (Some(id), Some(short_id), Some(selector), Some(action), Some(time_s)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            continue;
        };
        entries.push(ReflogEntry {
            id: id.to_string(),
            short_id: short_id.to_string(),
            selector: selector.to_string(),
            action: action.to_string(),
            time: time_s.parse().unwrap_or(0),
        });
    }
    Ok(entries)
}

pub fn stage(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    let mut args = vec!["add", "--"];
    args.extend(paths.iter().map(|s| s.as_str()));
    repo.run(&args)?;
    Ok(())
}

pub fn unstage(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    if repo.head_exists() {
        let mut args = vec!["reset", "--"];
        args.extend(paths.iter().map(|s| s.as_str()));
        repo.run(&args)?;
    } else {
        let mut args = vec!["rm", "--cached", "--force", "--"];
        args.extend(paths.iter().map(|s| s.as_str()));
        repo.run(&args)?;
    }
    Ok(())
}

#[cfg(test)]
pub fn commit(repo: &GitRepo, message: &str, amend: bool) -> GitResult<String> {
    commit_opts(repo, message, amend, false)
}

pub fn commit_opts(
    repo: &GitRepo,
    message: &str,
    amend: bool,
    no_verify: bool,
) -> GitResult<String> {
    if message.trim().is_empty() {
        return Err(GitError::NothingToCommit("提交信息不能为空".into()));
    }
    let st = get_status(repo)?;
    // amend 允许零暂存（仅改信息的修正）；普通提交必须有已暂存改动
    if !amend && st.staged.is_empty() {
        return Err(GitError::NothingToCommit("没有已暂存的改动".into()));
    }
    let mut args = vec!["commit", "--quiet"];
    if amend {
        args.push("--amend");
    }
    if no_verify {
        args.push("--no-verify");
    }
    args.extend(["-F", "-"]);
    repo.run_with_stdin(&args, message)?;
    Ok(repo.run(&["rev-parse", "HEAD"])?.trim().to_string())
}

/// HEAD 的完整提交信息（%B 原文，含空行与 body）；「修正上一次提交」预填用。
pub fn last_commit_message(repo: &GitRepo) -> GitResult<String> {
    Ok(repo.run(&["log", "-1", "--pretty=%B"])?.trim_end().to_string())
}

// ── AI 提交信息生成的素材（只读） ───────────────────────────────────────────

/// 一份 diff 的文件统计 + 统一 patch。`staged_diff` 与 `commit_diff` 共用。
#[derive(Debug, Clone, Serialize)]
pub struct DiffSource {
    pub files: Vec<FileStat>,
    pub patch: String,
}

/// 已暂存改动（index vs HEAD）的文件统计与 patch。
///
/// 走 `diff --cached --raw --numstat --patch -M`，与 `get_compare` 同一条解析路径
/// （段序 raw → numstat → patch）。空仓库（unborn HEAD）下 git 以空树为基准，
/// 因此首次提交前也能拿到新增文件的完整 patch。
pub fn staged_diff(repo: &GitRepo) -> GitResult<DiffSource> {
    // `--no-color` / `--no-ext-diff` 是必须的：用户的 `color.ui=always` 或
    // `diff.external` 会把 ANSI 转义或外部工具的改写结果塞进 patch，污染提示词。
    let raw = repo.run(&[
        "diff",
        "--cached",
        "--raw",
        "--numstat",
        "--patch",
        "-M",
        "--no-color",
        "--no-ext-diff",
    ])?;
    let (files, patch) = parse_show_raw_numstat_patch(&raw);
    Ok(DiffSource {
        files,
        patch: patch.unwrap_or_default(),
    })
}

/// 某个提交自身的改动（相对其父提交）。amend 且暂存区为空时作为生成素材。
pub fn commit_diff(repo: &GitRepo, rev: &str) -> GitResult<DiffSource> {
    let safe = rev.trim();
    if safe.is_empty() || !safe.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    let raw = repo.run(&[
        "show",
        "--format=",
        "--raw",
        "--numstat",
        "--patch",
        "-M",
        "--no-color",
        "--no-ext-diff",
        safe,
    ])?;
    let (files, patch) = parse_show_raw_numstat_patch(&raw);
    Ok(DiffSource {
        files,
        patch: patch.unwrap_or_default(),
    })
}

/// 最近若干条提交的 subject（新 → 旧，排除合并提交），供提示词模仿本仓库风格。
/// 空仓库没有 HEAD 时返回空 vec —— 生成流程不应因此失败。
pub fn recent_subjects(repo: &GitRepo, n: usize) -> Vec<String> {
    if n == 0 || !repo.head_exists() {
        return Vec::new();
    }
    let count = format!("-n{n}");
    match repo.run(&["log", &count, "--no-merges", "--format=%s"]) {
        Ok(raw) => raw
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect(),
        // 取不到历史只影响风格样例，不该阻断生成
        Err(_) => Vec::new(),
    }
}

// ── 分支 / 工作树 / stash ───────────────────────────────────────────────────

/// 迁出到已有本地分支。工作区改动与目标分支冲突时由 git 拦截，错误原样上抛。
pub fn switch_branch(repo: &GitRepo, name: &str) -> GitResult<()> {
    let name = branch_arg(name)?;
    repo.run(&["switch", name])?;
    Ok(())
}

/// 暂存全部改动（含未跟踪文件）。没有可暂存内容时报错，避免空 stash。
#[cfg(test)]
pub fn stash_push(repo: &GitRepo, message: Option<&str>) -> GitResult<()> {
    stash_push_opts(repo, message, true, &[])
}

/// 暂存改动：支持控制是否含未跟踪文件（`-u`）及仅暂存指定路径列表。
pub fn stash_push_opts(
    repo: &GitRepo,
    message: Option<&str>,
    include_untracked: bool,
    paths: &[String],
) -> GitResult<()> {
    let st = get_status(repo)?;
    if st.staged.is_empty() && st.unstaged.is_empty() {
        return Err(GitError::NothingToCommit("没有可暂存的改动".into()));
    }
    let mut clean_paths: Vec<String> = Vec::with_capacity(paths.len());
    for p in paths {
        clean_paths.push(validate_repo_path(p)?);
    }
    let msg = message.map(str::trim).filter(|m| !m.is_empty());
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    if let Some(m) = msg {
        args.push("--message");
        args.push(m);
    }
    if !clean_paths.is_empty() {
        args.push("--");
        args.extend(clean_paths.iter().map(String::as_str));
    }
    let out = repo.run(&args)?;
    if out.contains("No local changes to save") {
        return Err(GitError::NothingToCommit("没有可暂存的改动".into()));
    }
    Ok(())
}

/// 分支名参数统一守卫：trim + 空名拒绝（switch/delete/计数共用同一文案）。
fn branch_arg(name: &str) -> GitResult<&str> {
    let name = name.trim();
    if name.is_empty() {
        return Err(GitError::CommandFailed("分支名为空".into()));
    }
    Ok(name)
}

/// 分支名预检：空名 / 非法名 / 已存在时给出面向用户的中文错误。
/// 合法性复用 git 自身的 check-ref-format（与命令行行为完全一致）。
fn ensure_branch_name_valid(repo: &GitRepo, name: &str) -> GitResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(GitError::CommandFailed("分支名不能为空".into()));
    }
    if name.ends_with(".lock") || name.contains("..") || name.starts_with('-') {
        return Err(GitError::CommandFailed(format!("非法分支名：{name}")));
    }
    if repo
        .run(&["check-ref-format", "--branch", name])
        .is_err()
    {
        return Err(GitError::CommandFailed(format!(
            "非法分支名：{name}（不能含空格、~ ^ : ? * [ \\ 等）"
        )));
    }
    if repo.run_ok(&["show-ref", "--verify", "--quiet", &format!("refs/heads/{name}")]) {
        return Err(GitError::CommandFailed(format!("分支 {name} 已存在")));
    }
    Ok(())
}

/// 新建分支；checkout=true 时建完即迁出。start_point 缺省 = 当前 HEAD。
pub fn create_branch(
    repo: &GitRepo,
    name: &str,
    checkout: bool,
    start_point: Option<&str>,
) -> GitResult<()> {
    ensure_branch_name_valid(repo, name)?;
    let name = name.trim();
    let start = start_point.map(str::trim).filter(|s| !s.is_empty());
    match (checkout, start) {
        (true, Some(sp)) => {
            repo.run(&["switch", "--create", name, sp])?;
        }
        (true, None) => {
            repo.run(&["switch", "--create", name])?;
        }
        (false, Some(sp)) => {
            repo.run(&["branch", name, sp])?;
        }
        (false, None) => {
            repo.run(&["branch", name])?;
        }
    }
    Ok(())
}

/// 删除本地分支。force=false 时 git 拒绝未合入分支（-d），force=true 强删（-D）。
/// 删除当前分支由 git 自身拦截。
pub fn delete_branch(repo: &GitRepo, name: &str, force: bool) -> GitResult<()> {
    let name = branch_arg(name)?;
    let flag = if force { "-D" } else { "-d" };
    repo.run(&["branch", flag, name])?;
    Ok(())
}

/// 分支上尚未合入当前 HEAD 的提交数（0 = 已合入）。供删除前的防丢确认。
pub fn branch_unmerged_count(repo: &GitRepo, name: &str) -> GitResult<u32> {
    let name = branch_arg(name)?;
    let out = repo.run(&["rev-list", "--count", &format!("HEAD..{name}")])?;
    out.trim()
        .parse()
        .map_err(|_| GitError::CommandFailed(format!("无法解析提交计数：{out}")))
}

/// 分支改名（old 不存在 / new 非法或已存在时由预检或 git 拦截）。
pub fn rename_branch(repo: &GitRepo, old: &str, new: &str) -> GitResult<()> {
    let old = branch_arg(old)?;
    ensure_branch_name_valid(repo, new)?;
    repo.run(&["branch", "--move", old, new.trim()])?;
    Ok(())
}

/// 建立分支与上游的关联（`--set-upstream-to`）。
/// upstream 形如 `origin/main`，含 `/` 属正常，不做分支名级校验。
pub fn set_upstream(repo: &GitRepo, branch: &str, upstream: &str) -> GitResult<()> {
    let branch = branch.trim();
    let upstream = upstream.trim();
    if branch.is_empty() || upstream.is_empty() {
        return Err(GitError::CommandFailed("分支或上游为空".into()));
    }
    repo.run(&["branch", &format!("--set-upstream-to={upstream}"), branch])?;
    Ok(())
}

/// 解除分支的上游关联（`--unset-upstream`）。
pub fn unset_upstream(repo: &GitRepo, branch: &str) -> GitResult<()> {
    let branch = branch.trim();
    if branch.is_empty() {
        return Err(GitError::CommandFailed("分支名为空".into()));
    }
    repo.run(&["branch", "--unset-upstream", branch])?;
    Ok(())
}

/// 新建标签：message 非空 → 附注标签（`-a`），否则轻量标签。target 只接受提交哈希。
pub fn create_tag(repo: &GitRepo, name: &str, target: &str, message: Option<&str>) -> GitResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(GitError::CommandFailed("标签名不能为空".into()));
    }
    let target = validate_hash(target)?;
    match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => repo.run(&["tag", "-a", name, &target, "-m", m])?,
        None => repo.run(&["tag", name, &target])?,
    };
    Ok(())
}

/// 删除本地标签（`git tag -d -- <name>`）。
pub fn delete_tag(repo: &GitRepo, name: &str) -> GitResult<()> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法标签名".into()));
    }
    repo.run(&["tag", "-d", "--", name])?;
    Ok(())
}

/// 删除远程标签（`git push <remote> --delete refs/tags/<name>`）。
pub fn delete_remote_tag(repo: &GitRepo, remote: &str, name: &str) -> GitResult<String> {
    let remote = remote.trim();
    let name = name.trim();
    if remote.is_empty() || remote.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法标签名".into()));
    }
    let refspec = format!("refs/tags/{name}");
    repo.run(&["push", "--delete", "--", remote, &refspec])?;
    Ok(format!("已从 {remote} 删除远程标签 {name}"))
}

/// 推送单个标签到指定远程（`git push <remote> refs/tags/<name>`）。
pub fn push_tag(repo: &GitRepo, remote: &str, name: &str) -> GitResult<String> {
    let remote = remote.trim();
    let name = name.trim();
    if remote.is_empty() || remote.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法标签名".into()));
    }
    let refspec = format!("refs/tags/{name}");
    repo.run(&["push", "--", remote, &refspec])?;
    Ok(format!("已推送标签 {name} 到 {remote}"))
}

/// 推送全部本地标签到指定远程（`git push <remote> --tags`）。
pub fn push_all_tags(repo: &GitRepo, remote: &str) -> GitResult<String> {
    let remote = remote.trim();
    if remote.is_empty() || remote.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    repo.run(&["push", "--tags", "--", remote])?;
    Ok(format!("已推送全部标签到 {remote}"))
}

/// 撤销 HEAD 提交（IDEA 式 Undo Commit）：分支指针退回父提交，改动原样留在暂存区。
///
/// 与「重置到此处」的区别只在语义与入口：这里永远作用于 HEAD 自己，不需要选目标与模式。
/// 根提交没有父可退，删掉分支引用让仓库回到「还没有提交」（index 不动，文件仍是已暂存）。
/// 分离 HEAD 下拒绝——那里没有分支可退，且 `update-ref -d HEAD` 会直接删掉 .git/HEAD；
/// 有进行中的多提交操作时同样拒绝（HEAD 不是用户刚写的那次提交）。
pub fn undo_commit(repo: &GitRepo) -> GitResult<String> {
    if let Some(op) = read_operation(repo) {
        let label = match op {
            Operation::Merge => "合并",
            Operation::CherryPick => "拣选",
            Operation::Revert => "反转提交",
            Operation::Rebase => "变基",
        };
        return Err(GitError::CommandFailed(format!(
            "{label}进行中，无法撤销提交；请先完成或中止该操作"
        )));
    }
    if !repo.head_exists() {
        return Err(GitError::CommandFailed("还没有提交可以撤销".into()));
    }
    let branch = match repo.run(&["symbolic-ref", "--short", "HEAD"]) {
        Ok(b) => b.trim().to_string(),
        Err(_) => {
            return Err(GitError::CommandFailed(
                "分离 HEAD 下无法撤销提交：先从此处新建分支".into(),
            ))
        }
    };
    let short = repo.run(&["rev-parse", "--short", "HEAD"])?.trim().to_string();
    // 父提交数：0 = 根提交（没有 HEAD^ 可退）
    let parents = repo.run(&["rev-list", "--parents", "-n", "1", "HEAD"])?;
    if parents.split_whitespace().count() <= 1 {
        repo.run(&["update-ref", "-d", &format!("refs/heads/{branch}")])?;
        return Ok(format!("已撤销根提交 {short}，仓库回到无提交状态（改动仍在暂存区）"));
    }
    repo.run(&["reset", "--soft", "HEAD^"])?;
    Ok(format!("已撤销提交 {short}（改动已退回暂存区）"))
}

/// 将当前分支重置到目标提交。target 仅接受十六进制哈希（UI 只传提交 id）；
/// 模式 = soft（保留改动在暂存区）/ mixed（保留在工作区）/ hard（丢弃，脏树拦截在前端）。
pub fn reset_branch(repo: &GitRepo, target: &str, mode: &str) -> GitResult<()> {
    let mode = match mode {
        "soft" | "mixed" | "hard" => mode,
        other => return Err(GitError::CommandFailed(format!("非法 reset 模式：{other}"))),
    };
    let target = target.trim();
    if target.is_empty() || !target.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    repo.run(&["reset", &format!("--{mode}"), target])?;
    Ok(())
}

// ── git linked worktree（工作树）──────────────────────────────────────────────
//
// 注意与上方 `worktree_diff` / `read_worktree_file` / `discard_worktree` 区分：
// 那些是「工作区（working tree）」，这里才是 `git worktree` 的 linked worktree。

/// 一个 linked worktree（`git worktree list --porcelain` 的一条记录）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WorktreeEntry {
    /// 工作树目录（git 原样输出，正斜杠）
    pub path: String,
    /// 检出提交的短 hash
    pub head: Option<String>,
    /// 分支短名（已剥掉 `refs/heads/`）；分离 HEAD 时为 None
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    /// 锁定原因（`locked` 行存在即锁定；原因为空串时这里给 Some("")）
    pub locked: Option<String>,
    /// 失效原因（目录被手工删掉等；`git worktree prune` 可清理）
    pub prunable: Option<String>,
    /// 是否是当前打开的这个工作树
    pub current: bool,
}

/// 路径等价判定：分隔符统一成 `/`，Windows 下大小写不敏感，忽略尾部斜杠。
fn same_path(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let s = s.replace('\\', "/");
        let s = s.trim_end_matches('/').to_string();
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s
        }
    };
    norm(a) == norm(b)
}

/// 解析 `git worktree list --porcelain`。
///
/// 输出是按空行分组的行记录（该命令**不支持 `-z`**）：
/// `worktree <path>` / `HEAD <sha>` / `branch <full-ref>` | `detached` / `bare` /
/// `locked [reason]` / `prunable [reason]`。路径可能含空格，故取 `worktree ` 之后的整行。
fn parse_worktree_list(raw: &str, current_root: &str) -> Vec<WorktreeEntry> {
    let mut out: Vec<WorktreeEntry> = Vec::new();
    let mut cur: Option<WorktreeEntry> = None;
    for line in raw.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(w) = cur.take() {
                out.push(w);
            }
            continue;
        }
        if let Some(path) = line.strip_prefix("worktree ") {
            // 上一组没有以空行收尾时也要落地
            if let Some(w) = cur.take() {
                out.push(w);
            }
            cur = Some(WorktreeEntry {
                path: path.to_string(),
                head: None,
                branch: None,
                detached: false,
                bare: false,
                locked: None,
                prunable: None,
                current: same_path(path, current_root),
            });
            continue;
        }
        let Some(w) = cur.as_mut() else { continue };
        if let Some(h) = line.strip_prefix("HEAD ") {
            w.head = Some(h.trim().chars().take(7).collect());
        } else if let Some(b) = line.strip_prefix("branch ") {
            w.branch = Some(
                b.trim()
                    .strip_prefix("refs/heads/")
                    .unwrap_or(b.trim())
                    .to_string(),
            );
        } else if line == "detached" {
            w.detached = true;
        } else if line == "bare" {
            w.bare = true;
        } else if let Some(r) = line.strip_prefix("locked") {
            w.locked = Some(r.trim().to_string());
        } else if let Some(r) = line.strip_prefix("prunable") {
            w.prunable = Some(r.trim().to_string());
        }
    }
    if let Some(w) = cur {
        out.push(w);
    }
    out
}

/// 列出全部 linked worktree（含主工作树）。首个条目恒为主工作树。
pub fn list_worktrees(repo: &GitRepo) -> GitResult<Vec<WorktreeEntry>> {
    let raw = repo.run(&["worktree", "list", "--porcelain"])?;
    Ok(parse_worktree_list(&raw, &repo.root.to_string_lossy()))
}

/// 工作树路径参数守卫：trim + 非空 + 不以 `-` 开头（否则会被当成 git 选项）。
fn worktree_path_arg(path: &str) -> GitResult<&str> {
    let p = path.trim();
    if p.is_empty() {
        return Err(GitError::CommandFailed("工作树路径为空".into()));
    }
    if p.starts_with('-') {
        return Err(GitError::CommandFailed(format!("非法工作树路径：{p}")));
    }
    Ok(p)
}

/// 新建工作树。分支已存在 → 直接检出到该目录；不存在 → 从当前 HEAD 建新分支再检出。
///
/// 「已存在」的判断必须走 `show-ref` 而不是复用 `ensure_branch_name_valid`
/// （后者对已存在的分支会报错，而这里的已存在分支是正常用法）。
pub fn worktree_add(repo: &GitRepo, path: &str, branch: &str) -> GitResult<()> {
    let path = worktree_path_arg(path)?;
    let branch = branch_arg(branch)?;
    if branch.starts_with('-') {
        return Err(GitError::CommandFailed(format!("非法分支名：{branch}")));
    }
    if repo
        .run(&["check-ref-format", "--branch", branch])
        .is_err()
    {
        return Err(GitError::CommandFailed(format!(
            "非法分支名：{branch}（不能含空格、~ ^ : ? * [ \\ 等）"
        )));
    }
    let exists = repo.run_ok(&[
        "show-ref",
        "--verify",
        "--quiet",
        &format!("refs/heads/{branch}"),
    ]);
    if exists {
        repo.run(&["worktree", "add", path, branch])?;
    } else {
        repo.run(&["worktree", "add", "-b", branch, path])?;
    }
    Ok(())
}

/// 删除工作树。force=false 时 git 拒绝有未提交改动的工作树；
/// 当前工作树与锁定工作树由 git 自身拒绝（错误原文透传）。
pub fn worktree_remove(repo: &GitRepo, path: &str, force: bool) -> GitResult<()> {
    let path = worktree_path_arg(path)?;
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(path);
    repo.run(&args)?;
    Ok(())
}

/// 锁定工作树（防止被 prune / remove）。reason 可空。
pub fn worktree_lock(repo: &GitRepo, path: &str, reason: Option<&str>) -> GitResult<()> {
    let path = worktree_path_arg(path)?;
    match reason.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => repo.run(&["worktree", "lock", "--reason", r, path])?,
        None => repo.run(&["worktree", "lock", path])?,
    };
    Ok(())
}

pub fn worktree_unlock(repo: &GitRepo, path: &str) -> GitResult<()> {
    let path = worktree_path_arg(path)?;
    repo.run(&["worktree", "unlock", path])?;
    Ok(())
}

/// 清理失效工作树（目录已被删除的条目）。
pub fn worktree_prune(repo: &GitRepo) -> GitResult<()> {
    repo.run(&["worktree", "prune"])?;
    Ok(())
}

/// 目标工作树里的未提交文件清单（供「移除前拦截」）。
///
/// 必须用 `git -C <path>` 查**目标**工作树——移除别的目录时，
/// 当前打开仓库的 status 与它无关。目录已不存在（失效条目）时返回空。
pub fn worktree_dirty_files(repo: &GitRepo, path: &str) -> GitResult<Vec<String>> {
    let path = worktree_path_arg(path)?;
    let dir = {
        let p = std::path::Path::new(path);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            repo.root.join(p)
        }
    };
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    // spawn_git 已统一注入 core.quotepath=off
    let out = spawn_git(
        Some(&dir),
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        None,
    )?;
    if !out.success {
        return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
    }
    // `-z` 的每条记录形如 `XY <path>`（重命名另有来源路径，这里取展示路径即可）
    Ok(out
        .stdout
        .split('\0')
        .filter(|rec| rec.len() > 3)
        .map(|rec| rec[3..].to_string())
        .collect())
}

// ── 分叉拉取：最小 merge ────────────────────────────────────────────────────


/// 进行中的多提交操作（决定横幅文案与 abort 路由）。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub enum Operation {
    #[serde(rename = "merge")]
    Merge,
    #[serde(rename = "cherry-pick")]
    CherryPick,
    #[serde(rename = "revert")]
    Revert,
    #[serde(rename = "rebase")]
    Rebase,
}

impl Operation {
    pub fn as_str(&self) -> &'static str {
        match self {
            Operation::Merge => "merge",
            Operation::CherryPick => "cherry-pick",
            Operation::Revert => "revert",
            Operation::Rebase => "rebase",
        }
    }
}

/// 依据 sequencer 状态目录 / 文件识别进行中的操作（互斥，优先级即检出顺序）。
/// 变基优先级最高：变基中途 HEAD 处于分离态，其它探测可能误判。
///
/// 全部按文件判定：`gitdir` 已在 `open()` 里由 `--absolute-git-dir` 解析为绝对路径，
/// 对 MERGE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD / rebase-merge / rebase-apply
/// 这五个名字，`<gitdir>/<name>` 与 `rev-parse --git-path <name>` 解析到同一处
/// （linked worktree 下 gitdir 就是 `.git/worktrees/<name>` 这个 per-worktree 目录）。
fn read_operation(repo: &GitRepo) -> Option<Operation> {
    let g = &repo.gitdir;
    if g.join("rebase-merge").is_dir() || g.join("rebase-apply").is_dir() {
        return Some(Operation::Rebase);
    }
    let heads = [
        ("MERGE_HEAD", Operation::Merge),
        ("CHERRY_PICK_HEAD", Operation::CherryPick),
        ("REVERT_HEAD", Operation::Revert),
    ];
    for (name, op) in heads {
        if g.join(name).exists() {
            return Some(op);
        }
    }
    None
}

/// 合并模式：默认（允许快进）、强制保留合并提交（--no-ff）、压缩合并到暂存区（--squash）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeMode {
    Default,
    NoFf,
    Squash,
}

/// 合并把 <ref>（通常为上游分支如 origin/main）到当前分支。
/// 冲突时返回 CommandFailed（stderr 含 CONFLICT 详情），仓库进入合并中状态，
/// 由前端列出冲突文件并提供「中止合并」出口。
#[cfg(test)]
pub fn merge_ref(repo: &GitRepo, ref_name: &str) -> GitResult<String> {
    merge_ref_opts(repo, ref_name, MergeMode::Default)
}

pub fn merge_ref_opts(repo: &GitRepo, ref_name: &str, mode: MergeMode) -> GitResult<String> {
    let ref_name = ref_name.trim();
    if ref_name.is_empty() {
        return Err(GitError::CommandFailed("合并目标为空".into()));
    }
    let args: Vec<&str> = match mode {
        MergeMode::Default => vec!["merge", "--no-edit", ref_name],
        MergeMode::NoFf => vec!["merge", "--no-ff", "--no-edit", ref_name],
        MergeMode::Squash => vec!["merge", "--squash", ref_name],
    };
    let out = repo.run(&args)?;
    Ok(out.trim().to_string())
}

/// 中止进行中的操作（merge / cherry-pick / revert / rebase --abort），
/// 恢复到操作前状态。仅在对应操作进行中可用。
pub fn abort_operation(repo: &GitRepo, op: Operation) -> GitResult<()> {
    let current = read_operation(repo);
    if current != Some(op) {
        return Err(GitError::CommandFailed("当前没有进行中的对应操作".into()));
    }
    let cmd = op.as_str();
    repo.run(&["-c", "core.editor=true", cmd, "--abort"])?;
    Ok(())
}

/// 冲突文件的三方内容：index stages（`:1:` 共同祖先 / `:2:` 我方 / `:3:` 对方）。
/// 文件不在某个 stage 中（如单侧新增）时对应项为 None。
#[derive(Debug, Clone, Serialize)]
pub struct ConflictVersions {
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
}

pub fn conflict_versions(repo: &GitRepo, path: &str) -> GitResult<ConflictVersions> {
    let path = validate_repo_path(path)?;
    let stage = |n: u8| repo.run(&["show", &format!(":{n}:{path}")]).ok();
    Ok(ConflictVersions {
        base: stage(1),
        ours: stage(2),
        theirs: stage(3),
    })
}

/// 读取工作区文件原文（冲突解决视图展示结果用）。拒绝仓库外路径。
pub fn read_worktree_file(repo: &GitRepo, path: &str) -> GitResult<String> {
    let path = validate_repo_path(path)?;
    let full = repo.root.join(&path);
    if !full.is_file() {
        return Err(GitError::CommandFailed(format!("文件不存在：{path}")));
    }
    std::fs::read_to_string(&full).map_err(|e| GitError::Io(e.to_string()))
}

/// 把内容写回工作区文件（冲突块取舍的拼装结果）。拒绝仓库外路径；不 touch index。
pub fn write_worktree_file(repo: &GitRepo, path: &str, content: &str) -> GitResult<()> {
    let path = validate_repo_path(path)?;
    std::fs::write(repo.root.join(&path), content).map_err(|e| GitError::Io(e.to_string()))
}

/// 路径守卫：拒绝空路径、目录穿越、绝对路径。
fn validate_repo_path(path: &str) -> GitResult<String> {
    let path = path.trim();
    if path.is_empty() || path.contains("..") || path.starts_with('/') || path.starts_with('\\') || path.contains(':') {
        return Err(GitError::CommandFailed("非法文件路径".into()));
    }
    Ok(path.to_string())
}

/// 仓库相对路径 → 工作区绝对路径（「编辑器打开」等需要绝对路径的场景）。
pub fn worktree_path(repo: &GitRepo, path: &str) -> GitResult<std::path::PathBuf> {
    let path = validate_repo_path(path)?;
    Ok(repo.root.join(&path))
}

/// 选边解决：整个文件采用我方/对方版本（checkout --ours/--theirs 后 add 标记已解决）。
pub fn resolve_take(repo: &GitRepo, path: &str, ours: bool) -> GitResult<()> {
    let path = validate_repo_path(path)?;
    let side = if ours { "--ours" } else { "--theirs" };
    repo.run(&["checkout", side, "--", &path])?;
    repo.run(&["add", "--", &path])?;
    Ok(())
}

/// 完成 / 跳过进行中的操作。
/// action = None / "continue"：`--continue`（冲突未清空时拒绝）；
/// action = "skip"：仅变基支持，丢弃当前提交继续；
/// 以内置空 editor 运行，沿用 git 生成的默认提交信息，不弹交互编辑器。
pub fn continue_operation(
    repo: &GitRepo,
    op: Operation,
    action: Option<&str>,
) -> GitResult<String> {
    let current = read_operation(repo);
    if current != Some(op) {
        return Err(GitError::CommandFailed("当前没有进行中的对应操作".into()));
    }
    match action.map(str::trim).filter(|a| !a.is_empty()) {
        None | Some("continue") => {
            let st = get_status(repo)?;
            if !st.unmerged.is_empty() {
                return Err(GitError::CommandFailed(format!(
                    "还有 {} 个冲突文件未解决",
                    st.unmerged.len()
                )));
            }
            let out = spawn_git_env(
                Some(&repo.root),
                &["-c", "core.editor=true", op.as_str(), "--continue"],
                None,
                &[("GIT_EDITOR", "true")],
            )?;
            if !out.success {
                return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
            }
            Ok("已完成".into())
        }
        Some("skip") => {
            if op != Operation::Rebase {
                return Err(GitError::CommandFailed("该操作不支持跳过".into()));
            }
            let out = spawn_git_env(
                Some(&repo.root),
                &["-c", "core.editor=true", "rebase", "--skip"],
                None,
                &[("GIT_EDITOR", "true")],
            )?;
            if !out.success {
                return Err(GitError::CommandFailed(out.stderr.trim().to_string()));
            }
            Ok("已跳过本次提交".into())
        }
        Some(_) => Err(GitError::CommandFailed("非法动作".into())),
    }
}

// ── 历史修正：revert / cherry-pick（二阶段票 04/05） ────────────────────────

fn validate_hash(hash: &str) -> GitResult<String> {
    let hash = hash.trim();
    if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(GitError::CommandFailed("非法提交哈希".into()));
    }
    Ok(hash.to_string())
}

/// 比较入口的 ref 解析：`HEAD` / `@`（大小写不敏感）解析为当前 HEAD 的提交 id，其余按提交 id 校验。
fn resolve_compare_ref(repo: &GitRepo, value: &str) -> GitResult<String> {
    let v = value.trim();
    if v.eq_ignore_ascii_case("HEAD") || v == "@" {
        return Ok(repo.run(&["rev-parse", "HEAD"])?.trim().to_string());
    }
    validate_hash(v)
}

/// 检出指定修订（分离 HEAD）。target 只接受十六进制提交 id。
pub fn checkout_commit(repo: &GitRepo, hash: &str) -> GitResult<()> {
    let target = validate_hash(hash)?;
    repo.run(&["switch", "--detach", &target])?;
    Ok(())
}

/// 改写 HEAD 的提交信息（`commit --amend -m`，不弹交互编辑器）。
/// 注意：暂存区已有的改动会被一并并入这次修正提交。
pub fn amend_message(repo: &GitRepo, message: &str) -> GitResult<()> {
    if message.trim().is_empty() {
        return Err(GitError::CommandFailed("提交信息不能为空".into()));
    }
    repo.run(&["commit", "--amend", "-m", message])?;
    Ok(())
}

/// 变基：把当前分支的提交重放到 ref_name 之上。
/// 冲突时原样返回 CommandFailed（仓库进入变基中状态），由前端读状态分类。
pub fn rebase(repo: &GitRepo, ref_name: &str) -> GitResult<String> {
    let ref_name = ref_name.trim();
    if ref_name.is_empty() {
        return Err(GitError::CommandFailed("变基目标为空".into()));
    }
    repo.run(&["rebase", ref_name])?;
    Ok("已变基".into())
}

/// 还原普通提交（自动生成 `Revert "<subject>"` 提交，不改写历史）。
/// 合并提交需要 -m 指定主线，本版不支持并给出解释。
pub fn revert_commit(repo: &GitRepo, hash: &str) -> GitResult<String> {
    let target = validate_hash(hash)?;
    if repo.run_ok(&["rev-parse", "--verify", "--quiet", &format!("{target}^2")]) {
        return Err(GitError::CommandFailed(
            "这是合并提交：还原它需要指定保留哪条主线（-m 参数），暂不支持。".into(),
        ));
    }
    repo.run(&["-c", "core.editor=true", "revert", "--no-edit", &target])?;
    Ok("已还原该提交".into())
}

/// 摘取单提交到当前分支。失败时的语义由前端按仓库状态分类：
/// operation=cherry-pick 且无未合入文件 = 空提交；有未合入文件 = 冲突。
pub fn cherry_pick(repo: &GitRepo, hash: &str) -> GitResult<String> {
    let target = validate_hash(hash)?;
    repo.run(&["-c", "core.editor=true", "cherry-pick", &target])?;
    Ok("已摘取该提交".into())
}

/// 跳过当前卡住的 cherry-pick（空提交场景）。
pub fn cherry_pick_skip(repo: &GitRepo) -> GitResult<()> {
    repo.run(&["-c", "core.editor=true", "cherry-pick", "--skip"])?;
    Ok(())
}

/// 空提交场景下「仍然提交」（--allow-empty，沿用 CHERRY_PICK_MSG）。仅在摘取进行中可用。
pub fn cherry_pick_keep(repo: &GitRepo) -> GitResult<String> {
    if read_operation(repo) != Some(Operation::CherryPick) {
        return Err(GitError::CommandFailed("当前没有进行中的摘取操作".into()));
    }
    repo.run(&["-c", "core.editor=true", "commit", "--allow-empty", "--no-edit"])?;
    Ok("已保留空提交".into())
}

// ── stash 管理 ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct StashEntry {
    /// stash 索引（stash@{N} 的 N，0 = 最新）
    pub index: u32,
    /// reflog 描述：自定义 message 或 "WIP on <branch>: …"
    pub message: String,
    /// 创建时间（unix 秒）
    pub time: i64,
}

fn stash_ref(index: u32) -> String {
    format!("stash@{{{index}}}")
}

/// stash 列表（0 = 最新）。
pub fn stash_list(repo: &GitRepo) -> GitResult<Vec<StashEntry>> {
    let out = repo.run(&["stash", "list", "--format=%gd%x1f%gs%x1f%ct"])?;
    let mut list = Vec::new();
    for line in out.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\x1f').collect();
        if f.len() < 3 {
            continue;
        }
        // f[0] 形如 "stash@{2}"
        let index = f[0]
            .rsplit('{')
            .next()
            .and_then(|s| s.trim_end_matches('}').parse().ok())
            .unwrap_or(list.len() as u32);
        list.push(StashEntry {
            index,
            message: f[1].to_string(),
            time: f[2].trim().parse().unwrap_or(0),
        });
    }
    Ok(list)
}

/// stash 条目 diff（只读展示）。未跟踪文件存于 stash 的第三父提交（^3），
/// 存在时一并拼入，保证与 push --include-untracked 对称。
pub fn stash_diff(repo: &GitRepo, index: u32) -> GitResult<String> {
    let refname = stash_ref(index);
    let mut out = repo.run(&["stash", "show", "--patch", &refname])?;
    if repo.run_ok(&["rev-parse", "--verify", "--quiet", &format!("{refname}^3")]) {
        if let Ok(untracked) = repo.run(&["show", "--format=", "--patch", &format!("{refname}^3")]) {
            if !out.is_empty() && !untracked.is_empty() {
                out.push('\n');
            }
            out.push_str(&untracked);
        }
    }
    Ok(out)
}

/// 恢复 stash：pop = 成功后移除条目（git 在冲突时自动保留条目），apply = 保留副本。
pub fn stash_apply(repo: &GitRepo, index: u32, pop: bool) -> GitResult<()> {
    let cmd = if pop { "pop" } else { "apply" };
    repo.run(&["stash", cmd, &stash_ref(index)])?;
    Ok(())
}

/// 删除 stash 条目。
pub fn stash_drop(repo: &GitRepo, index: u32) -> GitResult<()> {
    repo.run(&["stash", "drop", &stash_ref(index)])?;
    Ok(())
}

// ── 丢弃工作区改动（不可恢复，确认在前端） ─────────────────────────────────

/// 丢弃未暂存改动：从 index 恢复工作区（适用于未暂存组的 M/D 行）。
pub fn discard_worktree(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    let mut args = vec!["restore", "--"];
    args.extend(paths.iter().map(|s| s.as_str()));
    repo.run(&args)?;
    Ok(())
}

/// 删除未跟踪文件（未暂存组中状态 'A' 的行）。
pub fn delete_untracked(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    let mut args = vec!["clean", "--force", "--"];
    args.extend(paths.iter().map(|s| s.as_str()));
    repo.run(&args)?;
    Ok(())
}

/// 丢弃已暂存改动：index 与工作区一起退回 HEAD（M/D/R 行，重命名需附 old_path）。
/// 状态 'A'（新暂存文件）不适用本函数——HEAD 中不存在，走 discard_staged_new。
pub fn discard_staged(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    let mut args = vec!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
    args.extend(paths.iter().map(|s| s.as_str()));
    repo.run(&args)?;
    Ok(())
}

/// 丢弃已暂存的新增文件：从 index 移除并删除工作区文件。
pub fn discard_staged_new(repo: &GitRepo, paths: &[String]) -> GitResult<()> {
    let mut args = vec!["rm", "--force", "--"];
    args.extend(paths.iter().map(|s| s.as_str()));
    repo.run(&args)?;
    Ok(())
}

/// 全部丢弃：tracked 的 index+工作区退回 HEAD，未跟踪文件/目录一并清掉。
/// 有进行中的多提交操作（合并/摘取/还原）时拒绝，避免破坏冲突现场。
pub fn discard_all(repo: &GitRepo) -> GitResult<()> {
    if read_operation(repo).is_some() {
        return Err(GitError::CommandFailed(
            "有进行中的合并/摘取/还原操作，请先完成或中止".into(),
        ));
    }
    repo.run(&["restore", "--source=HEAD", "--staged", "--worktree", "--", ":/"])?;
    repo.run(&["clean", "-f", "-d"])?;
    Ok(())
}

// ── 远程同步 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct BranchSummary {
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
}

pub fn get_branch_summary(repo: &GitRepo) -> GitResult<BranchSummary> {
    // 上游与 ahead/behind 都在同一次 v2 输出里：不再需要 symbolic-ref / @{u} / rev-list
    let raw = repo.run(&["status", "--porcelain=v2", "--branch", "-z"])?;
    let (.., heads) = parse_status_v2(&raw);
    let (ahead, behind) = parse_branch_ab(&raw).unwrap_or((0, 0));
    Ok(BranchSummary {
        branch: branch_from_heads(repo, &heads),
        upstream: heads.upstream,
        ahead,
        behind,
    })
}

/// 抓取：多远程仓库下 `--all` 覆盖每个远程（裸 fetch 只动当前上游那一个）；
/// 指定 remote 时只抓该远程。
pub fn fetch(repo: &GitRepo, remote: Option<&str>) -> GitResult<String> {
    let remote = remote.map(str::trim).filter(|r| !r.is_empty());
    match remote {
        Some(r) => {
            repo.run(&["fetch", r])?;
            Ok(format!("已抓取 {r}"))
        }
        None => repo.run(&["fetch", "--all"]).map(|_| "抓取完成".into()),
    }
}

#[cfg(test)]
pub fn pull(repo: &GitRepo) -> GitResult<String> {
    pull_opts(repo, false)
}

pub fn pull_opts(repo: &GitRepo, rebase: bool) -> GitResult<String> {
    if rebase {
        match repo.run(&["pull", "--rebase"]) {
            Ok(_) => Ok("拉取并变基完成".into()),
            Err(e) => Err(e),
        }
    } else {
        match repo.run(&["pull", "--ff-only"]) {
            Ok(_) => Ok("拉取完成".into()),
            Err(GitError::CommandFailed(stderr)) => {
                if stderr.contains("Not possible to fast-forward") || stderr.contains("divergent") {
                    Err(GitError::NonFastForward(
                        "本地与远程历史分叉，无法快进。可选择把远程分支合并进来或变基".into(),
                    ))
                } else {
                    Err(GitError::CommandFailed(stderr))
                }
            }
            Err(e) => Err(e),
        }
    }
}

/// push 被拒时的结构化映射：非快进 / 远程领先 → NonFastForward，其余原样。
fn map_push_err(stderr: String) -> GitError {
    let s = stderr.to_lowercase();
    if s.contains("stale info") {
        GitError::NonFastForward(
            "安全强推被拒（stale info）：远程分支自上次抓取后已有新提交，请先抓取核对后再决定".into(),
        )
    } else if s.contains("non-fast-forward") || s.contains("rejected") || s.contains("fetch first") {
        GitError::NonFastForward(
            "推送被拒：远程有本地没有的提交。请先拉取，或在确认覆盖历史时使用安全强推".into(),
        )
    } else {
        GitError::CommandFailed(stderr)
    }
}

#[cfg(test)]
pub fn push(repo: &GitRepo) -> GitResult<String> {
    push_opts(repo, false)
}

pub fn push_opts(repo: &GitRepo, force_with_lease: bool) -> GitResult<String> {
    let upstream = repo.run(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    if upstream.is_err() {
        let branch = repo.current_branch();
        return Err(GitError::NoUpstream(format!(
            "分支 {branch} 还没有上游分支。请建立上游关联后推送"
        )));
    }
    let args: &[&str] = if force_with_lease {
        &["push", "--force-with-lease"]
    } else {
        &["push"]
    };
    repo.run(args).map_err(|e| match e {
        GitError::CommandFailed(stderr) => map_push_err(stderr),
        other => other,
    })?;
    Ok(if force_with_lease {
        "安全强推完成".into()
    } else {
        "推送完成".into()
    })
}

/// 推到指定远程（不建立上游）：把当前分支显式推到某个 remote 的同名分支，
/// 用于「一个仓库挂多个远程（gitee + github）」的场景。带 refspec 避免歧义。
#[cfg(test)]
pub fn push_to(repo: &GitRepo, remote: &str, branch: &str) -> GitResult<String> {
    push_to_opts(repo, remote, branch, false)
}

pub fn push_to_opts(
    repo: &GitRepo,
    remote: &str,
    branch: &str,
    force_with_lease: bool,
) -> GitResult<String> {
    let remote = remote.trim();
    let branch = branch.trim();
    if remote.is_empty() || branch.is_empty() {
        return Err(GitError::CommandFailed("远程或分支名为空".into()));
    }
    let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let mut args = vec!["push", "--quiet"];
    if force_with_lease {
        args.push("--force-with-lease");
    }
    args.push(remote);
    args.push(&refspec);
    repo.run(&args).map_err(|e| match e {
        GitError::CommandFailed(stderr) => map_push_err(stderr),
        other => other,
    })?;
    Ok(if force_with_lease {
        format!("已安全强推 {branch} 到 {remote}/{branch}")
    } else {
        format!("已推送 {branch} 到 {remote}/{branch}")
    })
}

/// 推到所有远程：逐个推送当前分支，收集成功与失败远程后一并回报
/// （部分失败仍视为整体成功，让 UI 能提示「哪几个没推上」）。
pub fn push_all_remotes(repo: &GitRepo, branch: &str) -> GitResult<String> {
    let branch = branch.trim();
    if branch.is_empty() {
        return Err(GitError::CommandFailed("分支名为空".into()));
    }
    let remotes = list_remotes(repo)?;
    if remotes.is_empty() {
        return Err(GitError::CommandFailed(
            "仓库没有配置远程，请先在终端 git remote add".into(),
        ));
    }
    let mut pushed = Vec::new();
    let mut failed = Vec::new();
    for remote in remotes {
        match push_to_opts(repo, &remote, branch, false) {
            Ok(_) => pushed.push(remote),
            Err(GitError::CommandFailed(msg)) => failed.push((remote, msg)),
            Err(e) => return Err(e),
        }
    }
    if pushed.is_empty() {
        let detail = failed
            .iter()
            .map(|(r, m)| format!("{r}：{m}"))
            .collect::<Vec<_>>()
            .join("；");
        return Err(GitError::CommandFailed(format!(
            "全部远程推送失败：{detail}"
        )));
    }
    let mut msg = format!("已推送到 {}", pushed.join("、"));
    if !failed.is_empty() {
        msg.push_str(&format!(
            "；未推送 {}",
            failed
                .iter()
                .map(|(r, _)| r.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    Ok(msg)
}

/// 删除远程分支：显式带 `refs/heads/` 前缀，避免与同名标签歧义。
/// 先 `ls-remote` 确认分支存在 —— 本地路径远程上删除不存在的 ref 时
/// receive-pack 只给 warning 且退出码为 0，必须自己兜住「分支不存在」。
/// 真正的删除失败（无权限等）走与 push 相同的结构化映射。
pub fn delete_remote_branch(repo: &GitRepo, remote: &str, branch: &str) -> GitResult<String> {
    let remote = remote.trim();
    let branch = branch.trim();
    if remote.is_empty() || branch.is_empty() {
        return Err(GitError::CommandFailed("远程或分支名为空".into()));
    }
    let refname = format!("refs/heads/{branch}");
    let advertised = repo.run(&["ls-remote", "--heads", remote, &refname])?;
    if advertised.trim().is_empty() {
        return Err(GitError::CommandFailed(format!(
            "远程分支不存在：{remote}/{branch}"
        )));
    }
    repo.run(&["push", "--quiet", remote, "--delete", &refname])
        .map_err(|e| match e {
            GitError::CommandFailed(stderr) => map_push_err(stderr),
            other => other,
        })?;
    Ok(format!("已删除 {remote}/{branch}"))
}

/// 本地分支还没有上游时：让用户选远程，一次性建立关联并推送（push -u）。
pub fn push_upstream(repo: &GitRepo, remote: &str, branch: &str) -> GitResult<String> {
    let remote = remote.trim();
    let branch = branch.trim();
    if remote.is_empty() || branch.is_empty() {
        return Err(GitError::CommandFailed("远程或分支名为空".into()));
    }
    repo.run(&["push", "--quiet", "-u", remote, branch])
        .map_err(|e| match e {
            GitError::CommandFailed(stderr) => map_push_err(stderr),
            other => other,
        })?;
    Ok(format!("已推送 {branch} 并关联 {remote}/{branch}"))
}

/// git remote 列表，供 push -u 的远程选择框。
pub fn list_remotes(repo: &GitRepo) -> GitResult<Vec<String>> {
    let out = repo.run(&["remote"])?;
    Ok(out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect())
}

/// 读取某个远程的 fetch URL（`git remote get-url`），供「复制 Git 地址」。
/// 复制的是 **git 实际使用的地址**：`url.<base>.insteadOf` 已由 git 展开，
/// 因此可能不等于 `.git/config` 里的字面量。一个远程配了多个 URL 时只取第一个。
pub fn remote_url(repo: &GitRepo, remote: &str) -> GitResult<String> {
    let remote = remote.trim();
    if remote.is_empty() {
        return Err(GitError::CommandFailed("远程名为空".into()));
    }
    // `--` 防止远程名被当成选项
    let out = repo
        .run(&["remote", "get-url", "--", remote])
        .map_err(|e| match e {
            GitError::CommandFailed(stderr) if stderr.to_lowercase().contains("no such remote") => {
                GitError::CommandFailed(format!("远程 {remote} 不存在"))
            }
            other => other,
        })?;
    let url = out.trim();
    if url.is_empty() {
        return Err(GitError::CommandFailed(format!("远程 {remote} 没有配置地址")));
    }
    Ok(url.to_string())
}

/// 添加远程仓库（`git remote add -- <name> <url>`）。
pub fn add_remote(repo: &GitRepo, name: &str, url: &str) -> GitResult<()> {
    let name = name.trim();
    let url = url.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    if url.is_empty() || url.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程地址".into()));
    }
    repo.run(&["remote", "add", name, url])?;
    Ok(())
}

/// 修改远程仓库 URL（`git remote set-url <name> <url>`）。
pub fn set_remote_url(repo: &GitRepo, name: &str, url: &str) -> GitResult<()> {
    let name = name.trim();
    let url = url.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    if url.is_empty() || url.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程地址".into()));
    }
    repo.run(&["remote", "set-url", name, url])?;
    Ok(())
}

/// 重命名远程仓库（`git remote rename <old> <new>`）。
pub fn rename_remote(repo: &GitRepo, old_name: &str, new_name: &str) -> GitResult<()> {
    let old_name = old_name.trim();
    let new_name = new_name.trim();
    if old_name.is_empty() || old_name.starts_with('-') || new_name.is_empty() || new_name.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    repo.run(&["remote", "rename", old_name, new_name])?;
    Ok(())
}

/// 删除远程仓库（`git remote remove <name>`）。
pub fn remove_remote(repo: &GitRepo, name: &str) -> GitResult<()> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(GitError::CommandFailed("非法远程名".into()));
    }
    repo.run(&["remote", "remove", name])?;
    Ok(())
}

// ── 废弃分支清理（Branch Pruner） ───────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct BranchPruneCandidate {
    pub name: String,
    /// "gone"（远程上游已删除）| "merged"（已合入基准分支）| "both"（两者皆满足）
    pub reason: String,
    pub upstream: Option<String>,
    pub last_commit_id: String,
    pub last_commit_subject: String,
    pub last_author: String,
    pub last_time: i64,
    /// 未合入基准分支（删除需强制 -D）
    pub unmerged: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BranchPruneList {
    pub base_ref: String,
    pub candidates: Vec<BranchPruneCandidate>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchDeleteFailure {
    pub name: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchDeleteBranchesResult {
    pub deleted: Vec<String>,
    pub failed: Vec<BatchDeleteFailure>,
}

/// 扫描可清理的本地分支：
/// 1) 远程上游已消失（`upstream:track` 含 `gone`）；
/// 2) 已合入当前分支（分离 HEAD 时以 HEAD 为基准）。
/// 自动排除当前分支以及任何正被 linked worktree 检出的分支。
pub fn list_prune_candidates(repo: &GitRepo) -> GitResult<BranchPruneList> {
    let base_ref = repo
        .run(&["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "HEAD".to_string());

    // 收集所有已被任意工作树（主工作树或 linked worktree）检出的分支，避免误删
    let checked_out: std::collections::HashSet<String> = list_worktrees(repo)
        .unwrap_or_default()
        .into_iter()
        .filter(|w| w.prunable.is_none())
        .filter_map(|w| w.branch)
        .collect();

    // 使用 plumbing 命令收集已合入 base_ref 的本地分支集合（不受用户 branch 配置影响）
    let merged_out = repo
        .run(&[
            "for-each-ref",
            &format!("--merged={base_ref}"),
            "--format=%(refname:short)",
            "refs/heads",
        ])
        .unwrap_or_default();
    let merged_set: std::collections::HashSet<String> = merged_out
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    // 注意：git for-each-ref 的十六进制转义是 %1f（不同于 git log 的 %x1f）
    let fmt = "%(refname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(objectname:short)%1f%(committerdate:unix)%1f%(authorname)%1f%(subject)%1f%(HEAD)";
    let out = repo.run(&["for-each-ref", &format!("--format={fmt}"), "refs/heads"])?;

    let mut candidates = Vec::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split('\x1f').collect();
        if cols.len() < 8 {
            continue;
        }
        let name = cols[0].trim();
        let upstream = cols[1].trim();
        let track = cols[2].trim();
        let short_id = cols[3].trim();
        let time = cols[4].trim().parse::<i64>().unwrap_or(0);
        let author = cols[5].trim();
        let subject = cols[6].trim();
        let is_head = cols[7].trim() == "*";

        if name.is_empty() || is_head || name == base_ref || checked_out.contains(name) {
            continue;
        }
        let is_gone = track.contains("gone");
        let is_merged = merged_set.contains(name);
        if !is_gone && !is_merged {
            continue;
        }
        let reason = match (is_gone, is_merged) {
            (true, true) => "both",
            (true, false) => "gone",
            (false, true) => "merged",
            _ => continue,
        };
        candidates.push(BranchPruneCandidate {
            name: name.to_string(),
            reason: reason.to_string(),
            upstream: if upstream.is_empty() {
                None
            } else {
                Some(upstream.to_string())
            },
            last_commit_id: short_id.to_string(),
            last_commit_subject: subject.to_string(),
            last_author: author.to_string(),
            last_time: time,
            unmerged: !is_merged,
        });
    }

    // 优先展示远程已删除（both / gone），组内按最后提交时间从旧到新排列
    candidates.sort_by(|a, b| {
        let rank = |r: &str| match r {
            "both" => 0,
            "gone" => 1,
            _ => 2,
        };
        rank(&a.reason)
            .cmp(&rank(&b.reason))
            .then_with(|| a.last_time.cmp(&b.last_time))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(BranchPruneList {
        base_ref,
        candidates,
    })
}

/// 批量删除本地分支：逐个执行，单条失败不中断其余条目，汇总成功与失败明细。
pub fn delete_branches(
    repo: &GitRepo,
    names: &[String],
    force: bool,
) -> GitResult<BatchDeleteBranchesResult> {
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for raw in names {
        let name = raw.trim();
        if name.is_empty() || name.starts_with('-') {
            failed.push(BatchDeleteFailure {
                name: raw.clone(),
                message: "非法分支名".into(),
            });
            continue;
        }
        let flag = if force { "-D" } else { "-d" };
        match repo.run(&["branch", flag, name]) {
            Ok(_) => deleted.push(name.to_string()),
            Err(e) => failed.push(BatchDeleteFailure {
                name: name.to_string(),
                message: e.to_string(),
            }),
        }
    }
    Ok(BatchDeleteBranchesResult { deleted, failed })
}

// ── 逐行追溯（git blame --porcelain） ───────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct BlameLine {
    pub line_no: usize,
    pub orig_line_no: usize,
    pub commit_id: String,
    pub short_id: String,
    pub author: String,
    pub author_mail: String,
    pub author_time: i64,
    pub summary: String,
    pub filename: String,
    pub previous_commit: Option<String>,
    pub previous_filename: Option<String>,
    pub uncommitted: bool,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileBlameResult {
    pub path: String,
    pub rev: Option<String>,
    pub lines: Vec<BlameLine>,
}

#[derive(Debug, Clone, Default)]
struct BlameCommitMeta {
    author: String,
    author_mail: String,
    author_time: i64,
    summary: String,
    filename: String,
    previous_commit: Option<String>,
    previous_filename: Option<String>,
}

fn parse_blame_porcelain(raw: &str, fallback_path: &str) -> Vec<BlameLine> {
    let mut meta_map: std::collections::HashMap<String, BlameCommitMeta> =
        std::collections::HashMap::new();
    let mut lines = Vec::new();
    let mut cur_hash = String::new();
    let mut cur_orig: usize = 0;
    let mut cur_final: usize = 0;

    for raw_line in raw.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(content) = line.strip_prefix('\t') {
            if cur_hash.is_empty() {
                continue;
            }
            let meta = meta_map.get(&cur_hash).cloned().unwrap_or_default();
            let uncommitted = cur_hash.bytes().all(|b| b == b'0');
            let short_id = if uncommitted {
                "未提交".to_string()
            } else {
                cur_hash.chars().take(7).collect()
            };
            lines.push(BlameLine {
                line_no: cur_final,
                orig_line_no: cur_orig,
                commit_id: cur_hash.clone(),
                short_id,
                author: meta.author,
                author_mail: meta.author_mail,
                author_time: meta.author_time,
                summary: meta.summary,
                filename: if meta.filename.is_empty() {
                    fallback_path.to_string()
                } else {
                    meta.filename
                },
                previous_commit: meta.previous_commit,
                previous_filename: meta.previous_filename,
                uncommitted,
                content: content.to_string(),
            });
            cur_hash.clear();
            continue;
        }

        if line.is_empty() {
            continue;
        }

        if cur_hash.is_empty() {
            // 块首行：<40-hex> <orig-line> <final-line> [<count>]
            let mut parts = line.split_whitespace();
            if let (Some(h), Some(orig), Some(fin)) = (parts.next(), parts.next(), parts.next()) {
                if h.len() >= 40 && h.chars().all(|c| c.is_ascii_hexdigit()) {
                    cur_hash = h.to_string();
                    cur_orig = orig.parse().unwrap_or(0);
                    cur_final = fin.parse().unwrap_or(0);
                    meta_map.entry(cur_hash.clone()).or_default();
                }
            }
            continue;
        }

        if let Some(meta) = meta_map.get_mut(&cur_hash) {
            if let Some(v) = line.strip_prefix("author ") {
                meta.author = v.to_string();
            } else if let Some(v) = line.strip_prefix("author-mail ") {
                meta.author_mail = v.trim_matches(|c| c == '<' || c == '>').to_string();
            } else if let Some(v) = line.strip_prefix("author-time ") {
                meta.author_time = v.trim().parse().unwrap_or(0);
            } else if let Some(v) = line.strip_prefix("summary ") {
                meta.summary = v.to_string();
            } else if let Some(v) = line.strip_prefix("filename ") {
                meta.filename = v.to_string();
            } else if let Some(v) = line.strip_prefix("previous ") {
                if let Some((ph, pf)) = v.split_once(' ') {
                    meta.previous_commit = Some(ph.trim().to_string());
                    meta.previous_filename = Some(pf.to_string());
                }
            }
        }
    }

    lines
}

/// 读取文件在指定修订（缺省为当前工作区/HEAD）下的逐行追溯信息（`git blame --porcelain`）。
pub fn get_file_blame(
    repo: &GitRepo,
    path: &str,
    rev: Option<&str>,
) -> GitResult<FileBlameResult> {
    let clean_path = path.trim().replace('\\', "/");
    if clean_path.is_empty()
        || clean_path.starts_with('/')
        || clean_path.split('/').any(|seg| seg == "..")
    {
        return Err(GitError::CommandFailed("非法文件路径".into()));
    }

    let rev_clean = rev.map(str::trim).filter(|r| !r.is_empty());
    if let Some(r) = rev_clean {
        if r.starts_with('-') || r.chars().any(char::is_whitespace) {
            return Err(GitError::CommandFailed("非法修订引用".into()));
        }
    }

    let mut args = vec!["blame", "--porcelain"];
    if let Some(r) = rev_clean {
        args.push(r);
    }
    args.push("--");
    args.push(&clean_path);

    let raw = repo.run(&args)?;
    let lines = parse_blame_porcelain(&raw, &clean_path);
    Ok(FileBlameResult {
        path: clean_path,
        rev: rev_clean.map(str::to_string),
        lines,
    })
}

// ── Submodule（子模块）管理 ──────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct SubmoduleEntry {
    pub path: String,
    pub abs_path: String,
    pub commit_id: String,
    pub short_id: String,
    pub describe: Option<String>,
    /// "clean" | "modified" | "uninitialized" | "conflict"
    pub status: String,
    pub url: Option<String>,
}

/// 列出仓库的子模块（无 `.gitmodules` 时直接返回空，避免无谓 spawn）。
pub fn list_submodules(repo: &GitRepo) -> GitResult<Vec<SubmoduleEntry>> {
    let gitmodules = repo.root.join(".gitmodules");
    if !gitmodules.is_file() {
        return Ok(Vec::new());
    }

    // 从 .gitmodules 解析 path -> url 映射
    let mut name_to_path: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    let mut name_to_url: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    if let Ok(cfg_out) = repo.run(&[
        "config",
        "--file",
        ".gitmodules",
        "--get-regexp",
        r"^submodule\..*\.(path|url)$",
    ]) {
        for line in cfg_out.lines() {
            if let Some((key, val)) = line.split_once(' ') {
                if let Some(rest) = key.strip_prefix("submodule.") {
                    if let Some(name) = rest.strip_suffix(".path") {
                        name_to_path.insert(name.to_string(), val.trim().replace('\\', "/"));
                    } else if let Some(name) = rest.strip_suffix(".url") {
                        name_to_url.insert(name.to_string(), val.trim().to_string());
                    }
                }
            }
        }
    }
    let mut path_to_url: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    for (name, path) in name_to_path {
        if let Some(url) = name_to_url.get(&name) {
            path_to_url.insert(path, url.clone());
        }
    }

    let raw = repo.run(&["submodule", "status", "--recursive"])?;
    let mut out = Vec::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.len() < 2 {
            continue;
        }
        let prefix = line.as_bytes()[0] as char;
        let status = match prefix {
            '-' => "uninitialized",
            '+' => "modified",
            'U' => "conflict",
            _ => "clean",
        };
        let rest = line[1..].trim_start();
        let Some((hash, after_hash)) = rest.split_once(' ') else {
            continue;
        };
        let after_hash = after_hash.trim();
        let (path_raw, describe) = if let Some(idx) = after_hash.rfind(" (") {
            if after_hash.ends_with(')') {
                let p = after_hash[..idx].trim();
                let d = after_hash[idx + 2..after_hash.len() - 1].trim();
                (p, if d.is_empty() { None } else { Some(d.to_string()) })
            } else {
                (after_hash, None)
            }
        } else {
            (after_hash, None)
        };
        let norm_path = path_raw.replace('\\', "/");
        if norm_path.is_empty() {
            continue;
        }
        let abs_path = repo
            .root
            .join(&norm_path)
            .to_string_lossy()
            .to_string();
        let short_id: String = hash.chars().take(7).collect();
        let url = path_to_url.get(&norm_path).cloned();
        out.push(SubmoduleEntry {
            path: norm_path,
            abs_path,
            commit_id: hash.to_string(),
            short_id,
            describe,
            status: status.to_string(),
            url,
        });
    }
    Ok(out)
}

/// 初始化并更新子模块（`git submodule update [--init] [--recursive] [-- <path>]`）。
pub fn submodule_update(
    repo: &GitRepo,
    path: Option<&str>,
    init: bool,
    recursive: bool,
) -> GitResult<String> {
    let mut args = vec!["submodule", "update"];
    if init {
        args.push("--init");
    }
    if recursive {
        args.push("--recursive");
    }
    let clean_path = path.map(|p| p.trim().replace('\\', "/"));
    if let Some(ref p) = clean_path {
        if !p.is_empty() {
            if p.starts_with('/') || p.starts_with('-') || p.split('/').any(|s| s == "..") {
                return Err(GitError::CommandFailed("非法子模块路径".into()));
            }
            args.push("--");
            args.push(p);
        }
    }
    repo.run(&args)?;
    Ok(match clean_path.as_deref().filter(|s| !s.is_empty()) {
        Some(p) => format!("已更新子模块 {p}"),
        None => "已更新全部子模块".into(),
    })
}

/// 同步子模块远程 URL（`git submodule sync --recursive [-- <path>]`）。
pub fn submodule_sync(repo: &GitRepo, path: Option<&str>) -> GitResult<String> {
    let mut args = vec!["submodule", "sync", "--recursive"];
    let clean_path = path.map(|p| p.trim().replace('\\', "/"));
    if let Some(ref p) = clean_path {
        if !p.is_empty() {
            if p.starts_with('/') || p.starts_with('-') || p.split('/').any(|s| s == "..") {
                return Err(GitError::CommandFailed("非法子模块路径".into()));
            }
            args.push("--");
            args.push(p);
        }
    }
    repo.run(&args)?;
    Ok("已同步子模块配置".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use tempfile::TempDir;

    /// 直接以原始 git 命令构造夹具（被测对象是封装层，夹具必须用"裸 git"搭）。
    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_AUTHOR_NAME", "Fumi Test")
            .env("GIT_AUTHOR_EMAIL", "test@fumigit.dev")
            .env("GIT_COMMITTER_NAME", "Fumi Test")
            .env("GIT_COMMITTER_EMAIL", "test@fumigit.dev")
            .output()
            .expect("git 命令执行失败");
        assert!(
            out.status.success(),
            "git {args:?} 失败: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// 归一化路径比较：规避 Windows CI 下 8.3 短路径（RUNNER~1）与 git 长路径（runneradmin）不一致；
    /// 对尚未落盘的目标路径（如 MERGE_HEAD），递归对其存在的祖先目录做 canonicalize。
    fn canon(p: impl AsRef<Path>) -> PathBuf {
        let path = p.as_ref();
        if let Ok(c) = fs::canonicalize(path) {
            return c;
        }
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
            return canon(parent).join(name);
        }
        path.to_path_buf()
    }

    fn repo() -> TempDir {
        let t = TempDir::new().unwrap();
        git(t.path(), &["init", "-q", "-b", "main"]);
        git(t.path(), &["config", "user.email", "test@fumigit.dev"]);
        git(t.path(), &["config", "user.name", "Fumi Test"]);
        git(t.path(), &["config", "commit.gpgsign", "false"]);
        git(t.path(), &["config", "core.autocrlf", "false"]);
        t
    }

    fn commit_file(dir: &Path, path: &str, content: &str, msg: &str) -> String {
        let p = dir.join(path);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(p, content).unwrap();
        git(dir, &["add", "--", path]);
        git(dir, &["commit", "-q", "-m", msg]);
        git(dir, &["rev-parse", "HEAD"]).trim().to_string()
    }

    // ── 打开仓库 ──

    #[test]
    fn open_rejects_non_repo_and_bare() {
        let t = TempDir::new().unwrap();
        assert!(matches!(
            GitRepo::open(t.path()),
            Err(GitError::NotARepo(_))
        ));
        let b = TempDir::new().unwrap();
        git(b.path(), &["init", "-q", "--bare"]);
        assert!(matches!(GitRepo::open(b.path()), Err(GitError::BareRepo(_))));
    }

    #[test]
    fn open_normalizes_to_root_and_reports_branch() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let sub = t.path().join("sub");
        fs::create_dir_all(&sub).unwrap();
        let r = GitRepo::open(&sub).unwrap();
        assert_eq!(canon(&r.root), canon(t.path()));
        let meta = repo_meta(&r);
        assert_eq!(meta.branch, "main");
        assert_eq!(meta.name, t.path().file_name().unwrap().to_string_lossy());
    }

    // ── 日志解析 ──

    #[test]
    fn log_linear_history_and_done_flag() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "first");
        commit_file(t.path(), "a.txt", "2", "second");
        commit_file(t.path(), "a.txt", "3", "third");
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 10).unwrap();
        assert_eq!(page.commits.len(), 3);
        assert!(page.done);
        assert_eq!(page.commits[0].subject, "third");
        assert_eq!(page.commits[2].subject, "first");
        assert!(page.commits[0].refs.contains(&"HEAD".to_string()));
        assert!(page.commits[0].refs.contains(&"main".to_string()));
    }

    #[test]
    fn log_pagination() {
        let t = repo();
        for i in 0..5 {
            commit_file(t.path(), "a.txt", &i.to_string(), &format!("c{i}"));
        }
        let r = GitRepo::open(t.path()).unwrap();
        let p1 = get_log(&r, 0, 2).unwrap();
        assert_eq!(p1.commits.len(), 2);
        assert!(!p1.done);
        assert_eq!(p1.commits[0].subject, "c4");
        let p3 = get_log(&r, 4, 2).unwrap();
        assert_eq!(p3.commits.len(), 1);
        assert!(p3.done);
        assert_eq!(p3.commits[0].subject, "c0");
    }

    #[test]
    fn log_merge_topology_children_before_parents() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        let f1 = commit_file(t.path(), "f.txt", "1", "feat 1");
        let f2 = commit_file(t.path(), "f.txt", "2", "feat 2");
        git(t.path(), &["checkout", "-q", "main"]);
        let m1 = commit_file(t.path(), "b.txt", "x", "main side");
        git(
            t.path(),
            &["merge", "-q", "--no-ff", "-m", "Merge feat", "feat"],
        );
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 20).unwrap();
        let ids: Vec<&str> = page.commits.iter().map(|c| c.id.as_str()).collect();
        let merge = page.commits.first().unwrap();
        assert_eq!(merge.subject, "Merge feat");
        assert_eq!(merge.parents.len(), 2);
        let idx = |h: &str| ids.iter().position(|i| i.starts_with(&h[..7])).unwrap();
        let (i_f1, i_f2, i_m1, i_merge) = (idx(&f1), idx(&f2), idx(&m1), 0);
        assert!(i_merge < i_m1);
        assert!(i_merge < i_f2);
        assert!(i_f2 < i_f1);
        assert!(merge.refs.contains(&"HEAD".to_string()));
        // feat 分支尖在 f2（feat 的最后一个提交）
        let feat_tip = page.commits.iter().find(|c| c.id == f2).unwrap();
        assert!(feat_tip.refs.contains(&"feat".to_string()));
    }

    #[test]
    fn log_merge_orders_by_date_without_lifting_branch() {
        let t = repo();
        commit_as(t.path(), "a.txt", "1", "base", "Alice", "a@x.dev", 5000);
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_as(t.path(), "f.txt", "1", "feat 1", "Alice", "a@x.dev", 4000);
        git(t.path(), &["checkout", "-q", "main"]);
        commit_as(t.path(), "m.txt", "1", "main 1", "Alice", "a@x.dev", 3000);
        commit_as(t.path(), "m.txt", "2", "main 2", "Alice", "a@x.dev", 2000);
        // 合并提交时间最新（1000s ago）：按 --date-order，老分支的 feat 1 不得被抬到 main 2 之前
        let merge_ts = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            - 1000)
            .to_string();
        let out = spawn_git_env(
            Some(t.path()),
            &["merge", "-q", "--no-ff", "-m", "Merge feat", "feat"],
            None,
            &[
                ("GIT_AUTHOR_DATE", &format!("{merge_ts} +0000")),
                ("GIT_COMMITTER_DATE", &format!("{merge_ts} +0000")),
            ],
        )
        .unwrap();
        assert!(out.success, "merge failed: {}", out.stderr);

        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 20).unwrap();
        let subjects: Vec<&str> = page.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(
            subjects,
            vec!["Merge feat", "main 2", "main 1", "feat 1", "base"]
        );
        // 严格按时间倒序
        for pair in page.commits.windows(2) {
            assert!(
                pair[0].time >= pair[1].time,
                "expected descending time: {} ({}) < {} ({})",
                pair[0].subject,
                pair[0].time,
                pair[1].subject,
                pair[1].time
            );
        }
    }

    #[test]
    fn log_detached_head() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "one");
        commit_file(t.path(), "a.txt", "2", "two");
        git(t.path(), &["checkout", "-q", "--detach", "HEAD~1"]);
        let r = GitRepo::open(t.path()).unwrap();
        assert!(r.current_branch().starts_with("(HEAD detached at"));
        let page = get_log(&r, 0, 5).unwrap();
        // main 仍指向 "two"；HEAD 装饰在 "one" 上
        let two = page.commits.iter().find(|c| c.subject == "two").unwrap();
        let one = page.commits.iter().find(|c| c.subject == "one").unwrap();
        assert!(two.refs.contains(&"main".to_string()));
        assert!(!two.refs.contains(&"HEAD".to_string()));
        assert!(one.refs.contains(&"HEAD".to_string()));
    }

    #[test]
    fn log_default_scope_ignores_tool_private_refs() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "first");
        commit_file(t.path(), "a.txt", "2", "second");
        // 工具私有命名空间里的孤立快照提交：AI 代理（Cindy / Codex）每轮对话往
        // refs/ 下塞的存档点，既不是分支也不是标签，与主线没有共同祖先。
        let snapshot = git(t.path(), &["commit-tree", "HEAD^{tree}", "-m", "快照"])
            .trim()
            .to_string();
        for name in ["refs/cindy/savepoints/s1", "refs/codex/turn-diffs/x", "refs/stash"] {
            git(t.path(), &["update-ref", name, &snapshot]);
        }
        // 前提：`--all` 确实会把这些 ref 画进来，否则本用例证明不了默认视角挡掉了它们
        assert!(git(t.path(), &["log", "--all", "--format=%s"]).contains("快照"));

        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 50).unwrap();
        let subjects: Vec<&str> = page.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, vec!["second", "first"]);
        assert!(page.done);
    }

    #[test]
    fn log_default_scope_keeps_commits_on_detached_head() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "one");
        commit_file(t.path(), "a.txt", "2", "two");
        // 分离 HEAD 上再提交：该提交不被任何分支引用，只能靠 HEAD 进入图谱
        git(t.path(), &["checkout", "-q", "--detach", "HEAD~1"]);
        commit_file(t.path(), "a.txt", "3", "detached");
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 10).unwrap();
        let subjects: Vec<&str> = page.commits.iter().map(|c| c.subject.as_str()).collect();
        assert!(subjects.contains(&"detached"), "{subjects:?}");
        assert_eq!(subjects.len(), 3, "{subjects:?}");
    }

    #[test]
    fn log_unicode_paths_and_messages() {
        let t = repo();
        commit_file(t.path(), "中文 目录/文件.txt", "内容", "feat: 中文提交信息");
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 5).unwrap();
        assert_eq!(page.commits[0].subject, "feat: 中文提交信息");
        let detail = get_commit_detail(&r, &page.commits[0].id).unwrap();
        assert_eq!(detail.files[0].path, "中文 目录/文件.txt");
    }

    // ── 引用列表 ──

    #[test]
    fn list_refs_covers_refs_outside_first_log_page() {
        let t = repo();
        let base = t.path();
        // 300 个提交的空提交链（fast-import 一次灌完）
        let mut s = String::from("reset refs/heads/main\n");
        for i in 1..=300 {
            s.push_str(&format!(
                "commit refs/heads/main\nmark :{i}\ncommitter t <t@t.dev> {} +0000\ndata c{i}\n",
                1_700_000_000 + i as u64
            ));
        }
        // 老分支与老标签挂在第 1 个提交上 —— 落在首页 200 条之外
        s.push_str("reset refs/heads/stale\nfrom :1\n");
        s.push_str("reset refs/tags/old-tag\nfrom :1\n");
        s.push_str("reset refs/heads/fresh\nfrom :300\n");
        s.push_str("reset refs/remotes/origin/main\nfrom :300\n");
        let stream = TempDir::new().unwrap();
        let script = stream.path().join("fast.txt");
        fs::write(&script, &s).unwrap();
        let out = Command::new("git")
            .current_dir(base)
            .args(["fast-import", "--quiet"])
            .stdin(std::process::Stdio::from(fs::File::open(&script).unwrap()))
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        // 真实的 origin/HEAD 是符号 ref（fetch 之后才有），不是分支
        git(
            base,
            &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
        );

        let r = GitRepo::open(base).unwrap();
        let page = get_log(&r, 0, 200).unwrap();
        assert_eq!(page.commits.len(), 200);
        let oldest = git(base, &["rev-list", "--max-parents=0", "HEAD"]).trim().to_string();
        // 前提：老分支的 tip 确实不在首页里（否则本测试证明不了问题）
        assert!(!page.commits.iter().any(|c| c.id == oldest));

        let refs = list_refs(&r).unwrap();
        let tip_of = |name: &str| refs.iter().find(|e| e.name == name).map(|e| e.tip.clone());
        let kind_of =
            |name: &str| refs.iter().find(|e| e.name == name).map(|e| e.kind);

        // 老分支 / 老标签照样在列表里，且 tip 指向真实提交
        assert_eq!(kind_of("stale"), Some(RefKind::Branch));
        assert_eq!(kind_of("old-tag"), Some(RefKind::Tag));
        assert_eq!(tip_of("stale").as_deref(), Some(oldest.as_str()));
        assert_eq!(tip_of("old-tag").as_deref(), Some(oldest.as_str()));
        // 远程 ref 与本地分支同名也不串味
        assert_eq!(kind_of("main"), Some(RefKind::Branch));
        assert_eq!(kind_of("origin/main"), Some(RefKind::Remote));
        // 符号 ref refs/remotes/origin/HEAD 不算真实分支
        assert!(tip_of("origin/HEAD").is_none());
    }

    #[test]
    fn list_refs_peels_annotated_tag_to_commit() {
        let t = repo();
        let c1 = commit_file(t.path(), "a.txt", "1", "base");
        git(t.path(), &["tag", "-a", "-m", "release", "v1"]);
        git(t.path(), &["tag", "light"]);
        let r = GitRepo::open(t.path()).unwrap();
        let refs = list_refs(&r).unwrap();
        let tip = |n: &str| refs.iter().find(|e| e.name == n).unwrap().tip.clone();
        // 附注标签的 objectname 是 tag 对象，须剥离到所标注的提交
        assert_eq!(tip("v1"), c1);
        assert_eq!(tip("light"), c1);
    }

    // ── 详情与 diff ──

    #[test]
    fn detail_add_modify_delete_rename_binary() {
        let t = repo();
        commit_file(t.path(), "keep.txt", "v1", "init");
        commit_file(t.path(), "add.txt", "new", "add file");
        // 修改
        fs::write(t.path().join("keep.txt"), "v2").unwrap();
        git(t.path(), &["add", "."]);
        git(t.path(), &["commit", "-q", "-m", "modify keep"]);
        // 重命名
        git(t.path(), &["mv", "add.txt", "renamed.txt"]);
        git(t.path(), &["commit", "-q", "-m", "rename add"]);
        // 删除（真删除文件后 add -A 提交）
        fs::remove_file(t.path().join("keep.txt")).unwrap();
        git(t.path(), &["add", "-A"]);
        git(t.path(), &["commit", "-q", "-m", "del keep"]);
        // 二进制文件
        fs::write(t.path().join("bin.dat"), [0u8, 1, 2, 0, 255]).unwrap();
        git(t.path(), &["add", "."]);
        git(t.path(), &["commit", "-q", "-m", "add binary"]);

        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 10).unwrap();

        let by_subject = |s: &str| {
            page.commits
                .iter()
                .find(|c| c.subject == s)
                .map(|c| c.id.clone())
                .unwrap()
        };

        let d_add = get_commit_detail(&r, &by_subject("add file")).unwrap();
        assert_eq!(d_add.files.len(), 1);
        assert_eq!(d_add.files[0].status, 'A');
        assert!(d_add.patch.as_ref().unwrap().contains("+new"));

        let d_mod = get_commit_detail(&r, &by_subject("modify keep")).unwrap();
        assert_eq!(d_mod.files[0].status, 'M');

        let d_ren = get_commit_detail(&r, &by_subject("rename add")).unwrap();
        assert_eq!(d_ren.files[0].status, 'R');
        assert_eq!(d_ren.files[0].old_path.as_deref(), Some("add.txt"));

        let d_del = get_commit_detail(&r, &by_subject("del keep")).unwrap();
        assert_eq!(d_del.files[0].status, 'D');

        let d_bin = get_commit_detail(&r, &by_subject("add binary")).unwrap();
        assert!(d_bin.files[0].binary);
    }

    #[test]
    fn detail_merge_has_no_patch_but_parents() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "f.txt", "1", "feat work");
        git(t.path(), &["checkout", "-q", "main"]);
        git(t.path(), &["merge", "-q", "--no-ff", "-m", "Merge it", "feat"]);
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 5).unwrap();
        let d = get_commit_detail(&r, &page.commits[0].id).unwrap();
        assert_eq!(d.meta.parents.len(), 2);
        assert!(d.patch.is_none());
    }

    // ── 状态 / 暂存 / 提交 ──

    #[test]
    fn status_stage_commit_roundtrip() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "init");
        commit_file(t.path(), "b.txt", "1", "init b");
        // a 修改、b 删除、c 新增未跟踪
        fs::write(t.path().join("a.txt"), "2").unwrap();
        fs::remove_file(t.path().join("b.txt")).unwrap();
        fs::write(t.path().join("c.txt"), "new").unwrap();

        let r = GitRepo::open(t.path()).unwrap();
        let st = get_status(&r).unwrap();
        assert_eq!(st.staged.len(), 0);
        let unstaged: Vec<&FileEntry> = st.unstaged.iter().collect();
        assert_eq!(unstaged.len(), 3);
        let find = |p: &str| unstaged.iter().find(|f| f.path == p).unwrap();
        assert_eq!(find("a.txt").status, 'M');
        assert_eq!(find("b.txt").status, 'D');
        assert_eq!(find("c.txt").status, 'A');

        // 暂存 a 与 c
        stage(&r, &["a.txt".into(), "c.txt".into()]).unwrap();
        let st2 = get_status(&r).unwrap();
        assert_eq!(st2.staged.len(), 2);
        assert!(st2.staged.iter().any(|f| f.path == "a.txt" && f.status == 'M'));
        assert!(st2.staged.iter().any(|f| f.path == "c.txt" && f.status == 'A'));
        assert_eq!(st2.unstaged.len(), 1);

        // 取消暂存 c
        unstage(&r, &["c.txt".into()]).unwrap();
        let st3 = get_status(&r).unwrap();
        assert_eq!(st3.staged.len(), 1);

        // 提交：空信息 / 无暂存 被 阻止
        assert!(matches!(
            commit(&r, "  ", false),
            Err(GitError::NothingToCommit(_))
        ));
        let hash = commit(&r, "feat: 暂存 a 修改", false).unwrap();
        assert_eq!(hash.len(), 40);

        let st4 = get_status(&r).unwrap();
        assert_eq!(st4.staged.len(), 0);
        assert_eq!(st4.unstaged.len(), 2); // b 删除 + c 未跟踪
        let page = get_log(&r, 0, 3).unwrap();
        assert_eq!(page.commits[0].subject, "feat: 暂存 a 修改");
    }

    #[test]
    fn status_lists_untracked_files_inside_directories() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "init");
        // 未跟踪目录里放两个文件：默认 `--untracked-files=normal` 只会报 `? plans/`
        fs::create_dir_all(t.path().join("plans")).unwrap();
        fs::write(t.path().join("plans").join("p1.md"), "1\n").unwrap();
        fs::write(t.path().join("plans").join("p2.md"), "2\n").unwrap();

        let r = GitRepo::open(t.path()).unwrap();
        let st = get_status(&r).unwrap();
        let untracked: Vec<&str> = st
            .unstaged
            .iter()
            .filter(|f| f.status == 'A')
            .map(|f| f.path.as_str())
            .collect();
        assert!(untracked.contains(&"plans/p1.md"), "{untracked:?}");
        assert!(untracked.contains(&"plans/p2.md"), "{untracked:?}");
        assert!(
            !untracked.iter().any(|p| p.ends_with('/')),
            "未跟踪目录必须展开成文件，不能折叠成一条目录：{untracked:?}"
        );
    }

    #[test]
    fn worktree_diff_untracked_file_shows_new_file_patch() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "init");
        fs::create_dir_all(t.path().join("plans")).unwrap();
        fs::write(t.path().join("plans").join("p1.md"), "line1\nline2\n").unwrap();
        let r = GitRepo::open(t.path()).unwrap();

        let patch = worktree_diff(&r, false, "plans/p1.md").unwrap();
        assert!(patch.contains("new file mode"), "{patch}");
        assert!(patch.contains("--- /dev/null"), "{patch}");
        assert!(patch.contains("+line1") && patch.contains("+line2"), "{patch}");

        // 已跟踪文件的常规路径不受影响（走普通 `diff`，不出现 /dev/null）
        fs::write(t.path().join("a.txt"), "2\n").unwrap();
        let tracked = worktree_diff(&r, false, "a.txt").unwrap();
        assert!(!tracked.contains("/dev/null"), "{tracked}");
        assert!(tracked.contains("+2"), "{tracked}");
    }

    #[test]
    fn worktree_diff_staged_vs_unstaged() {
        let t = repo();
        commit_file(t.path(), "a.txt", "line1\n", "init");
        // 二次修改并暂存；再改出未暂存部分
        fs::write(t.path().join("a.txt"), "line1\nline2\n").unwrap();
        let r = GitRepo::open(t.path()).unwrap();
        stage(&r, &["a.txt".into()]).unwrap();
        fs::write(t.path().join("a.txt"), "line1\nline2\nline3\n").unwrap();

        // 未暂存 diff：含 line3，不含 line2
        let unstaged = worktree_diff(&r, false, "a.txt").unwrap();
        assert!(unstaged.contains("+line3"), "unstaged: {unstaged}");
        assert!(!unstaged.contains("+line2"));

        // 已暂存 diff：含 line2，不含 line3
        let staged = worktree_diff(&r, true, "a.txt").unwrap();
        assert!(staged.contains("+line2"), "staged: {staged}");
        assert!(!staged.contains("+line3"));

        // 空路径拒绝
        assert!(matches!(
            worktree_diff(&r, false, "  "),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn unstage_on_initial_commit_head_missing() {
        let t = repo();
        fs::write(t.path().join("a.txt"), "1").unwrap();
        git(t.path(), &["add", "."]);
        let r = GitRepo::open(t.path()).unwrap();
        let st = get_status(&r).unwrap();
        assert_eq!(st.staged.len(), 1);
        unstage(&r, &["a.txt".into()]).unwrap();
        let st2 = get_status(&r).unwrap();
        assert!(st2.staged.is_empty());
        assert_eq!(st2.unstaged.len(), 1);
    }

    #[test]
    fn commit_runs_hooks_and_surfaces_rejection() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "init");
        let hook = t.path().join(".git").join("hooks");
        fs::create_dir_all(&hook).unwrap();
        fs::write(
            hook.join("pre-commit"),
            "#!/bin/sh\necho hook-says-no >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(hook.join("pre-commit"), fs::Permissions::from_mode(0o755));
        }
        fs::write(t.path().join("a.txt"), "2").unwrap();
        git(t.path(), &["add", "."]);
        let r = GitRepo::open(t.path()).unwrap();
        let err = commit(&r, "should fail", false).unwrap_err();
        assert!(err.to_string().contains("hook-says-no"), "{err}");
    }

    #[test]
    fn commit_amend_folds_into_previous() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "init");
        // 有新暂存内容 + 换信息 → 合并进上一次提交（不新增提交）
        fs::write(t.path().join("b.txt"), "new").unwrap();
        git(t.path(), &["add", "."]);
        let r = GitRepo::open(t.path()).unwrap();
        assert_eq!(last_commit_message(&r).unwrap(), "init");
        commit(&r, "amended\n\nbody kept", true).unwrap();
        assert_eq!(git(t.path(), &["rev-list", "--count", "HEAD"]).trim(), "1");
        assert_eq!(git(t.path(), &["log", "-1", "--pretty=%s"]).trim(), "amended");
        assert_eq!(
            git(t.path(), &["log", "-1", "--pretty=%b"]).trim(),
            "body kept"
        );
        assert!(
            git(t.path(), &["show", "--name-only", "--pretty=format:"])
                .contains("b.txt")
        );
        // 零暂存的纯信息修正也允许；普通 commit 无暂存仍拒绝
        commit(&r, "msg only", true).unwrap();
        assert_eq!(git(t.path(), &["log", "-1", "--pretty=%s"]).trim(), "msg only");
        assert_eq!(git(t.path(), &["rev-list", "--count", "HEAD"]).trim(), "1");
        assert!(commit(&r, "x", false).is_err());
    }

    // ── 远程同步 ──

    /// 建 bare 远端并把工作仓推上去（夹具用裸 git，push -u 建立上游）。
    fn repo_with_origin() -> (TempDir, TempDir) {
        let origin = TempDir::new().unwrap();
        git(origin.path(), &["init", "-q", "--bare", "-b", "main"]);
        let work = repo();
        commit_file(work.path(), "a.txt", "1", "base");
        git(
            work.path(),
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );
        git(work.path(), &["push", "-q", "-u", "origin", "main"]);
        (origin, work)
    }

    #[test]
    fn branch_summary_sync_ahead_behind() {
        let (_origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        let s0 = get_branch_summary(&r).unwrap();
        assert_eq!(s0.upstream.as_deref(), Some("origin/main"));
        assert_eq!((s0.ahead, s0.behind), (0, 0));

        commit_file(work.path(), "a.txt", "2", "local only");
        let s1 = get_branch_summary(&r).unwrap();
        assert_eq!((s1.ahead, s1.behind), (1, 0));
    }

    #[test]
    fn fetch_pull_fast_forward_and_divergence() {
        // 克隆端产生远程提交 → 落后 → pull 快进
        let (origin, work) = repo_with_origin();
        let clone_dir = TempDir::new().unwrap();
        git(
            clone_dir.path(),
            &[
                "clone",
                "-q",
                origin.path().to_str().unwrap(),
                clone_dir.path().join("c2").to_str().unwrap(),
            ],
        );
        let c2 = clone_dir.path().join("c2");
        commit_file(&c2, "remote.txt", "r1", "remote commit");
        git(&c2, &["push", "-q", "origin", "main"]);

        let r = GitRepo::open(work.path()).unwrap();
        assert_eq!(get_branch_summary(&r).unwrap().behind, 0);
        fetch(&r, None).unwrap();
        let s = get_branch_summary(&r).unwrap();
        assert_eq!((s.ahead, s.behind), (0, 1));
        pull(&r).unwrap();
        assert_eq!(get_branch_summary(&r).unwrap().behind, 0);
        assert!(work.path().join("remote.txt").exists());

        // 分叉：本地 +1、远程 +1 → pull 必须失败且不改动仓库
        commit_file(work.path(), "local.txt", "l1", "local diverge");
        commit_file(&c2, "remote2.txt", "r2", "remote diverge");
        git(&c2, &["push", "-q", "origin", "main"]);
        fetch(&r, None).unwrap();
        let s2 = get_branch_summary(&r).unwrap();
        assert_eq!((s2.ahead, s2.behind), (1, 1));
        assert!(matches!(pull(&r), Err(GitError::NonFastForward(_))));
        assert!(!work.path().join("remote2.txt").exists());
    }

    #[test]
    fn push_no_upstream_is_structured_error() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let r = GitRepo::open(t.path()).unwrap();
        assert!(matches!(push(&r), Err(GitError::NoUpstream(_))));
    }

    #[test]
    fn push_ahead_succeeds() {
        let (origin, work) = repo_with_origin();
        commit_file(work.path(), "a.txt", "2", "ahead");
        let r = GitRepo::open(work.path()).unwrap();
        push(&r).unwrap();
        let log = git(origin.path(), &["log", "--oneline", "-1", "main"]);
        assert!(log.contains("ahead"));
    }

    #[test]
    fn log_tag_decoration_parsed() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        commit_file(t.path(), "a.txt", "2", "tagged");
        git(t.path(), &["tag", "v0.1.0"]);
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 5).unwrap();
        let tip = page.commits.iter().find(|c| c.subject == "tagged").unwrap();
        assert!(tip.refs.contains(&"tag:v0.1.0".to_string()));
        assert!(tip.refs.contains(&"main".to_string()));
    }

    #[test]
    fn log_empty_repo_returns_empty_done_page() {
        let t = repo();
        let r = GitRepo::open(t.path()).unwrap();
        let page = get_log(&r, 0, 200).unwrap();
        assert!(page.commits.is_empty());
        assert!(page.done);
        assert_eq!(r.current_branch(), "main");
    }

    #[test]
    fn push_rejected_non_fast_forward_is_structured() {
        let (origin, work) = repo_with_origin();
        // 远程被第三方推进
        let clone_dir = TempDir::new().unwrap();
        git(
            clone_dir.path(),
            &["clone", "-q", origin.path().to_str().unwrap(), "c2"],
        );
        let c2 = clone_dir.path().join("c2");
        commit_file(&c2, "other.txt", "x", "third party");
        git(&c2, &["push", "-q", "origin", "main"]);
        // 本地基于旧历史直接提交 → push 必须被拒
        commit_file(work.path(), "a.txt", "3", "local diverge");
        let head_before = git(work.path(), &["rev-parse", "HEAD"]);
        let r = GitRepo::open(work.path()).unwrap();
        assert!(matches!(push(&r), Err(GitError::NonFastForward(_))));
        // push 被拒不改动本地状态
        assert_eq!(git(work.path(), &["rev-parse", "HEAD"]).trim(), head_before.trim());
    }

    // ── 分支迁出 / stash ──

    #[test]
    fn switch_branch_moves_head() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        git(t.path(), &["branch", "feat"]);
        let r = GitRepo::open(t.path()).unwrap();
        assert_eq!(r.current_branch(), "main");
        switch_branch(&r, "feat").unwrap();
        assert_eq!(r.current_branch(), "feat");
        // 空名拒绝
        assert!(matches!(
            switch_branch(&r, "  "),
            Err(GitError::CommandFailed(_))
        ));
        // 不存在的分支由 git 报结构化错误
        assert!(matches!(
            switch_branch(&r, "no-such-branch"),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn switch_branch_dirty_conflict_is_structured_error() {
        let t = repo();
        commit_file(t.path(), "a.txt", "main\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "a.txt", "feat\n", "feat side");
        git(t.path(), &["checkout", "-q", "main"]);
        // main 侧把 a.txt 改出未提交内容 → 迁到 feat 必然冲突
        fs::write(t.path().join("a.txt"), "dirty\n").unwrap();
        let r = GitRepo::open(t.path()).unwrap();
        assert!(matches!(
            switch_branch(&r, "feat"),
            Err(GitError::CommandFailed(_))
        ));
        // 仓库仍在 main，未提交改动原样保留
        assert_eq!(r.current_branch(), "main");
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "dirty\n");
    }

    #[test]
    fn stash_push_cleans_worktree_and_keeps_untracked() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        fs::write(t.path().join("a.txt"), "2").unwrap();
        fs::write(t.path().join("new.txt"), "untracked").unwrap();
        let r = GitRepo::open(t.path()).unwrap();

        stash_push(&r, Some("半成品"), ).unwrap();
        let st = get_status(&r).unwrap();
        assert!(st.staged.is_empty() && st.unstaged.is_empty());
        assert!(!t.path().join("new.txt").exists());
        let list = git(t.path(), &["stash", "list", "--format=%gs"]);
        assert!(list.contains("半成品"), "stash list: {list}");

        // 干净工作树再 stash = 结构化报错
        assert!(matches!(
            stash_push(&r, None),
            Err(GitError::NothingToCommit(_))
        ));
    }

    #[test]
    fn branch_create_delete_rename_and_unmerged_count() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let r = GitRepo::open(t.path()).unwrap();

        // 新建：默认仅创建；checkout=true 则建完即迁出
        create_branch(&r, "feat", false, None).unwrap();
        assert_eq!(r.current_branch(), "main");
        create_branch(&r, "topic", true, None).unwrap();
        assert_eq!(r.current_branch(), "topic");

        // 重名 / 非法名被预检拦截
        assert!(matches!(
            create_branch(&r, "feat", false, None),
            Err(GitError::CommandFailed(m)) if m.contains("已存在")
        ));
        assert!(matches!(
            create_branch(&r, "bad name", false, None),
            Err(GitError::CommandFailed(m)) if m.contains("非法分支名")
        ));
        assert!(matches!(
            create_branch(&r, "", false, None),
            Err(GitError::CommandFailed(m)) if m.contains("不能为空")
        ));

        // 未合入计数：topic 上有独立提交 → 相对 main 为 2；main 相对自身为 0
        switch_branch(&r, "main").unwrap();
        commit_file(t.path(), "f1.txt", "1", "topic one");
        switch_branch(&r, "topic").unwrap();
        commit_file(t.path(), "f1.txt", "2", "topic one");
        commit_file(t.path(), "f2.txt", "1", "topic two");
        switch_branch(&r, "main").unwrap();
        assert_eq!(branch_unmerged_count(&r, "topic").unwrap(), 2);
        assert_eq!(branch_unmerged_count(&r, "main").unwrap(), 0);

        // 删除未合入：-d 拒绝、-D 强删
        assert!(matches!(
            delete_branch(&r, "topic", false),
            Err(GitError::CommandFailed(_))
        ));
        assert!(r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/topic"]));
        delete_branch(&r, "topic", true).unwrap();
        assert!(!r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/topic"]));

        // 已合入分支 -d 直接删除成功
        create_branch(&r, "temp", false, None).unwrap();
        delete_branch(&r, "temp", false).unwrap();
        assert!(!r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/temp"]));

        // 改名：成功 / 重名拦截
        create_branch(&r, "old-name", false, None).unwrap();
        rename_branch(&r, "old-name", "new-name").unwrap();
        assert!(r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/new-name"]));
        assert!(matches!(
            rename_branch(&r, "new-name", "main"),
            Err(GitError::CommandFailed(m)) if m.contains("已存在")
        ));

        // 删除当前分支由 git 拦截
        assert!(matches!(
            delete_branch(&r, "main", true),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn reset_branch_three_modes() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        commit_file(t.path(), "b.txt", "staged content", "second");
        fs::write(t.path().join("c.txt"), "untracked").unwrap();
        let r = GitRepo::open(t.path()).unwrap();
        let base = git(t.path(), &["rev-parse", "HEAD~1"]).trim().to_string();

        // 软重置：b 回到暂存区，工作区文件原样
        reset_branch(&r, &base, "soft").unwrap();
        let st = get_status(&r).unwrap();
        assert!(st.staged.iter().any(|f| f.path == "b.txt" && f.status == 'A'));
        assert_eq!(r.current_branch(), "main");

        // 非法哈希 / 非法模式被拦截
        assert!(matches!(
            reset_branch(&r, "zzzz", "soft"),
            Err(GitError::CommandFailed(m)) if m.contains("非法提交哈希")
        ));
        assert!(matches!(
            reset_branch(&r, &base, "bazooka"),
            Err(GitError::CommandFailed(m)) if m.contains("非法 reset 模式")
        ));

        // 混合重置：暂存区清空，改动退回工作区
        reset_branch(&r, &base, "mixed").unwrap();
        let st2 = get_status(&r).unwrap();
        assert!(st2.staged.is_empty());
        assert!(st2.unstaged.iter().any(|f| f.path == "b.txt"));

        // 硬重置：tracked 改动被丢弃，未跟踪文件保留（b.txt 重新暂存使其回到 index）
        stage(&r, &["b.txt".into()]).unwrap();
        reset_branch(&r, &base, "hard").unwrap();
        let st3 = get_status(&r).unwrap();
        assert!(st3.staged.is_empty() && st3.unstaged.iter().all(|f| f.path == "c.txt"));
        assert!(!t.path().join("b.txt").exists());
        assert!(t.path().join("c.txt").exists());
    }

    #[test]
    fn undo_commit_soft_resets_to_parent_and_keeps_staged() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let tip = commit_file(t.path(), "b.txt", "2", "second");
        let r = GitRepo::open(t.path()).unwrap();

        let msg = undo_commit(&r).unwrap();
        assert!(msg.contains(&tip[..7]), "结果文案带上被撤销的短号：{msg}");
        // 分支指针退回父提交，HEAD 换了人
        assert_eq!(
            git(t.path(), &["log", "-1", "--pretty=%s"]).trim(),
            "base"
        );
        assert_ne!(git(t.path(), &["rev-parse", "HEAD"]).trim(), tip);
        // 改动原样留在暂存区（soft 语义），文件没被动过
        let st = get_status(&r).unwrap();
        assert!(st.staged.iter().any(|f| f.path == "b.txt" && f.status == 'A'));
        assert!(st.unstaged.is_empty());
        assert_eq!(fs::read_to_string(t.path().join("b.txt")).unwrap(), "2");

        // 再撤一次撤的是根提交：分支引用被删掉，仓库回到「还没有提交」
        let root_msg = undo_commit(&r).unwrap();
        assert!(root_msg.contains("根提交"), "{root_msg}");
        assert!(!r.head_exists());
        assert_eq!(r.current_branch(), "main"); // 分支名仍在，只是没有提交
        assert!(get_status(&r).unwrap().staged.iter().any(|f| f.path == "a.txt"));
        assert!(matches!(
            undo_commit(&r),
            Err(GitError::CommandFailed(m)) if m.contains("还没有提交")
        ));
        // 无提交状态下重新提交仍可用（分支引用被删掉，不是仓库坏了）
        commit(&r, "重新开始", false).unwrap();
        assert_eq!(r.current_branch(), "main");
    }

    #[test]
    fn undo_commit_rejects_detached_head_and_mid_operation() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "a.txt", "feat\n", "feat side");
        git(t.path(), &["checkout", "-q", "main"]);
        commit_file(t.path(), "a.txt", "main\n", "main side");
        let r = GitRepo::open(t.path()).unwrap();

        // 分离 HEAD：没有分支可退，且绝不能去删 .git/HEAD
        git(t.path(), &["switch", "-q", "--detach", "HEAD"]);
        assert!(matches!(
            undo_commit(&r),
            Err(GitError::CommandFailed(m)) if m.contains("分离 HEAD")
        ));
        assert!(t.path().join(".git").join("HEAD").is_file());
        git(t.path(), &["switch", "-q", "main"]);

        // 拣选冲突中：HEAD 不是用户刚写的那次提交，拒绝
        let feat_tip = git(t.path(), &["rev-parse", "feat"]).trim().to_string();
        let out = Command::new("git")
            .current_dir(t.path())
            .args(["cherry-pick", &feat_tip])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        assert!(matches!(
            undo_commit(&r),
            Err(GitError::CommandFailed(m)) if m.contains("拣选进行中")
        ));
        abort_operation(&r, Operation::CherryPick).unwrap();
        undo_commit(&r).unwrap();
    }

    // ── git linked worktree（工作树）──

    /// 建一个带 linked worktree 的夹具：主仓在 t，工作树在 t 之外的独立目录。
    fn repo_with_worktree() -> (TempDir, TempDir) {
        let home = TempDir::new().unwrap();
        let wt = home.path().join("wt-feat");
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        git(
            t.path(),
            &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap()],
        );
        (t, home)
    }

    #[test]
    fn list_worktrees_parses_main_linked_detached_locked_prunable() {
        let (t, home) = repo_with_worktree();
        let r = GitRepo::open(t.path()).unwrap();
        let wt = home.path().join("wt-feat");

        let list = list_worktrees(&r).unwrap();
        assert_eq!(list.len(), 2, "主工作树 + 一个 linked：{list:?}");
        // 主工作树恒在首位，且标记为当前
        assert_eq!(canon(&list[0].path), canon(t.path()));
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert!(list[0].current);
        assert!(!list[0].detached);
        assert!(list[0].head.as_ref().is_some_and(|h| h.len() == 7));

        let feat = list.iter().find(|w| w.branch.as_deref() == Some("feat")).unwrap();
        assert!(feat.path.ends_with("wt-feat"));
        assert!(!feat.current, "linked worktree 不是当前工作树");

        // 分离 HEAD 的工作树
        let det = home.path().join("wt-detached");
        git(
            t.path(),
            &["worktree", "add", "-q", "--detach", det.to_str().unwrap()],
        );
        let list2 = list_worktrees(&r).unwrap();
        let d = list2.iter().find(|w| w.path.ends_with("wt-detached")).unwrap();
        assert!(d.detached);
        assert!(d.branch.is_none());

        // 锁定（带原因）
        worktree_lock(&r, wt.to_str().unwrap(), Some("测试锁定")).unwrap();
        let list3 = list_worktrees(&r).unwrap();
        let locked = list3.iter().find(|w| w.branch.as_deref() == Some("feat")).unwrap();
        assert_eq!(locked.locked.as_deref(), Some("测试锁定"));
        worktree_unlock(&r, wt.to_str().unwrap()).unwrap();
        let list4 = list_worktrees(&r).unwrap();
        assert!(list4.iter().all(|w| w.locked.is_none()));

        // 手工删掉目录 → prunable
        fs::remove_dir_all(&det).unwrap();
        let list5 = list_worktrees(&r).unwrap();
        let gone = list5.iter().find(|w| w.path.ends_with("wt-detached")).unwrap();
        assert!(gone.prunable.is_some(), "目录没了应标记失效：{gone:?}");
        worktree_prune(&r).unwrap();
        let list6 = list_worktrees(&r).unwrap();
        assert!(list6.iter().all(|w| !w.path.ends_with("wt-detached")));
        assert_eq!(list6.len(), 2);
    }

    #[test]
    fn list_worktrees_marks_current_inside_linked_worktree() {
        let (t, home) = repo_with_worktree();
        let _ = &t;
        let wt = home.path().join("wt-feat");
        // 从 linked worktree 里看：当前项应是它自己，不是主仓
        let rw = GitRepo::open(&wt).unwrap();
        assert!(wt.join(".git").is_file(), "夹具必须是 linked worktree（.git 为文件）");
        let list = list_worktrees(&rw).unwrap();
        let current: Vec<&str> = list.iter().filter(|w| w.current).map(|w| w.path.as_str()).collect();
        assert_eq!(current.len(), 1, "只能有一个当前工作树：{list:?}");
        assert!(current[0].ends_with("wt-feat"));
    }

    #[test]
    fn worktree_add_new_and_existing_branch() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        git(t.path(), &["branch", "existing"]);
        let r = GitRepo::open(t.path()).unwrap();
        let home = TempDir::new().unwrap();

        // 不存在的分支 → 从当前 HEAD 新建
        let p1 = home.path().join("wt-new");
        worktree_add(&r, p1.to_str().unwrap(), "brand-new").unwrap();
        assert!(p1.join("a.txt").is_file());
        assert!(r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/brand-new"]));
        assert_eq!(
            git(t.path(), &["rev-parse", "brand-new"]).trim(),
            git(t.path(), &["rev-parse", "HEAD"]).trim(),
            "新分支应从当前 HEAD 起"
        );

        // 已存在的分支 → 直接检出
        let p2 = home.path().join("wt-existing");
        worktree_add(&r, p2.to_str().unwrap(), "existing").unwrap();
        assert!(p2.join("a.txt").is_file());
        assert_eq!(git(p2.as_path(), &["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "existing");

        // 分支已被别处检出 → git 原文错误透传（Git 2.45+ 改为 "already used by worktree"）
        let p3 = home.path().join("wt-dup");
        let err = worktree_add(&r, p3.to_str().unwrap(), "existing").unwrap_err();
        let err_s = err.to_string();
        assert!(
            err_s.contains("already checked out") || err_s.contains("already used by worktree"),
            "{err_s}"
        );
        assert!(!p3.exists());

        // 非法分支名 / 空路径
        assert!(matches!(
            worktree_add(&r, p3.to_str().unwrap(), "bad..name"),
            Err(GitError::CommandFailed(m)) if m.contains("非法分支名")
        ));
        assert!(matches!(
            worktree_add(&r, "  ", "x"),
            Err(GitError::CommandFailed(m)) if m.contains("路径为空")
        ));
    }

    #[test]
    fn worktree_remove_rejects_dirty_and_current() {
        let (t, home) = repo_with_worktree();
        let r = GitRepo::open(t.path()).unwrap();
        let wt = home.path().join("wt-feat");
        let wt_s = wt.to_str().unwrap().to_string();

        // 干净工作树：直接移除
        worktree_remove(&r, &wt_s, false).unwrap();
        assert!(!wt.exists());
        assert_eq!(list_worktrees(&r).unwrap().len(), 1);
        // 移除后分支仍在（worktree remove 不删分支）
        assert!(r.run_ok(&["show-ref", "--verify", "--quiet", "refs/heads/feat"]));

        // 脏工作树：拒绝，--force 才成功
        let wt2 = home.path().join("wt-dirty");
        worktree_add(&r, wt2.to_str().unwrap(), "dirty-branch").unwrap();
        fs::write(wt2.join("untracked.txt"), "x").unwrap();
        let err = worktree_remove(&r, wt2.to_str().unwrap(), false).unwrap_err();
        assert!(err.to_string().contains("modified or untracked"), "{err}");
        assert!(wt2.exists());
        worktree_remove(&r, wt2.to_str().unwrap(), true).unwrap();
        assert!(!wt2.exists());

        // 当前工作树：git 拒绝
        assert!(worktree_remove(&r, t.path().to_str().unwrap(), true).is_err());
        assert!(t.path().join("a.txt").is_file());
    }

    #[test]
    fn worktree_dirty_files_queries_the_target_worktree() {
        let (t, home) = repo_with_worktree();
        let r = GitRepo::open(t.path()).unwrap();
        let wt = home.path().join("wt-feat");

        // 目标工作树干净
        assert!(worktree_dirty_files(&r, wt.to_str().unwrap()).unwrap().is_empty());

        // 只在**目标**工作树里造脏文件：当前仓库（主仓）仍是干净的
        fs::write(wt.join("a.txt"), "changed").unwrap();
        fs::write(wt.join("new.txt"), "untracked").unwrap();
        let files = worktree_dirty_files(&r, wt.to_str().unwrap()).unwrap();
        assert!(files.contains(&"a.txt".to_string()), "{files:?}");
        assert!(files.contains(&"new.txt".to_string()), "{files:?}");
        assert!(get_status(&r).unwrap().unstaged.is_empty(), "主仓不受影响");

        // 失效目录：返回空而不是报错（失效条目走 prune）
        fs::remove_dir_all(&wt).unwrap();
        assert!(worktree_dirty_files(&r, wt.to_str().unwrap()).unwrap().is_empty());
    }

    #[test]
    fn same_path_normalizes_separators_case_and_trailing_slash() {
        assert!(same_path("C:/repo/wt", "C:\\repo\\wt"));
        assert!(same_path("C:/repo/wt/", "C:/repo/wt"));
        if cfg!(windows) {
            assert!(same_path("C:/Repo/WT", "c:/repo/wt"));
        }
        assert!(!same_path("C:/repo/wt", "C:/repo/wt2"));
        assert!(!same_path("C:/repo/wt", "C:/repo"));
    }

    #[test]
    fn git_common_dir_resolves_for_main_and_linked() {
        let (t, home) = repo_with_worktree();
        let main = GitRepo::open(t.path()).unwrap();
        // 主仓：common_dir 就是 .git 本身（`--git-common-dir` 输出相对路径，需相对 root 解析）
        assert_eq!(canon(&main.common_dir), canon(t.path().join(".git")));
        assert_eq!(canon(&main.common_dir), canon(&main.gitdir));

        let wt = home.path().join("wt-feat");
        let linked = GitRepo::open(&wt).unwrap();
        assert_eq!(canon(&linked.common_dir), canon(t.path().join(".git")));
        assert_eq!(
            canon(&linked.gitdir),
            canon(t.path().join(".git").join("worktrees").join("wt-feat"))
        );
        assert_ne!(canon(&linked.gitdir), canon(&linked.common_dir));
    }

    #[test]
    fn push_upstream_and_remote_list() {
        let (origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        assert_eq!(list_remotes(&r).unwrap(), vec!["origin".to_string()]);

        // 新分支没有上游 → push 报 NoUpstream；push_upstream 建立关联并推送
        create_branch(&r, "feat", true, None).unwrap();
        commit_file(work.path(), "f.txt", "1", "feat work");
        assert!(matches!(push(&r), Err(GitError::NoUpstream(_))));
        let msg = push_upstream(&r, "origin", "feat").unwrap();
        assert!(msg.contains("origin/feat"), "{msg}");
        let up = git(work.path(), &["rev-parse", "--abbrev-ref", "@{u}"]);
        assert_eq!(up.trim(), "origin/feat");

        // 空参数拒绝
        assert!(matches!(
            push_upstream(&r, " ", "feat"),
            Err(GitError::CommandFailed(_))
        ));
        let _ = origin;
    }

    /// 两个 bare 远端（origin + gitee）+ 已推 origin/main 的工作仓。
    fn repo_with_two_remotes() -> (TempDir, TempDir, TempDir) {
        let gitee = TempDir::new().unwrap();
        git(gitee.path(), &["init", "-q", "--bare", "-b", "main"]);
        let (origin, work) = repo_with_origin();
        git(
            work.path(),
            &["remote", "add", "gitee", gitee.path().to_str().unwrap()],
        );
        (origin, gitee, work)
    }

    #[test]
    fn push_to_second_remote_keeps_upstream_intact() {
        let (_origin, gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        // git remote 按名称字母序输出
        assert_eq!(
            list_remotes(&r).unwrap(),
            vec!["gitee".to_string(), "origin".to_string()]
        );

        commit_file(work.path(), "b.txt", "1", "only on gitee");
        let msg = push_to(&r, "gitee", "main").unwrap();
        assert!(msg.contains("gitee/main"), "{msg}");

        // 上游仍指向 origin，gitee 上分支内容一致
        assert_eq!(
            get_branch_summary(&r).unwrap().upstream.as_deref(),
            Some("origin/main")
        );
        let head = r.run(&["rev-parse", "HEAD"]).unwrap();
        let remote_head = r
            .run(&[
                "ls-remote",
                gitee.path().to_str().unwrap(),
                "refs/heads/main",
            ])
            .unwrap();
        assert_eq!(remote_head.split_whitespace().next(), Some(head.trim()));

        // 上游未变 → 本地 ahead 计数仍按 origin 计（gitee 推送不改写它）
        assert_eq!(get_branch_summary(&r).unwrap().ahead, 1);
    }

    #[test]
    fn push_to_rejects_unknown_remote_and_empty_args() {
        let (_origin, _gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        assert!(matches!(
            push_to(&r, "github", "main"),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            push_to(&r, "gitee", " "),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn remote_url_returns_configured_url() {
        let (origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        assert_eq!(
            remote_url(&r, "origin").unwrap(),
            origin.path().to_str().unwrap()
        );
    }

    #[test]
    fn remote_url_handles_each_remote_in_multi_remote_repo() {
        let (origin, gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        let origin_url = remote_url(&r, "origin").unwrap();
        let gitee_url = remote_url(&r, "gitee").unwrap();
        assert_eq!(origin_url, origin.path().to_str().unwrap());
        assert_eq!(gitee_url, gitee.path().to_str().unwrap());
        assert_ne!(origin_url, gitee_url);
    }

    #[test]
    fn remote_url_rejects_unknown_remote_and_empty_name() {
        let (_origin, _gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        match remote_url(&r, "github") {
            Err(GitError::CommandFailed(msg)) => assert!(msg.contains("不存在"), "{msg}"),
            other => panic!("未知远程应报错，实际：{other:?}"),
        }
        match remote_url(&r, "  ") {
            Err(GitError::CommandFailed(msg)) => assert!(msg.contains("为空"), "{msg}"),
            other => panic!("空远程名应报错，实际：{other:?}"),
        }
    }

    #[test]
    fn remote_url_expands_instead_of() {
        let (_origin, _gitee, work) = repo_with_two_remotes();
        git(work.path(), &["config", "url.https://example.com/.insteadOf", "gh:"]);
        git(work.path(), &["remote", "set-url", "origin", "gh:org/repo"]);
        let r = GitRepo::open(work.path()).unwrap();
        // get-url 展开 insteadOf：复制的是 git 实际使用的地址
        assert_eq!(
            remote_url(&r, "origin").unwrap(),
            "https://example.com/org/repo"
        );
    }

    #[test]
    fn push_all_remotes_hits_every_remote() {
        let (_origin, gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        commit_file(work.path(), "c.txt", "1", "fan out");
        let msg = push_all_remotes(&r, "main").unwrap();
        assert!(msg.contains("origin") && msg.contains("gitee"), "{msg}");

        let head = r.run(&["rev-parse", "HEAD"]).unwrap();
        for url in [
            _origin.path().to_str().unwrap(),
            gitee.path().to_str().unwrap(),
        ] {
            let out = r.run(&["ls-remote", url, "refs/heads/main"]).unwrap();
            assert_eq!(out.split_whitespace().next(), Some(head.trim()));
        }

        // 无远程仓库 → 结构化错误而不是静默成功
        let bare = repo();
        commit_file(bare.path(), "a.txt", "1", "init");
        assert!(matches!(
            push_all_remotes(&GitRepo::open(bare.path()).unwrap(), "main"),
            Err(GitError::CommandFailed(m)) if m.contains("没有配置远程")
        ));
    }

    #[test]
    fn fetch_all_pulls_every_remote() {
        let (_origin, gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();
        assert!(!r.run_ok(&["rev-parse", "--verify", "-q", "refs/remotes/gitee/main"]));

        // 另一个工作仓往 gitee 推 main：本地 fetch --all 后应出现 gitee/main
        let side = repo();
        git(
            side.path(),
            &["remote", "add", "gitee", gitee.path().to_str().unwrap()],
        );
        commit_file(side.path(), "g.txt", "1", "gitee side");
        git(
            side.path(),
            &["push", "-q", "gitee", "HEAD:refs/heads/main"],
        );

        fetch(&r, None).unwrap();
        assert!(r.run_ok(&["rev-parse", "--verify", "refs/remotes/gitee/main"]));
    }

    #[test]
    fn merge_upstream_clean_conflict_and_abort() {
        // 干净合并：两边改不同文件
        let (origin, work) = repo_with_origin();
        let clone_dir = TempDir::new().unwrap();
        git(
            clone_dir.path(),
            &[
                "clone",
                "-q",
                origin.path().to_str().unwrap(),
                clone_dir.path().join("c2").to_str().unwrap(),
            ],
        );
        let c2 = clone_dir.path().join("c2");
        git(&c2, &["config", "user.email", "test@fumigit.dev"]);
        git(&c2, &["config", "user.name", "Fumi Test"]);
        commit_file(&c2, "remote.txt", "r1", "remote side");
        git(&c2, &["push", "-q", "origin", "main"]);

        commit_file(work.path(), "local.txt", "l1", "local side");
        let r = GitRepo::open(work.path()).unwrap();
        assert!(matches!(pull(&r), Err(GitError::NonFastForward(_))));

        let msg = merge_ref(&r, "origin/main").unwrap();
        assert!(msg.contains("Merge") || msg.contains("merge"), "{msg}");
        assert!(work.path().join("remote.txt").exists());
        let st = get_status(&r).unwrap();
        assert!(st.operation.is_none());
        assert!(st.unmerged.is_empty());

        // 冲突合并：两边改同一文件
        commit_file(work.path(), "a.txt", "local edit", "local edits a");
        commit_file(&c2, "a.txt", "remote edit", "remote edits a");
        git(&c2, &["push", "-q", "origin", "main"]);
        fetch(&r, None).unwrap();
        assert!(matches!(pull(&r), Err(GitError::NonFastForward(_))));
        assert!(merge_ref(&r, "origin/main").is_err());

        // 合并中：状态带 merging + 冲突清单
        let st = get_status(&r).unwrap();
        assert_eq!(st.operation, Some(Operation::Merge));
        assert!(st.unmerged.iter().any(|f| f.path == "a.txt" && f.status == 'U'));
        assert!(!st.staged.iter().any(|f| f.path == "a.txt"));
        assert!(!st.unstaged.iter().any(|f| f.path == "a.txt"));

        // 中止合并：完整回到合并前
        abort_operation(&r, Operation::Merge).unwrap();
        let st2 = get_status(&r).unwrap();
        assert!(st2.operation.is_none());
        assert!(st2.unmerged.is_empty());
        assert!(st2.staged.is_empty() && st2.unstaged.is_empty());
        let head = git(work.path(), &["rev-parse", "HEAD"]);
        assert!(git(work.path(), &["log", "--oneline", "-1", "HEAD"]).contains("local edits a"));
        assert_eq!(
            git(work.path(), &["rev-parse", "refs/heads/main"]),
            head
        );

        // 非合并状态中止 → 结构化报错
        assert!(matches!(
            abort_operation(&r, Operation::Merge),
            Err(GitError::CommandFailed(m)) if m.contains("没有进行中的对应操作")
        ));
        let _ = origin;
    }

    #[test]
    fn stash_lifecycle_list_diff_apply_drop() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let r = GitRepo::open(t.path()).unwrap();

        // 两条 stash：最新在前
        fs::write(t.path().join("a.txt"), "wip1").unwrap();
        stash_push(&r, Some("第一条")).unwrap();
        fs::write(t.path().join("a.txt"), "wip2").unwrap();
        stash_push(&r, None).unwrap();

        let list = stash_list(&r).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].index, 0);
        assert_eq!(list[1].index, 1);
        assert!(list[1].message.contains("第一条"), "{}", list[1].message);
        assert!(list[0].time > 0);

        // 只读 diff：stash@{1} 是把 a.txt 改成 wip1 的改动
        let patch = stash_diff(&r, 1).unwrap();
        assert!(patch.contains("+wip1"), "{patch}");

        // apply 保留副本：工作区恢复且条目仍在
        stash_apply(&r, 1, false).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "wip1");
        assert_eq!(stash_list(&r).unwrap().len(), 2);

        // 冲突场景：先弄脏工作区再 pop 同一 stash → 报错且条目保留
        fs::write(t.path().join("a.txt"), "conflicting").unwrap();
        let before = stash_list(&r).unwrap().len();
        assert!(stash_apply(&r, 0, true).is_err());
        assert_eq!(stash_list(&r).unwrap().len(), before, "pop 冲突时条目必须保留");
        // 中止现场：还原工作区文件
        git(t.path(), &["checkout", "--", "a.txt"]);

        // pop 成功：条目移除
        stash_apply(&r, 1, true).unwrap();
        assert_eq!(stash_list(&r).unwrap().len(), before - 1);
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "wip1");

        // drop：确认后删除
        stash_drop(&r, 0).unwrap();
        assert_eq!(stash_list(&r).unwrap().len(), before - 2);
    }

    #[test]
    fn stash_diff_includes_untracked_files() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let r = GitRepo::open(t.path()).unwrap();

        fs::write(t.path().join("a.txt"), "2").unwrap();
        fs::write(t.path().join("new.txt"), "untracked body").unwrap();
        stash_push(&r, None).unwrap();

        let patch = stash_diff(&r, 0).unwrap();
        assert!(patch.contains("+2"), "tracked part: {patch}");
        assert!(patch.contains("untracked body"), "untracked part: {patch}");
    }

    #[test]
    fn discard_worktree_staged_untracked_and_all() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "init");
        commit_file(t.path(), "b.txt", "keep\n", "init b");
        let r = GitRepo::open(t.path()).unwrap();

        // 现场：a 未暂存修改 + b 暂存修改 + c 新暂存 + d 未跟踪
        fs::write(t.path().join("a.txt"), "dirty\n").unwrap();
        fs::write(t.path().join("b.txt"), "staged edit\n").unwrap();
        stage(&r, &["b.txt".into()]).unwrap();
        fs::write(t.path().join("c.txt"), "new file\n").unwrap();
        stage(&r, &["c.txt".into()]).unwrap();
        fs::write(t.path().join("d.txt"), "untracked\n").unwrap();

        // 未暂存丢弃：a 从 index 恢复
        discard_worktree(&r, &["a.txt".into()]).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "base\n");

        // 未跟踪删除
        delete_untracked(&r, &["d.txt".into()]).unwrap();
        assert!(!t.path().join("d.txt").exists());

        // 已暂存丢弃（M）：b 回到 HEAD
        discard_staged(&r, &["b.txt".into()]).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("b.txt")).unwrap(), "keep\n");

        // 已暂存新增丢弃：c 从 index 与磁盘同时消失
        discard_staged_new(&r, &["c.txt".into()]).unwrap();
        assert!(!t.path().join("c.txt").exists());
        let st = get_status(&r).unwrap();
        assert!(st.staged.is_empty() && st.unstaged.is_empty());

        // 全部丢弃：tracked + 未跟踪一起清场
        fs::write(t.path().join("a.txt"), "dirty again\n").unwrap();
        fs::write(t.path().join("e.txt"), "untracked\n").unwrap();
        fs::create_dir_all(t.path().join("sub")).unwrap();
        fs::write(t.path().join("sub").join("f.txt"), "u\n").unwrap();
        stage(&r, &["a.txt".into()]).unwrap();
        discard_all(&r).unwrap();
        let st2 = get_status(&r).unwrap();
        assert!(st2.staged.is_empty() && st2.unstaged.is_empty());
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "base\n");
        assert!(!t.path().join("e.txt").exists());
        assert!(!t.path().join("sub").exists());
    }

    #[test]
    fn resolve_take_continue_and_read_worktree_file() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "a.txt", "feat\n", "feat side");
        commit_file(t.path(), "f.txt", "feat work\n", "feat work");
        git(t.path(), &["checkout", "-q", "main"]);
        commit_file(t.path(), "a.txt", "main\n", "main side");
        let feat_tip = git(t.path(), &["rev-parse", "feat"]).trim().to_string();
        // 制造 merge 冲突（夹具命令允许失败）
        let out = Command::new("git")
            .current_dir(t.path())
            .args(["merge", "--no-ff", &feat_tip])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        let r = GitRepo::open(t.path()).unwrap();
        assert!(get_status(&r).unwrap().unmerged.iter().any(|f| f.path == "a.txt"));

        // 冲突未解决时 continue 被拒
        assert!(matches!(
            continue_operation(&r, Operation::Merge, None),
            Err(GitError::CommandFailed(m)) if m.contains("冲突文件未解决")
        ));

        // 选边（我方）：内容恢复为 main 侧并直接进入已暂存
        resolve_take(&r, "a.txt", true).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "main\n");
        let st = get_status(&r).unwrap();
        assert!(st.unmerged.is_empty()); // 我方版本与 HEAD 一致，无差异即无暂存条目
        // 继续合并 → 产生合并提交
        continue_operation(&r, Operation::Merge, None).unwrap();
        let page = get_log(&r, 0, 3).unwrap();
        assert_eq!(page.commits[0].parents.len(), 2);
        assert!(get_status(&r).unwrap().operation.is_none());

        // read_worktree_file：原文与穿越守卫
        assert_eq!(read_worktree_file(&r, "f.txt").unwrap(), "feat work\n");
        assert!(matches!(
            read_worktree_file(&r, "../escape"),
            Err(GitError::CommandFailed(m)) if m.contains("非法文件路径")
        ));
        assert!(matches!(
            read_worktree_file(&r, "no-such.txt"),
            Err(GitError::CommandFailed(m)) if m.contains("文件不存在")
        ));

        // worktree_path：仓库相对路径 → 工作区绝对路径（编辑器打开用），同样走穿越守卫
        assert_eq!(worktree_path(&r, "f.txt").unwrap(), r.root.join("f.txt"));
        assert!(matches!(worktree_path(&r, "../escape"), Err(GitError::CommandFailed(_))));
        assert!(matches!(worktree_path(&r, "/abs.txt"), Err(GitError::CommandFailed(_))));

        // 选边（对方）单文件场景
        let t2 = repo();
        commit_file(t2.path(), "a.txt", "base\n", "base");
        git(t2.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t2.path(), "a.txt", "feat\n", "feat side");
        git(t2.path(), &["checkout", "-q", "main"]);
        commit_file(t2.path(), "a.txt", "main\n", "main side");
        let feat_tip2 = git(t2.path(), &["rev-parse", "feat"]).trim().to_string();
        let out2 = Command::new("git")
            .current_dir(t2.path())
            .args(["merge", "--no-ff", &feat_tip2])
            .output()
            .unwrap();
        assert!(!out2.status.success(), "夹具必须真冲突");
        let r2 = GitRepo::open(t2.path()).unwrap();
        resolve_take(&r2, "a.txt", false).unwrap();
        assert_eq!(fs::read_to_string(t2.path().join("a.txt")).unwrap(), "feat\n");
    }

    #[test]
    fn revert_normal_merge_rejected_and_conflict() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "base");
        let second = commit_file(t.path(), "a.txt", "2\n", "second");
        let r = GitRepo::open(t.path()).unwrap();

        // 普通提交 revert：内容回退 + 自动提交
        revert_commit(&r, &second).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "1\n");
        let page = get_log(&r, 0, 2).unwrap();
        assert!(page.commits[0].subject.starts_with("Revert \"second\""));

        // 合并提交被拦截并解释
        commit_file(t.path(), "b.txt", "x", "for merge");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "f.txt", "1", "feat work");
        git(t.path(), &["checkout", "-q", "main"]);
        git(t.path(), &["merge", "-q", "--no-ff", "-m", "Merge feat", "feat"]);
        let merge_hash = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();
        assert!(matches!(
            revert_commit(&r, &merge_hash),
            Err(GitError::CommandFailed(m)) if m.contains("合并提交")
        ));

        // revert 冲突：对同一文件连续编辑后还原较早提交 → 反向补丁上下文对不上
        let x = commit_file(t.path(), "a.txt", "2\n", "edit x");
        commit_file(t.path(), "a.txt", "3\n", "edit y");
        assert!(revert_commit(&r, &x).is_err());
        assert_eq!(get_status(&r).unwrap().operation, Some(Operation::Revert));
        abort_operation(&r, Operation::Revert).unwrap();
    }

    #[test]
    fn cherry_pick_success_empty_and_conflict() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        let fix = commit_file(t.path(), "fix.txt", "fixed\n", "fix: something");
        git(t.path(), &["checkout", "-q", "main"]);
        let r = GitRepo::open(t.path()).unwrap();

        // 成功：fix.txt 落到 main，自动提交
        cherry_pick(&r, &fix).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("fix.txt")).unwrap(), "fixed\n");
        assert!(get_log(&r, 0, 1).unwrap().commits[0]
            .subject
            .contains("fix: something"));

        // 空提交：把同一提交再摘一次 → 失败但停在 cherry-pick 状态、无未合入文件
        //（语义分类在前端按状态判断，不匹配 stderr 文案）
        assert!(cherry_pick(&r, &fix).is_err());
        let st_empty = get_status(&r).unwrap();
        assert_eq!(st_empty.operation, Some(Operation::CherryPick));
        assert!(st_empty.unmerged.is_empty());
        cherry_pick_skip(&r).unwrap();
        assert!(get_status(&r).unwrap().operation.is_none());

        // 仍然提交（--allow-empty）路径
        assert!(cherry_pick(&r, &fix).is_err());
        cherry_pick_keep(&r).unwrap();
        assert!(get_status(&r).unwrap().operation.is_none());
        assert!(get_log(&r, 0, 1).unwrap().commits[0]
            .subject
            .contains("fix: something"));

        // 冲突：构造分叉后摘取对同一文件的改动
        git(t.path(), &["checkout", "-q", "feat"]);
        let clash = commit_file(t.path(), "a.txt", "feat side\n", "feat edits a");
        git(t.path(), &["checkout", "-q", "main"]);
        commit_file(t.path(), "a.txt", "main side\n", "main edits a");
        let out = Command::new("git")
            .current_dir(t.path())
            .args(["cherry-pick", &clash])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        assert_eq!(get_status(&r).unwrap().operation, Some(Operation::CherryPick));
        abort_operation(&r, Operation::CherryPick).unwrap();
    }

    /// 票 08 性能 smoke（默认忽略，显式运行：cargo test perf_100k -- --ignored）
    /// 用 fast-import 生成 10 万提交 + 分支合并夹具，测分页日志全量走完的耗时。
    #[test]
    #[ignore]
    fn perf_100k_log_smoke() {
        let t = TempDir::new().unwrap();
        let dir = t.path();
        let count = 100_000;
        git(dir, &["init", "-q", "-b", "main"]);
        let mut stream = String::with_capacity(count * 160);
        stream.push_str("reset refs/heads/main\n");
        for i in 1..=3 {
            stream.push_str(&format!("blob\nmark :{i}\ndata 16\ncontent v{i} pad\n\n"));
        }
        let mut ts: i64 = 1_600_000_000;
        let mut mark = 10usize;
        for i in 1..=count {
            ts += 60;
            let branch = if i % 97 == 0 { "refs/heads/side" } else { "refs/heads/main" };
            stream.push_str(&format!(
                "commit {branch}\nmark :{mark}\nauthor P <p@p> {ts} +0000\ncommitter P <p@p> {ts} +0000\ndata 11\nmsg {mark:07}\nM 100644 :{} a.txt\n\n",
                mark % 3 + 1
            ));
            mark += 1;
        }
        fs::write(dir.join("in.stream"), &stream).unwrap();
        let out = Command::new("git")
            .current_dir(dir)
            .args(["fast-import", "--quiet"])
            .stdin(fs::File::open(dir.join("in.stream")).unwrap())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "fast-import 失败: {}",
            String::from_utf8_lossy(&out.stderr)
        );

        let repo = GitRepo::open(dir).unwrap();
        let started = std::time::Instant::now();
        let first = get_log(&repo, 0, 200).unwrap();
        let first_elapsed = started.elapsed();
        assert_eq!(first.commits.len(), 200);
        assert!(!first.done);

        let mut total = 0usize;
        let mut skip = 0usize;
        let all = std::time::Instant::now();
        loop {
            let page = get_log(&repo, skip, 200).unwrap();
            total += page.commits.len();
            if page.done {
                break;
            }
            skip += 200;
            if skip > count + 1000 {
                panic!("分页未在合理范围内结束");
            }
        }
        let all_elapsed = all.elapsed();
        assert!(total >= count);
        println!("首 200 条: {first_elapsed:?}；全量 {total} 条（{} 页）: {all_elapsed:?}", skip / 200 + 1);
    }

    #[test]
    fn operation_detection_and_conflict_versions() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "a.txt", "feat\n", "feat side");
        git(t.path(), &["checkout", "-q", "main"]);
        commit_file(t.path(), "a.txt", "main\n", "main side");
        let r = GitRepo::open(t.path()).unwrap();
        assert!(get_status(&r).unwrap().operation.is_none());

        // cherry-pick 冲突 → CHERRY_PICK_HEAD → operation = cherry-pick
        let feat_tip = git(t.path(), &["rev-parse", "feat"]).trim().to_string();
        let out = Command::new("git")
            .current_dir(t.path())
            .args(["cherry-pick", &feat_tip])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        let st = get_status(&r).unwrap();
        assert_eq!(st.operation, Some(Operation::CherryPick));
        assert!(st.unmerged.iter().any(|f| f.path == "a.txt"));

        // stages 三方内容
        let v = conflict_versions(&r, "a.txt").unwrap();
        assert_eq!(v.base.as_deref(), Some("base\n"));
        assert_eq!(v.ours.as_deref(), Some("main\n"));
        assert_eq!(v.theirs.as_deref(), Some("feat\n"));
        // 非法路径拒绝
        assert!(matches!(
            conflict_versions(&r, "../escape"),
            Err(GitError::CommandFailed(m)) if m.contains("非法文件路径")
        ));

        abort_operation(&r, Operation::CherryPick).unwrap();
        assert!(get_status(&r).unwrap().operation.is_none());

        // revert 冲突 → REVERT_HEAD → operation = revert；abort 只认对应操作
        let out = Command::new("git")
            .current_dir(t.path())
            .args(["revert", "--no-edit", &feat_tip])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        let st2 = get_status(&r).unwrap();
        assert_eq!(st2.operation, Some(Operation::Revert));
        assert!(matches!(
            abort_operation(&r, Operation::CherryPick),
            Err(GitError::CommandFailed(_))
        ));
        abort_operation(&r, Operation::Revert).unwrap();
        assert!(get_status(&r).unwrap().operation.is_none());
    }
    // ── 远程同步（按远程抓取 / 删除远程分支 / 上游管理） ──

    #[test]
    fn fetch_single_remote_and_all_regression() {
        let (_origin, gitee, work) = repo_with_two_remotes();
        let r = GitRepo::open(work.path()).unwrap();

        // 另一个工作仓往 gitee 推 main：本地只有 gitee 远端能提供该分支
        let side = repo();
        git(
            side.path(),
            &["remote", "add", "gitee", gitee.path().to_str().unwrap()],
        );
        commit_file(side.path(), "g.txt", "1", "gitee side");
        git(side.path(), &["push", "-q", "gitee", "HEAD:refs/heads/main"]);

        // 指定远程：只抓该远程，不碰别的远程
        assert_eq!(fetch(&r, Some("origin")).unwrap(), "已抓取 origin");
        assert!(!r.run_ok(&["rev-parse", "--verify", "--quiet", "refs/remotes/gitee/main"]));
        assert!(r.run_ok(&["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]));

        // 无参 / 全空白：仍是 --all 行为（回归）
        assert_eq!(fetch(&r, None).unwrap(), "抓取完成");
        assert!(r.run_ok(&["rev-parse", "--verify", "--quiet", "refs/remotes/gitee/main"]));
        assert_eq!(fetch(&r, Some("  ")).unwrap(), "抓取完成");
    }

    #[test]
    fn delete_remote_branch_success_and_missing() {
        let (origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        // 先在远端造一个分支
        git(work.path(), &["push", "-q", "origin", "main:refs/heads/topic"]);
        let remote_ref = |name: &str| {
            git(
                origin.path(),
                &["for-each-ref", "--format=%(refname)", name],
            )
            .trim()
            .to_string()
        };
        assert_eq!(remote_ref("refs/heads/topic"), "refs/heads/topic");

        assert_eq!(
            delete_remote_branch(&r, "origin", "topic").unwrap(),
            "已删除 origin/topic"
        );
        assert!(remote_ref("refs/heads/topic").is_empty());

        // 分支不存在 / 空参 → 结构化错误
        assert!(matches!(
            delete_remote_branch(&r, "origin", "no-such"),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            delete_remote_branch(&r, "  ", "topic"),
            Err(GitError::CommandFailed(m)) if m.contains("远程或分支名为空")
        ));
        assert!(matches!(
            delete_remote_branch(&r, "origin", ""),
            Err(GitError::CommandFailed(m)) if m.contains("远程或分支名为空")
        ));
    }

    #[test]
    fn upstream_set_unset_and_list_refs_field() {
        let (_origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        git(work.path(), &["branch", "feature"]);
        git(work.path(), &["tag", "v1"]);

        let up_of = |name: &str| {
            r.run(&[
                "for-each-ref",
                "--format=%(upstream:short)",
                &format!("refs/heads/{name}"),
            ])
            .unwrap()
            .trim()
            .to_string()
        };
        assert_eq!(up_of("feature"), "");

        // 建立上游：for-each-ref 与 list_refs 的 upstream 字段一致
        set_upstream(&r, "feature", "origin/main").unwrap();
        assert_eq!(up_of("feature"), "origin/main");
        let refs = list_refs(&r).unwrap();
        let entry = |name: &str| refs.iter().find(|e| e.name == name).cloned().unwrap();
        assert_eq!(entry("main").kind, RefKind::Branch);
        assert_eq!(entry("main").upstream.as_deref(), Some("origin/main"));
        assert_eq!(entry("feature").upstream.as_deref(), Some("origin/main"));
        // 远程 ref 与标签天然没有上游
        assert_eq!(entry("origin/main").kind, RefKind::Remote);
        assert_eq!(entry("origin/main").upstream, None);
        assert_eq!(entry("v1").kind, RefKind::Tag);
        assert_eq!(entry("v1").upstream, None);

        // 解除上游（upstream 是快照字段，须重新读取引用列表）
        unset_upstream(&r, "feature").unwrap();
        assert_eq!(up_of("feature"), "");

        // 取消当前分支上游后，branch_summary 的 ahead/behind 必须归零（侧栏徽章依据）
        commit_file(work.path(), "ahead.txt", "x", "ahead");
        let s = get_branch_summary(&r).unwrap();
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!((s.ahead, s.behind), (1, 0));
        unset_upstream(&r, "main").unwrap();
        let s = get_branch_summary(&r).unwrap();
        assert_eq!(s.upstream, None);
        assert_eq!((s.ahead, s.behind), (0, 0));
        let refs2 = list_refs(&r).unwrap();
        assert_eq!(
            refs2.iter().find(|e| e.name == "feature").unwrap().upstream,
            None
        );

        // 空参
        assert!(matches!(
            set_upstream(&r, "", "origin/main"),
            Err(GitError::CommandFailed(m)) if m.contains("分支或上游为空")
        ));
        assert!(matches!(
            set_upstream(&r, "feature", "   "),
            Err(GitError::CommandFailed(m)) if m.contains("分支或上游为空")
        ));
        assert!(matches!(
            unset_upstream(&r, " "),
            Err(GitError::CommandFailed(m)) if m.contains("分支名为空")
        ));
    }

    // ── 标签 / 检出 / 修正提交信息 / 变基 / 与 HEAD 比较 ──

    #[test]
    fn create_tag_lightweight_and_annotated() {
        let t = repo();
        let c1 = commit_file(t.path(), "a.txt", "1", "base");
        let c2 = commit_file(t.path(), "a.txt", "2", "second");
        let r = GitRepo::open(t.path()).unwrap();
        let fields = |name: &str| -> Vec<String> {
            r.run(&[
                "for-each-ref",
                "--format=%(objecttype) %(objectname) %(*objectname)",
                &format!("refs/tags/{name}"),
            ])
            .unwrap()
            .split_whitespace()
            .map(str::to_string)
            .collect()
        };

        // 轻量标签：ref 直接指向 commit 对象（无剥离对象）
        create_tag(&r, "lw", &c1, None).unwrap();
        let lw = fields("lw");
        assert_eq!(lw.len(), 2);
        assert_eq!(lw[0], "commit");
        assert_eq!(lw[1], c1);

        // 附注标签：tag 对象剥离到目标提交；message 全空白视作轻量
        create_tag(&r, "ann", &c2, Some("发布说明")).unwrap();
        let ann = fields("ann");
        assert_eq!(ann[0], "tag");
        assert_eq!(ann[2], c2);
        create_tag(&r, "blank-msg", &c1, Some("   ")).unwrap();
        assert_eq!(fields("blank-msg")[0], "commit");

        // 重名 / 空名 / 非法目标 → Err
        assert!(matches!(
            create_tag(&r, "lw", &c2, None),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            create_tag(&r, "  ", &c1, None),
            Err(GitError::CommandFailed(m)) if m.contains("标签名不能为空")
        ));
        assert!(matches!(
            create_tag(&r, "bad", "not-a-hash", None),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn checkout_remote_branch_sets_upstream() {
        let (_origin, work) = repo_with_origin();
        let r = GitRepo::open(work.path()).unwrap();
        // 远端有 topic（本地还没有）：抓取后按远程分支检出（侧栏「远程分支 → 检出」的路径）
        git(work.path(), &["push", "-q", "origin", "main:refs/heads/topic"]);
        git(work.path(), &["fetch", "-q", "origin"]);
        create_branch(&r, "topic", true, Some("origin/topic")).unwrap();

        assert_eq!(r.current_branch(), "topic");
        let up = git(
            work.path(),
            &[
                "for-each-ref",
                "--format=%(upstream:short)",
                "refs/heads/topic",
            ],
        )
        .trim()
        .to_string();
        assert_eq!(up, "origin/topic");
        // list_refs 与 for-each-ref 一致：侧栏据此决定「设置上游 / 取消上游」的可用性
        let entry = list_refs(&r)
            .unwrap()
            .into_iter()
            .find(|e| e.name == "topic")
            .unwrap();
        assert_eq!(entry.upstream.as_deref(), Some("origin/topic"));
    }

    #[test]
    fn checkout_commit_detaches_head_without_upstream() {
        let t = repo();
        let c1 = commit_file(t.path(), "a.txt", "1", "base");
        commit_file(t.path(), "a.txt", "2", "second");
        let r = GitRepo::open(t.path()).unwrap();

        checkout_commit(&r, &c1).unwrap();
        assert!(!r.run_ok(&["symbolic-ref", "--short", "HEAD"]));
        assert_eq!(r.run(&["rev-parse", "HEAD"]).unwrap().trim(), c1);
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "1");
        assert_eq!(get_branch_summary(&r).unwrap().upstream, None);
        // 前端 menus.ts detachedHead() 按该字符串识别分离态：格式固定为 `(HEAD detached at <十六进制短号>)`
        let branch = get_branch_summary(&r).unwrap().branch;
        let short = branch
            .strip_prefix("(HEAD detached at ")
            .and_then(|s| s.strip_suffix(')'))
            .expect("分离态分支串格式变了：前端 detachedHead() 会失效");
        assert!(!short.is_empty() && short.chars().all(|c| c.is_ascii_hexdigit()));

        assert!(matches!(
            checkout_commit(&r, "zz"),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            checkout_commit(&r, "   "),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn amend_message_rewrites_head_and_folds_staged() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1", "base");
        let c2 = commit_file(t.path(), "a.txt", "2", "second");
        let r = GitRepo::open(t.path()).unwrap();

        // 空信息拒绝
        assert!(matches!(
            amend_message(&r, "   "),
            Err(GitError::CommandFailed(m)) if m.contains("提交信息不能为空")
        ));

        // 改写信息：哈希变化，提交数不变
        amend_message(&r, "改写后的信息").unwrap();
        let page = get_log(&r, 0, 2).unwrap();
        assert_eq!(page.commits[0].subject, "改写后的信息");
        assert_ne!(page.commits[0].id, c2);
        assert_eq!(git(t.path(), &["rev-list", "--count", "HEAD"]).trim(), "2");

        // 多行信息保留换行与缩进（-m 已给，不弹编辑器）
        amend_message(&r, "标题行\n\n- 要点一\n  缩进续行").unwrap();
        let body = r.run(&["show", "-s", "--format=%B", "HEAD"]).unwrap();
        assert!(body.contains("标题行"), "{body}");
        assert!(body.contains("- 要点一"), "{body}");
        assert!(body.contains("  缩进续行"), "{body}");

        // 暂存区非空：暂存改动会被并入修正提交（前端据此提示风险）
        fs::write(t.path().join("staged.txt"), "staged content\n").unwrap();
        git(t.path(), &["add", "--", "staged.txt"]);
        amend_message(&r, "并入暂存改动").unwrap();
        assert_eq!(git(t.path(), &["rev-list", "--count", "HEAD"]).trim(), "2");
        let stat = git(t.path(), &["show", "--stat", "--format=", "HEAD"]);
        assert!(stat.contains("staged.txt"), "{stat}");
        assert_eq!(git(t.path(), &["show", "HEAD:staged.txt"]), "staged content\n");
    }

    #[test]
    fn rebase_clean_replays_commits_onto_target() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_file(t.path(), "feat.txt", "f1\n", "feat 1");
        commit_file(t.path(), "feat2.txt", "f2\n", "feat 2");
        git(t.path(), &["checkout", "-q", "main"]);
        commit_file(t.path(), "main.txt", "m1\n", "main 1");
        let r = GitRepo::open(t.path()).unwrap();

        assert!(matches!(
            rebase(&r, "  "),
            Err(GitError::CommandFailed(m)) if m.contains("变基目标为空")
        ));

        git(t.path(), &["checkout", "-q", "feat"]);
        assert_eq!(rebase(&r, "main").unwrap(), "已变基");
        let page = get_log(&r, 0, 4).unwrap();
        let subjects: Vec<&str> = page.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(&subjects[..3], &["feat 2", "feat 1", "main 1"]);
        assert!(r.run_ok(&["merge-base", "--is-ancestor", "main", "feat"]));
        assert!(get_status(&r).unwrap().operation.is_none());
    }

    #[test]
    fn rebase_conflict_continue_abort_and_skip() {
        // 冲突夹具：base → feat 改 a.txt；main 也改 a.txt
        let setup = || {
            let t = repo();
            commit_file(t.path(), "a.txt", "base\n", "base");
            git(t.path(), &["checkout", "-q", "-b", "feat"]);
            commit_file(t.path(), "a.txt", "feat\n", "feat edit");
            git(t.path(), &["checkout", "-q", "main"]);
            commit_file(t.path(), "a.txt", "main\n", "main edit");
            t
        };

        // 1) 冲突停下：operation = rebase 且未合入清单非空
        let t = setup();
        let r = GitRepo::open(t.path()).unwrap();
        git(t.path(), &["checkout", "-q", "feat"]);
        assert!(matches!(rebase(&r, "main"), Err(GitError::CommandFailed(_))));
        let st = get_status(&r).unwrap();
        assert_eq!(st.operation, Some(Operation::Rebase));
        assert!(st.unmerged.iter().any(|f| f.path == "a.txt"));

        // 2) 冲突未清空时 continue 被拒
        assert!(matches!(
            continue_operation(&r, Operation::Rebase, None),
            Err(GitError::CommandFailed(m)) if m.contains("冲突文件未解决")
        ));

        // 3) 解决后 continue 完成，提交被重放到 main 之上
        fs::write(t.path().join("a.txt"), "resolved\n").unwrap();
        git(t.path(), &["add", "--", "a.txt"]);
        assert_eq!(
            continue_operation(&r, Operation::Rebase, None).unwrap(),
            "已完成"
        );
        assert!(get_status(&r).unwrap().operation.is_none());
        assert_eq!(
            git(t.path(), &["log", "--format=%s", "-1", "feat"]).trim(),
            "feat edit"
        );
        assert!(r.run_ok(&["merge-base", "--is-ancestor", "main", "feat"]));

        // 4) abort 完整回到变基前（提交与分支指针都不动）
        let t2 = setup();
        let r2 = GitRepo::open(t2.path()).unwrap();
        git(t2.path(), &["checkout", "-q", "feat"]);
        let feat_before = git(t2.path(), &["rev-parse", "feat"]).trim().to_string();
        let log_before = git(t2.path(), &["log", "--format=%s", "--all", "--topo-order"]);
        assert!(rebase(&r2, "main").is_err());
        assert_eq!(get_status(&r2).unwrap().operation, Some(Operation::Rebase));
        abort_operation(&r2, Operation::Rebase).unwrap();
        assert!(get_status(&r2).unwrap().operation.is_none());
        assert_eq!(git(t2.path(), &["rev-parse", "feat"]).trim(), feat_before);
        assert_eq!(git(t2.path(), &["rev-parse", "HEAD"]).trim(), feat_before);
        assert_eq!(
            git(t2.path(), &["log", "--format=%s", "--all", "--topo-order"]),
            log_before
        );

        // 5) skip 丢弃本次提交继续（feat 只有一个提交 → 直接落到 main）
        let t3 = setup();
        let r3 = GitRepo::open(t3.path()).unwrap();
        git(t3.path(), &["checkout", "-q", "feat"]);
        assert!(rebase(&r3, "main").is_err());
        assert_eq!(
            continue_operation(&r3, Operation::Rebase, Some("skip")).unwrap(),
            "已跳过本次提交"
        );
        assert!(get_status(&r3).unwrap().operation.is_none());
        assert_eq!(
            git(t3.path(), &["rev-parse", "feat"]).trim(),
            git(t3.path(), &["rev-parse", "main"]).trim()
        );
        assert_eq!(fs::read_to_string(t3.path().join("a.txt")).unwrap(), "main\n");

        // 6) 动作合法性：skip 只支持变基；未知动作非法；无进行中操作被拒
        let t4 = setup();
        commit_file(t4.path(), "a.txt", "merge-side\n", "merge side");
        let out = Command::new("git")
            .current_dir(t4.path())
            .args(["merge", "--no-ff", "feat"])
            .output()
            .unwrap();
        assert!(!out.status.success(), "夹具必须真冲突");
        let r4 = GitRepo::open(t4.path()).unwrap();
        assert_eq!(get_status(&r4).unwrap().operation, Some(Operation::Merge));
        assert!(matches!(
            continue_operation(&r4, Operation::Merge, Some("skip")),
            Err(GitError::CommandFailed(m)) if m.contains("该操作不支持跳过")
        ));
        assert!(matches!(
            continue_operation(&r4, Operation::Merge, Some("bogus")),
            Err(GitError::CommandFailed(m)) if m.contains("非法动作")
        ));
        assert!(matches!(
            continue_operation(&r3, Operation::Rebase, None),
            Err(GitError::CommandFailed(m)) if m.contains("没有进行中的对应操作")
        ));
    }

    #[test]
    fn get_compare_files_patch_and_edge_cases() {
        let t = repo();
        let c1 = commit_file(t.path(), "a.txt", "1\n", "base");
        let c2 = commit_file(t.path(), "a.txt", "2\n", "second");
        commit_file(t.path(), "b.txt", "new\n", "third");
        let c3 = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();
        let r = GitRepo::open(t.path()).unwrap();

        let cmp = get_compare(&r, &c1, &c3).unwrap();
        assert_eq!(cmp.base.id, c1);
        assert_eq!(cmp.head.id, c3);
        assert_eq!(cmp.base.subject, "base");
        assert_eq!(cmp.head.subject, "third");
        let a = cmp.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!((a.add, a.del), (1, 1));
        assert!(cmp.files.iter().any(|f| f.path == "b.txt"));
        let patch = cmp.patch.as_deref().unwrap();
        assert!(patch.contains("diff --git a/a.txt b/a.txt"), "{patch}");
        assert!(patch.contains("+2"), "{patch}");

        // 相同提交：无差异
        let same = get_compare(&r, &c1, &c1).unwrap();
        assert!(same.files.is_empty());
        assert!(same.patch.is_none());

        // 反向比较也合法（patch 为反向 diff）
        let rev = get_compare(&r, &c3, &c1).unwrap();
        assert!(rev.patch.as_deref().unwrap().contains("-2"));

        // 非法 / 不存在哈希
        assert!(matches!(
            get_compare(&r, "zz", &c2),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            get_compare(&r, &c1, "   "),
            Err(GitError::CommandFailed(_))
        ));
        assert!(matches!(
            get_compare(&r, &c1, "deadbeef"),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn get_compare_accepts_literal_head() {
        let t = repo();
        let c1 = commit_file(t.path(), "a.txt", "1\n", "base");
        commit_file(t.path(), "a.txt", "2\n", "second");
        let head_id = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();
        let r = GitRepo::open(t.path()).unwrap();

        // 右栏「与 HEAD 比较」传的就是字面量 HEAD：基准解析为调用瞬间的 HEAD
        let cmp = get_compare(&r, "HEAD", &c1).unwrap();
        assert_eq!(cmp.base.id, head_id);
        assert_eq!(cmp.head.id, c1);
        assert_eq!(cmp.base.subject, "second");
        // 大小写不敏感，且 git 的 @ 同义写法一并接受
        assert_eq!(get_compare(&r, "head", &c1).unwrap().base.id, head_id);
        assert_eq!(get_compare(&r, "@", &c1).unwrap().base.id, head_id);
        // HEAD 与自身比较：无差异
        let self_cmp = get_compare(&r, "HEAD", "HEAD").unwrap();
        assert!(self_cmp.files.is_empty());
        assert!(self_cmp.patch.is_none());
    }

    // ── 图谱筛选（分支 / 提交者 / 日期） ──

    /// 指定作者与提交时间造一个提交：筛选测试必须能控制「谁」和「什么时候」。
    fn commit_as(
        dir: &Path,
        path: &str,
        content: &str,
        msg: &str,
        name: &str,
        email: &str,
        secs_ago: u64,
    ) {
        fs::write(dir.join(path), content).unwrap();
        git(dir, &["add", "--", path]);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            - secs_ago;
        let when = format!("{ts} +0000");
        let out = Command::new("git")
            .current_dir(dir)
            .args(["commit", "-q", "-m", msg])
            .env("GIT_AUTHOR_NAME", name)
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_AUTHOR_DATE", &when)
            .env("GIT_COMMITTER_DATE", &when)
            .output()
            .expect("git commit 执行失败");
        assert!(
            out.status.success(),
            "git commit 失败: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// 夹具：main 两个提交（10 天前的 a.b、1 小时前的 axb），再分出 feat / other 各一个提交。
    fn filter_fixture() -> TempDir {
        let t = repo();
        commit_as(t.path(), "a.txt", "1\n", "old commit", "a.b", "ab@x.dev", 10 * 24 * 3600);
        commit_as(t.path(), "b.txt", "2\n", "recent axb", "axb", "axb@x.dev", 3600);
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        commit_as(t.path(), "c.txt", "3\n", "feat work", "Cara", "c@x.dev", 1800);
        git(t.path(), &["checkout", "-q", "main"]);
        git(t.path(), &["checkout", "-q", "-b", "other"]);
        commit_as(t.path(), "d.txt", "4\n", "other work", "Dan", "d@x.dev", 600);
        t
    }

    #[test]
    fn log_filter_branch_author_and_since() {
        let t = filter_fixture();
        let r = GitRepo::open(t.path()).unwrap();
        let subjects = |f: &LogFilter| {
            get_log_filtered(&r, 0, 50, f)
                .unwrap()
                .commits
                .iter()
                .map(|c| c.subject.clone())
                .collect::<Vec<_>>()
        };
        let only = |b: &str| LogFilter {
            branch: Some(b.to_string()),
            ..Default::default()
        };

        // 无筛选 = 侧栏可见的全部引用（4 个提交）
        assert_eq!(subjects(&LogFilter::default()).len(), 4);
        // 分支筛选：main 不含两个分叉分支上的提交
        let main = subjects(&only("main"));
        assert_eq!(main.len(), 2);
        assert!(!main.iter().any(|s| s == "feat work" || s == "other work"));
        assert_eq!(subjects(&only("feat")).len(), 3);
        assert_eq!(subjects(&only("other")).len(), 3);
        // 空白分支名视为未筛选（前端清筛选时可能传空串）
        assert_eq!(subjects(&only("   ")).len(), 4);

        // 提交者：固定串匹配——`a.b` 若按正则解释会连 `axb` 一起命中
        let author = |a: &str| LogFilter {
            author: Some(a.to_string()),
            ..Default::default()
        };
        assert_eq!(subjects(&author("a.b")), vec!["old commit"]);
        assert_eq!(subjects(&author("axb@x.dev")), vec!["recent axb"]);
        assert_eq!(subjects(&author("Cara")), vec!["feat work"]);

        // 时间：10 天前的提交落在 day / week 之外，落在 month 之内
        let since = |s: &str| LogFilter {
            since: Some(s.to_string()),
            ..Default::default()
        };
        assert_eq!(subjects(&since("day")).len(), 3);
        assert_eq!(subjects(&since("week")).len(), 3);
        assert_eq!(subjects(&since("month")).len(), 4);
        assert!(!subjects(&since("day")).iter().any(|s| s == "old commit"));

        // 组合：分支 + 提交者 + 时间同时生效
        let combo = LogFilter {
            branch: Some("feat".to_string()),
            author: Some("Cara".to_string()),
            since: Some("week".to_string()),
            ..Default::default()
        };
        assert_eq!(subjects(&combo), vec!["feat work"]);

        // 分页在过滤后的集合上算：main 只有 2 个提交
        let f = only("main");
        let first = get_log_filtered(&r, 0, 1, &f).unwrap();
        assert_eq!(first.commits.len(), 1);
        assert!(!first.done);
        let past_end = get_log_filtered(&r, 2, 1, &f).unwrap();
        assert!(past_end.commits.is_empty());
        assert!(past_end.done);
    }

    #[test]
    fn log_filter_rejects_bad_args() {
        let t = filter_fixture();
        let r = GitRepo::open(t.path()).unwrap();

        // 不存在的分支：给可读错误，而不是把 git 的 stderr 直接抛给用户
        let missing = LogFilter {
            branch: Some("nope".to_string()),
            ..Default::default()
        };
        match get_log_filtered(&r, 0, 10, &missing) {
            Err(GitError::CommandFailed(m)) => assert!(m.contains("分支不存在"), "{m}"),
            other => panic!("应拒绝不存在的分支，实际：{other:?}"),
        }
        // 以 `-` 开头：防把它当成 git 选项（参数注入）。文案要和「分支不存在」可区分，
        // 否则这条断言在删掉 starts_with('-') 检查后依然会通过（两条路径都会 rev-parse 失败）
        let injected = LogFilter {
            branch: Some("--all".to_string()),
            ..Default::default()
        };
        match get_log_filtered(&r, 0, 10, &injected) {
            Err(GitError::CommandFailed(m)) => assert!(m.contains("非法分支名"), "{m}"),
            other => panic!("应拒绝以 - 开头的分支名，实际：{other:?}"),
        }
        // 时间范围白名单之外的档位一律拒绝
        let bad_since = LogFilter {
            since: Some("year".to_string()),
            ..Default::default()
        };
        match get_log_filtered(&r, 0, 10, &bad_since) {
            Err(GitError::CommandFailed(m)) => assert!(m.contains("非法时间范围"), "{m}"),
            other => panic!("应拒绝非法时间范围，实际：{other:?}"),
        }
    }

    #[test]
    fn user_identity_from_config() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "init");
        let r = GitRepo::open(t.path()).unwrap();

        let id = get_user_identity(&r);
        assert_eq!(id.name.as_deref(), Some("Fumi Test"));
        assert_eq!(id.email.as_deref(), Some("test@fumigit.dev"));

        // 配置被清空（或只有空白）→ None，而不是回落到全局配置
        git(t.path(), &["config", "user.email", ""]);
        git(t.path(), &["config", "user.name", "   "]);
        let blank = get_user_identity(&r);
        assert_eq!(blank.email, None);
        assert_eq!(blank.name, None);
    }
    /// 无筛选日志（既有用例的默认视角）：等价 `get_log_filtered(.., &LogFilter::default())`。
    /// 生产路径只有带筛选的版本（commands.rs 传 `LogFilter`），这里留一个三参数别名，
    /// 免得二十来条既有断言被筛选参数淹掉。
    fn get_log(repo: &GitRepo, skip: usize, limit: usize) -> GitResult<LogPage> {
        get_log_filtered(repo, skip, limit, &LogFilter::default())
    }

    // ── 调用折叠：status v2 / show 输出合一（工单 02） ────────────────────────
    //
    // 改造前 v1 解析逻辑的两份副本（working tree status 与 name-status）都搬到这里：
    // 它们只是「新实现与旧实现逐位等价」的比对面，不属于生产路径。

    /// v1 冲突判定（改造前为模块级 `is_unmerged`，随 v1 解析一起退休）。
    fn is_unmerged(x: char, y: char) -> bool {
        // porcelain 冲突对：UU AA DD AU UA DU UD
        matches!((x, y), ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D'))
    }

    /// 改造前 `get_status` 的内联解析：逐字搬进测试作基线。
    fn parse_status_v1_for_test(raw: &str) -> (Vec<FileEntry>, Vec<FileEntry>, Vec<FileEntry>) {
        let mut staged = Vec::new();
        let mut unstaged = Vec::new();
        let mut unmerged = Vec::new();
        let mut it = raw.split('\0').filter(|s| !s.is_empty());
        while let Some(rec) = it.next() {
            let mut chars = rec.chars();
            let x = chars.next().unwrap_or(' ');
            let y = chars.next().unwrap_or(' ');
            let path = rec[2..].to_string();
            // 重命名条目跟随第二个 NUL 字段 = 原路径
            let (old_path, x, y) = if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
                let orig = it.next().unwrap_or("").to_string();
                (Some(orig), x, y)
            } else {
                (None, x, y)
            };
            let path = path.trim().to_string();
            if path.is_empty() {
                continue;
            }
            // 冲突条目独立成组（状态一律记 'U'），不再进暂存/未暂存列表
            if is_unmerged(x, y) {
                unmerged.push(FileEntry {
                    path,
                    old_path,
                    status: 'U',
                });
                continue;
            }
            if x != ' ' && x != '?' {
                staged.push(FileEntry {
                    path: path.clone(),
                    old_path: old_path.clone(),
                    status: x,
                });
            }
            if y != ' ' || x == '?' {
                let st = if x == '?' { 'A' } else { y };
                unstaged.push(FileEntry {
                    path,
                    old_path,
                    status: st,
                });
            }
        }
        (staged, unstaged, unmerged)
    }

    /// 改造前被删掉的 name-status 解析：提交详情 files 的等价对照基线（逐字搬进测试）。
    fn name_status_v1_for_test(raw: &str) -> std::collections::HashMap<String, char> {
        let mut map = std::collections::HashMap::new();
        for line in raw.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let mut it = line.splitn(2, '\t');
            let (Some(st), Some(p)) = (it.next(), it.next()) else {
                continue;
            };
            let ch = st.chars().next().unwrap_or('M');
            // name-status 对重命名是 `R100\t<old>\t<new>`，新路径取最后一个 tab 段
            let new_path = p.split('\t').next_back().unwrap_or(p);
            map.insert(new_path.trim().to_string(), ch);
        }
        map
    }

    /// 工作区三组列表的逐位快照（路径 / 原路径 / 状态）。
    fn snapshot(files: &[FileEntry]) -> Vec<(String, Option<String>, char)> {
        files
            .iter()
            .map(|e| (e.path.clone(), e.old_path.clone(), e.status))
            .collect()
    }

    /// 文件统计的逐位快照（用于与改造前的 `Vec<FileStat>` 逐字段对照）。
    fn stat_snapshot(files: &[FileStat]) -> Vec<(String, Option<String>, char, u32, u32, bool)> {
        files
            .iter()
            .map(|f| {
                (
                    f.path.clone(),
                    f.old_path.clone(),
                    f.status,
                    f.add,
                    f.del,
                    f.binary,
                )
            })
            .collect()
    }

    /// 十种形态同盘的夹具：普通修改 / 已暂存新增 / 已暂存删除 / 重命名 /
    /// 未跟踪 / 冲突（unmerged）/ 忽略文件（未传 --ignored，两种格式都应看不到）/
    /// 含空格的路径 / 含空格的重命名 / 工作区未暂存重命名（`2 .R`）。
    fn status_shapes_fixture() -> TempDir {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base"); // 冲突候选
        commit_file(t.path(), "mod.txt", "1\n", "mod base");
        commit_file(t.path(), "rm.txt", "gone\n", "rm base");
        commit_file(t.path(), "keep.txt", "k\n", "keep base");
        commit_file(t.path(), "sp ace.txt", "sp\n", "space base");
        commit_file(t.path(), "rn old name.txt", "rn\n", "rename base");
        commit_file(t.path(), "uold.txt", "uo\n", "worktree rename base");
        commit_file(t.path(), ".gitignore", "ignored.txt\n", "ignore rules");
        // 冲突：两侧各改一处再 merge（真冲突，git merge 必然失败）
        git(t.path(), &["checkout", "-q", "-b", "feat"]);
        fs::write(t.path().join("a.txt"), "feat\n").unwrap();
        git(t.path(), &["commit", "-q", "-am", "feat side"]);
        git(t.path(), &["checkout", "-q", "main"]);
        fs::write(t.path().join("a.txt"), "main\n").unwrap();
        git(t.path(), &["commit", "-q", "-am", "main side"]);
        let merge = Command::new("git")
            .current_dir(t.path())
            .args(["merge", "feat"])
            .output()
            .unwrap();
        assert!(!merge.status.success(), "夹具必须真冲突");
        // 已暂存新增 / 已暂存删除 / 重命名（都不碰冲突路径）
        fs::write(t.path().join("added.txt"), "new\n").unwrap();
        git(t.path(), &["add", "--", "added.txt"]);
        git(t.path(), &["rm", "-q", "--", "rm.txt"]);
        git(t.path(), &["mv", "keep.txt", "renamed.txt"]);
        // 含空格的路径：暂存侧重命名（两侧路径都含空格）+ 工作区侧修改
        git(t.path(), &["mv", "rn old name.txt", "rn new name.txt"]);
        fs::write(t.path().join("sp ace.txt"), "sp2\n").unwrap();
        // 工作区未暂存重命名（`2 .R`）：git 只在目标路径进入索引后才把工作区改名
        // 识别成重命名（未 add 时是 ` D` + `??`，目标路径已跟踪时是 ` M` + ` D`）
        fs::rename(t.path().join("uold.txt"), t.path().join("unew.txt")).unwrap();
        git(t.path(), &["add", "-N", "unew.txt"]);
        // 普通修改 / 未跟踪 / 忽略
        fs::write(t.path().join("mod.txt"), "2\n").unwrap();
        fs::write(t.path().join("untracked.txt"), "u\n").unwrap();
        fs::write(t.path().join("ignored.txt"), "i\n").unwrap();
        t
    }

    /// 本票最强的回归证据：同一夹具上 v1 与 v2 两套解析逐位相等。
    #[test]
    fn status_v1_and_v2_parsers_agree_bit_for_bit() {
        let t = status_shapes_fixture();
        let r = GitRepo::open(t.path()).unwrap();
        let raw_v1 = git(t.path(), &["status", "--porcelain", "-z"]);
        let raw_v2 = git(t.path(), &["status", "--porcelain=v2", "--branch", "-z"]);
        let (s1, u1, m1) = parse_status_v1_for_test(&raw_v1);
        let (s2, u2, m2, _heads) = parse_status_v2(&raw_v2);

        // 十种形态真的都在夹具里，对照才不是空转
        let has =
            |v: &[FileEntry], p: &str, st: char| v.iter().any(|e| e.path == p && e.status == st);
        assert!(has(&s1, "added.txt", 'A'), "{s1:?}");
        assert!(has(&s1, "rm.txt", 'D'), "{s1:?}");
        assert!(has(&s1, "renamed.txt", 'R'), "{s1:?}");
        assert!(has(&s1, "rn new name.txt", 'R'), "含空格的重命名：{s1:?}");
        assert!(has(&u1, "mod.txt", 'M'), "{u1:?}");
        assert!(has(&u1, "untracked.txt", 'A'), "{u1:?}");
        assert!(has(&u1, "sp ace.txt", 'M'), "含空格的路径：{u1:?}");
        assert!(has(&u1, "unew.txt", 'R'), "工作区未暂存重命名（2 .R）：{u1:?}");
        assert!(has(&m1, "a.txt", 'U'), "{m1:?}");
        assert!(s1.iter().all(|e| e.path != "ignored.txt"), "{s1:?}");
        assert!(u1.iter().all(|e| e.path != "ignored.txt"), "{u1:?}");
        let old_of = |v: &[FileEntry], p: &str| {
            v.iter()
                .find(|e| e.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{v:?}"))
                .old_path
                .clone()
        };
        assert_eq!(old_of(&s1, "renamed.txt").as_deref(), Some("keep.txt"));
        assert_eq!(
            old_of(&s1, "rn new name.txt").as_deref(),
            Some("rn old name.txt")
        );
        assert_eq!(old_of(&u1, "unew.txt").as_deref(), Some("uold.txt"));

        // v1 / v2 两套解析逐位相等（含组内顺序）
        assert_eq!(snapshot(&s1), snapshot(&s2), "staged 组不一致");
        assert_eq!(snapshot(&u1), snapshot(&u2), "unstaged 组不一致");
        assert_eq!(snapshot(&m1), snapshot(&m2), "unmerged 组不一致");

        // 生产路径（v2）在同一夹具上与 v1 基线逐位相同
        let st = get_status(&r).unwrap();
        assert_eq!(snapshot(&st.staged), snapshot(&s1));
        assert_eq!(snapshot(&st.unstaged), snapshot(&u1));
        assert_eq!(snapshot(&st.unmerged), snapshot(&m1));
    }

    /// `branch` 字符串三态：常规分支 / 分离 HEAD / 空仓库。
    #[test]
    fn status_and_summary_branch_strings() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "base");
        let r = GitRepo::open(t.path()).unwrap();
        assert_eq!(get_status(&r).unwrap().branch, "main");
        assert_eq!(get_branch_summary(&r).unwrap().branch, "main");

        // 分离 HEAD：短 id 长度由 git（core.abbrev）决定，不能自己截 40 位 oid
        git(t.path(), &["checkout", "-q", "--detach", "HEAD"]);
        let short = git(t.path(), &["rev-parse", "--short", "HEAD"])
            .trim()
            .to_string();
        let want = format!("(HEAD detached at {short})");
        assert_eq!(get_status(&r).unwrap().branch, want);
        assert_eq!(get_branch_summary(&r).unwrap().branch, want);

        // 空仓库（无提交）：symbolic-ref 仍给出分支名
        let empty = repo();
        let er = GitRepo::open(empty.path()).unwrap();
        assert_eq!(get_status(&er).unwrap().branch, "main");
        assert_eq!(get_branch_summary(&er).unwrap().branch, "main");
    }

    /// 上游与 ahead/behind：与 `# branch.ab` 及 `rev-list --left-right --count` 两侧对账。
    #[test]
    fn branch_summary_upstream_and_ab_pair() {
        let (origin, work) = repo_with_origin();
        // 本地 +2、远端 +1 → 分叉
        commit_file(work.path(), "l1.txt", "1\n", "local 1");
        commit_file(work.path(), "l2.txt", "2\n", "local 2");
        let side = TempDir::new().unwrap();
        let clone = side.path().join("c");
        git(
            side.path(),
            &[
                "clone",
                "-q",
                origin.path().to_str().unwrap(),
                clone.to_str().unwrap(),
            ],
        );
        commit_file(&clone, "r.txt", "r\n", "remote 1");
        git(&clone, &["push", "-q", "origin", "main"]);

        let r = GitRepo::open(work.path()).unwrap();
        fetch(&r, None).unwrap();
        let s = get_branch_summary(&r).unwrap();
        assert_eq!(s.branch, "main");
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!((s.ahead, s.behind), (2, 1));

        let raw = git(work.path(), &["status", "--porcelain=v2", "--branch", "-z"]);
        assert_eq!(parse_branch_ab(&raw), Some((2, 1)));
        let rev = git(
            work.path(),
            &["rev-list", "--left-right", "--count", "HEAD...origin/main"],
        );
        let mut it = rev.split_whitespace();
        let pair = (
            it.next().unwrap().parse::<u32>().unwrap(),
            it.next().unwrap().parse::<u32>().unwrap(),
        );
        assert_eq!(pair, (s.ahead, s.behind));

        // 无有效上游：`# branch.upstream` / `# branch.ab` 都不出现 → None 与 0/0
        let plain = repo();
        commit_file(plain.path(), "a.txt", "1\n", "base");
        let pr = GitRepo::open(plain.path()).unwrap();
        let ps = get_branch_summary(&pr).unwrap();
        assert_eq!(ps.upstream, None);
        assert_eq!((ps.ahead, ps.behind), (0, 0));
        let np = git(plain.path(), &["status", "--porcelain=v2", "--branch", "-z"]);
        assert_eq!(parse_branch_ab(&np), None);
    }

    /// 旧实现用的 `rev-parse --git-path <name>`：作为「gitdir 拼接等价」的对照面。
    fn git_path_probe(root: &Path, name: &str) -> PathBuf {
        let raw = git(root, &["rev-parse", "--git-path", name]);
        let p = PathBuf::from(raw.trim());
        if p.is_absolute() {
            p
        } else {
            root.join(p)
        }
    }

    /// 五个中间态名字上，`<gitdir>/<name>` 必须与 `--git-path` 解析到同一个路径。
    fn assert_gitdir_equivalent(root: &Path, repo: &GitRepo) {
        for name in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
        ] {
            assert_eq!(
                canon(git_path_probe(root, name)),
                canon(repo.gitdir.join(name)),
                "{name}：gitdir 拼接必须等于 rev-parse --git-path"
            );
        }
    }

    #[test]
    fn gitdir_for_root_subdir_and_linked_worktree() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "base");
        fs::create_dir_all(t.path().join("sub")).unwrap();

        // 1) 仓库根
        let r = GitRepo::open(t.path()).unwrap();
        assert_eq!(canon(&r.root), canon(t.path()));
        assert_eq!(canon(&r.gitdir), canon(t.path().join(".git")));
        assert_gitdir_equivalent(t.path(), &r);

        // 2) 子目录打开：root 归一化到仓库根，gitdir 仍是同一个
        let sub = t.path().join("sub");
        let rs = GitRepo::open(&sub).unwrap();
        assert_eq!(canon(&rs.root), canon(t.path()));
        assert_eq!(canon(&rs.gitdir), canon(&r.gitdir));
        assert_gitdir_equivalent(t.path(), &rs);

        // 3) linked worktree：`.git` 是文件，gitdir 是 per-worktree 目录
        let wt_home = TempDir::new().unwrap();
        let wt = wt_home.path().join("linked");
        git(
            t.path(),
            &["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()],
        );
        assert!(
            wt.join(".git").is_file(),
            "夹具必须是 linked worktree（.git 为文件）"
        );
        let rw = GitRepo::open(&wt).unwrap();
        assert_eq!(canon(&rw.root), canon(&wt));
        assert_ne!(canon(&rw.gitdir), canon(wt.join(".git")));
        assert_eq!(
            canon(&rw.gitdir),
            canon(t.path().join(".git").join("worktrees").join("linked"))
        );
        assert!(rw.gitdir.join("HEAD").is_file(), "per-worktree HEAD 应存在");
        assert_gitdir_equivalent(&wt, &rw);
    }

    #[test]
    fn read_operation_five_states_from_gitdir() {
        let t = repo();
        commit_file(t.path(), "a.txt", "1\n", "base");
        let r = GitRepo::open(t.path()).unwrap();
        let g = r.gitdir.clone();
        assert_eq!(read_operation(&r), None);

        // 文件形态：MERGE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD
        for (name, op) in [
            ("MERGE_HEAD", Operation::Merge),
            ("CHERRY_PICK_HEAD", Operation::CherryPick),
            ("REVERT_HEAD", Operation::Revert),
        ] {
            fs::write(g.join(name), "0".repeat(40)).unwrap();
            assert_eq!(read_operation(&r), Some(op), "{name}");
            fs::remove_file(g.join(name)).unwrap();
            assert_eq!(read_operation(&r), None, "{name} 清理后");
        }

        // 目录形态：rebase-merge / rebase-apply
        for name in ["rebase-merge", "rebase-apply"] {
            fs::create_dir_all(g.join(name)).unwrap();
            assert_eq!(read_operation(&r), Some(Operation::Rebase), "{name}");
            fs::remove_dir_all(g.join(name)).unwrap();
            assert_eq!(read_operation(&r), None, "{name} 清理后");
        }

        // 变基优先于 HEAD 类探测（变基中途 HEAD 分离，其它探测会误报）
        fs::write(g.join("MERGE_HEAD"), "0".repeat(40)).unwrap();
        fs::create_dir_all(g.join("rebase-merge")).unwrap();
        assert_eq!(read_operation(&r), Some(Operation::Rebase));
        fs::remove_dir_all(g.join("rebase-merge")).unwrap();
        fs::remove_file(g.join("MERGE_HEAD")).unwrap();
        assert_eq!(read_operation(&r), None);
    }

    /// 本改动唯一的语义风险点：linked worktree 的中间态落在 per-worktree gitdir。
    #[test]
    fn operation_state_in_linked_worktree_is_per_worktree() {
        let t = repo();
        commit_file(t.path(), "a.txt", "base\n", "base");
        let wt_home = TempDir::new().unwrap();
        let wt = wt_home.path().join("linked");
        git(
            t.path(),
            &["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()],
        );
        // 两侧各向前走一步 → 真合并冲突
        fs::write(t.path().join("a.txt"), "main\n").unwrap();
        git(t.path(), &["commit", "-q", "-am", "main side"]);
        fs::write(wt.join("a.txt"), "wt\n").unwrap();
        git(&wt, &["commit", "-q", "-am", "wt side"]);
        let merge = Command::new("git")
            .current_dir(&wt)
            .args(["merge", "main"])
            .output()
            .unwrap();
        assert!(!merge.status.success(), "夹具必须真冲突");

        let r_main = GitRepo::open(t.path()).unwrap();
        let r_wt = GitRepo::open(&wt).unwrap();
        // git 把 MERGE_HEAD 写在 linked worktree 的 gitdir，主仓库 .git 里没有
        assert!(r_wt.gitdir.join("MERGE_HEAD").is_file());
        assert!(!t.path().join(".git").join("MERGE_HEAD").exists());
        assert_eq!(read_operation(&r_wt), Some(Operation::Merge));
        assert_eq!(read_operation(&r_main), None);
        let st_wt = get_status(&r_wt).unwrap();
        assert_eq!(st_wt.operation, Some(Operation::Merge));
        assert!(st_wt.unmerged.iter().any(|f| f.path == "a.txt"));
        let st_main = get_status(&r_main).unwrap();
        assert_eq!(st_main.operation, None);
        assert!(st_main.unmerged.is_empty());

        // 手工造 rebase-merge 于 per-worktree gitdir：主仓库看不到，且与 --git-path 同址
        fs::create_dir_all(r_wt.gitdir.join("rebase-merge")).unwrap();
        assert_eq!(read_operation(&r_wt), Some(Operation::Rebase));
        assert_eq!(
            git_path_probe(&wt, "rebase-merge"),
            r_wt.gitdir.join("rebase-merge")
        );
        assert_eq!(read_operation(&r_main), None);
    }

    #[test]
    fn parse_detail_head_with_and_without_multiline_body() {
        let t = repo();
        let root_commit = commit_file(t.path(), "a.txt", "1\n", "subject only");
        fs::write(t.path().join("b.txt"), "2\n").unwrap();
        git(t.path(), &["add", "--", "b.txt"]);
        let msg = t.path().join("msg.txt");
        fs::write(&msg, "subject with body\n\nline one\nline two\n").unwrap();
        git(t.path(), &["commit", "-q", "-F", msg.to_str().unwrap()]);
        let head = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();
        let r = GitRepo::open(t.path()).unwrap();

        // 无 body：`%b` 为空
        let d0 = get_commit_detail(&r, &root_commit).unwrap();
        assert_eq!(d0.meta.id, root_commit);
        assert_eq!(d0.meta.subject, "subject only");
        assert_eq!(d0.meta.parents.len(), 0);
        assert_eq!(d0.body, "");
        assert!(d0
            .patch
            .as_deref()
            .unwrap()
            .starts_with("diff --git a/a.txt b/a.txt"));

        // 多行 body：完整保留（含段落）
        let d1 = get_commit_detail(&r, &head).unwrap();
        assert_eq!(d1.meta.id, head);
        assert_eq!(d1.meta.subject, "subject with body");
        assert_eq!(d1.body, "line one\nline two");
        assert_eq!(d1.files.len(), 1);
        assert_eq!(d1.files[0].status, 'A');
        assert_eq!((d1.files[0].add, d1.files[0].del), (1, 0));

        // DETAIL_FORMAT 的形态：8 个字段 + body，body 在最后一段
        let raw = git(
            t.path(),
            &["show", "-s", &format!("--format={DETAIL_FORMAT}"), &head],
        );
        let (meta, body) = parse_detail_head(&raw).unwrap();
        assert_eq!(meta.id, head);
        assert_eq!(meta.short_id, head[..7].to_string());
        assert_eq!(body, "line one\nline two");
    }

    /// `--raw --numstat --patch` 合并解析：状态字母 / 增删计数 / 二进制 / 重命名 /
    /// patch 段落切分，并与改造前「name-status + numstat + show --patch」的产出等价。
    #[test]
    fn show_raw_numstat_patch_files_equivalent_to_v1() {
        let t = repo();
        commit_file(t.path(), "mod.txt", "1\n", "base");
        commit_file(t.path(), "old.txt", "rename me\n", "base rename");
        commit_file(t.path(), "del.txt", "gone\n", "base delete");
        commit_file(t.path(), "colon.txt", "first\n", "base colon");
        // 第二条提交：M + R + D + A（文本）+ A（二进制）
        fs::write(t.path().join("mod.txt"), "2\n").unwrap();
        git(t.path(), &["mv", "old.txt", "new.txt"]);
        fs::remove_file(t.path().join("del.txt")).unwrap();
        git(t.path(), &["rm", "-q", "--", "del.txt"]);
        // patch 正文里刻意放一行以 `:` 开头，检验 raw/numstat 段切分不会被正文污染
        fs::write(t.path().join("colon.txt"), "first\n:not a raw line\n").unwrap();
        fs::write(t.path().join("bin.dat"), [0u8, 1, 2, 0, 255]).unwrap();
        git(t.path(), &["add", "--", "mod.txt", "colon.txt", "bin.dat"]);
        git(t.path(), &["commit", "-q", "-m", "mixed changes"]);
        let head = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();

        let r = GitRepo::open(t.path()).unwrap();
        let d = get_commit_detail(&r, &head).unwrap();
        assert_eq!(d.files.len(), 5, "{:?}", d.files);
        let f = |p: &str| {
            d.files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{:?}", d.files))
        };
        assert_eq!(f("mod.txt").status, 'M');
        assert_eq!((f("mod.txt").add, f("mod.txt").del), (1, 1));
        assert!(f("mod.txt").old_path.is_none());
        assert_eq!(f("new.txt").status, 'R');
        assert_eq!(f("new.txt").old_path.as_deref(), Some("old.txt"));
        assert_eq!(f("del.txt").status, 'D');
        assert_eq!(f("colon.txt").status, 'M');
        assert_eq!((f("colon.txt").add, f("colon.txt").del), (1, 0));
        assert_eq!(f("bin.dat").status, 'A');
        assert!(f("bin.dat").binary);
        assert_eq!((f("bin.dat").add, f("bin.dat").del), (0, 0));

        // patch 从首个 `diff --git` 起：正文里的 `:` 行不会被吞进 raw/numstat 段
        let patch = d.patch.as_deref().unwrap();
        assert!(patch.starts_with("diff --git "), "{patch}");
        assert_eq!(patch.matches("diff --git ").count(), 5, "{patch}");
        assert!(patch.contains(":not a raw line"), "{patch}");
        assert_eq!(d.meta.subject, "mixed changes");
        assert_eq!(d.body, "");

        // 与改造前三条命令的产出等价：files 逐字段、patch 逐行
        let ns = git(
            t.path(),
            &["show", "--format=", "--name-status", "-M", &head],
        );
        let num = git(t.path(), &["show", "--format=", "--numstat", "-M", &head]);
        let statuses = name_status_v1_for_test(&ns);
        let old_files: Vec<FileStat> = parse_numstat(&num)
            .into_iter()
            .map(|mut f| {
                if let Some(st) = statuses.get(&f.path) {
                    f.status = *st;
                } else if let Some(st) = f.old_path.as_ref().and_then(|o| statuses.get(o)) {
                    f.status = *st;
                }
                f
            })
            .collect();
        assert_eq!(stat_snapshot(&d.files), stat_snapshot(&old_files));
        let old_patch = git(t.path(), &["show", "--format=", "--patch", &head]);
        assert_eq!(
            patch.lines().collect::<Vec<_>>(),
            old_patch.lines().collect::<Vec<_>>()
        );
    }

    /// `--raw` 的 R/C 记录是 `R100\t<source>\t<destination>`（源在前、目标在后），
    /// 索引必须按**目标路径**建：同一 diff 多条 R 记录、以及链式（一条记录的源等于
    /// 另一条记录的目标）都要挂对原路径 —— 源键索引在链式输入上会给出错的原路径。
    #[test]
    fn show_raw_rename_paths_are_source_then_destination() {
        let t = repo();
        commit_file(t.path(), "old.txt", "rename me\n", "base");
        commit_file(t.path(), "other.txt", "other\n", "base other");
        commit_file(t.path(), "sp ace.txt", "space\n", "base space");
        // 同一提交两条重命名（其中一条两侧路径都含空格）+ 一处修改
        git(t.path(), &["mv", "old.txt", "new.txt"]);
        git(t.path(), &["mv", "sp ace.txt", "sp renamed.txt"]);
        fs::write(t.path().join("other.txt"), "changed\n").unwrap();
        git(t.path(), &["add", "--", "other.txt"]);
        git(t.path(), &["commit", "-q", "-m", "two renames + modify"]);
        let head = git(t.path(), &["rev-parse", "HEAD"]).trim().to_string();

        // 先钉住 git 的输出方向：raw 段写 `<old>\t<new>`，patch 段写 rename from/to
        let raw = git(t.path(), &["show", "--format=", "--raw", "-M", &head]);
        assert!(raw.contains("R100\told.txt\tnew.txt"), "{raw}");
        assert!(raw.contains("R100\tsp ace.txt\tsp renamed.txt"), "{raw}");
        let patch = git(t.path(), &["show", "--format=", "--patch", &head]);
        assert!(patch.contains("rename from old.txt"), "{patch}");
        assert!(patch.contains("rename to new.txt"), "{patch}");

        // 解析结果：path = 新路径、old_path = 原路径（与 numstat 的 `old => new` 同向）
        let r = GitRepo::open(t.path()).unwrap();
        let d = get_commit_detail(&r, &head).unwrap();
        let by = |p: &str| {
            d.files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{:?}", d.files))
        };
        assert_eq!(d.files.len(), 3, "{:?}", d.files);
        assert_eq!(by("new.txt").status, 'R');
        assert_eq!(by("new.txt").old_path.as_deref(), Some("old.txt"));
        assert_eq!(by("sp renamed.txt").status, 'R');
        assert_eq!(by("sp renamed.txt").old_path.as_deref(), Some("sp ace.txt"));
        assert_eq!(by("other.txt").status, 'M');
        assert!(by("other.txt").old_path.is_none());

        // 解析器直测：合成一份形态取自真实输出的 raw + numstat + patch
        let synthetic = concat!(
            ":100644 100644 6e91814 6e91814 R100\told.txt\tnew.txt\n",
            "0\t0\told.txt => new.txt\n",
            ":100644 100644 db127bf f0abfbc M\tother.txt\n",
            "1\t1\tother.txt\n",
            "\n",
            "diff --git a/old.txt b/new.txt\n",
            "rename from old.txt\n",
            "rename to new.txt\n",
        );
        let (files, patch) = parse_show_raw_numstat_patch(synthetic);
        assert_eq!(files.len(), 2, "{files:?}");
        assert_eq!(files[0].path, "new.txt");
        assert_eq!(files[0].old_path.as_deref(), Some("old.txt"));
        assert_eq!(files[0].status, 'R');
        assert_eq!(files[1].path, "other.txt");
        assert_eq!(files[1].status, 'M');
        assert!(patch.unwrap().starts_with("diff --git a/old.txt b/new.txt"));

        // 链式 R 记录（一条记录的源 == 另一条记录的目标）：只有按目标路径建索引才对 ——
        // `b.txt` 的原路径必须是 `a.txt`；若按源路径建索引，查 `b.txt` 会命中源为
        // `b.txt` 的那条记录，把它的原路径写成 `c.txt`。
        // 这种输入无法由单次真实 diff 产生（重命名的源必然不在目标树里，因而不可能
        // 同时是另一条记录的目标），故按实测格式合成，专门钉死索引方向。
        let chained = concat!(
            ":100644 100644 6e91814 6e91814 R100\ta.txt\tb.txt\n",
            ":100644 100644 6e91814 6e91814 R100\tb.txt\tc.txt\n",
            "0\t0\ta.txt => b.txt\n",
            "0\t0\tb.txt => c.txt\n",
            "\n",
            "diff --git a/a.txt b/b.txt\n",
            "rename from a.txt\n",
            "rename to b.txt\n",
        );
        let (chain_files, _) = parse_show_raw_numstat_patch(chained);
        let chain_old = |p: &str| {
            chain_files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{chain_files:?}"))
                .old_path
                .clone()
        };
        assert_eq!(chain_files.len(), 2, "{chain_files:?}");
        assert_eq!(chain_old("b.txt").as_deref(), Some("a.txt"));
        assert_eq!(chain_old("c.txt").as_deref(), Some("b.txt"));
    }

    /// numstat 的重命名路径有三种形态，后两种花括号**不在行首**。
    /// 这三条输入都是真实 git 输出（`git mv` 后 `git diff --cached --numstat` 实测）。
    #[test]
    fn numstat_parses_all_three_rename_forms() {
        let raw = concat!(
            "0\t0\troot1.txt => root2.txt\n",          // 根目录改名
            "0\t0\tsrc/{aaa.txt => bbb.txt}\n",        // 同目录改名
            "0\t0\tsrc/{old => new}/f.txt\n",          // 目录改名
            "0\t0\ty/{old => new}/f.txt\n",
            "3\t1\tsrc/plain.txt\n",                   // 普通修改
        );
        let files = parse_numstat(raw);
        let get = |p: &str| {
            files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{files:?}"))
        };
        assert_eq!(get("root2.txt").old_path.as_deref(), Some("root1.txt"));
        assert_eq!(get("src/bbb.txt").old_path.as_deref(), Some("src/aaa.txt"));
        assert_eq!(get("src/new/f.txt").old_path.as_deref(), Some("src/old/f.txt"));
        assert_eq!(get("y/new/f.txt").old_path.as_deref(), Some("y/old/f.txt"));
        assert_eq!(get("src/plain.txt").status, 'M');
        assert_eq!(get("src/plain.txt").old_path, None);
        // 旧实现的产物：路径里残留花括号，raw 段按目标路径建索引时对不上
        assert!(files.iter().all(|f| !f.path.contains('{')), "{files:?}");
    }

    /// 端到端：真实仓库里的目录改名，`staged_diff` 必须给出干净的目标/原路径。
    #[test]
    fn staged_diff_handles_directory_rename() {
        let t = repo();
        let dir = t.path();
        fs::create_dir_all(dir.join("src/old")).unwrap();
        fs::write(dir.join("src/old/f.txt"), "content\n").unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", "init"]);

        fs::create_dir_all(dir.join("src/new")).unwrap();
        git(dir, &["mv", "src/old/f.txt", "src/new/f.txt"]);

        let opened = GitRepo::open(dir).unwrap();
        let d = staged_diff(&opened).unwrap();
        assert_eq!(d.files.len(), 1, "{:?}", d.files);
        assert_eq!(d.files[0].path, "src/new/f.txt");
        assert_eq!(d.files[0].old_path.as_deref(), Some("src/old/f.txt"));
        assert_eq!(d.files[0].status, 'R');
    }

    // ── AI 素材：暂存区 diff 与最近 subject ──

    /// 四种状态同屏：M（改）、A（新增）、D（删除）、R（重命名）
    #[test]
    fn staged_diff_covers_all_statuses() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "keep.txt", "one\n", "init");
        commit_file(dir, "gone.txt", "bye\n", "add gone");
        commit_file(dir, "rename-me.txt", "same\nsame\nsame\n", "add rename source");

        fs::write(dir.join("keep.txt"), "one\ntwo\n").unwrap();
        fs::write(dir.join("brand-new.txt"), "hello\n").unwrap();
        git(dir, &["add", "--", "keep.txt", "brand-new.txt"]);
        git(dir, &["rm", "-q", "--", "gone.txt"]);
        git(dir, &["mv", "rename-me.txt", "renamed.txt"]);

        let repo = GitRepo::open(dir).unwrap();
        let d = staged_diff(&repo).unwrap();
        let by = |p: &str| {
            d.files
                .iter()
                .find(|f| f.path == p)
                .unwrap_or_else(|| panic!("缺 {p}：{:?}", d.files))
        };
        assert_eq!(by("keep.txt").status, 'M');
        assert_eq!(by("brand-new.txt").status, 'A');
        assert_eq!(by("gone.txt").status, 'D');
        assert_eq!(by("renamed.txt").status, 'R');
        assert_eq!(by("renamed.txt").old_path.as_deref(), Some("rename-me.txt"));
        // patch 只含暂存区的内容
        assert!(d.patch.contains("+two"), "{}", d.patch);
        assert!(d.patch.contains("+hello"), "{}", d.patch);
    }

    #[test]
    fn staged_diff_marks_binary_and_skips_body() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "x\n", "init");
        // 含 NUL 的文件会被 git 判为二进制
        fs::write(dir.join("blob.bin"), [0u8, 1, 2, 3, 0u8]).unwrap();
        git(dir, &["add", "--", "blob.bin"]);

        let repo = GitRepo::open(dir).unwrap();
        let d = staged_diff(&repo).unwrap();
        let bin = d
            .files
            .iter()
            .find(|f| f.path == "blob.bin")
            .expect("缺二进制文件");
        assert!(bin.binary, "应标记为二进制：{bin:?}");
        assert_eq!((bin.add, bin.del), (0, 0));
        assert!(!d.patch.contains("GIT binary patch"), "{}", d.patch);
    }

    #[test]
    fn staged_diff_empty_index_is_empty_not_error() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "x\n", "init");
        let repo = GitRepo::open(dir).unwrap();
        let d = staged_diff(&repo).unwrap();
        assert!(d.files.is_empty(), "{:?}", d.files);
        assert!(d.patch.is_empty(), "{}", d.patch);
    }

    /// 空仓库（unborn HEAD）：git 以空树为基准，仍应拿到新增文件的完整 patch
    #[test]
    fn staged_diff_works_on_unborn_head() {
        let t = repo();
        let dir = t.path();
        fs::write(dir.join("first.txt"), "first line\n").unwrap();
        git(dir, &["add", "--", "first.txt"]);

        let repo = GitRepo::open(dir).unwrap();
        let d = staged_diff(&repo).unwrap();
        assert_eq!(d.files.len(), 1, "{:?}", d.files);
        assert_eq!(d.files[0].status, 'A');
        assert!(d.patch.contains("+first line"), "{}", d.patch);
    }

    #[test]
    fn commit_diff_reads_single_commit_changes() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "base\n", "init");
        let head = commit_file(dir, "b.txt", "added\n", "add b");

        let repo = GitRepo::open(dir).unwrap();
        let d = commit_diff(&repo, &head).unwrap();
        assert_eq!(d.files.len(), 1, "{:?}", d.files);
        assert_eq!(d.files[0].path, "b.txt");
        assert!(d.patch.contains("+added"), "{}", d.patch);
    }

    #[test]
    fn commit_diff_rejects_non_hex_rev() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "x\n", "init");
        let repo = GitRepo::open(dir).unwrap();
        assert!(matches!(
            commit_diff(&repo, "HEAD; rm -rf /"),
            Err(GitError::CommandFailed(_))
        ));
    }

    #[test]
    fn recent_subjects_newest_first_and_limited() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "1\n", "第一条");
        commit_file(dir, "a.txt", "2\n", "第二条");
        commit_file(dir, "a.txt", "3\n", "第三条");

        let repo = GitRepo::open(dir).unwrap();
        assert_eq!(recent_subjects(&repo, 2), vec!["第三条", "第二条"]);
        assert_eq!(recent_subjects(&repo, 10).len(), 3);
        assert!(recent_subjects(&repo, 0).is_empty());
    }

    #[test]
    fn recent_subjects_skips_merges_and_survives_unborn() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "1\n", "base");
        git(dir, &["checkout", "-q", "-b", "side"]);
        commit_file(dir, "s.txt", "s\n", "side commit");
        git(dir, &["checkout", "-q", "main"]);
        commit_file(dir, "m.txt", "m\n", "main commit");
        git(dir, &["merge", "-q", "--no-ff", "-m", "合并 side", "side"]);

        let opened = GitRepo::open(dir).unwrap();
        let subjects = recent_subjects(&opened, 10);
        assert!(!subjects.iter().any(|s| s == "合并 side"), "{subjects:?}");
        assert_eq!(subjects.first().map(String::as_str), Some("main commit"));

        // 空仓库：没有 HEAD，返回空 vec 而不是错误
        let empty = repo();
        let er = GitRepo::open(empty.path()).unwrap();
        assert!(recent_subjects(&er, 5).is_empty());
    }

    #[test]
    fn apply_patch_stages_unstages_and_discards_hunk() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n", "init");
        std::fs::write(dir.join("a.txt"), "1-mod\n2\n3\n4\n5\n6\n7\n8\n9\n10-mod\n").unwrap();

        let opened = GitRepo::open(dir).unwrap();
        let full = worktree_diff(&opened, false, "a.txt").unwrap();
        // 只取第一个 hunk（文件头 + 第一个 @@ 块）
        let first_hunk_end = full
            .match_indices("\n@@ ")
            .nth(1)
            .map(|(i, _)| i + 1)
            .expect("should have 2 hunks");
        let first_hunk = &full[..first_hunk_end];

        // 1) 暂存第一个 hunk
        apply_patch(&opened, first_hunk, true, false).unwrap();
        let staged = worktree_diff(&opened, true, "a.txt").unwrap();
        let unstaged = worktree_diff(&opened, false, "a.txt").unwrap();
        assert!(staged.contains("+1-mod"), "{staged}");
        assert!(!staged.contains("+10-mod"), "{staged}");
        assert!(unstaged.contains("+10-mod"), "{unstaged}");
        assert!(!unstaged.contains("+1-mod"), "{unstaged}");

        // 2) 取消暂存第一个 hunk
        apply_patch(&opened, &staged, true, true).unwrap();
        assert!(worktree_diff(&opened, true, "a.txt").unwrap().is_empty());

        // 3) 丢弃第二个 hunk（未暂存）
        let full2 = worktree_diff(&opened, false, "a.txt").unwrap();
        let second_start = full2.match_indices("\n@@ ").nth(1).unwrap().0 + 1;
        let header_end = full2.find("\n@@ ").unwrap() + 1;
        let second_patch = format!("{}{}", &full2[..header_end], &full2[second_start..]);
        apply_patch(&opened, &second_patch, false, true).unwrap();
        let content = std::fs::read_to_string(dir.join("a.txt")).unwrap();
        assert!(content.starts_with("1-mod\n"), "{content}");
        assert!(content.ends_with("10\n"), "{content}");
    }

    #[test]
    fn worktree_diff_ignore_whitespace_hides_indent_only_changes() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "w.txt", "hello world\n", "init");
        std::fs::write(dir.join("w.txt"), "  hello   world\n").unwrap();

        let opened = GitRepo::open(dir).unwrap();
        assert!(!worktree_diff_opts(&opened, false, "w.txt", false).unwrap().is_empty());
        assert!(worktree_diff_opts(&opened, false, "w.txt", true).unwrap().is_empty());
    }

    #[test]
    fn add_to_gitignore_appends_and_deduplicates() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, ".gitignore", "node_modules/\n", "init");
        let opened = GitRepo::open(dir).unwrap();
        add_to_gitignore(
            &opened,
            &[
                "node_modules/".into(),
                "*.log".into(),
                "dist\\tmp.txt".into(),
                "*.log".into(),
            ],
        )
        .unwrap();
        let body = std::fs::read_to_string(dir.join(".gitignore")).unwrap();
        assert_eq!(body, "node_modules/\n*.log\ndist/tmp.txt\n");
    }

    #[test]
    fn init_and_clone_repo_work_end_to_end() {
        let src = tempfile::tempdir().unwrap();
        init_repo(src.path()).unwrap();
        git(src.path(), &["config", "user.name", "Test"]);
        git(src.path(), &["config", "user.email", "t@example.com"]);
        commit_file(src.path(), "readme.md", "hi\n", "first");

        let dst_parent = tempfile::tempdir().unwrap();
        let dst = dst_parent.path().join("cloned");
        let url = src.path().to_string_lossy().into_owned();
        clone_repo(&url, &dst).unwrap();
        assert!(dst.join("readme.md").is_file());
        assert!(GitRepo::open(&dst).is_ok());

        // 拒绝以 - 开头的 URL（防选项注入）
        assert!(clone_repo("--upload-pack=evil", &dst_parent.path().join("bad")).is_err());
    }

    #[test]
    fn log_filter_grep_pickaxe_and_resolve_hash() {
        let t = repo();
        let dir = t.path();
        let c1 = commit_file(dir, "app.rs", "fn alpha() {}\n", "feat: add alpha");
        let c2 = commit_file(dir, "app.rs", "fn alpha() {}\nfn magic_token() {}\n", "feat: add magic");
        let _c3 = commit_file(dir, "other.rs", "const X: i32 = 1;\n", "chore: other");

        let opened = GitRepo::open(dir).unwrap();
        // grep 搜索提交信息
        let by_grep = get_log_filtered(
            &opened,
            0,
            20,
            &LogFilter {
                grep: Some("ALPHA".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_grep.commits.len(), 1);
        assert_eq!(by_grep.commits[0].id, c1);

        // pickaxe (-S) 搜索代码变更内容
        let by_pickaxe = get_log_filtered(
            &opened,
            0,
            20,
            &LogFilter {
                pickaxe: Some("magic_token".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(by_pickaxe.commits.len(), 1);
        assert_eq!(by_pickaxe.commits[0].id, c2);

        // 短哈希直达
        assert_eq!(resolve_commit_hash(&opened, &c1[..7]).unwrap(), c1);
        assert!(resolve_commit_hash(&opened, "--bad").is_err());
    }

    #[test]
    fn file_history_follows_renames_and_returns_diff() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "old.txt", "v1\n", "create old");
        git(dir, &["mv", "old.txt", "new.txt"]);
        git(dir, &["commit", "-q", "-m", "rename old to new"]);
        let c3 = commit_file(dir, "new.txt", "v1\nv2\n", "edit new");

        let opened = GitRepo::open(dir).unwrap();
        let hist = get_file_history(&opened, "new.txt", 50).unwrap();
        assert_eq!(hist.len(), 3, "{hist:?}");
        assert_eq!(hist[0].commit.id, c3);
        assert_eq!(hist[0].path, "new.txt");
        assert_eq!(hist[2].path, "old.txt");

        let diff = get_file_commit_diff(&opened, &c3, "new.txt", false).unwrap();
        assert!(diff.contains("+v2"), "{diff}");
    }

    #[test]
    fn interactive_rebase_reword_squash_drop_and_reflog() {
        let t = repo();
        let dir = t.path();
        let base = commit_file(dir, "a.txt", "base\n", "base");
        let c1 = commit_file(dir, "b.txt", "b1\n", "wip 1");
        let c2 = commit_file(dir, "c.txt", "c1\n", "wip 2");
        let c3 = commit_file(dir, "d.txt", "d1\n", "temp drop me");

        let opened = GitRepo::open(dir).unwrap();
        let list = get_rebase_commits(&opened, &base).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, c1);
        assert_eq!(list[2].id, c3);

        // c1 reword + c2 squash into c1 + c3 drop
        interactive_rebase(
            &opened,
            &base,
            &[
                RebaseTodoItem {
                    id: c1.clone(),
                    action: "reword".into(),
                    message: Some("feat: first".into()),
                },
                RebaseTodoItem {
                    id: c2.clone(),
                    action: "squash".into(),
                    message: Some("feat: combined b and c".into()),
                },
                RebaseTodoItem {
                    id: c3.clone(),
                    action: "drop".into(),
                    message: None,
                },
            ],
        )
        .unwrap();

        let after = get_rebase_commits(&opened, &base).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].subject, "feat: combined b and c");
        assert!(dir.join("b.txt").is_file());
        assert!(dir.join("c.txt").is_file());
        assert!(!dir.join("d.txt").exists());

        // reflog 记录了变基与之前提交，可找回 c3
        let reflog = get_reflog(&opened, 30).unwrap();
        assert!(!reflog.is_empty());
        assert!(reflog.iter().any(|e| e.id == c3), "{reflog:?}");
    }

    #[test]
    fn tag_and_remote_crud_end_to_end() {
        let bare = tempfile::tempdir().unwrap();
        git(bare.path(), &["init", "--bare", "-q"]);

        let t = repo();
        let dir = t.path();
        let c1 = commit_file(dir, "a.txt", "1\n", "init");
        let opened = GitRepo::open(dir).unwrap();

        // Remote CRUD: add → set-url → rename → remove
        let bare_url = bare.path().to_string_lossy().into_owned();
        add_remote(&opened, "upstream", "https://example.invalid/old.git").unwrap();
        assert_eq!(remote_url(&opened, "upstream").unwrap(), "https://example.invalid/old.git");
        set_remote_url(&opened, "upstream", &bare_url).unwrap();
        assert_eq!(remote_url(&opened, "upstream").unwrap(), bare_url);
        rename_remote(&opened, "upstream", "origin").unwrap();
        assert!(list_remotes(&opened).unwrap().contains(&"origin".to_string()));

        // Tag CRUD: create → push single → push all → delete remote → delete local
        create_tag(&opened, "v1.0.0", &c1, Some("release 1")).unwrap();
        create_tag(&opened, "v1.0.1", &c1, None).unwrap();
        push_tag(&opened, "origin", "v1.0.0").unwrap();
        push_all_tags(&opened, "origin").unwrap();
        let remote_tags = git(bare.path(), &["tag"]);
        assert!(remote_tags.contains("v1.0.0") && remote_tags.contains("v1.0.1"), "{remote_tags}");

        delete_remote_tag(&opened, "origin", "v1.0.0").unwrap();
        let remote_tags_after = git(bare.path(), &["tag"]);
        assert!(!remote_tags_after.contains("v1.0.0"), "{remote_tags_after}");

        delete_tag(&opened, "v1.0.0").unwrap();
        assert!(!list_refs(&opened).unwrap().iter().any(|r| r.kind == RefKind::Tag && r.name == "v1.0.0"));

        remove_remote(&opened, "origin").unwrap();
        assert!(list_remotes(&opened).unwrap().is_empty());
    }

    #[test]
    fn command_log_formats_and_redacts_credentials() {
        assert_eq!(
            redact_credentials("https://alice:secret@github.com/org/repo.git"),
            "https://***@github.com/org/repo.git"
        );
        assert_eq!(
            redact_credentials("http://token@example.com/a/b"),
            "http://***@example.com/a/b"
        );
        assert_eq!(
            redact_credentials("https://github.com/org/repo.git"),
            "https://github.com/org/repo.git"
        );
        let formatted = format_git_command(&[
            "clone",
            "https://u:p@example.com/r.git",
            "my folder",
        ]);
        assert_eq!(
            formatted,
            "git clone https://***@example.com/r.git \"my folder\""
        );
    }

    #[test]
    fn commit_no_verify_bypasses_rejecting_hook() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "1\n", "init");
        let hooks_dir = dir.join(".git").join("hooks");
        fs::create_dir_all(&hooks_dir).unwrap();
        let hook_path = hooks_dir.join("pre-commit");
        fs::write(&hook_path, "#!/bin/sh\necho blocked >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&hook_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hook_path, perms).unwrap();
        }
        let opened = GitRepo::open(dir).unwrap();
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        git(dir, &["add", "a.txt"]);
        // 普通提交被钩子拦截
        assert!(commit_opts(&opened, "blocked", false, false).is_err());
        // --no-verify 成功绕过
        let id = commit_opts(&opened, "bypassed", false, true).unwrap();
        assert!(!id.is_empty());
    }

    #[test]
    fn stash_push_opts_supports_untracked_toggle_and_selected_paths() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "a.txt", "a1\n", "init");
        commit_file(dir, "b.txt", "b1\n", "add b");
        let opened = GitRepo::open(dir).unwrap();

        fs::write(dir.join("a.txt"), "a2\n").unwrap();
        fs::write(dir.join("b.txt"), "b2\n").unwrap();
        fs::write(dir.join("u.txt"), "untracked\n").unwrap();

        // 仅贮藏 a.txt，且不包含未跟踪文件
        stash_push_opts(&opened, Some("only a"), false, &["a.txt".into()]).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "a1\n");
        assert_eq!(fs::read_to_string(dir.join("b.txt")).unwrap(), "b2\n");
        assert!(dir.join("u.txt").is_file());

        // 不含未跟踪文件的全量贮藏：b.txt 被贮藏，u.txt 仍保留
        stash_push_opts(&opened, Some("tracked only"), false, &[]).unwrap();
        assert_eq!(fs::read_to_string(dir.join("b.txt")).unwrap(), "b1\n");
        assert!(dir.join("u.txt").is_file());
    }

    #[test]
    fn merge_ref_opts_no_ff_and_squash() {
        let t = repo();
        let dir = t.path();
        commit_file(dir, "base.txt", "0\n", "base");
        let opened = GitRepo::open(dir).unwrap();
        let main_branch = opened.current_branch();

        // 建 feat 分支并提交，使 main 可快进到 feat
        create_branch(&opened, "feat-noff", true, None).unwrap();
        commit_file(dir, "f1.txt", "1\n", "feat 1");
        switch_branch(&opened, &main_branch).unwrap();

        // --no-ff 强制产生双父合并提交
        merge_ref_opts(&opened, "feat-noff", MergeMode::NoFf).unwrap();
        let head = git(dir, &["rev-parse", "HEAD"]);
        let detail = get_commit_detail(&opened, &head).unwrap();
        assert_eq!(detail.meta.parents.len(), 2);

        // --squash 把改动压缩到暂存区，不自动提交
        create_branch(&opened, "feat-sq", true, None).unwrap();
        commit_file(dir, "sq1.txt", "1\n", "sq 1");
        commit_file(dir, "sq2.txt", "2\n", "sq 2");
        switch_branch(&opened, &main_branch).unwrap();
        let head_before = git(dir, &["rev-parse", "HEAD"]);
        merge_ref_opts(&opened, "feat-sq", MergeMode::Squash).unwrap();
        assert_eq!(git(dir, &["rev-parse", "HEAD"]), head_before);
        let st = get_status(&opened).unwrap();
        assert_eq!(st.staged.len(), 2);
    }

    #[test]
    fn push_force_with_lease_and_pull_rebase() {
        let bare = tempfile::tempdir().unwrap();
        git(bare.path(), &["init", "--bare", "-q"]);
        let bare_url = bare.path().to_string_lossy().into_owned();

        let t1 = repo();
        commit_file(t1.path(), "a.txt", "1\n", "init");
        let r1 = GitRepo::open(t1.path()).unwrap();
        let branch = r1.current_branch();
        add_remote(&r1, "origin", &bare_url).unwrap();
        push_upstream(&r1, "origin", &branch).unwrap();

        // amend 本地历史后：普通 push 被拒，--force-with-lease 成功
        commit_opts(&r1, "amended init", true, false).unwrap();
        assert!(matches!(
            push_opts(&r1, false),
            Err(GitError::NonFastForward(_))
        ));
        assert!(push_opts(&r1, true).is_ok());

        // 另一份克隆推进远程后，r1 也有本地新提交 → pull --rebase 线性重放
        git(bare.path(), &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")]);
        let t2 = tempfile::tempdir().unwrap();
        let cloned = clone_repo(&bare_url, t2.path()).unwrap();
        git(&cloned, &["config", "user.name", "Tester"]);
        git(&cloned, &["config", "user.email", "t@example.com"]);
        commit_file(&cloned, "remote.txt", "r\n", "remote commit");
        let r2 = GitRepo::open(&cloned).unwrap();
        push_opts(&r2, false).unwrap();

        commit_file(t1.path(), "local.txt", "l\n", "local commit");
        pull_opts(&r1, true).unwrap();
        assert!(t1.path().join("remote.txt").is_file());
        assert!(t1.path().join("local.txt").is_file());
    }

    #[test]
    fn detail_signature_parsing_handles_none_and_signed() {
        let unsigned = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1f\x1fAlice\x1fa@b.c\x1f1700000000\x1fsubj\x1fHEAD\x1fN\x1f\x1f\x1e\x1fbody";
        let (_, _, sig) = parse_detail_head_with_sig(unsigned).unwrap();
        assert!(sig.is_none());

        let signed = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1f\x1fAlice\x1fa@b.c\x1f1700000000\x1fsubj\x1fHEAD\x1fG\x1fAlice <a@b.c>\x1fDEADBEEF12345678\x1e\x1fbody";
        let (_, body, sig) = parse_detail_head_with_sig(signed).unwrap();
        assert_eq!(body, "body");
        let sig = sig.expect("expected signature");
        assert_eq!(sig.status, "G");
        assert_eq!(sig.signer, "Alice <a@b.c>");
        assert_eq!(sig.key, "DEADBEEF12345678");
    }

    #[test]
    fn binary_and_image_diff_worktree_and_commit() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");

        let t = repo();
        let dir = t.path();
        let png_v1: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01];
        let png_v2: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03];
        fs::write(dir.join("icon.png"), png_v1).unwrap();
        fs::write(dir.join("data.bin"), [0u8, 1, 2, 3]).unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "add assets"]);

        let opened = GitRepo::open(dir).unwrap();
        // 工作区修改 PNG 与普通二进制文件
        fs::write(dir.join("icon.png"), png_v2).unwrap();
        fs::write(dir.join("data.bin"), [0u8, 1, 2, 3, 4, 5, 6, 7]).unwrap();

        let img = get_worktree_binary_diff(&opened, false, "icon.png").unwrap();
        assert!(img.is_image);
        assert_eq!(img.mime.as_deref(), Some("image/png"));
        assert_eq!(img.old.as_ref().unwrap().size, png_v1.len() as u64);
        assert_eq!(img.new.as_ref().unwrap().size, png_v2.len() as u64);
        assert!(img
            .old
            .as_ref()
            .unwrap()
            .data_url
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(img
            .new
            .as_ref()
            .unwrap()
            .data_url
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));

        let bin = get_worktree_binary_diff(&opened, false, "data.bin").unwrap();
        assert!(!bin.is_image);
        assert!(bin.old.as_ref().unwrap().data_url.is_none());
        assert_eq!(bin.old.as_ref().unwrap().size, 4);
        assert_eq!(bin.new.as_ref().unwrap().size, 8);

        // 提交后再查 commit 级二进制 diff
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "update assets"]);
        let head = git(dir, &["rev-parse", "HEAD"]);
        let c_img = get_commit_binary_diff(&opened, &head, "icon.png", None).unwrap();
        assert_eq!(c_img.old.as_ref().unwrap().size, png_v1.len() as u64);
        assert_eq!(c_img.new.as_ref().unwrap().size, png_v2.len() as u64);
    }

    #[test]
    fn log_filter_pickaxe_regex_and_path() {
        let t = repo();
        let dir = t.path();
        fs::create_dir_all(dir.join("src/ui")).unwrap();
        fs::create_dir_all(dir.join("docs")).unwrap();

        fs::write(dir.join("src/ui/a.ts"), "export const answer = 42;\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "add ui a"]);

        fs::write(dir.join("docs/readme.md"), "hello world 123\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "add docs"]);

        fs::write(dir.join("src/ui/a.ts"), "export const answer = 99;\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "update ui answer"]);

        let opened = GitRepo::open(dir).unwrap();

        // 1) 按目录路径过滤
        let ui_only = get_log_filtered(
            &opened,
            0,
            50,
            &LogFilter {
                path: Some("src/ui".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let subjects: Vec<&str> = ui_only.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, vec!["update ui answer", "add ui a"]);

        // 2) 按正则 pickaxe (-G) 过滤
        let regex_hits = get_log_filtered(
            &opened,
            0,
            50,
            &LogFilter {
                pickaxe_regex: Some("answer\\s*=\\s*[0-9]+".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let regex_subjects: Vec<&str> = regex_hits
            .commits
            .iter()
            .map(|c| c.subject.as_str())
            .collect();
        assert_eq!(regex_subjects, vec!["update ui answer", "add ui a"]);

        // 3) 拒绝目录穿越路径
        let bad = get_log_filtered(
            &opened,
            0,
            10,
            &LogFilter {
                path: Some("../escape".into()),
                ..Default::default()
            },
        );
        assert!(bad.is_err());
    }

    #[test]
    fn repo_identity_gitignore_and_hooks() {
        let t = repo();
        let dir = t.path();
        let opened = GitRepo::open(dir).unwrap();

        // 1) 仓库局部身份设置与清除
        let updated = set_repo_identity(&opened, Some("Local Dev"), Some("local@example.com")).unwrap();
        assert_eq!(updated.local_name.as_deref(), Some("Local Dev"));
        assert_eq!(updated.local_email.as_deref(), Some("local@example.com"));
        assert_eq!(updated.effective_name.as_deref(), Some("Local Dev"));

        let cleared = set_repo_identity(&opened, None, None).unwrap();
        assert!(cleared.local_name.is_none());
        assert!(cleared.local_email.is_none());

        // 2) .gitignore 读写
        let before = read_gitignore(&opened).unwrap();
        assert!(!before.exists);
        write_gitignore(&opened, "node_modules/\n.env\n").unwrap();
        let after = read_gitignore(&opened).unwrap();
        assert!(after.exists);
        assert_eq!(after.content, "node_modules/\n.env\n");

        // 3) Hooks 默认目录与 core.hooksPath 切换
        let custom_hooks = dir.join(".githooks");
        fs::create_dir_all(&custom_hooks).unwrap();
        fs::write(custom_hooks.join("pre-commit"), "#!/bin/sh\necho ok\n").unwrap();
        fs::write(custom_hooks.join("commit-msg.sample"), "#!/bin/sh\n").unwrap();
        git(dir, &["config", "--local", "core.hooksPath", ".githooks"]);

        let info = list_repo_hooks(&opened).unwrap();
        assert_eq!(info.configured_path.as_deref(), Some(".githooks"));
        assert!(info.dir_exists);
        assert!(info.hooks.iter().any(|h| h.name == "pre-commit" && !h.is_sample));
        assert!(info
            .hooks
            .iter()
            .any(|h| h.name == "commit-msg.sample" && h.is_sample && !h.enabled));

        let preview = read_hook_preview(&opened, "pre-commit").unwrap();
        assert!(preview.contains("echo ok"));
        assert!(read_hook_preview(&opened, "../evil").is_err());
    }

    #[test]
    fn prune_candidates_and_batch_delete() {
        let t = repo();
        let dir = t.path();
        fs::write(dir.join("a.txt"), "v1\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "init"]);

        // 1) 已合入的分支 feat/merged
        git(dir, &["switch", "-c", "feat/merged"]);
        fs::write(dir.join("m.txt"), "merged\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "merged work"]);
        let main_branch = git(dir, &["branch", "--list", "main", "master"])
            .trim()
            .trim_start_matches("* ")
            .to_string();
        git(dir, &["switch", &main_branch]);
        git(dir, &["merge", "--no-ff", "feat/merged", "-m", "merge feat/merged"]);

        // 2) 未合入的分支 feat/wip（不应出现在已合入候选里）
        git(dir, &["switch", "-c", "feat/wip"]);
        fs::write(dir.join("wip.txt"), "wip\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "wip work"]);
        git(dir, &["switch", &main_branch]);

        let opened = GitRepo::open(dir).unwrap();
        let list = list_prune_candidates(&opened).unwrap();
        assert_eq!(list.base_ref, main_branch);
        assert!(list
            .candidates
            .iter()
            .any(|c| c.name == "feat/merged" && c.reason == "merged" && !c.unmerged));
        assert!(!list.candidates.iter().any(|c| c.name == "feat/wip"));
        assert!(!list.candidates.iter().any(|c| c.name == main_branch));

        // 3) 批量删除：feat/merged 成功，不存在的分支记入 failed，互不影响
        let res = delete_branches(
            &opened,
            &["feat/merged".into(), "no-such-branch".into()],
            false,
        )
        .unwrap();
        assert_eq!(res.deleted, vec!["feat/merged".to_string()]);
        assert_eq!(res.failed.len(), 1);
        assert_eq!(res.failed[0].name, "no-such-branch");
    }

    #[test]
    fn file_blame_porcelain_and_previous_rev() {
        let t = repo();
        let dir = t.path();
        fs::write(dir.join("hello.txt"), "line1\nline2\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "first commit"]);
        let c1 = git(dir, &["rev-parse", "HEAD"]).trim().to_string();

        fs::write(dir.join("hello.txt"), "line1\nline2 edited\nline3\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "second commit"]);
        let c2 = git(dir, &["rev-parse", "HEAD"]).trim().to_string();

        let opened = GitRepo::open(dir).unwrap();
        let blame = get_file_blame(&opened, "hello.txt", None).unwrap();
        assert_eq!(blame.lines.len(), 3);
        assert_eq!(blame.lines[0].commit_id, c1);
        assert_eq!(blame.lines[0].summary, "first commit");
        assert_eq!(blame.lines[0].content, "line1");
        assert_eq!(blame.lines[1].commit_id, c2);
        assert_eq!(blame.lines[1].summary, "second commit");
        assert_eq!(blame.lines[1].previous_commit.as_deref(), Some(c1.as_str()));
        assert_eq!(blame.lines[2].content, "line3");

        // 追溯父修订 c1
        let prev = get_file_blame(&opened, "hello.txt", Some(&c1)).unwrap();
        assert_eq!(prev.lines.len(), 2);
        assert_eq!(prev.lines[1].content, "line2");

        // 拒绝非法路径
        assert!(get_file_blame(&opened, "../escape.txt", None).is_err());
    }

    #[test]
    fn list_and_sync_submodules() {
        // 无子模块的普通仓库应直接返回空列表
        let plain = repo();
        let plain_repo = GitRepo::open(plain.path()).unwrap();
        assert!(list_submodules(&plain_repo).unwrap().is_empty());

        // 构造真实本地子模块仓库并添加到父仓库
        let sub_tmp = repo();
        fs::write(sub_tmp.path().join("lib.rs"), "pub fn hi() {}\n").unwrap();
        git(sub_tmp.path(), &["add", "."]);
        git(sub_tmp.path(), &["commit", "-m", "sub init"]);

        let parent = repo();
        fs::write(parent.path().join("README.md"), "# parent\n").unwrap();
        git(parent.path(), &["add", "."]);
        git(parent.path(), &["commit", "-m", "parent init"]);

        let sub_url = sub_tmp.path().to_string_lossy().to_string();
        git(
            parent.path(),
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                &sub_url,
                "deps/sub",
            ],
        );
        git(parent.path(), &["commit", "-m", "add submodule"]);

        let opened = GitRepo::open(parent.path()).unwrap();
        let subs = list_submodules(&opened).unwrap();
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].path, "deps/sub");
        assert_eq!(subs[0].status, "clean");
        assert!(subs[0].url.is_some());
        assert_eq!(subs[0].short_id.len(), 7);

        // sync 与非法路径校验
        assert!(submodule_sync(&opened, Some("deps/sub")).is_ok());
        assert!(submodule_update(&opened, Some("../evil"), true, true).is_err());
    }
}

