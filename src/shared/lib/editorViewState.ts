/** 按文档路径保存编辑区滚动与选区，切换标签页时恢复 */
export type EditorViewState = {
  scrollTop: number;
  selFrom: number;
  selTo: number;
};

const viewStateByPath = new Map<string, EditorViewState>();

export function saveEditorViewState(
  filePath: string,
  state: EditorViewState,
): void {
  viewStateByPath.set(filePath, state);
}

export function getEditorViewState(
  filePath: string,
): EditorViewState | undefined {
  return viewStateByPath.get(filePath);
}

export function clearEditorViewState(filePath: string): void {
  viewStateByPath.delete(filePath);
}
