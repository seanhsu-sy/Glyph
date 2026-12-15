/** 书库中被隐藏的分组名（仅保存在本机，不修改书籍数据） */
const HIDDEN_GROUPS_KEY = "glyph_hidden_book_groups_v1";

export function loadHiddenBookGroups(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_GROUPS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((g): g is string => typeof g === "string")
      : [];
  } catch {
    return [];
  }
}

export function saveHiddenBookGroups(groups: string[]): void {
  try {
    localStorage.setItem(HIDDEN_GROUPS_KEY, JSON.stringify(groups));
  } catch {
    /* ignore */
  }
}
