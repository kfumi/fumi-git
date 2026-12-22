//! 用外部程序打开当前仓库目录：VS Code / Cursor / File Explorer / Terminal / Git Bash。
//!
//! 行为对齐 codeMUX `open-project.ts`：
//! - Windows 优先查找常见安装路径直启（避免黑框闪烁），找不到再查 PATH 兜底；
//! - macOS / Linux 走对应平台常规命令；
//! - 只负责 spawn 外部进程（不等待退出），不接触 git 索引与写锁。

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::git::GitError;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 支持的外部打开方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenTarget {
    VsCode,
    Cursor,
    FileExplorer,
    Terminal,
    GitBash,
}

impl OpenTarget {
    pub fn parse(raw: &str) -> Result<Self, GitError> {
        match raw {
            "vscode" => Ok(Self::VsCode),
            "cursor" => Ok(Self::Cursor),
            "file_explorer" => Ok(Self::FileExplorer),
            "terminal" => Ok(Self::Terminal),
            "git_bash" => Ok(Self::GitBash),
            other => Err(GitError::CommandFailed(format!("不支持的打开方式：{other}"))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::VsCode => "vscode",
            Self::Cursor => "cursor",
            Self::FileExplorer => "file_explorer",
            Self::Terminal => "terminal",
            Self::GitBash => "git_bash",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::VsCode => "VS Code",
            Self::Cursor => "Cursor",
            Self::FileExplorer => "File Explorer",
            Self::Terminal => "Terminal",
            Self::GitBash => "Git Bash",
        }
    }
}

/// 剥离 Windows `\\?\` 扩展路径前缀：explorer.exe / 部分编辑器不识别 `\\?\` 前缀。
fn clean_display_path(path: &Path) -> PathBuf {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    #[cfg(windows)]
    {
        if let Some(s) = abs.to_str() {
            if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{stripped}"));
            }
            if let Some(stripped) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    abs
}

/// 在 PATH 环境变量中查找可执行文件（Windows 支持 .exe / .cmd / .bat）。
fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| p.is_file()).cloned()
}

fn spawn_detached<S: AsRef<OsStr>>(
    program: impl AsRef<OsStr>,
    args: &[S],
    hide_window: bool,
) -> Result<(), String> {
    let prog = program.as_ref();
    let mut cmd = Command::new(prog);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    if hide_window {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = hide_window;

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("{}: {e}", prog.to_string_lossy()))
}

#[cfg(windows)]
fn build_cmd_c_raw_arg(resolved: &Path, args: &[String]) -> String {
    let mut inner = format!("\"{}\"", resolved.to_string_lossy());
    for arg in args {
        inner.push(' ');
        inner.push('"');
        inner.push_str(arg);
        inner.push('"');
    }
    // cmd.exe /d /s /c 会剥离命令串最外层一对引号，再套一层引号避免带空格路径被截断。
    format!("\"{inner}\"")
}

/// 从 PATH 找到的 CLI（如 `<root>\bin\code.cmd`）反推同安装目录下的 GUI 可执行文件。
#[cfg(windows)]
fn gui_exe_from_cli(cli: &Path, exe_name: &str) -> Option<PathBuf> {
    let root = cli.parent()?.parent()?;
    let candidate = root.join(exe_name);
    candidate.is_file().then_some(candidate)
}

#[cfg(windows)]
fn spawn_windows_cli(resolved: &Path, args: &[String]) -> Result<(), String> {
    let is_script = resolved
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
        .unwrap_or(false);
    if is_script {
        use std::os::windows::process::CommandExt;
        let comspec = std::env::var_os("COMSPEC").unwrap_or_else(|| "cmd.exe".into());
        let mut cmd = Command::new(comspec);
        cmd.arg("/d")
            .arg("/s")
            .arg("/c")
            .raw_arg(build_cmd_c_raw_arg(resolved, args))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("{}: {e}", resolved.to_string_lossy()))
    } else {
        spawn_detached(resolved, args, false)
    }
}

/// 用指定目标程序打开目录。
pub fn open_dir_with(dir: &Path, target: OpenTarget) -> Result<(), GitError> {
    if !dir.exists() {
        return Err(GitError::Io(format!("目录不存在：{}", dir.display())));
    }
    if !dir.is_dir() {
        return Err(GitError::Io(format!("不是有效目录：{}", dir.display())));
    }
    let abs = clean_display_path(dir);
    let abs_str = abs.to_string_lossy().into_owned();

    match target {
        OpenTarget::FileExplorer => open_file_explorer(&abs_str),
        OpenTarget::VsCode => open_vscode(&abs_str),
        OpenTarget::Cursor => open_cursor(&abs_str),
        OpenTarget::Terminal => open_terminal(&abs_str),
        OpenTarget::GitBash => open_git_bash(&abs_str),
    }
    .map_err(|detail| GitError::Io(format!("无法用 {} 打开目录：{detail}", target.display_name())))
}

/// 在系统文件管理器中定位并选中指定文件（或打开目录）。
pub fn reveal_in_explorer(path: &Path) -> Result<(), GitError> {
    if !path.exists() {
        return Err(GitError::Io(format!("文件不存在：{}", path.display())));
    }
    let abs = clean_display_path(path);
    if abs.is_dir() {
        let abs_str = abs.to_string_lossy().into_owned();
        return open_file_explorer(&abs_str)
            .map_err(|detail| GitError::Io(format!("无法打开文件管理器：{detail}")));
    }
    let abs_str = abs.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        spawn_detached("explorer.exe", &[format!("/select,{abs_str}")], false)
            .map_err(|detail| GitError::Io(format!("无法在资源管理器中定位：{detail}")))
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &["-R", &abs_str], false)
            .map_err(|detail| GitError::Io(format!("无法在 Finder 中定位：{detail}")))
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let parent = abs
            .parent()
            .unwrap_or(&abs)
            .to_string_lossy()
            .into_owned();
        spawn_detached("xdg-open", &[parent], false)
            .map_err(|detail| GitError::Io(format!("无法在文件管理器中定位：{detail}")))
    }
}

/// 用指定外部程序打开单个文件（编辑器直接打开文件，文件管理器定位选中，终端打开其所在目录）。
pub fn open_file_with(path: &Path, target: OpenTarget) -> Result<(), GitError> {
    if !path.exists() {
        return Err(GitError::Io(format!("文件不存在：{}", path.display())));
    }
    if target == OpenTarget::FileExplorer {
        return reveal_in_explorer(path);
    }
    let abs = clean_display_path(path);
    let abs_str = abs.to_string_lossy().into_owned();
    let parent_str = abs
        .parent()
        .unwrap_or(&abs)
        .to_string_lossy()
        .into_owned();

    match target {
        OpenTarget::VsCode => open_vscode(&abs_str),
        OpenTarget::Cursor => open_cursor(&abs_str),
        OpenTarget::Terminal => open_terminal(&parent_str),
        OpenTarget::GitBash => open_git_bash(&parent_str),
        OpenTarget::FileExplorer => unreachable!(),
    }
    .map_err(|detail| GitError::Io(format!("无法用 {} 打开文件：{detail}", target.display_name())))
}

fn open_file_explorer(abs: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        spawn_detached("explorer.exe", &[abs], false)
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &[abs], false)
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        spawn_detached("xdg-open", &[abs], false)
    }
}

fn open_vscode(abs: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
        let program_files_x86 =
            std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
        let candidates = [
            PathBuf::from(&local_app_data)
                .join("Programs")
                .join("Microsoft VS Code")
                .join("Code.exe"),
            PathBuf::from(&program_files)
                .join("Microsoft VS Code")
                .join("Code.exe"),
            PathBuf::from(&program_files_x86)
                .join("Microsoft VS Code")
                .join("Code.exe"),
        ];
        if let Some(exe) = first_existing(&candidates) {
            return spawn_detached(exe, &[abs], false);
        }
        if let Some(cli) = find_in_path(&["code.cmd", "code.exe", "code"]) {
            if let Some(exe) = gui_exe_from_cli(&cli, "Code.exe") {
                return spawn_detached(exe, &[abs], false);
            }
            return spawn_windows_cli(&cli, &[abs.to_string()]);
        }
        Err("未找到 VS Code，请确认已安装或已加入 PATH".into())
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &["-a", "Visual Studio Code", abs], false)
            .or_else(|_| spawn_detached("code", &[abs], false))
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        spawn_detached("code", &[abs], false)
    }
}

fn open_cursor(abs: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
        let program_files_x86 =
            std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
        let candidates = [
            PathBuf::from(&local_app_data)
                .join("Programs")
                .join("Cursor")
                .join("Cursor.exe"),
            PathBuf::from(&local_app_data)
                .join("Programs")
                .join("cursor")
                .join("Cursor.exe"),
            PathBuf::from(&program_files)
                .join("Cursor")
                .join("Cursor.exe"),
            PathBuf::from(&program_files)
                .join("Programs")
                .join("Cursor")
                .join("Cursor.exe"),
            PathBuf::from(&program_files_x86)
                .join("Cursor")
                .join("Cursor.exe"),
        ];
        if let Some(exe) = first_existing(&candidates) {
            return spawn_detached(exe, &[abs], false);
        }
        if let Some(cli) = find_in_path(&["cursor.cmd", "cursor.exe", "cursor"]) {
            if let Some(exe) = gui_exe_from_cli(&cli, "Cursor.exe") {
                return spawn_detached(exe, &[abs], false);
            }
            return spawn_windows_cli(&cli, &[abs.to_string()]);
        }
        Err("未找到 Cursor，请确认已安装或已加入 PATH".into())
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &["-a", "Cursor", abs], false)
            .or_else(|_| spawn_detached("cursor", &[abs], false))
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        spawn_detached("cursor", &[abs], false)
    }
}

fn open_terminal(abs: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let wt_candidate = PathBuf::from(&local_app_data)
            .join("Microsoft")
            .join("WindowsApps")
            .join("wt.exe");
        if let Some(wt) = find_in_path(&["wt.exe"])
            .or_else(|| wt_candidate.is_file().then_some(wt_candidate))
        {
            if spawn_detached(&wt, &["-d", abs], false).is_ok() {
                return Ok(());
            }
        }
        // 兜底：PowerShell（不加 CREATE_NO_WINDOW，否则用户看不到新开的终端窗口）
        let escaped = abs.replace('\'', "''");
        let ps_cmd = format!("Set-Location -LiteralPath '{escaped}'");
        spawn_detached("powershell.exe", &["-NoExit", "-Command", &ps_cmd], false)
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &["-a", "Terminal", abs], false)
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        spawn_detached("x-terminal-emulator", &["--working-directory", abs], false)
            .or_else(|_| {
                spawn_detached(
                    "gnome-terminal",
                    &[&format!("--working-directory={abs}")],
                    false,
                )
            })
            .or_else(|_| spawn_detached("konsole", &["--workdir", abs], false))
    }
}

fn open_git_bash(abs: &str) -> Result<(), String> {
    let cd_arg = format!("--cd={abs}");
    #[cfg(windows)]
    {
        let program_files =
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
        let program_files_x86 =
            std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
        let mut candidates = vec![
            PathBuf::from(&program_files).join("Git").join("git-bash.exe"),
            PathBuf::from(&program_files_x86)
                .join("Git")
                .join("git-bash.exe"),
        ];
        // 兼容自定义目录安装的 Git：从 PATH 中的 git.exe 反推上级目录的 git-bash.exe
        if let Some(git_exe) = find_in_path(&["git.exe"]) {
            if let Some(git_root) = git_exe.parent().and_then(|p| p.parent()) {
                candidates.push(git_root.join("git-bash.exe"));
            }
        }
        if let Some(exe) = first_existing(&candidates) {
            return spawn_detached(exe, &[cd_arg], false);
        }
        if let Some(cli) = find_in_path(&["git-bash.exe", "git-bash"]) {
            return spawn_windows_cli(&cli, &[cd_arg]);
        }
        Err("未找到 Git Bash，请确认已安装 Git for Windows".into())
    }
    #[cfg(not(windows))]
    {
        spawn_detached("git-bash", &[cd_arg], false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_valid_and_invalid_targets() {
        assert_eq!(OpenTarget::parse("vscode").unwrap(), OpenTarget::VsCode);
        assert_eq!(OpenTarget::parse("cursor").unwrap(), OpenTarget::Cursor);
        assert_eq!(
            OpenTarget::parse("file_explorer").unwrap(),
            OpenTarget::FileExplorer
        );
        assert_eq!(OpenTarget::parse("terminal").unwrap(), OpenTarget::Terminal);
        assert_eq!(OpenTarget::parse("git_bash").unwrap(), OpenTarget::GitBash);
        assert!(OpenTarget::parse("notepad").is_err());
        assert!(OpenTarget::parse("").is_err());
    }

    #[test]
    fn open_dir_rejects_missing_and_file_paths() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist");
        assert!(open_dir_with(&missing, OpenTarget::FileExplorer).is_err());

        let file = dir.path().join("readme.txt");
        std::fs::write(&file, "hi").unwrap();
        assert!(open_dir_with(&file, OpenTarget::FileExplorer).is_err());
    }

    #[test]
    fn clean_display_path_strips_windows_verbatim_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let cleaned = clean_display_path(dir.path());
        let s = cleaned.to_string_lossy();
        assert!(
            !s.starts_with(r"\\?\"),
            "clean_display_path 不应保留 \\\\?\\ 前缀：{s}"
        );
    }

    #[test]
    fn reveal_and_open_file_reject_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.txt");
        assert!(reveal_in_explorer(&missing).is_err());
        assert!(open_file_with(&missing, OpenTarget::VsCode).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn build_cmd_c_raw_arg_wraps_script_and_args() {
        let script = Path::new(r"D:\Program Files\Microsoft VS Code\bin\code.cmd");
        let raw = build_cmd_c_raw_arg(script, &[r"D:\My Projects\demo".to_string()]);
        assert_eq!(
            raw,
            r#"""D:\Program Files\Microsoft VS Code\bin\code.cmd" "D:\My Projects\demo"""#
        );
    }

    #[cfg(windows)]
    #[test]
    fn gui_exe_from_cli_finds_sibling_parent_exe() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Microsoft VS Code");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = root.join("Code.exe");
        let cli = bin.join("code.cmd");
        std::fs::write(&exe, b"").unwrap();
        std::fs::write(&cli, b"").unwrap();

        assert_eq!(gui_exe_from_cli(&cli, "Code.exe"), Some(exe));
        assert_eq!(gui_exe_from_cli(&cli, "Cursor.exe"), None);
    }

    #[cfg(windows)]
    #[test]
    fn cmd_c_raw_arg_executes_spaced_script_and_arg() {
        use std::os::windows::process::CommandExt;

        let dir = tempfile::tempdir().unwrap();
        let spaced_dir = dir.path().join("Microsoft VS Code").join("bin");
        std::fs::create_dir_all(&spaced_dir).unwrap();
        let script = spaced_dir.join("echo-arg.cmd");
        let out_file = dir.path().join("out.txt");
        let target_arg = dir.path().join("My Repo With Spaces");
        let body = format!("@echo off\r\necho %~1>\"{}\"\r\n", out_file.display());
        std::fs::write(&script, body).unwrap();

        let raw = build_cmd_c_raw_arg(&script, &[target_arg.to_string_lossy().into_owned()]);
        let status = Command::new("cmd.exe")
            .arg("/d")
            .arg("/s")
            .arg("/c")
            .raw_arg(raw)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .unwrap();
        assert!(status.success(), "cmd.exe exit status: {status}");
        let written = std::fs::read_to_string(&out_file).unwrap();
        assert_eq!(written.trim(), target_arg.to_string_lossy());
    }
}
