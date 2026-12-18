mod commands;
mod models;
mod services;

use commands::backup::*;
use commands::document::*;
use commands::file::*;
use commands::library::*;
use commands::stats::*;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
    .invoke_handler(tauri::generate_handler![
        open_file_by_dialog,
        read_file,
        write_file_ensuring_parent,
        save_file_content,
        save_untitled_in_book,
        save_file_as,
        save_png_with_dialog,
        create_backup_with_dialog,
        pick_backup_file,
        restore_backup,
        list_books,
        create_book,
        delete_book,
        rename_book,
        set_book_group,
        clear_book_cover,
        pick_and_set_book_cover,
        get_book_cover_data_url,
        list_documents,
        create_document,
        delete_document,
        rename_document,
        get_chapter_layout,
        save_chapter_layout,
        get_outline_order,
        save_outline_order,
        append_writing_log,
        get_writing_summary_by_date,
        get_writing_logs_by_date,
        get_daily_stats,
        get_daily_stats_by_book,
        get_stats_overview,
        get_weekly_stats,
        get_monthly_stats
    ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}