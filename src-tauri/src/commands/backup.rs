//! 写作总览「一键备份 / 从备份恢复」。
//!
//! 备份为一个 zip：
//! - `glyph-backup.json`：清单（类型、时间、版本、书籍数）
//! - `GlyphBooks/...`：书库文件夹（含 `.glyph/` 卷结构、大纲顺序、封面等）
//! - `app-data/writing_logs.json`：写作统计（仅「全部」）
//! - `app-data/local-storage.json`：伏笔批注、书籍简介、设置等（仅「全部」，由前端提供）
//!
//! 恢复时先完整解压到临时文件夹，成功后才把现有书库改名为
//! `GlyphBooks-恢复前-时间` 保留，再换上备份内容；不会删除任何现有文件。

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use chrono::Local;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::services::book_service::get_books_root;

const MANIFEST_NAME: &str = "glyph-backup.json";
const BOOKS_PREFIX: &str = "GlyphBooks/";
const STATS_ENTRY: &str = "app-data/writing_logs.json";
const LOCAL_STORAGE_ENTRY: &str = "app-data/local-storage.json";

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    app: String,
    format: u32,
    /// "full" | "books"
    kind: String,
    created_at: String,
    app_version: String,
    book_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    path: String,
    file_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    path: String,
    kind: String,
    created_at: String,
    app_version: String,
    book_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// 原书库改名后的位置（原书库为空或不存在时为 None）
    previous_books_path: Option<String>,
    /// 「全部」备份中的前端数据（JSON 字符串），由前端写回 localStorage
    local_storage: Option<String>,
}

fn stats_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取 app 数据目录失败: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 app 数据目录失败: {}", e))?;
    Ok(dir.join("writing_logs.json"))
}

fn is_junk(name: &str) -> bool {
    name == ".DS_Store" || name == "Thumbs.db" || name == "desktop.ini"
}

/// 递归收集文件夹（含空文件夹）与文件，路径统一用 `/`
fn collect(root: &Path, dir: &Path, dirs: &mut Vec<String>, files: &mut Vec<(String, PathBuf)>) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("读取文件夹失败 {}: {}", dir.display(), e))?
        .filter_map(|e| e.ok())
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_junk(&name) {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(root)
            .map_err(|_| "路径错误".to_string())?
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_dir() {
            dirs.push(format!("{}/", rel));
            collect(root, &path, dirs, files)?;
        } else if file_type.is_file() {
            files.push((rel, path));
        }
        // 符号链接等跳过
    }
    Ok(())
}

fn count_books(root: &Path) -> usize {
    fs::read_dir(root)
        .map(|it| {
            it.filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .count()
        })
        .unwrap_or(0)
}

fn write_zip(
    target: &Path,
    manifest: &BackupManifest,
    books_root: &Path,
    stats: Option<&Path>,
    local_storage: Option<&str>,
) -> Result<usize, String> {
    let file = File::create(target).map_err(|e| format!("创建备份文件失败: {}", e))?;
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    let dir_opts = SimpleFileOptions::default().unix_permissions(0o755);
    let mut count = 0usize;

    let manifest_json = serde_json::to_vec_pretty(manifest).map_err(|e| e.to_string())?;
    zip.start_file(MANIFEST_NAME, opts).map_err(|e| e.to_string())?;
    zip.write_all(&manifest_json).map_err(|e| e.to_string())?;

    zip.add_directory(BOOKS_PREFIX, dir_opts).map_err(|e| e.to_string())?;
    if books_root.is_dir() {
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        collect(books_root, books_root, &mut dirs, &mut files)?;
        for d in dirs {
            zip.add_directory(format!("{}{}", BOOKS_PREFIX, d), dir_opts)
                .map_err(|e| e.to_string())?;
        }
        for (rel, path) in files {
            let mut buf = Vec::new();
            File::open(&path)
                .and_then(|mut f| f.read_to_end(&mut buf))
                .map_err(|e| format!("读取文件失败 {}: {}", path.display(), e))?;
            zip.start_file(format!("{}{}", BOOKS_PREFIX, rel), opts)
                .map_err(|e| e.to_string())?;
            zip.write_all(&buf).map_err(|e| e.to_string())?;
            count += 1;
        }
    }

    if let Some(stats) = stats {
        if stats.is_file() {
            let data = fs::read(stats).map_err(|e| format!("读取写作统计失败: {}", e))?;
            zip.start_file(STATS_ENTRY, opts).map_err(|e| e.to_string())?;
            zip.write_all(&data).map_err(|e| e.to_string())?;
            count += 1;
        }
    }
    if let Some(ls) = local_storage {
        zip.start_file(LOCAL_STORAGE_ENTRY, opts).map_err(|e| e.to_string())?;
        zip.write_all(ls.as_bytes()).map_err(|e| e.to_string())?;
        count += 1;
    }

    zip.finish().map_err(|e| format!("写入备份文件失败: {}", e))?;
    Ok(count)
}

/// 一键备份：弹出保存对话框，把书库（以及「全部」时的统计与前端数据）打包成 zip。
#[tauri::command]
pub async fn create_backup_with_dialog(
    app: AppHandle,
    full: bool,
    local_storage: Option<String>,
    default_name: String,
) -> Result<Option<BackupResult>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .add_filter("Glyph 备份", &["zip"])
        .set_file_name(&default_name)
        .save_file(move |p| {
            let _ = tx.send(p);
        });
    let selected = rx.recv().map_err(|_| "Dialog canceled".to_string())?;
    let Some(file_path) = selected else {
        return Ok(None);
    };
    let mut target = file_path
        .into_path()
        .map_err(|_| "无法识别保存位置".to_string())?;
    let is_zip = target
        .extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case("zip"))
        .unwrap_or(false);
    if !is_zip {
        target.set_extension("zip");
    }

    let books_root = get_books_root()?;
    let stats = if full { Some(stats_path(&app)?) } else { None };
    let manifest = BackupManifest {
        app: "Glyph".into(),
        format: 1,
        kind: if full { "full" } else { "books" }.into(),
        created_at: Local::now().format("%Y-%m-%d %H:%M").to_string(),
        app_version: app.package_info().version.to_string(),
        book_count: count_books(&books_root),
    };

    // 先写临时文件，完成后再改名，避免中途失败留下残缺的备份
    let tmp = target.with_extension("zip.part");
    let result = write_zip(
        &tmp,
        &manifest,
        &books_root,
        stats.as_deref(),
        if full { local_storage.as_deref() } else { None },
    );
    let count = match result {
        Ok(c) => c,
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
    };
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("无法覆盖已有文件: {}", e))?;
    }
    fs::rename(&tmp, &target).map_err(|e| format!("保存备份失败: {}", e))?;

    Ok(Some(BackupResult {
        path: target.to_string_lossy().to_string(),
        file_count: count,
    }))
}

fn read_manifest(archive: &mut ZipArchive<File>) -> Result<BackupManifest, String> {
    let mut entry = archive
        .by_name(MANIFEST_NAME)
        .map_err(|_| "这不是 Glyph 备份文件（缺少备份清单）".to_string())?;
    let mut text = String::new();
    entry.read_to_string(&mut text).map_err(|e| e.to_string())?;
    let manifest: BackupManifest =
        serde_json::from_str(&text).map_err(|_| "备份清单已损坏".to_string())?;
    if manifest.app != "Glyph" {
        return Err("这不是 Glyph 备份文件".into());
    }
    if manifest.format > 1 {
        return Err("这个备份来自更新版本的 Glyph，请先升级应用".into());
    }
    Ok(manifest)
}

/// 选择备份文件并读取清单（不做任何修改），供前端确认。
#[tauri::command]
pub async fn pick_backup_file(app: AppHandle) -> Result<Option<BackupInfo>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .add_filter("Glyph 备份", &["zip"])
        .pick_file(move |p| {
            let _ = tx.send(p);
        });
    let selected = rx.recv().map_err(|_| "Dialog canceled".to_string())?;
    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| "无法识别所选文件".to_string())?;
    let file = File::open(&path).map_err(|e| format!("打开备份失败: {}", e))?;
    let mut archive = ZipArchive::new(file).map_err(|_| "备份文件已损坏或不是 zip".to_string())?;
    let m = read_manifest(&mut archive)?;
    Ok(Some(BackupInfo {
        path: path.to_string_lossy().to_string(),
        kind: m.kind,
        created_at: m.created_at,
        app_version: m.app_version,
        book_count: m.book_count,
    }))
}

type Extracted = (Option<Vec<u8>>, Option<String>);

/// 把备份中的书库解压到 `staging`；「全部」备份同时取出写作统计与前端数据
fn extract_backup(archive: &mut ZipArchive<File>, staging: &Path, full: bool) -> Result<Extracted, String> {
    let mut stats_data: Option<Vec<u8>> = None;
    let mut local_storage: Option<String> = None;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if name == STATS_ENTRY {
            if full {
                let mut buf = Vec::new();
                entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
                serde_json::from_slice::<serde_json::Value>(&buf)
                    .map_err(|_| "备份中的写作统计已损坏".to_string())?;
                stats_data = Some(buf);
            }
            continue;
        }
        if name == LOCAL_STORAGE_ENTRY {
            if full {
                let mut text = String::new();
                entry.read_to_string(&mut text).map_err(|e| e.to_string())?;
                serde_json::from_str::<serde_json::Value>(&text)
                    .map_err(|_| "备份中的设置数据已损坏".to_string())?;
                local_storage = Some(text);
            }
            continue;
        }
        let Some(rel) = name.strip_prefix(BOOKS_PREFIX) else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }
        // 防止 ../ 等路径越出目标文件夹
        let Some(safe) = entry.enclosed_name() else {
            return Err(format!("备份中有不安全的路径：{}", name));
        };
        let safe_rel = safe
            .strip_prefix("GlyphBooks")
            .map_err(|_| format!("备份中有异常路径：{}", name))?
            .to_path_buf();
        let out = staging.join(&safe_rel);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        } else {
            if let Some(p) = out.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            let mut f = File::create(&out).map_err(|e| format!("写入失败 {}: {}", out.display(), e))?;
            std::io::copy(&mut entry, &mut f).map_err(|e| e.to_string())?;
        }
    }
    Ok((stats_data, local_storage))
}

/// 从备份恢复。现有书库改名保留，写作统计另存一份旧版本。
#[tauri::command(async)]
pub fn restore_backup(app: AppHandle, path: String) -> Result<RestoreResult, String> {
    let file = File::open(&path).map_err(|e| format!("打开备份失败: {}", e))?;
    let mut archive = ZipArchive::new(file).map_err(|_| "备份文件已损坏或不是 zip".to_string())?;
    let manifest = read_manifest(&mut archive)?;
    let full = manifest.kind == "full";

    let books_root = get_books_root()?;
    let parent = books_root
        .parent()
        .ok_or("无法定位书库所在文件夹")?
        .to_path_buf();
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let staging = parent.join(format!(".GlyphBooks-恢复中-{}", stamp));
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(&staging).map_err(|e| format!("创建临时文件夹失败: {}", e))?;

    // 1) 全部解压到临时文件夹；任何一步失败都不动现有数据
    let extract = extract_backup(&mut archive, &staging, full);
    let (stats_data, local_storage) = match extract {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
    };

    // 2) 现有书库改名保留（空文件夹直接移除），再换上备份内容
    let mut previous_books_path = None;
    if books_root.exists() {
        let is_empty = fs::read_dir(&books_root)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if is_empty {
            let _ = fs::remove_dir(&books_root);
        } else {
            let keep = parent.join(format!("GlyphBooks-恢复前-{}", stamp));
            if let Err(e) = fs::rename(&books_root, &keep) {
                let _ = fs::remove_dir_all(&staging);
                return Err(format!(
                    "无法移动现有书库（请关闭正在使用书库文件的其他程序后重试）：{}",
                    e
                ));
            }
            previous_books_path = Some(keep.to_string_lossy().to_string());
        }
    }
    if let Err(e) = fs::rename(&staging, &books_root) {
        // 尽量把原书库放回去
        if let Some(prev) = &previous_books_path {
            let _ = fs::rename(prev, &books_root);
        }
        return Err(format!("恢复书库失败：{}", e));
    }

    // 3) 写作统计：旧文件另存一份再覆盖
    if let Some(data) = stats_data {
        let stats = stats_path(&app)?;
        if stats.is_file() {
            let keep = stats.with_file_name(format!("writing_logs-恢复前-{}.json", stamp));
            let _ = fs::copy(&stats, keep);
        }
        fs::write(&stats, data).map_err(|e| format!("恢复写作统计失败：{}", e))?;
    }

    Ok(RestoreResult {
        previous_books_path,
        local_storage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("glyph-backup-test-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn manifest(kind: &str) -> BackupManifest {
        BackupManifest {
            app: "Glyph".into(),
            format: 1,
            kind: kind.into(),
            created_at: "2026-12-15 23:30".into(),
            app_version: "3.1.0".into(),
            book_count: 2,
        }
    }

    #[test]
    fn full_backup_round_trip() {
        let base = tmpdir("full");
        let books = base.join("GlyphBooks");
        fs::create_dir_all(books.join("长夜将尽/.glyph")).unwrap();
        fs::create_dir_all(books.join("空书")).unwrap();
        fs::write(books.join("长夜将尽/第一章.md"), "# 第一章\n正文，含标点。").unwrap();
        fs::write(books.join("长夜将尽/.glyph/meta.json"), "{\"id\":\"a\"}").unwrap();
        fs::write(books.join(".DS_Store"), "junk").unwrap();
        let stats = base.join("writing_logs.json");
        fs::write(&stats, "{\"logs\":[]}").unwrap();

        let zip_path = base.join("b.zip");
        let n = write_zip(&zip_path, &manifest("full"), &books, Some(&stats), Some("{\"glyph_theme_id_v1\":\"dark\"}")).unwrap();
        assert_eq!(n, 4); // 2 本书文件 + 统计 + 设置

        let mut ar = ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        assert_eq!(read_manifest(&mut ar).unwrap().kind, "full");
        let staging = base.join("out");
        fs::create_dir_all(&staging).unwrap();
        let (st, ls) = extract_backup(&mut ar, &staging, true).unwrap();
        assert_eq!(fs::read_to_string(staging.join("长夜将尽/第一章.md")).unwrap(), "# 第一章\n正文，含标点。");
        assert!(staging.join("长夜将尽/.glyph/meta.json").is_file());
        assert!(staging.join("空书").is_dir(), "空文件夹应保留");
        assert!(!staging.join(".DS_Store").exists(), "系统垃圾文件不应备份");
        assert_eq!(st.unwrap(), b"{\"logs\":[]}");
        assert!(ls.unwrap().contains("glyph_theme_id_v1"));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn books_only_backup_has_no_app_data() {
        let base = tmpdir("books");
        let books = base.join("GlyphBooks");
        fs::create_dir_all(books.join("书")).unwrap();
        fs::write(books.join("书/a.md"), "x").unwrap();
        let zip_path = base.join("b.zip");
        write_zip(&zip_path, &manifest("books"), &books, None, None).unwrap();
        let mut ar = ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let staging = base.join("out");
        fs::create_dir_all(&staging).unwrap();
        let (st, ls) = extract_backup(&mut ar, &staging, false).unwrap();
        assert!(st.is_none() && ls.is_none());
        assert!(staging.join("书/a.md").is_file());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn rejects_non_glyph_zip_and_unsafe_paths() {
        let base = tmpdir("bad");
        // 没有清单的 zip
        let plain = base.join("plain.zip");
        {
            let mut z = ZipWriter::new(File::create(&plain).unwrap());
            z.start_file("a.txt", SimpleFileOptions::default()).unwrap();
            z.write_all(b"x").unwrap();
            z.finish().unwrap();
        }
        let mut ar = ZipArchive::new(File::open(&plain).unwrap()).unwrap();
        assert!(read_manifest(&mut ar).is_err());

        // 含 ../ 的恶意路径
        let evil = base.join("evil.zip");
        {
            let mut z = ZipWriter::new(File::create(&evil).unwrap());
            z.start_file("GlyphBooks/../../escape.txt", SimpleFileOptions::default()).unwrap();
            z.write_all(b"x").unwrap();
            z.finish().unwrap();
        }
        let mut ar = ZipArchive::new(File::open(&evil).unwrap()).unwrap();
        let staging = base.join("out");
        fs::create_dir_all(&staging).unwrap();
        assert!(extract_backup(&mut ar, &staging, true).is_err());
        assert!(!base.join("escape.txt").exists());
        fs::remove_dir_all(&base).unwrap();
    }
}
