use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentItem {
    pub name: String,
    pub path: String,
    pub word_count: usize,
    pub kind: String, // "chapter" | "outline"
}

fn sanitize_title(title: &str) -> String {
    let invalid_chars = ['/', '\\', ':', '*', '?', '"', '<', '>', '|'];

    title
        .trim()
        .chars()
        .filter(|c| !invalid_chars.contains(c))
        .collect::<String>()
}

fn ensure_md_extension(name: &str) -> String {
    if name.to_lowercase().ends_with(".md") {
        name.to_string()
    } else {
        format!("{}.md", name)
    }
}

fn is_han(code: u32) -> bool {
    (0x4E00..=0x9FFF).contains(&code)
        || (0x3400..=0x4DBF).contains(&code)
        || (0x20000..=0x2EBEF).contains(&code)
        || (0x30000..=0x323AF).contains(&code)
        || (0xF900..=0xFAFF).contains(&code)
        || (0x2F800..=0x2FA1F).contains(&code)
        || code == 0x3007
}

fn is_digit(code: u32) -> bool {
    (0x30..=0x39).contains(&code) || (0xFF10..=0xFF19).contains(&code)
}

fn is_latin_letter(code: u32) -> bool {
    (0x41..=0x5A).contains(&code)
        || (0x61..=0x7A).contains(&code)
        || (0xFF21..=0xFF3A).contains(&code)
        || (0xFF41..=0xFF5A).contains(&code)
}

fn is_cjk_punct(code: u32) -> bool {
    ((0x3001..=0x303F).contains(&code) && code != 0x3007)
        || (0xFF01..=0xFF0F).contains(&code)
        || (0xFF1A..=0xFF20).contains(&code)
        || (0xFF3B..=0xFF40).contains(&code)
        || (0xFF5B..=0xFF65).contains(&code)
        || (0x2010..=0x2027).contains(&code)
        || (0x2030..=0x205E).contains(&code)
        || (0xFE10..=0xFE19).contains(&code)
        || (0xFE30..=0xFE4F).contains(&code)
        || code == 0x00B7
}

/// 与前端 `shared/lib/wordCount.ts` 一致：
/// 汉字、中文/全角标点、数字各计 1；英文按单词计；半角符号与空白不计。
pub(crate) fn count_words(text: &str) -> usize {
    if text.trim().is_empty() {
        return 0;
    }

    let mut count = 0usize;
    let mut in_latin_word = false;

    for c in text.chars() {
        let code = c as u32;
        if is_latin_letter(code) {
            if !in_latin_word {
                count += 1;
                in_latin_word = true;
            }
            continue;
        }
        in_latin_word = false;
        if is_han(code) || is_digit(code) || is_cjk_punct(code) {
            count += 1;
        }
    }

    count
}

#[cfg(test)]
mod word_count_tests {
    use super::count_words;

    #[test]
    fn counts_by_unified_rules() {
        assert_eq!(count_words(""), 0);
        assert_eq!(count_words("你好，世界。"), 6);
        assert_eq!(count_words("“你好”……——"), 8);
        assert_eq!(count_words("2024年"), 5);
        assert_eq!(count_words("２０２４"), 4);
        assert_eq!(count_words("Hello world, 你好"), 4);
        assert_eq!(count_words("# 标题\n\n- **加粗** > 引用"), 6);
        assert_eq!(count_words("𠀀𪚥"), 2);
        assert_eq!(count_words("约翰·史密斯"), 6);
        assert_eq!(count_words("Ｈｅｌｌｏ"), 1);
    }
}

fn get_kind_and_display_name(path: &Path) -> (String, String) {
    let raw_name = path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();

    if raw_name.starts_with("_outline_") {
        (
            "outline".to_string(),
            raw_name.trim_start_matches("_outline_").to_string(),
        )
    } else {
        ("chapter".to_string(), raw_name)
    }
}

/// 字数缓存：路径 → (修改时间, 文件大小, 字数)。
/// 打开书籍、统计总字数都要知道每章字数；章节上千、单章很长时每次全部重读会很慢，
/// 文件没变（修改时间与大小都相同）就直接用上次的结果。
static WORD_COUNT_CACHE: LazyLock<Mutex<HashMap<PathBuf, (SystemTime, u64, usize)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cached_word_count(path: &Path) -> usize {
    let meta = fs::metadata(path).ok();
    let stamp = meta
        .as_ref()
        .and_then(|m| m.modified().ok().map(|t| (t, m.len())));

    if let Some((mtime, len)) = stamp {
        if let Ok(cache) = WORD_COUNT_CACHE.lock() {
            if let Some(&(t, l, n)) = cache.get(path) {
                if t == mtime && l == len {
                    return n;
                }
            }
        }
    }

    let content = fs::read_to_string(path).unwrap_or_default();
    let n = count_words(&content);

    if let Some((mtime, len)) = stamp {
        if let Ok(mut cache) = WORD_COUNT_CACHE.lock() {
            cache.insert(path.to_path_buf(), (mtime, len, n));
        }
    }
    n
}

fn build_document_item(path: &Path) -> Result<DocumentItem, String> {
    let word_count = cached_word_count(path);
    let (kind, name) = get_kind_and_display_name(path);

    Ok(DocumentItem {
        name,
        path: path.to_string_lossy().to_string(),
        word_count,
        kind,
    })
}

/// Sum of per-document word counts (same algorithm as `list_documents`), i.e. current net text volume.
pub fn sum_word_count_for_book_path(book_path: String) -> Result<i64, String> {
    // 书籍总字数只统计正文章节，不含大纲
    let docs = list_documents(book_path)?;
    Ok(docs
        .iter()
        .filter(|d| d.kind == "chapter")
        .map(|d| d.word_count as i64)
        .sum())
}

pub fn list_documents(book_path: String) -> Result<Vec<DocumentItem>, String> {
    let path = Path::new(&book_path);

    if !path.exists() {
        return Err("书籍目录不存在".to_string());
    }

    let mut docs = vec![];
    let entries = fs::read_dir(path).map_err(|e| e.to_string())?;

    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();

        if p.is_file() {
            if let Some(ext) = p.extension() {
                if ext.to_string_lossy().to_lowercase() == "md" {
                    docs.push(build_document_item(&p)?);
                }
            }
        }
    }

    docs.sort_by(|a, b| {
        let kind_order_a = if a.kind == "chapter" { 0 } else { 1 };
        let kind_order_b = if b.kind == "chapter" { 0 } else { 1 };

        kind_order_a
            .cmp(&kind_order_b)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(docs)
}

pub fn create_document(
    book_path: String,
    title: String,
    kind: String,
) -> Result<DocumentItem, String> {
    let book_dir = PathBuf::from(&book_path);

    if !book_dir.exists() {
        return Err("书籍目录不存在".to_string());
    }

    if !book_dir.is_dir() {
        return Err("书籍路径不是文件夹".to_string());
    }

    let safe_title = sanitize_title(&title);
    if safe_title.trim().is_empty() {
        return Err("名称不能为空".to_string());
    }

    let mut file_name = ensure_md_extension(&safe_title);

    if kind == "outline" {
        file_name = format!("_outline_{}", file_name);
    }

    let file_path = book_dir.join(&file_name);

    if file_path.exists() {
        return Err("已存在同名文件".to_string());
    }

    fs::write(&file_path, "").map_err(|e| format!("创建失败: {}", e))?;

    build_document_item(&file_path)
}

pub fn delete_document(path: String) -> Result<(), String> {
    let file_path = PathBuf::from(&path);

    if !file_path.exists() {
        return Err("文件不存在".to_string());
    }

    if !file_path.is_file() {
        return Err("目标不是文件".to_string());
    }

    fs::remove_file(&file_path).map_err(|e| format!("删除失败: {}", e))?;

    Ok(())
}

pub fn rename_document(path: String, new_title: String) -> Result<DocumentItem, String> {
    let old_path = PathBuf::from(&path);

    if !old_path.exists() {
        return Err("文件不存在".to_string());
    }

    if !old_path.is_file() {
        return Err("目标不是文件".to_string());
    }

    let parent = old_path.parent().ok_or("无法获取所在目录".to_string())?;

    let safe_title = sanitize_title(&new_title);
    if safe_title.trim().is_empty() {
        return Err("新名称不能为空".to_string());
    }

    let old_raw_name = old_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();

    let is_outline = old_raw_name.starts_with("_outline_");

    let mut new_file_name = ensure_md_extension(&safe_title);
    if is_outline {
        new_file_name = format!("_outline_{}", new_file_name);
    }

    let new_path = parent.join(&new_file_name);

    if new_path.exists() && new_path != old_path {
        return Err("已存在同名文件".to_string());
    }

    fs::rename(&old_path, &new_path).map_err(|e| format!("重命名失败: {}", e))?;

    build_document_item(&new_path)
}

/// 文件读写测试：CI 在 macOS 与 Windows 上都会跑（路径分隔符、中文文件名、非法字符、长路径等平台差异）
#[cfg(test)]
mod fs_tests {
    use super::*;
    use crate::services::file_service;

    fn tmp_book(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "glyph-doc-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }

    #[test]
    fn chinese_names_create_list_rename_delete() {
        let book = tmp_book("crud");
        let ch = create_document(s(&book), "第一章：开端，序幕".into(), "chapter".into()).unwrap();
        let ol = create_document(s(&book), "人物设定（主角）".into(), "outline".into()).unwrap();
        assert_eq!(ch.name, "第一章：开端，序幕.md");
        assert_eq!(ch.kind, "chapter");
        assert_eq!(ol.name, "人物设定（主角）.md");
        assert_eq!(ol.kind, "outline");
        assert!(Path::new(&ch.path).is_file());
        assert!(book.join("_outline_人物设定（主角）.md").is_file());

        // 同名再建应报错而不是覆盖
        assert!(create_document(s(&book), "第一章：开端，序幕".into(), "chapter".into()).is_err());

        let docs = list_documents(s(&book)).unwrap();
        assert_eq!(docs.len(), 2);
        assert_eq!(docs[0].kind, "chapter");
        assert_eq!(docs[1].kind, "outline");

        // 返回的路径能直接再交给后端使用（前端拿到的就是这个字符串）
        file_service::write_file(&docs[0].path, "正文。").unwrap();
        assert_eq!(file_service::read_file(&docs[0].path).unwrap(), "正文。");

        let renamed = rename_document(ch.path.clone(), "第一章 新的开始".into()).unwrap();
        assert!(!Path::new(&ch.path).exists());
        assert_eq!(fs::read_to_string(&renamed.path).unwrap(), "正文。");
        let renamed_ol = rename_document(ol.path.clone(), "设定".into()).unwrap();
        assert!(book.join("_outline_设定.md").is_file(), "大纲改名后应保留前缀");
        assert_eq!(renamed_ol.kind, "outline");

        delete_document(renamed.path.clone()).unwrap();
        assert!(!Path::new(&renamed.path).exists());
        assert!(delete_document(renamed.path).is_err());
        let _ = fs::remove_dir_all(&book);
    }

    #[test]
    fn invalid_filename_chars_are_removed() {
        let book = tmp_book("invalid");
        // Windows 文件名不允许 \ / : * ? " < > |；全角标点允许保留
        let d = create_document(
            s(&book),
            "  a/b\\c:d*e?f\"g<h>i|j：？  ".into(),
            "chapter".into(),
        )
        .unwrap();
        assert_eq!(d.name, "abcdefghij：？.md");
        assert!(Path::new(&d.path).is_file());
        assert!(create_document(s(&book), " ?*: ".into(), "chapter".into()).is_err());
        let _ = fs::remove_dir_all(&book);
    }

    #[test]
    fn content_round_trip_and_word_count() {
        let book = tmp_book("content");
        let d = create_document(s(&book), "内容".into(), "chapter".into()).unwrap();
        let text = "# 第一章\r\n\r\n“你好，”她说。……——《书》、（注）！？；：‘引’\r\nEmoji 🎉 与生僻字𠀀。\n";
        file_service::write_file(&d.path, text).unwrap();
        // 原样写入、原样读出（含 CRLF 与四字节字符）
        assert_eq!(file_service::read_file(&d.path).unwrap(), text);
        let listed = list_documents(s(&book)).unwrap();
        assert_eq!(listed[0].word_count, count_words(text));
        // 换行风格不影响字数
        assert_eq!(count_words(text), count_words(&text.replace("\r\n", "\n")));
        // ……、—— 每个字符各计 1（与“你好”……—— 计 8 一致）
        assert_eq!(count_words("，。！？；：“”‘’（）《》、……——"), 19);

        // 文件改写后字数缓存要失效
        file_service::write_file(&d.path, "一二三").unwrap();
        assert_eq!(list_documents(s(&book)).unwrap()[0].word_count, 3);
        file_service::write_file(&d.path, "abc def").unwrap();
        assert_eq!(list_documents(s(&book)).unwrap()[0].word_count, 2);
        let _ = fs::remove_dir_all(&book);
    }

    #[test]
    fn long_paths_work() {
        // Windows 传统路径上限 260 字符；书名、章节名都很长时也要能读写
        let mut book = tmp_book("long");
        for i in 0..4 {
            book = book.join(format!("很长的书籍目录名称用来测试路径长度限制第{}层", i).repeat(2));
        }
        fs::create_dir_all(&book).unwrap();
        let title = "长".repeat(120);
        let d = create_document(s(&book), title.clone(), "chapter".into()).unwrap();
        assert!(d.path.chars().count() > 260, "path len {}", d.path.chars().count());
        file_service::write_file(&d.path, "内容。").unwrap();
        assert_eq!(file_service::read_file(&d.path).unwrap(), "内容。");
        assert_eq!(list_documents(s(&book)).unwrap()[0].word_count, 3);
        let r = rename_document(d.path, "短名".into()).unwrap();
        assert!(Path::new(&r.path).is_file());
        let _ = fs::remove_dir_all(std::env::temp_dir().join(format!(
            "glyph-doc-test-long-{}",
            std::process::id()
        )));
    }

    #[test]
    fn reserved_windows_names_do_not_lose_data() {
        // Windows 保留设备名（CON、NUL、COM1…）：要么报错，要么真的建成文件并能读回，不能“写成功但文件不存在”
        let book = tmp_book("reserved");
        for name in ["CON", "nul", "COM1", "AUX", "LPT1", "PRN"] {
            match create_document(s(&book), name.into(), "chapter".into()) {
                Ok(d) => {
                    file_service::write_file(&d.path, "数据").unwrap_or_else(|e| {
                        panic!("{}: 创建成功但写入失败: {}", name, e)
                    });
                    assert_eq!(
                        file_service::read_file(&d.path).ok().as_deref(),
                        Some("数据"),
                        "{}: 写入后读不回",
                        name
                    );
                    let listed = list_documents(s(&book)).unwrap();
                    assert!(
                        listed.iter().any(|x| x.path == d.path),
                        "{}: 创建成功但列表里没有",
                        name
                    );
                }
                Err(e) => assert!(!e.is_empty()),
            }
        }
        let _ = fs::remove_dir_all(&book);
    }
}
