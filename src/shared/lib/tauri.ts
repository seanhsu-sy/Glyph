import { invoke } from "@tauri-apps/api/core";

export type OpenedFile = {
  path: string;
  name: string;
  content: string;
};

export type Book = {
  id: string;
  title: string;
  description?: string;
  folderName: string;
  folderPath: string;
  updatedAt: string;
  documentCount: number;
  /** 分组，空字符串表示未分组 */
  group: string;
  /** 封面文件绝对路径，无封面时为 null */
  coverPath: string | null;
};

export type DocumentItem = {
  name: string;
  path: string;
  wordCount: number;
  kind: "chapter" | "outline";
};

export type { ChapterLayout, LayoutEntry, VolumeItem } from "./chapterLayout";
import type { ChapterLayout } from "./chapterLayout";

export async function openFileByDialog(): Promise<OpenedFile | null> {
  return await invoke<OpenedFile | null>("open_file_by_dialog");
}

export async function saveFileContent(path: string, content: string): Promise<void> {
  await invoke<void>("save_file_content", { path, content });
}

/** 无对话框，直接写入书籍目录下的 Untitled.md（或 Untitled-2.md …） */
export async function saveUntitledInBook(
  bookFolderPath: string,
  content: string,
): Promise<string> {
  return await invoke<string>("save_untitled_in_book", { bookFolderPath, content });
}

export async function saveFileAsByDialog(content: string): Promise<string | null> {
  return await invoke<string | null>("save_file_as", { content });
}

/** 弹出保存对话框并写入 PNG；用户取消时返回 null */
export async function savePngWithDialog(
  base64Data: string,
  defaultName: string,
): Promise<string | null> {
  return await invoke<string | null>("save_png_with_dialog", {
    base64Data,
    defaultName,
  });
}

export type BackupResult = { path: string; fileCount: number };
export type BackupInfo = {
  path: string;
  /** "full" 全部 | "books" 只有书籍文件 */
  kind: string;
  createdAt: string;
  appVersion: string;
  bookCount: number;
};
export type RestoreResult = {
  previousBooksPath: string | null;
  localStorage: string | null;
};

/** 一键备份：弹出保存对话框；用户取消时返回 null */
export async function createBackupWithDialog(
  full: boolean,
  localStorage: string | null,
  defaultName: string,
): Promise<BackupResult | null> {
  return await invoke<BackupResult | null>("create_backup_with_dialog", {
    full,
    localStorage,
    defaultName,
  });
}

/** 选择备份文件并读取信息（不修改任何数据）；用户取消时返回 null */
export async function pickBackupFile(): Promise<BackupInfo | null> {
  return await invoke<BackupInfo | null>("pick_backup_file");
}

export async function restoreBackup(path: string): Promise<RestoreResult> {
  return await invoke<RestoreResult>("restore_backup", { path });
}

export async function listBooks(): Promise<Book[]> {
  return await invoke<Book[]>("list_books");
}

export async function createBook(title: string): Promise<Book> {
  return await invoke<Book>("create_book", { title });
}

export async function deleteBook(folderPath: string): Promise<void> {
  await invoke<void>("delete_book", { folderPath });
}

export async function renameBook(
  folderPath: string,
  newTitle: string,
): Promise<boolean> {
  return await invoke<boolean>("rename_book", { folderPath, newTitle });
}

export async function setBookGroup(
  folderPath: string,
  group: string,
): Promise<void> {
  await invoke<void>("set_book_group", { bookFolderPath: folderPath, group });
}

export async function clearBookCover(folderPath: string): Promise<void> {
  await invoke<void>("clear_book_cover", { bookFolderPath: folderPath });
}

/** 弹出系统文件选择，将图片复制到该书 `.glyph/cover.*` */
export async function pickAndSetBookCover(
  folderPath: string,
): Promise<string | null> {
  return await invoke<string | null>("pick_and_set_book_cover", {
    bookFolderPath: folderPath,
  });
}

/** 读取封面为 data URL，供 `<img src>` 使用（不依赖 asset 协议） */
export async function getBookCoverDataUrl(
  folderPath: string,
): Promise<string | null> {
  return await invoke<string | null>("get_book_cover_data_url", {
    bookFolderPath: folderPath,
  });
}

export async function listDocuments(bookPath: string): Promise<DocumentItem[]> {
  return await invoke<DocumentItem[]>("list_documents", { bookPath });
}

export async function readFile(path: string): Promise<string> {
  return await invoke<string>("read_file", { path });
}

/** 写入文件；若父目录不存在则创建（如书籍 `.glyph/` 下配置）。 */
export async function writeFileEnsuringParent(
  path: string,
  content: string,
): Promise<void> {
  await invoke<void>("write_file_ensuring_parent", { path, content });
}

export async function createDocument(
  bookPath: string,
  title: string,
  kind: "chapter" | "outline",
): Promise<DocumentItem> {
  return await invoke<DocumentItem>("create_document", {
    bookPath,
    title,
    kind,
  });
}

export async function deleteDocument(path: string): Promise<void> {
  await invoke<void>("delete_document", { path });
}

export async function renameDocument(
  path: string,
  newTitle: string,
): Promise<DocumentItem> {
  return await invoke<DocumentItem>("rename_document", { path, newTitle });
}

export async function getChapterLayout(
  bookPath: string,
  chapterPaths: string[],
): Promise<ChapterLayout> {
  return await invoke<ChapterLayout>("get_chapter_layout", {
    bookPath,
    chapterPaths,
  });
}

export async function saveChapterLayout(
  bookPath: string,
  layout: ChapterLayout,
): Promise<void> {
  await invoke<void>("save_chapter_layout", { bookPath, layout });
}

export async function getOutlineOrder(
  bookPath: string,
  outlinePaths: string[],
): Promise<string[]> {
  return await invoke<string[]>("get_outline_order", {
    bookPath,
    outlinePaths,
  });
}

export async function saveOutlineOrder(
  bookPath: string,
  paths: string[],
): Promise<void> {
  await invoke<void>("save_outline_order", { bookPath, paths });
}