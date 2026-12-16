import { useCallback } from "react";

import { useEditorStore } from "../../../app/store/editorStore";
import { useTabStore } from "../../../app/store/tabStore";
import { isVirtualUntitledPath } from "../../../shared/lib/virtualDocument";
import { openMarkdownFile, saveFileAs, saveMarkdownFile } from "../services/fileService";

function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || "Untitled.md";
}

/** 正文在执行操作时再读取，不订阅：订阅会让工具栏每输入一个字都重渲染 */
function readContent() {
  return useEditorStore.getState().content;
}

export function useFileActions() {
  const setFile = useEditorStore((s) => s.setFile);
  const setDirty = useEditorStore((s) => s.setDirty);
  const setSaveStatus = useEditorStore((s) => s.setSaveStatus);

  const filePath = useEditorStore((s) => s.filePath);

  const openFile = useCallback(async (): Promise<void> => {
    const opened = await openMarkdownFile();

    if (!opened) {
      return;
    }

    setFile({
      filePath: opened.path,
      fileName: opened.name,
      content: opened.content,
    });
    setDirty(false);
    setSaveStatus("saved");
  }, [setFile, setDirty, setSaveStatus]);

  const saveFileAsAction = useCallback(async (): Promise<void> => {
    setSaveStatus("saving");
    const content = readContent();
    try {
      const newPath = await saveFileAs(content);

      if (!newPath) {
        setSaveStatus(filePath ? "unsaved" : "idle");
        return;
      }

      const nextName = fileNameFromPath(newPath);
      setFile({
        filePath: newPath,
        fileName: nextName,
        content,
      });
      setDirty(false);
      setSaveStatus("saved");

      const { tabs, updateTabContent } = useTabStore.getState();
      const tab = tabs.find((t) => t.filePath === filePath);
      if (tab) {
        updateTabContent(tab.id, {
          content,
          isDirty: false,
          fileName: nextName,
          filePath: newPath,
        });
      }
    } catch (err) {
      console.error("save as failed", err);
      setSaveStatus("unsaved");
    }
  }, [filePath, setFile, setDirty, setSaveStatus]);

  const saveFile = useCallback(async (): Promise<void> => {
    if (!filePath) {
      await saveFileAsAction();
      return;
    }

    // 未命名文稿由写作页的「保存为章节」流程处理；此处退回另存为，不再自动生成 Untitled.md
    if (isVirtualUntitledPath(filePath)) {
      await saveFileAsAction();
      return;
    }

    setSaveStatus("saving");
    try {
      await saveMarkdownFile(filePath, readContent());
      setDirty(false);
      setSaveStatus("saved");
    } catch (err) {
      console.error("save failed", err);
      setSaveStatus("unsaved");
    }
  }, [
    filePath,
    setDirty,
    setSaveStatus,
    saveFileAsAction,
    setFile,
  ]);

  return {
    openFile,
    saveFile,
    saveFileAs: saveFileAsAction,
  };
}