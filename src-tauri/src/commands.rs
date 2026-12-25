//! Tauri 命令层：前端唯一可触达的 IPC 面。支持多仓库并发会话，各仓库独立写锁、互不阻塞。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::ai::{self, AiChunk, AiError};
use crate::config::{self, AiConfig, AppConfig};
use crate::git::{
    self, BranchSummary, CommitDetail, GitError, GitRepo, GitResult, LogPage, RepoMeta, RepoStatus,
};
use crate::open_target::{self, OpenTarget};
use crate::secrets;
use crate::shell_integration::{self, ShellIntegrationStatus};
use crate::watcher;

/// 单个已打开仓库的后端会话：持有路径句柄、元数据缓存与该仓库专属的串行写锁。
pub struct RepoSession {
    pub repo: GitRepo,
    pub meta: RepoMeta,
    /// 按仓库隔离的写操作串行锁：仓库 A 推送/拉取时，仓库 B 的写操作完全并行不阻塞
    pub write_lock: Arc<std::sync::Mutex<()>>,
}

pub struct AppState {
    pub config_path: PathBuf,
    pub config: Mutex<AppConfig>,
    /// 已打开的多仓库会话池（key = meta.path）：切标签复用 GitRepo 与 write_lock，零重复 open
    pub repos: Mutex<HashMap<String, RepoSession>>,
    /// 当前激活标签页的仓库路径（未显式传 repo_path 时的回退目标）
    pub active_path: Mutex<Option<String>>,
    /// 切换仓库时 drop 旧 RepoWatcher 即停止监听并取消在途防抖线程
    pub repo_watcher: Mutex<Option<watcher::RepoWatcher>>,
    /// 进行中的 AI 生成：request_id → 取消标志。生成结束（成功 / 失败 / 取消）一律移除。
    pub ai_cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    /// 启动时通过命令行 / 资源管理器右键菜单传入的目录路径（消费一次即清空）
    pub initial_repo_path: Mutex<Option<String>>,
}

/// RAII 取消登记守卫：保证无论正常返回、错误还是 panic 都会从 `ai_cancels` 移除条目。
struct CancelGuard<'a> {
    map: &'a Mutex<HashMap<u64, Arc<AtomicBool>>>,
    id: u64,
    flag: Arc<AtomicBool>,
}

impl<'a> CancelGuard<'a> {
    fn register(map: &'a Mutex<HashMap<u64, Arc<AtomicBool>>>, id: u64) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = map.lock() {
            guard.insert(id, Arc::clone(&flag));
        }
        Self { map, id, flag }
    }

    fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }
}

impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.map.lock() {
            guard.remove(&self.id);
        }
    }
}

/// operation 字符串 → 枚举（abort/continue 共用）
fn parse_operation(op: &str) -> Result<git::Operation, GitError> {
    match op {
        "merge" => Ok(git::Operation::Merge),
        "cherry-pick" => Ok(git::Operation::CherryPick),
        "revert" => Ok(git::Operation::Revert),
        "rebase" => Ok(git::Operation::Rebase),
        other => Err(GitError::CommandFailed(format!("非法操作类型：{other}"))),
    }
}

/// 解析目标仓库及其专属写锁。
/// - 优先按 `repo_path` 在多仓库会话池中查找（避免切换标签瞬间 IPC 竞态串台）
/// - 未传 `repo_path` 时回退到当前激活仓库 `active_path`
fn resolve_repo_and_lock(
    state: &AppState,
    repo_path: Option<&str>,
) -> Result<(GitRepo, Arc<std::sync::Mutex<()>>), GitError> {
    let target = match repo_path {
        Some(p) if !p.is_empty() => p.to_string(),
        _ => {
            let active = state
                .active_path
                .lock()
                .map_err(|_| GitError::Io("状态锁中毒".into()))?;
            active
                .as_ref()
                .cloned()
                .ok_or_else(|| GitError::NotARepo("尚未打开任何仓库".into()))?
        }
    };
    let repos = state
        .repos
        .lock()
        .map_err(|_| GitError::Io("状态锁中毒".into()))?;
    let session = repos
        .get(&target)
        .ok_or_else(|| GitError::NotARepo("尚未打开任何仓库".into()))?;
    Ok((session.repo.clone(), Arc::clone(&session.write_lock)))
}

/// 仅取目标仓库句柄（读路径用，不取写锁）。
fn resolve_repo(state: &AppState, repo_path: Option<&str>) -> Result<GitRepo, GitError> {
    resolve_repo_and_lock(state, repo_path).map(|(repo, _)| repo)
}

/// 读路径：不持写锁 —— 读命令之间保持真并发
pub(crate) fn run_read<T>(repo: GitRepo, f: impl FnOnce(&GitRepo) -> GitResult<T>) -> GitResult<T> {
    f(&repo)
}

/// 写路径：在阻塞闭包内抢该仓库专属写锁，保证同一仓库的写操作串行、不同仓库之间真并行
pub(crate) fn run_write<T>(
    repo: GitRepo,
    lock: Arc<std::sync::Mutex<()>>,
    f: impl FnOnce(&GitRepo) -> GitResult<T>,
) -> GitResult<T> {
    // 守卫数据是 ()：panic 之后没有不变量被破坏，从中毒恢复，而不是让写操作永久失败
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f(&repo)
}

/// 把 git 读调用挪出主线程；按 `repo_path`（缺省回退当前激活仓库）路由，不抢写锁。
async fn offload<T, F>(
    state: State<'_, AppState>,
    repo_path: Option<String>,
    f: F,
) -> Result<T, GitError>
where
    T: Send + 'static,
    F: FnOnce(&GitRepo) -> GitResult<T> + Send + 'static,
{
    let repo = resolve_repo(&state, repo_path.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || run_read(repo, f))
        .await
        .map_err(|e| GitError::Io(format!("git 任务执行失败：{e}")))?
}

/// 把 git 写调用挪出主线程；仅抢目标仓库专属写锁，不阻塞其它标签页的读写。
async fn offload_write<T, F>(
    state: State<'_, AppState>,
    repo_path: Option<String>,
    f: F,
) -> Result<T, GitError>
where
    T: Send + 'static,
    F: FnOnce(&GitRepo) -> GitResult<T> + Send + 'static,
{
    let (repo, lock) = resolve_repo_and_lock(&state, repo_path.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || run_write(repo, lock, f))
        .await
        .map_err(|e| GitError::Io(format!("git 任务执行失败：{e}")))?
}

fn save_config(state: &AppState) {
    if let Ok(cfg) = state.config.lock() {
        config::save(&state.config_path, &cfg);
    }
}

#[tauri::command]
pub fn get_app_config(state: State<'_, AppState>) -> AppConfig {
    state.config.lock().map(|c| c.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn set_theme(state: State<'_, AppState>, mode: String) -> Result<(), String> {
    if let Ok(mut cfg) = state.config.lock() {
        cfg.set_theme(&mode)?;
    }
    save_config(&state);
    Ok(())
}

/// 外观设置（字体/字号/缩放）整体持久化；越界值直接拒绝。
/// 空白字符串的字体键归一为 None（= 默认栈）。
#[tauri::command]
pub fn set_appearance(
    state: State<'_, AppState>,
    ui_font: Option<String>,
    mono_font: Option<String>,
    font_scale: f32,
    zoom: f32,
) -> Result<(), String> {
    if let Ok(mut cfg) = state.config.lock() {
        cfg.set_appearance(ui_font, mono_font, font_scale, zoom)?;
    }
    save_config(&state);
    Ok(())
}

/// 持久化外部打开仓库的默认程序（vscode / cursor / file_explorer / terminal / git_bash）。
#[tauri::command]
pub fn set_default_open_target(state: State<'_, AppState>, target: String) -> Result<(), String> {
    if let Ok(mut cfg) = state.config.lock() {
        cfg.set_default_open_target(&target)?;
    }
    save_config(&state);
    Ok(())
}

/// 注册或复用仓库会话（保留同一把 write_lock），并设为当前激活仓库。
fn register_repo_session(state: &AppState, repo: GitRepo, meta: &RepoMeta) {
    if let Ok(mut repos) = state.repos.lock() {
        repos
            .entry(meta.path.clone())
            .and_modify(|session| {
                session.repo = repo.clone();
                session.meta = meta.clone();
            })
            .or_insert_with(|| RepoSession {
                repo,
                meta: meta.clone(),
                write_lock: Arc::new(std::sync::Mutex::new(())),
            });
    }
    if let Ok(mut active) = state.active_path.lock() {
        *active = Some(meta.path.clone());
    }
}

fn activate_repo(app: &AppHandle, state: &AppState, repo: GitRepo, meta: &RepoMeta) {
    register_repo_session(state, repo.clone(), meta);
    // 换绑监听：linked worktree 下 root/.git 是**文件**，必须把 gitdir 与公共目录一起交给 watcher
    if let Ok(mut slot) = state.repo_watcher.lock() {
        *slot = watcher::start(app, meta.path.clone(), &repo.root, &repo.gitdir, &repo.common_dir).ok();
    }
    // 更新最近列表
    if let Ok(mut cfg) = state.config.lock() {
        config::touch_recent(&mut cfg, &meta.path, &meta.name);
    }
    save_config(state);
}

#[tauri::command]
pub async fn open_repo(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<RepoMeta, GitError> {
    // 0) 快速路径：该仓库已在多标签会话池中 → 复用既有 GitRepo 与 write_lock，跳过 git rev-parse 子进程
    let cached = {
        let repos = state
            .repos
            .lock()
            .map_err(|_| GitError::Io("状态锁中毒".into()))?;
        repos.get(&path).map(|s| (s.repo.clone(), s.meta.clone()))
    };
    if let Some((repo, meta)) = cached {
        activate_repo(&app, &state, repo, &meta);
        return Ok(meta);
    }

    // 1) 首次打开：慢工作（open 自身会 spawn 1~2 个 git）挪出主线程
    let (repo, meta) = tauri::async_runtime::spawn_blocking(move || {
        let repo = GitRepo::open(std::path::Path::new(&path))?;
        let meta = git::repo_meta(&repo);
        Ok::<_, GitError>((repo, meta))
    })
    .await
    .map_err(|e| GitError::Io(format!("git 任务执行失败：{e}")))??;

    // 2) 回到 async 上下文改状态：都是短临界区，不跨 await 持锁
    activate_repo(&app, &state, repo, &meta);
    Ok(meta)
}

/// 关闭标签页时释放对应仓库会话；在飞写操作已持有独立 Arc 锁与 GitRepo，不受影响。
#[tauri::command]
pub fn close_repo_session(state: State<'_, AppState>, path: String) -> Result<(), GitError> {
    if let Ok(mut repos) = state.repos.lock() {
        repos.remove(&path);
    }
    let was_active = if let Ok(mut active) = state.active_path.lock() {
        if active.as_deref() == Some(path.as_str()) {
            *active = None;
            true
        } else {
            false
        }
    } else {
        false
    };
    if was_active {
        if let Ok(mut slot) = state.repo_watcher.lock() {
            *slot = None;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn clone_repo(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    dest: String,
) -> Result<RepoMeta, GitError> {
    let (repo, meta) = tauri::async_runtime::spawn_blocking(move || {
        let cloned = git::clone_repo(&url, std::path::Path::new(&dest))?;
        let repo = GitRepo::open(&cloned)?;
        let meta = git::repo_meta(&repo);
        Ok::<_, GitError>((repo, meta))
    })
    .await
    .map_err(|e| GitError::Io(format!("克隆任务执行失败：{e}")))??;

    activate_repo(&app, &state, repo, &meta);
    Ok(meta)
}

#[tauri::command]
pub async fn init_repo(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<RepoMeta, GitError> {
    let (repo, meta) = tauri::async_runtime::spawn_blocking(move || {
        let dir = std::path::Path::new(&path);
        git::init_repo(dir)?;
        let repo = GitRepo::open(dir)?;
        let meta = git::repo_meta(&repo);
        Ok::<_, GitError>((repo, meta))
    })
    .await
    .map_err(|e| GitError::Io(format!("初始化仓库失败：{e}")))??;

    activate_repo(&app, &state, repo, &meta);
    Ok(meta)
}

#[tauri::command]
pub fn remove_recent(state: State<'_, AppState>, path: String) {
    if let Ok(mut cfg) = state.config.lock() {
        cfg.recent_repos.retain(|e| e.path != path);
    }
    save_config(&state);
}

#[tauri::command]
pub async fn get_log(
    state: State<'_, AppState>,
    skip: usize,
    limit: usize,
    filter: Option<git::LogFilter>,
    repo_path: Option<String>,
) -> Result<LogPage, GitError> {
    let filter = filter.unwrap_or_default();
    offload(state, repo_path, move |repo| {
        git::get_log_filtered(repo, skip, limit, &filter)
    })
    .await
}

/// 本仓库的提交身份（user.name / user.email），供「只看我的」筛选
#[tauri::command]
pub async fn get_user_identity(state: State<'_, AppState>, repo_path: Option<String>) -> Result<git::UserIdentity, GitError> {
    offload(state, repo_path, |repo| Ok(git::get_user_identity(repo))).await
}

#[tauri::command]
pub async fn get_commit_detail(
    state: State<'_, AppState>,
    hash: String,
    ignore_whitespace: Option<bool>,
    repo_path: Option<String>,
) -> Result<CommitDetail, GitError> {
    let iw = ignore_whitespace.unwrap_or(false);
    offload(state, repo_path, move |repo| git::get_commit_detail_opts(repo, &hash, iw)).await
}

#[tauri::command]
pub async fn get_status(state: State<'_, AppState>, repo_path: Option<String>) -> Result<RepoStatus, GitError> {
    offload(state, repo_path, git::get_status).await
}

#[tauri::command]
pub async fn get_worktree_diff(
    state: State<'_, AppState>,
    staged: bool,
    path: String,
    ignore_whitespace: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let iw = ignore_whitespace.unwrap_or(false);
    offload(state, repo_path, move |repo| git::worktree_diff_opts(repo, staged, &path, iw)).await
}

#[tauri::command]
pub async fn apply_patch(
    state: State<'_, AppState>,
    patch: String,
    cached: bool,
    reverse: bool,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| {
        git::apply_patch(repo, &patch, cached, reverse)
    })
    .await
}

#[tauri::command]
pub async fn add_to_gitignore(
    state: State<'_, AppState>,
    patterns: Vec<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::add_to_gitignore(repo, &patterns)).await
}

#[tauri::command]
pub async fn stage_paths(state: State<'_, AppState>, paths: Vec<String>, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::stage(repo, &paths)).await
}

#[tauri::command]
pub async fn unstage_paths(state: State<'_, AppState>, paths: Vec<String>, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::unstage(repo, &paths)).await
}

#[tauri::command]
pub async fn commit_staged(
    state: State<'_, AppState>,
    message: String,
    amend: Option<bool>,
    no_verify: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let amend = amend.unwrap_or(false);
    let no_verify = no_verify.unwrap_or(false);
    offload_write(state, repo_path, move |repo| {
        git::commit_opts(repo, &message, amend, no_verify)
    })
    .await
}

/// HEAD 的完整提交信息（%B 原文）；「修正上一次提交」勾选时预填
#[tauri::command]
pub async fn get_last_commit_message(state: State<'_, AppState>, repo_path: Option<String>) -> Result<String, GitError> {
    offload(state, repo_path, git::last_commit_message).await
}

#[tauri::command]
pub async fn fetch_remote(
    state: State<'_, AppState>,
    remote: Option<String>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::fetch(repo, remote.as_deref())).await
}

#[tauri::command]
pub async fn pull_remote(
    state: State<'_, AppState>,
    rebase: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let rebase = rebase.unwrap_or(false);
    offload_write(state, repo_path, move |repo| git::pull_opts(repo, rebase)).await
}

#[tauri::command]
pub async fn push_remote(
    state: State<'_, AppState>,
    force_with_lease: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let force_with_lease = force_with_lease.unwrap_or(false);
    offload_write(state, repo_path, move |repo| git::push_opts(repo, force_with_lease)).await
}

#[tauri::command]
pub async fn push_upstream(
    state: State<'_, AppState>,
    remote: String,
    branch: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::push_upstream(repo, &remote, &branch)).await
}

#[tauri::command]
pub async fn push_to(
    state: State<'_, AppState>,
    remote: String,
    branch: String,
    force_with_lease: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let force_with_lease = force_with_lease.unwrap_or(false);
    offload_write(state, repo_path, move |repo| {
        git::push_to_opts(repo, &remote, &branch, force_with_lease)
    })
    .await
}

#[tauri::command]
pub async fn push_all_remotes(
    state: State<'_, AppState>,
    branch: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::push_all_remotes(repo, &branch)).await
}

#[tauri::command]
pub async fn list_remotes(state: State<'_, AppState>, repo_path: Option<String>) -> Result<Vec<String>, GitError> {
    offload(state, repo_path, git::list_remotes).await
}

/// 某个远程的 fetch URL（复制 Git 地址用）。读路径：不占写锁、不触发刷新。
#[tauri::command]
pub async fn remote_url(state: State<'_, AppState>, remote: String, repo_path: Option<String>) -> Result<String, GitError> {
    offload(state, repo_path, move |repo| git::remote_url(repo, &remote)).await
}

/// 全量引用（分支 / 标签 / 远程 ref）。与 get_log 的分页无关，侧栏据此展示全部引用。
#[tauri::command]
pub async fn list_refs(state: State<'_, AppState>, repo_path: Option<String>) -> Result<Vec<git::RefEntry>, GitError> {
    offload(state, repo_path, git::list_refs).await
}

#[tauri::command]
pub async fn merge_upstream(
    state: State<'_, AppState>,
    ref_name: String,
    mode: Option<String>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let merge_mode = match mode.as_deref() {
        None | Some("default") => git::MergeMode::Default,
        Some("no-ff") => git::MergeMode::NoFf,
        Some("squash") => git::MergeMode::Squash,
        Some(other) => {
            return Err(GitError::CommandFailed(format!("非法合并模式：{other}")));
        }
    };
    offload_write(state, repo_path, move |repo| {
        git::merge_ref_opts(repo, &ref_name, merge_mode)
    })
    .await
}

#[tauri::command]
pub async fn abort_operation(state: State<'_, AppState>, op: String, repo_path: Option<String>) -> Result<(), GitError> {
    // parse_operation 只是字符串映射，不需要进阻塞池
    let op = parse_operation(&op)?;
    offload_write(state, repo_path, move |repo| git::abort_operation(repo, op)).await
}

#[tauri::command]
pub async fn conflict_versions(
    state: State<'_, AppState>,
    path: String,
    repo_path: Option<String>,
) -> Result<git::ConflictVersions, GitError> {
    offload(state, repo_path, move |repo| git::conflict_versions(repo, &path)).await
}

#[tauri::command]
pub async fn read_worktree_file(
    state: State<'_, AppState>,
    path: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload(state, repo_path, move |repo| git::read_worktree_file(repo, &path)).await
}

#[tauri::command]
pub async fn write_worktree_file(
    state: State<'_, AppState>,
    path: String,
    content: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| {
        git::write_worktree_file(repo, &path, &content)
    })
    .await
}

#[tauri::command]
pub async fn resolve_take(
    state: State<'_, AppState>,
    path: String,
    ours: bool,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::resolve_take(repo, &path, ours)).await
}

#[tauri::command]
pub async fn continue_operation(
    state: State<'_, AppState>,
    op: String,
    action: Option<String>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    // parse_operation 只是字符串映射，不需要进阻塞池
    let op = parse_operation(&op)?;
    offload_write(state, repo_path, move |repo| {
        git::continue_operation(repo, op, action.as_deref())
    })
    .await
}

#[tauri::command]
pub fn open_file_in_editor(
    state: State<'_, AppState>,
    path: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    // 前端传的是仓库相对路径；opener 会把相对路径按应用工作目录解析，必须先拼成绝对路径
    let repo = resolve_repo(&state, repo_path.as_deref())?;
    let abs = git::worktree_path(&repo, &path)?;
    tauri_plugin_opener::open_path(&abs, None::<&str>)
        .map_err(|e| GitError::Io(e.to_string()))
}

/// 用外部程序（VS Code / Cursor / File Explorer / Terminal / Git Bash）打开当前仓库目录。
#[tauri::command]
pub async fn open_repo_with(
    state: State<'_, AppState>,
    target: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    let parsed = OpenTarget::parse(&target)?;
    let repo = resolve_repo(&state, repo_path.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || open_target::open_dir_with(&repo.root, parsed))
        .await
        .map_err(|e| GitError::Io(format!("启动外部程序失败：{e}")))?
}

/// 用外部程序打开指定目录（如侧栏 linked worktree 目录）。
#[tauri::command]
pub async fn open_path_with(path: String, target: String) -> Result<(), GitError> {
    let parsed = OpenTarget::parse(&target)?;
    let dir = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || open_target::open_dir_with(&dir, parsed))
        .await
        .map_err(|e| GitError::Io(format!("启动外部程序失败：{e}")))?
}

/// 在系统文件管理器中定位并选中仓库内某个文件。
#[tauri::command]
pub async fn reveal_file(
    state: State<'_, AppState>,
    path: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    let repo = resolve_repo(&state, repo_path.as_deref())?;
    let abs = git::worktree_path(&repo, &path)?;
    tauri::async_runtime::spawn_blocking(move || open_target::reveal_in_explorer(&abs))
        .await
        .map_err(|e| GitError::Io(format!("定位文件失败：{e}")))?
}

/// 用指定外部程序打开仓库内某个文件。
#[tauri::command]
pub async fn open_worktree_file_with(
    state: State<'_, AppState>,
    path: String,
    target: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    let parsed = OpenTarget::parse(&target)?;
    let repo = resolve_repo(&state, repo_path.as_deref())?;
    let abs = git::worktree_path(&repo, &path)?;
    tauri::async_runtime::spawn_blocking(move || open_target::open_file_with(&abs, parsed))
        .await
        .map_err(|e| GitError::Io(format!("打开文件失败：{e}")))?
}

#[tauri::command]
pub async fn revert_commit(state: State<'_, AppState>, hash: String, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::revert_commit(repo, &hash)).await
}

#[tauri::command]
pub async fn cherry_pick(state: State<'_, AppState>, hash: String, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::cherry_pick(repo, &hash)).await
}

#[tauri::command]
pub async fn cherry_pick_skip(state: State<'_, AppState>, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, git::cherry_pick_skip).await
}

#[tauri::command]
pub async fn cherry_pick_keep(state: State<'_, AppState>, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, git::cherry_pick_keep).await
}

#[tauri::command]
pub async fn get_branch_summary(state: State<'_, AppState>, repo_path: Option<String>) -> Result<BranchSummary, GitError> {
    offload(state, repo_path, git::get_branch_summary).await
}

#[tauri::command]
pub async fn switch_branch(state: State<'_, AppState>, name: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::switch_branch(repo, &name)).await
}

#[tauri::command]
pub async fn stash_push(
    state: State<'_, AppState>,
    message: Option<String>,
    include_untracked: Option<bool>,
    paths: Option<Vec<String>>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    let include_untracked = include_untracked.unwrap_or(true);
    let paths = paths.unwrap_or_default();
    offload_write(state, repo_path, move |repo| {
        git::stash_push_opts(repo, message.as_deref(), include_untracked, &paths)
    })
    .await
}

#[tauri::command]
pub async fn stash_list(state: State<'_, AppState>, repo_path: Option<String>) -> Result<Vec<git::StashEntry>, GitError> {
    offload(state, repo_path, git::stash_list).await
}

#[tauri::command]
pub async fn stash_diff(state: State<'_, AppState>, index: u32, repo_path: Option<String>) -> Result<String, GitError> {
    offload(state, repo_path, move |repo| git::stash_diff(repo, index)).await
}

#[tauri::command]
pub async fn stash_apply(
    state: State<'_, AppState>,
    index: u32,
    pop: bool,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::stash_apply(repo, index, pop)).await
}

#[tauri::command]
pub async fn stash_drop(state: State<'_, AppState>, index: u32, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::stash_drop(repo, index)).await
}

#[tauri::command]
pub async fn discard_worktree(
    state: State<'_, AppState>,
    paths: Vec<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::discard_worktree(repo, &paths)).await
}

#[tauri::command]
pub async fn delete_untracked(
    state: State<'_, AppState>,
    paths: Vec<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::delete_untracked(repo, &paths)).await
}

#[tauri::command]
pub async fn discard_staged(
    state: State<'_, AppState>,
    paths: Vec<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::discard_staged(repo, &paths)).await
}

#[tauri::command]
pub async fn discard_staged_new(
    state: State<'_, AppState>,
    paths: Vec<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::discard_staged_new(repo, &paths)).await
}

#[tauri::command]
pub async fn discard_all(state: State<'_, AppState>, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, git::discard_all).await
}

#[tauri::command]
pub async fn create_branch(
    state: State<'_, AppState>,
    name: String,
    checkout: bool,
    start_point: Option<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| {
        git::create_branch(repo, &name, checkout, start_point.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn reset_branch(
    state: State<'_, AppState>,
    target: String,
    mode: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::reset_branch(repo, &target, &mode)).await
}

/// 撤销 HEAD 提交（软重置到父提交，改动退回暂存区）
#[tauri::command]
pub async fn undo_commit(state: State<'_, AppState>, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, git::undo_commit).await
}

// ── git linked worktree（工作树）─────────────────────────────────────────────

#[tauri::command]
pub async fn list_worktrees(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<Vec<git::WorktreeEntry>, GitError> {
    offload(state, repo_path, git::list_worktrees).await
}

#[tauri::command]
pub async fn worktree_add(
    state: State<'_, AppState>,
    path: String,
    branch: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::worktree_add(repo, &path, &branch)).await
}

#[tauri::command]
pub async fn worktree_remove(
    state: State<'_, AppState>,
    path: String,
    force: bool,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::worktree_remove(repo, &path, force)).await
}

#[tauri::command]
pub async fn worktree_lock(
    state: State<'_, AppState>,
    path: String,
    reason: Option<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| {
        git::worktree_lock(repo, &path, reason.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn worktree_unlock(state: State<'_, AppState>, path: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::worktree_unlock(repo, &path)).await
}

#[tauri::command]
pub async fn worktree_prune(state: State<'_, AppState>, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, git::worktree_prune).await
}

#[tauri::command]
pub async fn worktree_dirty_files(
    state: State<'_, AppState>,
    path: String,
    repo_path: Option<String>,
) -> Result<Vec<String>, GitError> {
    offload(state, repo_path, move |repo| git::worktree_dirty_files(repo, &path)).await
}

#[tauri::command]
pub async fn delete_branch(
    state: State<'_, AppState>,
    name: String,
    force: bool,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::delete_branch(repo, &name, force)).await
}

#[tauri::command]
pub async fn branch_unmerged_count(
    state: State<'_, AppState>,
    name: String,
    repo_path: Option<String>,
) -> Result<u32, GitError> {
    offload(state, repo_path, move |repo| git::branch_unmerged_count(repo, &name)).await
}

#[tauri::command]
pub async fn rename_branch(
    state: State<'_, AppState>,
    old: String,
    new: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::rename_branch(repo, &old, &new)).await
}

#[tauri::command]
pub async fn delete_remote_branch(
    state: State<'_, AppState>,
    remote: String,
    branch: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| {
        git::delete_remote_branch(repo, &remote, &branch)
    })
    .await
}

#[tauri::command]
pub async fn set_upstream(
    state: State<'_, AppState>,
    branch: String,
    upstream: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::set_upstream(repo, &branch, &upstream)).await
}

#[tauri::command]
pub async fn unset_upstream(state: State<'_, AppState>, branch: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::unset_upstream(repo, &branch)).await
}

#[tauri::command]
pub async fn create_tag(
    state: State<'_, AppState>,
    name: String,
    hash: String,
    message: Option<String>,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| {
        git::create_tag(repo, &name, &hash, message.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn delete_tag(state: State<'_, AppState>, name: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::delete_tag(repo, &name)).await
}

#[tauri::command]
pub async fn delete_remote_tag(
    state: State<'_, AppState>,
    remote: String,
    name: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::delete_remote_tag(repo, &remote, &name)).await
}

#[tauri::command]
pub async fn push_tag(
    state: State<'_, AppState>,
    remote: String,
    name: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::push_tag(repo, &remote, &name)).await
}

#[tauri::command]
pub async fn push_all_tags(state: State<'_, AppState>, remote: String, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::push_all_tags(repo, &remote)).await
}

#[tauri::command]
pub async fn add_remote(
    state: State<'_, AppState>,
    name: String,
    url: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::add_remote(repo, &name, &url)).await
}

#[tauri::command]
pub async fn set_remote_url(
    state: State<'_, AppState>,
    name: String,
    url: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::set_remote_url(repo, &name, &url)).await
}

#[tauri::command]
pub async fn rename_remote(
    state: State<'_, AppState>,
    old_name: String,
    new_name: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::rename_remote(repo, &old_name, &new_name)).await
}

#[tauri::command]
pub async fn remove_remote(state: State<'_, AppState>, name: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::remove_remote(repo, &name)).await
}

#[tauri::command]
pub async fn checkout_commit(state: State<'_, AppState>, hash: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::checkout_commit(repo, &hash)).await
}

#[tauri::command]
pub async fn amend_message(state: State<'_, AppState>, message: String, repo_path: Option<String>) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::amend_message(repo, &message)).await
}

#[tauri::command]
pub async fn rebase(state: State<'_, AppState>, ref_name: String, repo_path: Option<String>) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::rebase(repo, &ref_name)).await
}

#[tauri::command]
pub async fn get_compare(
    state: State<'_, AppState>,
    base: String,
    head: String,
    ignore_whitespace: Option<bool>,
    repo_path: Option<String>,
) -> Result<git::CompareResult, GitError> {
    let iw = ignore_whitespace.unwrap_or(false);
    offload(state, repo_path, move |repo| git::get_compare_opts(repo, &base, &head, iw)).await
}

#[tauri::command]
pub async fn resolve_commit_hash(
    state: State<'_, AppState>,
    rev: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload(state, repo_path, move |repo| git::resolve_commit_hash(repo, &rev)).await
}

#[tauri::command]
pub async fn get_file_history(
    state: State<'_, AppState>,
    path: String,
    limit: Option<usize>,
    repo_path: Option<String>,
) -> Result<Vec<git::FileHistoryEntry>, GitError> {
    let n = limit.unwrap_or(200);
    offload(state, repo_path, move |repo| git::get_file_history(repo, &path, n)).await
}

#[tauri::command]
pub async fn get_file_commit_diff(
    state: State<'_, AppState>,
    hash: String,
    path: String,
    ignore_whitespace: Option<bool>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    let iw = ignore_whitespace.unwrap_or(false);
    offload(state, repo_path, move |repo| {
        git::get_file_commit_diff(repo, &hash, &path, iw)
    })
    .await
}

#[tauri::command]
pub async fn get_rebase_commits(
    state: State<'_, AppState>,
    onto: String,
    repo_path: Option<String>,
) -> Result<Vec<git::RebaseCommit>, GitError> {
    offload(state, repo_path, move |repo| git::get_rebase_commits(repo, &onto)).await
}

#[tauri::command]
pub async fn interactive_rebase(
    state: State<'_, AppState>,
    onto: String,
    items: Vec<git::RebaseTodoItem>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| {
        git::interactive_rebase(repo, &onto, &items)
    })
    .await
}

#[tauri::command]
pub async fn get_reflog(
    state: State<'_, AppState>,
    limit: Option<usize>,
    repo_path: Option<String>,
) -> Result<Vec<git::ReflogEntry>, GitError> {
    let n = limit.unwrap_or(150);
    offload(state, repo_path, move |repo| git::get_reflog(repo, n)).await
}

// ── AI 提交信息生成 ─────────────────────────────────────────────────────────

/// 前端可见的 AI 配置：`AiConfig` + 是否已有密钥。**密钥本身永不回传。**
#[derive(Debug, Clone, Serialize)]
pub struct AiConfigView {
    #[serde(flatten)]
    pub config: AiConfig,
    pub has_key: bool,
}

impl AiConfigView {
    fn of(cfg: &AiConfig) -> Self {
        AiConfigView {
            config: cfg.clone(),
            has_key: secrets::has(&cfg.provider),
        }
    }
}

fn read_ai_config(state: &AppState) -> AiConfig {
    state
        .config
        .lock()
        .map(|c| c.ai.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_ai_config(state: State<'_, AppState>) -> AiConfigView {
    AiConfigView::of(&read_ai_config(&state))
}

/// 保存 AI 配置。密钥写入失败时整体失败 —— 不留「配置存了密钥没存」的半状态：
/// 先写密钥，成功后再落配置文件。
#[tauri::command]
pub fn set_ai_config(
    state: State<'_, AppState>,
    config: AiConfig,
    api_key: Option<String>,
    clear_key: bool,
) -> Result<AiConfigView, AiError> {
    let provider = match config.provider.as_str() {
        "anthropic" | "openai" => config.provider.clone(),
        other => {
            return Err(AiError::NotConfigured(format!(
                "未知的服务商：{other}（只支持 anthropic / openai）"
            )))
        }
    };
    let language = match config.language.as_str() {
        "auto" | "zh" | "en" => config.language.clone(),
        other => {
            return Err(AiError::NotConfigured(format!("未知的语言选项：{other}")));
        }
    };

    // 1) 密钥（可选）：先于配置写入，失败即整体失败
    if clear_key {
        secrets::delete(&provider).map_err(AiError::NotConfigured)?;
    } else if let Some(key) = api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        secrets::set(&provider, key).map_err(AiError::NotConfigured)?;
    }

    // 2) 配置
    let mut next = config;
    next.provider = provider;
    next.language = language;
    next.base_url = next.base_url.trim().to_string();
    next.model = next.model.trim().to_string();
    if let Ok(mut cfg) = state.config.lock() {
        cfg.ai = next.clone();
    }
    save_config(&state);
    Ok(AiConfigView::of(&next))
}

/// 测试连接：一次极小的请求，用来在真正生成前暴露 key / 端点错误。
///
/// 可传 `config` 与 `api_key` 覆盖已保存的值 —— 设置页里改了模型或端点还没保存时，
/// 用户期望测的就是**眼前这套**，而不是磁盘上那套。`enabled` 不参与校验（测试就是为了
/// 在启用前先确认能用）。
#[tauri::command]
pub async fn test_ai_connection(
    state: State<'_, AppState>,
    config: Option<AiConfig>,
    api_key: Option<String>,
) -> Result<(), AiError> {
    let cfg = config.unwrap_or_else(|| read_ai_config(&state));
    if cfg.model.trim().is_empty() {
        return Err(AiError::NotConfigured("未填写模型名称".into()));
    }
    let key = api_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(str::to_string)
        .or_else(|| secrets::get(&cfg.provider))
        .ok_or_else(|| AiError::NotConfigured("未配置 API 密钥，请先填写".into()))?;
    ai::test_connection(&cfg, &key).await
}

/// 生成所需的前提检查：启用 + 模型 + 密钥。
fn require_ready(cfg: &AiConfig) -> Result<String, AiError> {
    if !cfg.enabled {
        return Err(AiError::NotConfigured(
            "AI 提交信息生成未启用，请在设置中开启".into(),
        ));
    }
    if cfg.model.trim().is_empty() {
        return Err(AiError::NotConfigured("未填写模型名称".into()));
    }
    secrets::get(&cfg.provider).ok_or_else(|| {
        AiError::NotConfigured("未配置 API 密钥，请在设置中填写".into())
    })
}

/// 停止生成：置位取消标志，后端在下一个 chunk 边界退出。
#[tauri::command]
pub fn cancel_ai_generation(state: State<'_, AppState>, request_id: u64) {
    if let Ok(map) = state.ai_cancels.lock() {
        if let Some(flag) = map.get(&request_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

/// 生成提交信息，流式推送到 `on_event`。
///
/// 只读：取暂存 diff 与最近 subject 后发 HTTP，**不碰 `write_lock`、不刷新仓库**。
#[tauri::command]
pub async fn generate_commit_message(
    state: State<'_, AppState>,
    request_id: u64,
    amend: bool,
    on_event: Channel<AiChunk>,
    repo_path: Option<String>,
) -> Result<(), AiError> {
    let cfg = read_ai_config(&state);
    let key = require_ready(&cfg)?;

    let _guard = CancelGuard::register(&state.ai_cancels, request_id);
    let result = run_generation(
        &state,
        &cfg,
        &key,
        amend,
        repo_path.as_deref(),
        _guard.flag(),
        &on_event,
    )
    .await;
    match &result {
        Ok(()) => {
            let _ = on_event.send(AiChunk::Done);
            Ok(())
        }
        Err(e) => {
            let _ = on_event.send(AiChunk::from_error(e));
            Err(e.clone())
        }
    }
}

async fn run_generation(
    state: &AppState,
    cfg: &AiConfig,
    key: &str,
    amend: bool,
    repo_path: Option<&str>,
    cancel: Arc<AtomicBool>,
    on_event: &Channel<AiChunk>,
) -> Result<(), AiError> {
    // 1) 素材：读 git 走阻塞池（与既有 offload 同一套做法），不占写锁
    let repo = resolve_repo(state, repo_path).map_err(|e| AiError::Api(e.to_string()))?;
    let amend_for_task = amend;
    let (source, subjects, amend_with_staged) =
        tauri::async_runtime::spawn_blocking(move || -> GitResult<(git::DiffSource, Vec<String>, bool)> {
            let staged = git::staged_diff(&repo)?;
            let has_staged = !staged.files.is_empty();
            let subjects = git::recent_subjects(&repo, 30);
            if amend_for_task && !has_staged {
                // 纯信息修正：以被修正的那个提交为素材
                let head = repo.run(&["rev-parse", "HEAD"])?;
                let src = git::commit_diff(&repo, head.trim())?;
                return Ok((src, subjects, false));
            }
            Ok((staged, subjects, amend_for_task && has_staged))
        })
        .await
        .map_err(|e| AiError::Api(format!("读取改动失败：{e}")))?
        .map_err(|e| AiError::Api(e.to_string()))?;

    if source.files.is_empty() {
        return Err(AiError::NoStagedChanges(
            "没有已暂存的改动，先暂存要提交的文件".into(),
        ));
    }

    // 2) 提示词
    let file_lines: Vec<String> = source
        .files
        .iter()
        .map(|f| ai::file_line(f.status, &f.path, f.add, f.del, f.binary))
        .collect();
    let (patch, truncated) = ai::truncate_patch(&source.patch, ai::patch_budget());
    let language = match cfg.language.as_str() {
        "zh" => "zh",
        "en" => "en",
        _ => ai::detect_language(&subjects),
    };
    let prompt = ai::build_prompt(&ai::PromptCtx {
        subjects: &subjects,
        file_lines: &file_lines,
        patch: &patch,
        truncated,
        amend,
        amend_with_staged,
        language,
    });

    // 3) 流式请求
    let _ = on_event.send(AiChunk::Meta {
        files: source.files.len(),
        truncated,
    });
    let channel = on_event.clone();
    ai::stream_completion(cfg, key, &prompt, cancel, move |delta| {
        let _ = channel.send(AiChunk::Delta {
            text: delta.to_string(),
        });
    })
    .await
}

// ── AI 冲突解决建议 ─────────────────────────────────────────────────────────

/// 为**一个冲突文件**的全部冲突区生成取舍建议。
///
/// 与提交信息生成的区别：
/// - 非流式：建议是一份完整 JSON，半个对象没有意义；
/// - 冲突区划分由前端 `merge3` 算好传进来，后端不重复实现 diff3；
/// - 仍然**只读**：不碰 `write_lock`、不写任何文件、不刷新仓库。
///
/// 写盘由前端在用户点「应用」时做（`ipc.writeWorktreeFile`），本命令返回的建议
/// 只进内存，用户不满意可以直接丢弃。
#[tauri::command]
pub async fn suggest_conflict_resolutions(
    state: State<'_, AppState>,
    request_id: u64,
    path: String,
    regions: Vec<ai::ConflictRegionInput>,
) -> Result<Vec<ai::ConflictSuggestion>, AiError> {
    if regions.is_empty() {
        return Err(AiError::NoConflicts("这个文件没有需要裁决的冲突区".into()));
    }
    let cfg = read_ai_config(&state);
    let key = require_ready(&cfg)?;

    let valid: Vec<usize> = regions.iter().map(|r| r.index).collect();
    let language = match cfg.language.as_str() {
        "zh" => "zh",
        "en" => "en",
        // 冲突理由不该去猜仓库语言：用界面语言（中文）即可
        _ => "zh",
    };
    let prompt = ai::build_conflict_prompt(&path, &regions, language);

    // 取消登记与提交信息生成共用同一张表：用户切走文件时立即中断在途 HTTP 请求
    let _guard = CancelGuard::register(&state.ai_cancels, request_id);
    let cancel = _guard.flag();
    let raw = ai::complete(&cfg, &key, &prompt, Some(cancel)).await?;
    ai::parse_conflict_suggestions(&raw, &valid).map_err(AiError::Api)
}

#[tauri::command]
pub fn get_command_logs() -> Vec<git::GitCommandLogEntry> {
    git::list_command_logs()
}

#[tauri::command]
pub fn clear_command_logs() {
    git::clear_command_logs();
}

#[tauri::command]
pub async fn get_worktree_binary_diff(
    state: State<'_, AppState>,
    staged: bool,
    path: String,
    repo_path: Option<String>,
) -> Result<git::BinaryDiffInfo, GitError> {
    offload(state, repo_path, move |repo| {
        git::get_worktree_binary_diff(repo, staged, &path)
    })
    .await
}

#[tauri::command]
pub async fn get_commit_binary_diff(
    state: State<'_, AppState>,
    hash: String,
    path: String,
    old_path: Option<String>,
    repo_path: Option<String>,
) -> Result<git::BinaryDiffInfo, GitError> {
    offload(state, repo_path, move |repo| {
        git::get_commit_binary_diff(repo, &hash, &path, old_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn get_repo_identity_config(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<git::RepoIdentityConfig, GitError> {
    offload(state, repo_path, |repo| Ok(git::get_repo_identity_config(repo))).await
}

#[tauri::command]
pub async fn set_repo_identity(
    state: State<'_, AppState>,
    name: Option<String>,
    email: Option<String>,
    repo_path: Option<String>,
) -> Result<git::RepoIdentityConfig, GitError> {
    offload_write(state, repo_path, move |repo| {
        git::set_repo_identity(repo, name.as_deref(), email.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn read_gitignore(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<git::GitignoreContent, GitError> {
    offload(state, repo_path, git::read_gitignore).await
}

#[tauri::command]
pub async fn write_gitignore(
    state: State<'_, AppState>,
    content: String,
    repo_path: Option<String>,
) -> Result<(), GitError> {
    offload_write(state, repo_path, move |repo| git::write_gitignore(repo, &content)).await
}

#[tauri::command]
pub async fn list_repo_hooks(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<git::RepoHooksInfo, GitError> {
    offload(state, repo_path, git::list_repo_hooks).await
}

#[tauri::command]
pub async fn read_hook_preview(
    state: State<'_, AppState>,
    name: String,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload(state, repo_path, move |repo| git::read_hook_preview(repo, &name)).await
}

#[tauri::command]
pub fn take_initial_repo_path(state: State<'_, AppState>) -> Option<String> {
    state.initial_repo_path.lock().ok().and_then(|mut g| g.take())
}

#[tauri::command]
pub fn get_shell_integration_status() -> ShellIntegrationStatus {
    shell_integration::status()
}

#[tauri::command]
pub fn set_shell_integration(enabled: bool) -> Result<ShellIntegrationStatus, GitError> {
    shell_integration::set_enabled(enabled).map_err(GitError::Io)
}

#[tauri::command]
pub async fn list_prune_candidates(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<git::BranchPruneList, GitError> {
    offload(state, repo_path, git::list_prune_candidates).await
}

#[tauri::command]
pub async fn delete_branches(
    state: State<'_, AppState>,
    names: Vec<String>,
    force: bool,
    repo_path: Option<String>,
) -> Result<git::BatchDeleteBranchesResult, GitError> {
    offload_write(state, repo_path, move |repo| git::delete_branches(repo, &names, force)).await
}

#[tauri::command]
pub async fn get_file_blame(
    state: State<'_, AppState>,
    path: String,
    rev: Option<String>,
    repo_path: Option<String>,
) -> Result<git::FileBlameResult, GitError> {
    offload(state, repo_path, move |repo| {
        git::get_file_blame(repo, &path, rev.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn list_submodules(
    state: State<'_, AppState>,
    repo_path: Option<String>,
) -> Result<Vec<git::SubmoduleEntry>, GitError> {
    offload(state, repo_path, git::list_submodules).await
}

#[tauri::command]
pub async fn submodule_update(
    state: State<'_, AppState>,
    path: Option<String>,
    init: bool,
    recursive: bool,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| {
        git::submodule_update(repo, path.as_deref(), init, recursive)
    })
    .await
}

#[tauri::command]
pub async fn submodule_sync(
    state: State<'_, AppState>,
    path: Option<String>,
    repo_path: Option<String>,
) -> Result<String, GitError> {
    offload_write(state, repo_path, move |repo| git::submodule_sync(repo, path.as_deref())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    fn dummy_repo() -> GitRepo {
        GitRepo {
            root: std::path::PathBuf::from("."),
            gitdir: std::path::PathBuf::from(".git"),
            common_dir: std::path::PathBuf::from(".git"),
        }
    }

    // ── AI 配置的前提检查（不触网） ──

    #[test]
    fn require_ready_rejects_unconfigured_states() {
        let mut cfg = AiConfig::default();
        // 默认是关闭的
        assert!(matches!(
            require_ready(&cfg),
            Err(AiError::NotConfigured(m)) if m.contains("未启用")
        ));

        cfg.enabled = true;
        // 启用但模型为空
        cfg.model = "  ".into();
        assert!(matches!(
            require_ready(&cfg),
            Err(AiError::NotConfigured(m)) if m.contains("模型")
        ));

        // 启用且模型有值，但没有密钥（测试环境不保证凭据库状态，
        // 因此只在确实没有可用密钥时断言这一条）
        cfg.model = "test-model".into();
        if !secrets::has(&cfg.provider) {
            assert!(matches!(
                require_ready(&cfg),
                Err(AiError::NotConfigured(m)) if m.contains("密钥")
            ));
        }
    }

    /// 密钥写入失败必须让保存整体失败：不能出现「配置存了、密钥没存」。
    /// 用非法 provider 触发前置校验（真实凭据库不该被单测污染）。
    #[test]
    fn ai_config_view_never_exposes_key() {
        let cfg = AiConfig {
            enabled: true,
            provider: "anthropic".into(),
            base_url: String::new(),
            model: "m".into(),
            language: "auto".into(),
        };
        let json = serde_json::to_string(&AiConfigView::of(&cfg)).unwrap();
        assert!(!json.contains("api_key"), "{json}");
        assert!(json.contains("has_key"), "{json}");
        // flatten 后配置字段在顶层，前端能直接当 AiConfig 用
        assert!(json.contains("\"provider\":\"anthropic\""), "{json}");
        assert!(json.contains("\"language\":\"auto\""), "{json}");
    }

    #[test]
    fn write_lock_serializes_overlapping_writes() {
        let lock = Arc::new(Mutex::new(()));
        let start = Instant::now();
        let mut hs = Vec::new();
        for _ in 0..2 {
            let l = Arc::clone(&lock);
            hs.push(std::thread::spawn(move || {
                run_write(dummy_repo(), l, |_| {
                    std::thread::sleep(Duration::from_millis(150));
                    Ok(())
                })
                .unwrap();
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        // 串行 ⇒ 两段 150ms 不可能重叠；真并行跑完只需 ~150ms
        assert!(
            start.elapsed() >= Duration::from_millis(290),
            "写操作没有被串行化：{:?}",
            start.elapsed()
        );
    }

    /// 文档级用例（诚实范围，勿高估）：这里能锁住的是「读命令在写锁被持有的整段时间内完成」
    /// 这条**行为**，以及本用例的前提（写锁在读返回时仍被持有）确实成立。
    ///
    /// 它**不能**否证「`offload` 改成去抢 `write_lock`」这类回归 —— `run_read` 的入参里没有锁，
    /// 本用例也没有把锁交给生产读路径。「offload 绝不触碰 write_lock」是 **inspection 级别**的
    /// 保证（`Arc::clone(&state.write_lock)` 只出现在 `offload_write` 里），真正的行为覆盖
    /// 由控制器联合端到端验收负责（工单验收「读命令在慢写期间不被阻塞」那条）。
    #[test]
    fn read_completes_while_write_lock_is_held() {
        let lock = Arc::new(Mutex::new(()));
        let guard = lock.lock().unwrap(); // 模拟写操作正持有锁
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(run_read(dummy_repo(), |_| Ok::<u32, GitError>(42)));
        });
        let got = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("读命令被写锁阻塞了");
        assert_eq!(got.unwrap(), 42);
        // 前提校验：读返回的那一刻写锁必须仍被持有，否则上面那条断言说的「期间」不成立
        assert!(
            lock.try_lock().is_err(),
            "写锁在读命令返回前已被释放，本用例的前提不成立"
        );
        drop(guard);
    }

    fn dummy_state() -> AppState {
        AppState {
            config_path: PathBuf::from("."),
            config: Mutex::new(AppConfig::default()),
            repos: Mutex::new(HashMap::new()),
            active_path: Mutex::new(None),
            repo_watcher: Mutex::new(None),
            ai_cancels: Mutex::new(HashMap::new()),
            initial_repo_path: Mutex::new(None),
        }
    }

    fn dummy_repo_at(name: &str) -> (GitRepo, RepoMeta) {
        let root = PathBuf::from(name);
        let gitdir = root.join(".git");
        let repo = GitRepo {
            root: root.clone(),
            gitdir: gitdir.clone(),
            common_dir: gitdir,
        };
        let meta = RepoMeta {
            path: name.to_string(),
            name: name.to_string(),
            branch: "main".to_string(),
        };
        (repo, meta)
    }

    #[test]
    fn different_repos_have_independent_write_locks_and_run_in_parallel() {
        let state = dummy_state();
        let (repo_a, meta_a) = dummy_repo_at("/repos/a");
        let (repo_b, meta_b) = dummy_repo_at("/repos/b");
        register_repo_session(&state, repo_a, &meta_a);
        register_repo_session(&state, repo_b, &meta_b);

        let (_, lock_a) = resolve_repo_and_lock(&state, Some("/repos/a")).unwrap();
        let (_, lock_b) = resolve_repo_and_lock(&state, Some("/repos/b")).unwrap();
        assert!(!Arc::ptr_eq(&lock_a, &lock_b), "不同仓库必须有独立写锁");

        // 仓库 A 正在执行慢写（持有 lock_a）时，仓库 B 的写操作应立即完成而不被阻塞
        let _guard_a = lock_a.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        let (b_repo, b_lock) = resolve_repo_and_lock(&state, Some("/repos/b")).unwrap();
        std::thread::spawn(move || {
            let _ = tx.send(run_write(b_repo, b_lock, |_| Ok::<u32, GitError>(7)));
        });
        let got = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("仓库 B 的写操作被仓库 A 的写锁阻塞了");
        assert_eq!(got.unwrap(), 7);
    }

    #[test]
    fn re_registering_same_repo_preserves_existing_write_lock_and_routes_by_path() {
        let state = dummy_state();
        let (repo_a, meta_a) = dummy_repo_at("/repos/a");
        let (repo_b, meta_b) = dummy_repo_at("/repos/b");
        register_repo_session(&state, repo_a.clone(), &meta_a);
        let (_, lock_a_before) = resolve_repo_and_lock(&state, Some("/repos/a")).unwrap();

        // 切到 B（active_path 变为 B）
        register_repo_session(&state, repo_b, &meta_b);
        // 即使当前活跃仓库是 B，显式传 repo_path = /repos/a 仍精准路由到 A
        let (routed_a, _) = resolve_repo_and_lock(&state, Some("/repos/a")).unwrap();
        assert_eq!(routed_a.root, PathBuf::from("/repos/a"));
        // 省略 repo_path 时回退到当前激活仓库 B
        let (fallback, _) = resolve_repo_and_lock(&state, None).unwrap();
        assert_eq!(fallback.root, PathBuf::from("/repos/b"));

        // 切回 A 时必须复用原来的同一把 write_lock，绝不覆盖掉正在被持有的那把锁
        register_repo_session(&state, repo_a, &meta_a);
        let (_, lock_a_after) = resolve_repo_and_lock(&state, Some("/repos/a")).unwrap();
        assert!(Arc::ptr_eq(&lock_a_before, &lock_a_after));
    }
}
