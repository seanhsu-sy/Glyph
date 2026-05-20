use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OutlineOrderFile {
    #[serde(default)]
    paths: Vec<String>,
}

fn outline_order_file_path(book_dir: &Path) -> std::path::PathBuf {
    book_dir.join(".glyph").join("outline-order.json")
}

fn read_order_file(book_dir: &Path) -> Vec<String> {
    let path = outline_order_file_path(book_dir);
    if let Ok(bytes) = fs::read(&path) {
        if let Ok(file) = serde_json::from_slice::<OutlineOrderFile>(&bytes) {
            return file.paths;
        }
    }
    Vec::new()
}

fn write_order_file(book_dir: &Path, paths: &[String]) -> Result<(), String> {
    let glyph_dir = book_dir.join(".glyph");
    fs::create_dir_all(&glyph_dir).map_err(|e| format!("创建 .glyph 失败: {}", e))?;
    let file = OutlineOrderFile {
        paths: paths.to_vec(),
    };
    let json = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
    fs::write(outline_order_file_path(book_dir), json).map_err(|e| {
        format!("保存大纲顺序失败: {}", e)
    })
}

/// 与当前大纲文件列表对齐：剔除已删、按文件名顺序补上未记录的新大纲。
pub fn reconcile_outline_order(mut order: Vec<String>, outline_paths: &[String]) -> Vec<String> {
    let valid: HashSet<&str> = outline_paths.iter().map(|s| s.as_str()).collect();

    order.retain(|p| valid.contains(p.as_str()));

    let mut seen: HashSet<&str> = order.iter().map(|s| s.as_str()).collect();

    let mut missing: Vec<String> = outline_paths
        .iter()
        .filter(|p| !seen.contains(p.as_str()))
        .cloned()
        .collect();

    missing.sort_by(|a, b| {
        let name_a = Path::new(a)
            .file_name()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let name_b = Path::new(b)
            .file_name()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        name_a.cmp(&name_b)
    });

    order.extend(missing);
    order
}

pub fn get_outline_order(
    book_path: String,
    outline_paths: Vec<String>,
) -> Result<Vec<String>, String> {
    let book_dir = Path::new(&book_path);
    if !book_dir.exists() {
        return Err("书籍目录不存在".to_string());
    }
    let raw = read_order_file(book_dir);
    Ok(reconcile_outline_order(raw, &outline_paths))
}

pub fn save_outline_order(book_path: String, paths: Vec<String>) -> Result<(), String> {
    let book_dir = Path::new(&book_path);
    if !book_dir.exists() {
        return Err("书籍目录不存在".to_string());
    }
    write_order_file(book_dir, &paths)
}
