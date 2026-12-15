/**
 * 统一字数统计（编辑区、章节列表、书籍总字数、写作统计一致；与 Rust `document_service::count_words` 保持一致）：
 * - 每个汉字计 1（含生僻字扩展区）
 * - 每个中文/全角标点计 1（，。、！？「」《》“”……——等）
 * - 每个数字计 1（半角、全角均可，`2024` 计 4）
 * - 英文按单词计（连续字母为一个词，含全角字母）
 * - 半角符号（Markdown 的 # * - > | 等）与空白不计
 */
export function countWords(text: string): number {
  if (!text.trim()) return 0;

  let count = 0;
  let inLatinWord = false;

  for (const c of text) {
    const code = c.codePointAt(0)!;
    if (isLatinLetter(code)) {
      if (!inLatinWord) {
        count += 1;
        inLatinWord = true;
      }
      continue;
    }
    inLatinWord = false;
    if (isHan(code) || isDigit(code) || isCjkPunct(code)) {
      count += 1;
    }
  }

  return count;
}

function isHan(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // 基本区
    (code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
    (code >= 0x20000 && code <= 0x2ebef) || // 扩展 B–F
    (code >= 0x30000 && code <= 0x323af) || // 扩展 G–H
    (code >= 0xf900 && code <= 0xfaff) || // 兼容汉字
    (code >= 0x2f800 && code <= 0x2fa1f) || // 兼容汉字补充
    code === 0x3007 // 〇
  );
}

function isDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0xff10 && code <= 0xff19) // ０-９
  );
}

function isLatinLetter(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0xff21 && code <= 0xff3a) || // Ａ-Ｚ
    (code >= 0xff41 && code <= 0xff5a) // ａ-ｚ
  );
}

function isCjkPunct(code: number): boolean {
  return (
    (code >= 0x3001 && code <= 0x303f && code !== 0x3007) || // 、。〃々〈〉《》「」『』【】〔〕〜 等（不含全角空格）
    (code >= 0xff01 && code <= 0xff0f) || // ！＂＃％＆＇（）＊＋，－．／
    (code >= 0xff1a && code <= 0xff20) || // ：；＜＝＞？＠
    (code >= 0xff3b && code <= 0xff40) || // ［＼］＾＿｀
    (code >= 0xff5b && code <= 0xff65) || // ｛｜｝～ 等
    (code >= 0x2010 && code <= 0x2027) || // —– ‘’“” … 等
    (code >= 0x2030 && code <= 0x205e) || // ‰ ※ 等
    (code >= 0xfe10 && code <= 0xfe19) || // 竖排标点
    (code >= 0xfe30 && code <= 0xfe4f) ||
    code === 0x00b7 // ·（人名间隔号）
  );
}
