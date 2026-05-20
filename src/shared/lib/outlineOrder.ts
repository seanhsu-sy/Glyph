/** 将路径 `fromIndex` 移到 `toIndex`（与章节根列表 drop 语义一致：先移除再插入）。 */
export function reorderOutlinePaths(
  paths: string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (
    fromIndex < 0 ||
    fromIndex >= paths.length ||
    toIndex < 0 ||
    toIndex > paths.length
  ) {
    return paths;
  }
  if (fromIndex === toIndex) return paths;

  const next = [...paths];
  const [item] = next.splice(fromIndex, 1);
  let idx = toIndex;
  if (fromIndex < idx) {
    idx -= 1;
  }
  idx = Math.max(0, Math.min(idx, next.length));
  next.splice(idx, 0, item);
  return next;
}

export function migrateOutlinePathInOrder(
  paths: string[],
  oldPath: string,
  newPath: string,
): string[] {
  return paths.map((p) => (p === oldPath ? newPath : p));
}
