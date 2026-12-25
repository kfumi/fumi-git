mod ai;
mod commands;
mod config;
mod git;
mod open_target;
mod secrets;
mod shell_integration;
mod watcher;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init());
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            let config_path = dir.join("config.json");
            let cfg = config::load(&config_path);
            let initial_repo_path = shell_integration::extract_launch_repo_path(std::env::args())
                .map(|p| p.to_string_lossy().to_string());
            let log_handle = app.handle().clone();
            git::set_command_log_emitter(move |entry| {
                let _ = log_handle.emit("git-command-log", entry);
            });
            app.manage(commands::AppState {
                config_path,
                config: std::sync::Mutex::new(cfg),
                repos: std::sync::Mutex::new(std::collections::HashMap::new()),
                active_path: std::sync::Mutex::new(None),
                repo_watcher: std::sync::Mutex::new(None),
                ai_cancels: std::sync::Mutex::new(std::collections::HashMap::new()),
                initial_repo_path: std::sync::Mutex::new(initial_repo_path),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_config,
            commands::set_theme,
            commands::set_appearance,
            commands::set_default_open_target,
            commands::open_repo,
            commands::close_repo_session,
            commands::clone_repo,
            commands::init_repo,
            commands::remove_recent,
            commands::get_log,
            commands::get_user_identity,
            commands::get_commit_detail,
            commands::get_status,
            commands::get_worktree_diff,
            commands::apply_patch,
            commands::add_to_gitignore,
            commands::stage_paths,
            commands::unstage_paths,
            commands::commit_staged,
            commands::get_last_commit_message,
            commands::fetch_remote,
            commands::pull_remote,
            commands::push_remote,
            commands::get_branch_summary,
            commands::switch_branch,
            commands::stash_push,
            commands::stash_list,
            commands::stash_diff,
            commands::stash_apply,
            commands::stash_drop,
            commands::discard_worktree,
            commands::delete_untracked,
            commands::discard_staged,
            commands::discard_staged_new,
            commands::discard_all,
            commands::create_branch,
            commands::delete_branch,
            commands::branch_unmerged_count,
            commands::rename_branch,
            commands::reset_branch,
            commands::undo_commit,
            commands::list_worktrees,
            commands::worktree_add,
            commands::worktree_remove,
            commands::worktree_lock,
            commands::worktree_unlock,
            commands::worktree_prune,
            commands::worktree_dirty_files,
            commands::set_upstream,
            commands::unset_upstream,
            commands::create_tag,
            commands::delete_tag,
            commands::delete_remote_tag,
            commands::push_tag,
            commands::push_all_tags,
            commands::add_remote,
            commands::set_remote_url,
            commands::rename_remote,
            commands::remove_remote,
            commands::checkout_commit,
            commands::amend_message,
            commands::rebase,
            commands::push_upstream,
            commands::push_to,
            commands::push_all_remotes,
            commands::delete_remote_branch,
            commands::list_remotes,
            commands::remote_url,
            commands::list_refs,
            commands::merge_upstream,
            commands::abort_operation,
            commands::conflict_versions,
            commands::read_worktree_file,
            commands::write_worktree_file,
            commands::resolve_take,
            commands::continue_operation,
            commands::open_file_in_editor,
            commands::open_repo_with,
            commands::open_path_with,
            commands::reveal_file,
            commands::open_worktree_file_with,
            commands::revert_commit,
            commands::cherry_pick,
            commands::cherry_pick_skip,
            commands::cherry_pick_keep,
            commands::get_compare,
            commands::resolve_commit_hash,
            commands::get_file_history,
            commands::get_file_commit_diff,
            commands::get_rebase_commits,
            commands::interactive_rebase,
            commands::get_reflog,
            commands::get_ai_config,
            commands::set_ai_config,
            commands::test_ai_connection,
            commands::generate_commit_message,
            commands::cancel_ai_generation,
            commands::suggest_conflict_resolutions,
            commands::get_command_logs,
            commands::clear_command_logs,
            commands::get_worktree_binary_diff,
            commands::get_commit_binary_diff,
            commands::get_repo_identity_config,
            commands::set_repo_identity,
            commands::read_gitignore,
            commands::write_gitignore,
            commands::list_repo_hooks,
            commands::read_hook_preview,
            commands::take_initial_repo_path,
            commands::get_shell_integration_status,
            commands::set_shell_integration,
            commands::list_prune_candidates,
            commands::delete_branches,
            commands::get_file_blame,
            commands::list_submodules,
            commands::submodule_update,
            commands::submodule_sync,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
