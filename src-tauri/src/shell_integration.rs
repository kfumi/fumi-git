//! 桌面端系统集成：Windows 资源管理器右键「用 FumiGit 打开」（HKCU，无需管理员权限）
//! 以及命令行启动参数解析（支持从右键菜单直接传入目标目录打开仓库）。
//!
//! 保持平台中立接口：非 Windows 平台返回 `supported: false`，不引入平台编译错误。

use serde::Serialize;
use std::path::PathBuf;

/// 右键菜单显示文案
pub const CONTEXT_MENU_LABEL: &str = "用 FumiGit 打开";
/// 文件夹右键注册表键（HKCU，无需管理员权限）
pub const DIR_SHELL_KEY: &str = r"HKCU\Software\Classes\Directory\shell\FumiGit";
/// 文件夹空白处右键注册表键（HKCU，无需管理员权限）
pub const BG_SHELL_KEY: &str = r"HKCU\Software\Classes\Directory\Background\shell\FumiGit";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ShellIntegrationStatus {
    /// 当前操作系统是否支持该集成（仅 Windows 为 true）
    pub supported: bool,
    /// 是否已注册右键菜单
    pub installed: bool,
}

/// 从进程启动参数中提取目标仓库路径（跳过 argv[0] 与 `--` 开关参数）。
/// 兼容 Windows 资源管理器 `%V` 在盘符根目录传入 `D:\"` 等尾引号边界。
pub fn extract_launch_repo_path<I, S>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for raw in args.into_iter().skip(1) {
        let s = raw.as_ref().trim();
        if s.is_empty() || s.starts_with('-') {
            continue;
        }
        let cleaned = s.trim_matches('"').trim();
        if cleaned.is_empty() {
            continue;
        }
        return Some(PathBuf::from(cleaned));
    }
    None
}

/// 构造注册表写入命令参数列表（纯函数，便于跨平台单测）
pub fn build_install_reg_args(exe_path: &str) -> Vec<Vec<String>> {
    let icon_val = format!("\"{exe_path}\",0");
    let dir_cmd = format!("\"{exe_path}\" \"%1\"");
    let bg_cmd = format!("\"{exe_path}\" \"%V\"");
    let dir_cmd_key = format!(r"{DIR_SHELL_KEY}\command");
    let bg_cmd_key = format!(r"{BG_SHELL_KEY}\command");

    vec![
        vec![
            "add".into(),
            DIR_SHELL_KEY.into(),
            "/ve".into(),
            "/d".into(),
            CONTEXT_MENU_LABEL.into(),
            "/f".into(),
        ],
        vec![
            "add".into(),
            DIR_SHELL_KEY.into(),
            "/v".into(),
            "Icon".into(),
            "/d".into(),
            icon_val.clone(),
            "/f".into(),
        ],
        vec![
            "add".into(),
            dir_cmd_key,
            "/ve".into(),
            "/d".into(),
            dir_cmd,
            "/f".into(),
        ],
        vec![
            "add".into(),
            BG_SHELL_KEY.into(),
            "/ve".into(),
            "/d".into(),
            CONTEXT_MENU_LABEL.into(),
            "/f".into(),
        ],
        vec![
            "add".into(),
            BG_SHELL_KEY.into(),
            "/v".into(),
            "Icon".into(),
            "/d".into(),
            icon_val,
            "/f".into(),
        ],
        vec![
            "add".into(),
            bg_cmd_key,
            "/ve".into(),
            "/d".into(),
            bg_cmd,
            "/f".into(),
        ],
    ]
}

/// 构造注册表删除命令参数列表（纯函数）
pub fn build_uninstall_reg_args() -> Vec<Vec<String>> {
    vec![
        vec!["delete".into(), DIR_SHELL_KEY.into(), "/f".into()],
        vec!["delete".into(), BG_SHELL_KEY.into(), "/f".into()],
    ]
}

#[cfg(target_os = "windows")]
fn run_reg(args: &[String]) -> Result<std::process::Output, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("reg.exe")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法执行 reg.exe：{e}"))
}

/// 查询当前系统的右键菜单集成状态
pub fn status() -> ShellIntegrationStatus {
    #[cfg(target_os = "windows")]
    {
        let query_dir = vec!["query".into(), DIR_SHELL_KEY.into()];
        let query_bg = vec!["query".into(), BG_SHELL_KEY.into()];
        let dir_ok = run_reg(&query_dir)
            .map(|o| o.status.success())
            .unwrap_or(false);
        let bg_ok = run_reg(&query_bg)
            .map(|o| o.status.success())
            .unwrap_or(false);
        ShellIntegrationStatus {
            supported: true,
            installed: dir_ok && bg_ok,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        ShellIntegrationStatus {
            supported: false,
            installed: false,
        }
    }
}

/// 启用或禁用 Windows 资源管理器右键「用 FumiGit 打开」（写入/删除 HKCU，无需管理员权限）
pub fn set_enabled(enabled: bool) -> Result<ShellIntegrationStatus, String> {
    #[cfg(target_os = "windows")]
    {
        if enabled {
            let exe = std::env::current_exe()
                .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
            let exe_str = exe
                .to_str()
                .ok_or_else(|| "当前程序路径包含非 UTF-8 字符".to_string())?;
            for args in build_install_reg_args(exe_str) {
                let out = run_reg(&args)?;
                if !out.status.success() {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if msg.is_empty() {
                        "写入资源管理器右键菜单失败".into()
                    } else {
                        format!("写入资源管理器右键菜单失败：{msg}")
                    });
                }
            }
        } else {
            for args in build_uninstall_reg_args() {
                // 键不存在时 reg delete 返回非零，忽略并按最终状态校验
                let _ = run_reg(&args)?;
            }
        }
        Ok(status())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("当前操作系统不支持 Windows 资源管理器右键集成".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_launch_repo_path_skips_argv0_and_flags() {
        assert_eq!(
            extract_launch_repo_path(["fumi-git.exe", "--debug", r"D:\project\fumi-git"]),
            Some(PathBuf::from(r"D:\project\fumi-git"))
        );
        assert_eq!(
            extract_launch_repo_path(["fumi-git.exe", "--minimized"]),
            None
        );
        assert_eq!(extract_launch_repo_path(["fumi-git.exe"]), None);
    }

    #[test]
    fn extract_launch_repo_path_strips_explorer_quotes() {
        assert_eq!(
            extract_launch_repo_path(["fumi-git.exe", r#""D:\my repo\proj""#]),
            Some(PathBuf::from(r"D:\my repo\proj"))
        );
        assert_eq!(
            extract_launch_repo_path(["fumi-git.exe", r#"D:\""#]),
            Some(PathBuf::from(r"D:\"))
        );
    }

    #[test]
    fn install_and_uninstall_reg_args_cover_dir_and_background() {
        let install = build_install_reg_args(r"C:\Program Files\FumiGit\fumi-git.exe");
        assert_eq!(install.len(), 6);
        assert!(install.iter().any(|a| a.contains(&DIR_SHELL_KEY.to_string())));
        assert!(install.iter().any(|a| a.contains(&BG_SHELL_KEY.to_string())));
        assert!(install
            .iter()
            .any(|a| a.iter().any(|s| s.contains(r#""%1""#))));
        assert!(install
            .iter()
            .any(|a| a.iter().any(|s| s.contains(r#""%V""#))));

        let uninstall = build_uninstall_reg_args();
        assert_eq!(uninstall.len(), 2);
        assert_eq!(uninstall[0][1], DIR_SHELL_KEY);
        assert_eq!(uninstall[1][1], BG_SHELL_KEY);
    }
}
