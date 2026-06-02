import { isVirtualUntitledPath } from "./virtualDocument";

/** 规范化路径分隔符并去掉末尾斜杠 */
export function normalizeFolderPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 文档是否位于指定书籍目录下（含目录本身） */
export function isPathInBook(
  docPath: string | null | undefined,
  bookFolderPath: string | null | undefined,
): boolean {
  if (!docPath || !bookFolderPath) return false;
  const book = normalizeFolderPath(bookFolderPath);
  const doc = docPath.replace(/\\/g, "/");
  return doc === book || doc.startsWith(`${book}/`);
}

/** 从章节/大纲绝对路径解析所在书籍目录 */
export function bookFolderPathFromDocPath(docPath: string): string | null {
  const doc = docPath.replace(/\\/g, "/");
  const idx = doc.lastIndexOf("/");
  if (idx <= 0) return null;
  return doc.slice(0, idx);
}

/** 书籍 id 与文件夹名一致（见 book_service） */
export function bookIdFromDocPath(docPath: string): string | null {
  if (isVirtualUntitledPath(docPath)) {
    return docPath.slice("glyph:untitled:".length) || null;
  }
  const folder = bookFolderPathFromDocPath(docPath);
  if (!folder) return null;
  const parts = folder.split("/");
  return parts[parts.length - 1] ?? null;
}

/** 写作统计落盘时使用的 bookId */
export function resolveBookIdForDocPath(
  docPath: string,
  fallbackBookId: string,
): string {
  return bookIdFromDocPath(docPath) ?? fallbackBookId;
}
