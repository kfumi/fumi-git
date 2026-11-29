mod ai;
mod commands;
mod config;
mod git;
mod secrets;
mod watcher;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            let config_path = dir.join("config.json");
            let cfg = config::load(&config_path);
            app.manage(commands::AppState {
                config_path,
                config: std::sync::Mutex::new(cfg),
                active: std::sync::Mutex::new(None),
                repo_watcher: std::sync::Mutex::new(None),
                write_lock: std::sync::Arc::new(std::sync::Mutex::new(())),
                ai_cancels: std::sync::Mutex::new(std::collections::HashMap::new()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_config,
            commands::set_theme,
            commands::set_appearance,
            commands::open_repo,
            commands::remove_recent,
            commands::get_log,
            commands::get_user_identity,
            commands::get_commit_detail,
            commands::get_status,
            commands::get_worktree_diff,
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
            commands::revert_commit,
            commands::cherry_pick,
            commands::cherry_pick_skip,
            commands::cherry_pick_keep,
            commands::get_compare,
            commands::get_ai_config,
            commands::set_ai_config,
            commands::test_ai_connection,
            commands::generate_commit_message,
            commands::cancel_ai_generation,
            commands::suggest_conflict_resolutions,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
