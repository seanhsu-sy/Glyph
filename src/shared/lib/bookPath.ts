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
