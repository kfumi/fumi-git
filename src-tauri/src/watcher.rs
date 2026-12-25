//! 仓库监听：外部（终端、其它工具）改动仓库后自动通知前端刷新。
//! 防抖策略：尾沿 500ms —— 窗口内持续有新事件就不断延后，静默后才发一次累积分类。
//!
//! 监听三处：本工作树的 gitdir（index / HEAD / per-worktree refs）、公共目录
//! （公共 refs / packed-refs / 主仓 HEAD / `worktrees/**`）、工作区根（非递归）。
//! linked worktree 的 `.git` 是**文件**不是目录，所以必须由 `GitRepo` 把
//! `gitdir` 与 `common_dir` 传进来——早期实现硬拼 `root/.git`，在 linked worktree 下
//! `watch` 直接报错（被调用方 `.ok()` 吞掉，表现为自动刷新静默失效）。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

const DEBOUNCE: Duration = Duration::from_millis(500);

/// 仓库事件输出槽（Seam）：生产适配器用 `AppHandle::emit`，测试适配器用 `mpsc::Sender`。
pub type EventSink = Arc<dyn Fn(RepoChange) + Send + Sync>;

/// 托管中的仓库监听器：Drop 时立刻置位取消标志，阻断在途防抖线程在切仓库后误发旧事件。
pub struct RepoWatcher {
    _watcher: RecommendedWatcher,
    cancelled: Arc<AtomicBool>,
}

impl Drop for RepoWatcher {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

/// `repo-changed` 的载荷：哪些数据面需要重拉
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RepoChange {
    /// 触发该事件的仓库路径（多标签页场景下用于过滤非当前仓库的滞后事件）
    pub repo_path: String,
    /// `.git/index` 变：暂存 / 工作区状态
    pub index: bool,
    /// `refs/**` 或 `packed-refs` 变：分支 / 标签 / 远程 ref
    pub refs: bool,
    /// `.git/HEAD` 变：当前分支或检出点
    pub head: bool,
    /// 工作区文件变（`.git` 之外的路径）
    pub worktree: bool,
    /// `<公共目录>/worktrees/**` 变：工作树列表（新建 / 删除 / 锁定）
    pub worktrees: bool,
}

impl RepoChange {
    /// 只有 ref / HEAD 变才可能改变提交历史视图
    #[allow(dead_code)] // 前端按同一语义分流（Rust 侧只判 is_empty）；留着当分类契约的单一来源
    pub fn needs_log(&self) -> bool {
        self.refs || self.head
    }
    pub fn is_empty(&self) -> bool {
        !(self.index || self.refs || self.head || self.worktree || self.worktrees)
    }
    pub fn merge(&mut self, other: RepoChange) {
        self.index |= other.index;
        self.refs |= other.refs;
        self.head |= other.head;
        self.worktree |= other.worktree;
        self.worktrees |= other.worktrees;
    }
}

/// 把 notify 报的路径分类。纯函数，可单测。
///
/// 依次按 `gitdir` → `common_dir` 前缀匹配（主仓下两者相同，linked worktree 下不同）：
/// - `<gitdir>/index` → index
/// - `<gitdir|common>/HEAD` → head
/// - `<gitdir|common>/refs/**`、`packed-refs` → refs
/// - `<common>/worktrees/**` → worktrees（工作树列表变了，与提交历史无关）
/// - 其余 git 内部路径（objects / logs / 各类 lock）→ 不置位
/// - 落在 `root` 之下 → worktree
#[cfg(test)]
pub fn classify(root: &Path, gitdir: &Path, common_dir: &Path, paths: &[PathBuf]) -> RepoChange {
    classify_event(root, gitdir, common_dir, notify::EventKind::Any, paths)
}

/// 按路径与事件类型分类。对 `<common>/worktrees` 及其直接子目录，忽略 `Modify(Any/Data/Metadata)`，
/// 避免 Windows NTFS 在子目录内增删被忽略文件（如 `index.lock`）时附带发出的父目录变更事件
/// 误触发 `git worktree list --porcelain`。
pub fn classify_event(
    root: &Path,
    gitdir: &Path,
    common_dir: &Path,
    kind: notify::EventKind,
    paths: &[PathBuf],
) -> RepoChange {
    let mut c = RepoChange::default();
    for p in paths {
        // 先试 gitdir，再试 common_dir；两者在 linked worktree 下互不包含
        let rel = p
            .strip_prefix(gitdir)
            .or_else(|_| p.strip_prefix(common_dir))
            .ok();
        let Some(rel) = rel else {
            // 不在 git 内部：只看是否落在工作区根下
            if p.starts_with(root) {
                c.worktree = true;
            }
            continue;
        };
        let mut comps = rel.components();
        match comps.next() {
            Some(std::path::Component::Normal(name)) if name == "index" => c.index = true,
            Some(std::path::Component::Normal(name)) if name == "HEAD" => c.head = true,
            Some(std::path::Component::Normal(name)) if name == "refs" || name == "packed-refs" => {
                c.refs = true
            }
            // `<common>/worktrees` 本身、`<common>/worktrees/<name>` 目录自身只响应结构性变更（增删/重命名）；
            // 决定 `git worktree list --porcelain` 输出的直接子级注册文件响应所有相关事件；
            // 其余高频运行时文件（index / *.lock / logs/** / FETCH_HEAD 等）及其引发的父目录 Modify(Any) 一律忽略。
            Some(std::path::Component::Normal(name)) if name == "worktrees" => {
                if is_worktree_event(comps, kind) {
                    c.worktrees = true;
                }
            }
            _ => {} // objects / logs / 各类 lock 等：不改变可见数据面
        }
    }
    c
}

/// 目录本身只响应结构性变更（创建 / 删除 / 重命名 / 兜底 Any）；
/// Windows `ReadDirectoryChangesW` 在目录内任意文件增删时会给父目录发 `FILE_ACTION_MODIFIED`（`Modify(Any)`），
/// 不代表工作树列表变化。
fn is_structural_event_kind(kind: notify::EventKind) -> bool {
    use notify::event::{EventKind, ModifyKind};
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Name(_))
            | EventKind::Any
    )
}

/// 判断 `<common>/worktrees/` 之后的相对路径与事件类型是否会影响 `git worktree list --porcelain`。
fn is_worktree_event(mut rest: std::path::Components<'_>, kind: notify::EventKind) -> bool {
    match rest.next() {
        // `<common>/worktrees` 目录本身
        None => is_structural_event_kind(kind),
        Some(std::path::Component::Normal(_wt_name)) => match rest.next() {
            // `<common>/worktrees/<name>` 目录本身（增删 / 重命名）；忽略 NTFS 冒泡的 Modify(Any)
            None => is_structural_event_kind(kind),
            // 仅直接子级注册文件（排除 logs/HEAD 等更深层路径）
            Some(std::path::Component::Normal(file)) if rest.next().is_none() => matches!(
                file.to_str(),
                Some("gitdir" | "HEAD" | "locked" | "commondir" | "prunable")
            ),
            _ => false,
        },
        _ => false,
    }
}

/// 仅响应可能改变可见数据面的文件系统事件；忽略纯访问（Access）与纯元数据（Metadata）事件。
/// Windows `notify` 对 `FILE_ACTION_MODIFIED` 统一发 `ModifyKind::Any`，必须保留。
fn is_relevant_event_kind(kind: notify::EventKind) -> bool {
    use notify::event::{EventKind, ModifyKind};
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Name(_) | ModifyKind::Any)
            | EventKind::Remove(_)
            | EventKind::Any
    )
}

/// 尾沿防抖窗口里累积的待发分类
struct Pending {
    change: RepoChange,
    /// 静默到什么时候才算结束（每个新事件都往后推）
    deadline: Option<Instant>,
    /// 是否已有计时线程在跑
    armed: bool,
}

pub fn start(
    app: &AppHandle,
    repo_path: String,
    root: &Path,
    gitdir: &Path,
    common_dir: &Path,
) -> notify::Result<RepoWatcher> {
    let app = app.clone();
    let sink: EventSink = Arc::new(move |mut change| {
        change.repo_path = repo_path.clone();
        let _ = app.emit("repo-changed", change);
    });
    start_with_sink(root, gitdir, common_dir, DEBOUNCE, sink)
}

/// 可注入输出槽与防抖时长的底层启动入口（生产 `start` 与单测共用同一套防抖与取消逻辑）。
pub fn start_with_sink(
    root: &Path,
    gitdir: &Path,
    common_dir: &Path,
    debounce: Duration,
    sink: EventSink,
) -> notify::Result<RepoWatcher> {
    // 闭包拿走一份做分类，外层另留几份给 watch（watch 只借 &Path）
    let watch_root = root.to_path_buf();
    let watch_gitdir = gitdir.to_path_buf();
    let watch_common = common_dir.to_path_buf();
    // 主仓下 gitdir == common_dir，别重复 watch（notify 会报重复注册）
    let gitdir_only = watch_gitdir != watch_common;
    let (flush_gitdir, flush_common) = (watch_gitdir.clone(), watch_common.clone());
    let worktree = root.to_path_buf();
    let pending: Arc<Mutex<Pending>> = Arc::new(Mutex::new(Pending {
        change: RepoChange::default(),
        deadline: None,
        armed: false,
    }));
    let cancelled = Arc::new(AtomicBool::new(false));
    let cb_cancelled = Arc::clone(&cancelled);
    let mut watcher = notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
        let Ok(event) = res else { return };
        if cb_cancelled.load(Ordering::Acquire) || !is_relevant_event_kind(event.kind) {
            return;
        }
        let change = classify_event(
            &watch_root,
            &flush_gitdir,
            &flush_common,
            event.kind,
            &event.paths,
        );
        if change.is_empty() {
            return;
        }
        schedule_change(&pending, &cb_cancelled, &sink, debounce, change);
    })?;
    // 主仓下 gitdir == common_dir，别重复 watch（notify 会报重复注册）
    watcher.watch(&watch_gitdir, RecursiveMode::Recursive)?;
    if gitdir_only {
        watcher.watch(&watch_common, RecursiveMode::Recursive)?;
    }
    watcher.watch(&worktree, RecursiveMode::NonRecursive)?;
    Ok(RepoWatcher {
        _watcher: watcher,
        cancelled,
    })
}

fn schedule_change(
    pending: &Arc<Mutex<Pending>>,
    cancelled: &Arc<AtomicBool>,
    sink: &EventSink,
    debounce: Duration,
    change: RepoChange,
) {
    let mut p = lock_pending(pending);
    p.change.merge(change);
    p.deadline = Some(Instant::now() + debounce);
    if p.armed {
        return; // 已有计时线程，它会看到被推后的 deadline
    }
    p.armed = true;
    drop(p);
    if spawn_flush(Arc::clone(sink), Arc::clone(pending), Arc::clone(cancelled)).is_err() {
        // 计时线程起不来（资源耗尽）：这一轮的累积变更没有计时器再来发了，就地发出
        let mut p = lock_pending(pending);
        let change = std::mem::take(&mut p.change);
        p.deadline = None;
        p.armed = false;
        drop(p);
        if !cancelled.load(Ordering::Acquire) && !change.is_empty() {
            sink(change);
        }
    }
}

/// 取 pending 的锁。锁中毒（持锁者 panic 过）时照常取出内层数据 —— 与写锁同一约定：
/// 一次 panic 不能让外部变更通知从此静默失效（那会让 `armed` 永远停在 true）。
fn lock_pending(pending: &Mutex<Pending>) -> std::sync::MutexGuard<'_, Pending> {
    pending.lock().unwrap_or_else(|e| e.into_inner())
}

/// 尾沿防抖：窗口内持续有新事件就不断延后，静默 debounce 后一次性发出累积分类。
///
/// 睡眠按「距 deadline 的剩余时间」算（且不持锁睡），而不是每轮固定睡 debounce：
/// 窗口被推后时只补睡差额，emit 因此贴着 deadline 落地（最多晚调度抖动），
/// 前端的抑制窗口才留得下余量；同时在唤醒后检查 `cancelled`，切仓库后绝不误发旧事件。
fn spawn_flush(
    sink: EventSink,
    pending: Arc<Mutex<Pending>>,
    cancelled: Arc<AtomicBool>,
) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("repo-watch-flush".to_string())
        .spawn(move || loop {
            if cancelled.load(Ordering::Acquire) {
                let mut p = lock_pending(&pending);
                p.deadline = None;
                p.armed = false;
                return;
            }
            let wait = {
                let p = lock_pending(&pending);
                p.deadline
                    .map_or(Duration::ZERO, |d| d.saturating_duration_since(Instant::now()))
            };
            std::thread::sleep(wait);
            if cancelled.load(Ordering::Acquire) {
                let mut p = lock_pending(&pending);
                p.deadline = None;
                p.armed = false;
                return;
            }
            let mut p = lock_pending(&pending);
            let Some(deadline) = p.deadline else {
                p.armed = false; // 没有待发窗口：交还计时线程
                return;
            };
            if Instant::now() < deadline {
                continue; // 窗口被推后：下一轮只补睡差额
            }
            let change = std::mem::take(&mut p.change);
            p.deadline = None;
            p.armed = false;
            drop(p);
            // 只动了 objects / logs 之类的变更不改变任何可见数据面 → 不发事件
            if !cancelled.load(Ordering::Acquire) && !change.is_empty() {
                sink(change);
            }
            return;
        })
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 以 `repo` 为仓库根（主仓：gitdir == common_dir == repo/.git），按相对路径分类
    fn classify_rel(rel: &[&str]) -> RepoChange {
        let root = PathBuf::from("repo");
        let git = root.join(".git");
        let paths: Vec<PathBuf> = rel.iter().map(|r| root.join(r)).collect();
        classify(&root, &git, &git, &paths)
    }

    /// linked worktree：root = repo/wt，gitdir = repo/.git/worktrees/wt，
    /// common_dir = repo/.git（三者各不相同）。rel 是相对**仓库根**的路径。
    fn classify_linked(rel: &[&str]) -> RepoChange {
        let repo_root = PathBuf::from("repo");
        let root = repo_root.join("wt");
        let common = repo_root.join(".git");
        let gitdir = common.join("worktrees").join("wt");
        let paths: Vec<PathBuf> = rel.iter().map(|r| repo_root.join(r)).collect();
        classify(&root, &gitdir, &common, &paths)
    }

    #[test]
    fn index_only_touches_status() {
        let c = classify_rel(&[".git/index"]);
        assert_eq!(
            c,
            RepoChange { index: true, ..Default::default() },
            ".git/index 只置 index"
        );
        assert!(!c.needs_log(), "索引变不改变提交历史视图");
    }

    #[test]
    fn refs_dir_sets_refs() {
        let c = classify_rel(&[".git/refs/heads/main"]);
        assert_eq!(c, RepoChange { refs: true, ..Default::default() });
        assert!(c.needs_log());
    }

    #[test]
    fn packed_refs_sets_refs() {
        let c = classify_rel(&[".git/packed-refs"]);
        assert_eq!(c, RepoChange { refs: true, ..Default::default() });
        assert!(c.needs_log());
    }

    #[test]
    fn head_sets_head() {
        let c = classify_rel(&[".git/HEAD"]);
        assert_eq!(c, RepoChange { head: true, ..Default::default() });
        assert!(c.needs_log());
    }

    #[test]
    fn objects_and_locks_are_ignored() {
        let c = classify_rel(&[
            ".git/objects/ab/cdef0123456789",
            ".git/logs/HEAD",
            ".git/ORIG_HEAD",
            ".git/index.lock",
            ".git/FETCH_HEAD",
        ]);
        assert!(c.is_empty(), "objects / logs / lock 等不改变可见数据面：{c:?}");
    }

    #[test]
    fn worktree_path_sets_worktree() {
        let c = classify_rel(&["src/main.rs"]);
        assert_eq!(c, RepoChange { worktree: true, ..Default::default() });
        assert!(!c.needs_log());
    }

    #[test]
    fn merge_unions_all_faces() {
        let mut c = classify_rel(&[".git/index"]);
        c.merge(classify_rel(&[".git/refs/tags/v1", ".git/HEAD", "README.md"]));
        assert_eq!(c, RepoChange { index: true, refs: true, head: true, worktree: true, worktrees: false, ..Default::default() });
        assert!(!c.is_empty());
        assert!(c.needs_log());
    }

    #[test]
    fn git_dir_itself_and_empty_input_are_ignored() {
        assert!(classify_rel(&[".git"]).is_empty(), ".git 目录自身不是数据面");
        assert!(classify(&PathBuf::from("repo"), &PathBuf::from("repo/.git"), &PathBuf::from("repo/.git"), &[]).is_empty());
    }

    // ── linked worktree（`.git` 是文件；index / HEAD 在 <common>/worktrees/<name>/ 下）──

    #[test]
    fn linked_worktree_per_worktree_index_and_head_are_classified() {
        // 本工作树自己的 gitdir 内：index / HEAD 语义优先（比 worktrees 更具体、更有用）
        assert_eq!(
            classify_linked(&[".git/worktrees/wt/index"]),
            RepoChange { index: true, ..Default::default() }
        );
        assert_eq!(
            classify_linked(&[".git/worktrees/wt/HEAD"]),
            RepoChange { head: true, ..Default::default() }
        );
        // 本工作树自己的注册文件（gitdir / locked）不改变任何可见数据面
        assert!(classify_linked(&[".git/worktrees/wt/gitdir"]).is_empty());
        assert!(classify_linked(&[".git/worktrees/wt/locked"]).is_empty());
    }

    #[test]
    fn linked_worktree_common_refs_still_set_refs() {
        assert_eq!(
            classify_linked(&[".git/refs/heads/main"]),
            RepoChange { refs: true, ..Default::default() }
        );
        assert_eq!(
            classify_linked(&[".git/packed-refs"]),
            RepoChange { refs: true, ..Default::default() }
        );
    }

    #[test]
    fn linked_worktree_files_under_root_are_worktree_changes() {
        let root = PathBuf::from("repo").join("wt");
        let common = PathBuf::from("repo").join(".git");
        let gitdir = common.join("worktrees").join("wt");
        let c = classify(&root, &gitdir, &common, &[root.join("src/main.rs")]);
        assert_eq!(c, RepoChange { worktree: true, ..Default::default() });
        // 路径完全在仓库之外：什么都不置位（旧实现会误判成 worktree）
        let outside = PathBuf::from("elsewhere").join("x.txt");
        assert!(classify(&root, &gitdir, &common, &[outside]).is_empty());
    }

    #[test]
    fn worktrees_dir_of_other_worktrees_sets_worktrees() {
        // 别的工作树目录出现 / 消失 / 注册文件变动 = 工作树列表变了，与提交历史无关。
        // 用主仓视角（gitdir == common_dir）避免与「本工作树 gitdir」混淆。
        let root = PathBuf::from("repo");
        let git = root.join(".git");
        for rel in [
            git.join("worktrees").join("other").join("gitdir"),
            git.join("worktrees").join("other").join("HEAD"),
            git.join("worktrees").join("other").join("locked"),
            git.join("worktrees").join("other").join("commondir"),
            git.join("worktrees").join("other").join("prunable"),
            git.join("worktrees").join("other"),
            git.join("worktrees"),
        ] {
            let c = classify(&root, &git, &git, &[rel.clone()]);
            assert_eq!(
                c,
                RepoChange { worktrees: true, ..Default::default() },
                "{} 应置 worktrees",
                rel.display()
            );
            assert!(!c.needs_log(), "工作树列表变不改变提交历史视图");
        }

        // 高频运行时噪音：index / lock / FETCH_HEAD / logs/HEAD 等不应触发 worktree list
        for noise in [
            git.join("worktrees").join("other").join("index"),
            git.join("worktrees").join("other").join("index.lock"),
            git.join("worktrees").join("other").join("HEAD.lock"),
            git.join("worktrees").join("other").join("FETCH_HEAD"),
            git.join("worktrees").join("other").join("ORIG_HEAD"),
            git.join("worktrees").join("other").join("COMMIT_EDITMSG"),
            git.join("worktrees").join("other").join("logs").join("HEAD"),
        ] {
            let c = classify(&root, &git, &git, &[noise.clone()]);
            assert!(c.is_empty(), "{} 不应触发任何刷新：{c:?}", noise.display());
        }
    }

    #[test]
    fn event_kind_filter_ignores_access_and_metadata_only() {
        use notify::event::{AccessKind, CreateKind, DataChange, EventKind, MetadataKind, ModifyKind, RemoveKind, RenameMode};

        assert!(is_relevant_event_kind(EventKind::Create(CreateKind::File)));
        assert!(is_relevant_event_kind(EventKind::Remove(RemoveKind::Any)));
        assert!(is_relevant_event_kind(EventKind::Modify(ModifyKind::Any)));
        assert!(is_relevant_event_kind(EventKind::Modify(ModifyKind::Data(DataChange::Content))));
        assert!(is_relevant_event_kind(EventKind::Modify(ModifyKind::Name(RenameMode::To))));
        assert!(is_relevant_event_kind(EventKind::Any));

        assert!(!is_relevant_event_kind(EventKind::Access(AccessKind::Read)));
        assert!(!is_relevant_event_kind(EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime))));
        assert!(!is_relevant_event_kind(EventKind::Other));
    }

    #[test]
    fn worktree_dir_modify_any_is_ignored_but_structural_and_metadata_files_trigger() {
        use notify::event::{CreateKind, DataChange, EventKind, ModifyKind, RemoveKind, RenameMode};

        let root = PathBuf::from("repo");
        let git = root.join(".git");
        let wt_root = git.join("worktrees");
        let wt_dir = wt_root.join("other");

        // Windows NTFS 在 worktrees/<name>/ 内创建/删除 index.lock 时会给父目录发 Modify(Any)：必须忽略
        for dir_path in [&wt_root, &wt_dir] {
            for noisy_kind in [
                EventKind::Modify(ModifyKind::Any),
                EventKind::Modify(ModifyKind::Data(DataChange::Any)),
            ] {
                let c = classify_event(&root, &git, &git, noisy_kind, &[dir_path.clone()]);
                assert!(
                    c.is_empty(),
                    "{} ({noisy_kind:?}) 不应触发 worktrees 刷新：{c:?}",
                    dir_path.display()
                );
            }

            // 目录自身的增删/重命名仍应触发 worktrees 刷新
            for structural_kind in [
                EventKind::Create(CreateKind::Any),
                EventKind::Remove(RemoveKind::Any),
                EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            ] {
                let c = classify_event(&root, &git, &git, structural_kind, &[dir_path.clone()]);
                assert_eq!(
                    c,
                    RepoChange { worktrees: true, ..Default::default() },
                    "{} ({structural_kind:?}) 应触发 worktrees 刷新",
                    dir_path.display()
                );
            }
        }

        // 注册元数据文件本身的 Modify(Any) 必须继续触发
        for meta in ["gitdir", "HEAD", "locked", "commondir", "prunable"] {
            let p = wt_dir.join(meta);
            let c = classify_event(
                &root,
                &git,
                &git,
                EventKind::Modify(ModifyKind::Any),
                &[p.clone()],
            );
            assert_eq!(
                c,
                RepoChange { worktrees: true, ..Default::default() },
                "{} 的 Modify(Any) 应触发 worktrees 刷新",
                p.display()
            );
        }
    }

    #[test]
    fn debouncer_coalesces_events_and_emits_once() {
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: EventSink = Arc::new(move |c| {
            let _ = tx.send(c);
        });
        let pending = Arc::new(Mutex::new(Pending {
            change: RepoChange::default(),
            deadline: None,
            armed: false,
        }));
        let cancelled = Arc::new(AtomicBool::new(false));
        let debounce = Duration::from_millis(40);

        schedule_change(&pending, &cancelled, &sink, debounce, RepoChange { index: true, ..Default::default() });
        schedule_change(&pending, &cancelled, &sink, debounce, RepoChange { refs: true, ..Default::default() });

        let got = rx.recv_timeout(Duration::from_millis(400)).expect("应在防抖后收到一次合并事件");
        assert_eq!(got, RepoChange { index: true, refs: true, ..Default::default() });
        assert!(rx.recv_timeout(Duration::from_millis(80)).is_err(), "不应重复发送第二次");
    }

    #[test]
    fn cancelling_prevents_armed_flush_from_emitting() {
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: EventSink = Arc::new(move |c| {
            let _ = tx.send(c);
        });
        let pending = Arc::new(Mutex::new(Pending {
            change: RepoChange::default(),
            deadline: None,
            armed: false,
        }));
        let cancelled = Arc::new(AtomicBool::new(false));
        let debounce = Duration::from_millis(60);

        schedule_change(&pending, &cancelled, &sink, debounce, RepoChange { head: true, ..Default::default() });
        // 模拟切仓库时 RepoWatcher::drop 置位取消
        cancelled.store(true, Ordering::Release);

        assert!(
            rx.recv_timeout(Duration::from_millis(160)).is_err(),
            "已取消的监听线程不应再向新仓库发出旧事件"
        );
    }
}
