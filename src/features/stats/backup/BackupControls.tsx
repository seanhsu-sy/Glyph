import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import {
  createBackupWithDialog,
  pickBackupFile,
  restoreBackup,
  type BackupInfo,
} from "../../../shared/lib/tauri";

/** 前端数据（伏笔批注、书籍简介、设置等）都以 glyph_ 开头存于 localStorage */
const LS_PREFIX = "glyph_";

function collectLocalStorage(): string {
  const data: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(LS_PREFIX)) {
      const value = localStorage.getItem(key);
      if (value !== null) data[key] = value;
    }
  }
  return JSON.stringify(data);
}

function applyLocalStorage(json: string) {
  const data = JSON.parse(json) as Record<string, unknown>;
  const existing: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(LS_PREFIX)) existing.push(key);
  }
  existing.forEach((k) => localStorage.removeItem(k));
  Object.entries(data).forEach(([k, v]) => {
    if (k.startsWith(LS_PREFIX) && typeof v === "string") localStorage.setItem(k, v);
  });
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

const buttonStyle: CSSProperties = {
  border: "1px solid var(--btn-border)",
  borderRadius: 8,
  background: "var(--btn-bg)",
  color: "var(--text)",
  padding: "6px 12px",
  cursor: "pointer",
  fontSize: 11,
};

const primaryStyle: CSSProperties = {
  ...buttonStyle,
  border: "1px solid var(--accent)",
  background: "var(--accent-soft)",
};

const noteStyle: CSSProperties = { fontSize: 12, color: "var(--text-sub)", lineHeight: 1.7 };

function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1100,
        background: "rgba(15,23,42,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(440px, 100%)",
          background: "var(--card)",
          border: "1px solid var(--border)",
          borderRadius: 14,
          boxShadow: "0 20px 50px rgba(0,0,0,0.2)",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          gap: 12,
          color: "var(--text)",
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>
        {children}
      </div>
    </div>
  );
}

function Choice({
  checked,
  onSelect,
  label,
  desc,
}: {
  checked: boolean;
  onSelect: () => void;
  label: string;
  desc: string;
}) {
  return (
    <label
      style={{
        display: "flex",
        gap: 8,
        alignItems: "flex-start",
        padding: "8px 10px",
        border: `1px solid ${checked ? "var(--accent)" : "var(--border)"}`,
        borderRadius: 10,
        cursor: "pointer",
      }}
    >
      <input type="radio" checked={checked} onChange={onSelect} style={{ marginTop: 3 }} />
      <span>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{label}</span>
        <span style={{ display: "block", ...noteStyle }}>{desc}</span>
      </span>
    </label>
  );
}

type BackupState =
  | { step: "closed" }
  | { step: "choose" }
  | { step: "working" }
  | { step: "done"; path: string; fileCount: number }
  | { step: "error"; message: string };

type RestoreState =
  | { step: "closed" }
  | { step: "confirm"; info: BackupInfo }
  | { step: "working" }
  | { step: "done"; previousBooksPath: string | null }
  | { step: "error"; message: string };

/** 写作总览：一键备份 / 从备份恢复 */
export function BackupControls() {
  const [backup, setBackup] = useState<BackupState>({ step: "closed" });
  const [full, setFull] = useState(true);
  const [restore, setRestore] = useState<RestoreState>({ step: "closed" });

  const runBackup = async () => {
    setBackup({ step: "working" });
    try {
      const name = `${full ? "Glyph备份" : "Glyph书籍备份"}-${stamp()}.zip`;
      const result = await createBackupWithDialog(full, full ? collectLocalStorage() : null, name);
      if (!result) {
        setBackup({ step: "choose" });
        return;
      }
      setBackup({ step: "done", path: result.path, fileCount: result.fileCount });
    } catch (e) {
      setBackup({ step: "error", message: String(e) });
    }
  };

  const startRestore = async () => {
    try {
      const info = await pickBackupFile();
      if (info) setRestore({ step: "confirm", info });
    } catch (e) {
      setRestore({ step: "error", message: String(e) });
    }
  };

  const runRestore = async (info: BackupInfo) => {
    setRestore({ step: "working" });
    try {
      const result = await restoreBackup(info.path);
      if (result.localStorage) applyLocalStorage(result.localStorage);
      setRestore({ step: "done", previousBooksPath: result.previousBooksPath });
    } catch (e) {
      setRestore({ step: "error", message: String(e) });
    }
  };

  const closeBackup = backup.step === "working" ? undefined : () => setBackup({ step: "closed" });
  const closeRestore =
    restore.step === "working" || restore.step === "done"
      ? undefined
      : () => setRestore({ step: "closed" });

  return (
    <>
      <button
        type="button"
        onClick={() => setBackup({ step: "choose" })}
        title="把书籍（可选：写作统计、伏笔批注和设置）打包成一个 zip"
        style={buttonStyle}
      >
        一键备份
      </button>
      <button
        type="button"
        onClick={() => void startRestore()}
        title="从之前的备份 zip 恢复"
        style={buttonStyle}
      >
        从备份恢复
      </button>

      {backup.step !== "closed" ? (
        <Modal title="一键备份" onClose={closeBackup}>
          {backup.step === "choose" || backup.step === "working" ? (
            <>
              <Choice
                checked={full}
                onSelect={() => setFull(true)}
                label="全部"
                desc="所有书籍（含卷结构、大纲顺序、封面）、写作统计、伏笔与批注、书籍简介和设置。换电脑也能完整恢复。"
              />
              <Choice
                checked={!full}
                onSelect={() => setFull(false)}
                label="只备份书籍文件"
                desc="只打包书库文件夹（GlyphBooks），不含写作统计和伏笔批注。"
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" onClick={closeBackup} disabled={!closeBackup} style={buttonStyle}>
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void runBackup()}
                  disabled={backup.step === "working"}
                  style={primaryStyle}
                >
                  {backup.step === "working" ? "正在备份…" : "选择位置并备份"}
                </button>
              </div>
            </>
          ) : null}
          {backup.step === "done" ? (
            <>
              <div style={noteStyle}>
                备份完成，共 {backup.fileCount} 个文件。
                <br />
                <span style={{ wordBreak: "break-all", color: "var(--text)" }}>{backup.path}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" onClick={closeBackup} style={primaryStyle}>
                  好
                </button>
              </div>
            </>
          ) : null}
          {backup.step === "error" ? (
            <>
              <div style={{ ...noteStyle, color: "var(--danger, #c0392b)" }}>
                备份失败：{backup.message}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" onClick={closeBackup} style={buttonStyle}>
                  关闭
                </button>
              </div>
            </>
          ) : null}
        </Modal>
      ) : null}

      {restore.step !== "closed" ? (
        <Modal title="从备份恢复" onClose={closeRestore}>
          {restore.step === "confirm" ? (
            <>
              <div style={noteStyle}>
                备份时间：<span style={{ color: "var(--text)" }}>{restore.info.createdAt}</span>
                <br />
                备份内容：
                <span style={{ color: "var(--text)" }}>
                  {restore.info.kind === "full" ? "全部" : "只有书籍文件"}，{restore.info.bookCount} 本书
                </span>
              </div>
              <div
                style={{
                  ...noteStyle,
                  padding: "8px 10px",
                  borderRadius: 10,
                  background: "var(--btn-bg)",
                  border: "1px solid var(--border)",
                }}
              >
                恢复后，书库会换成备份里的内容
                {restore.info.kind === "full" ? "，写作统计、伏笔批注和设置也会换成备份时的状态" : ""}。
                <br />
                现在的书库不会被删除，会改名为「GlyphBooks-恢复前-时间」，保存在书库原来所在的文件夹里，需要时可以找回。
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" onClick={closeRestore} style={buttonStyle}>
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void runRestore(restore.info)}
                  style={primaryStyle}
                >
                  恢复
                </button>
              </div>
            </>
          ) : null}
          {restore.step === "working" ? <div style={noteStyle}>正在恢复…</div> : null}
          {restore.step === "done" ? (
            <>
              <div style={noteStyle}>
                恢复完成。
                {restore.previousBooksPath ? (
                  <>
                    <br />
                    原来的书库已保存在：
                    <br />
                    <span style={{ wordBreak: "break-all", color: "var(--text)" }}>
                      {restore.previousBooksPath}
                    </span>
                  </>
                ) : null}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  style={primaryStyle}
                >
                  重新载入
                </button>
              </div>
            </>
          ) : null}
          {restore.step === "error" ? (
            <>
              <div style={{ ...noteStyle, color: "var(--danger, #c0392b)" }}>
                恢复失败：{restore.message}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" onClick={closeRestore} style={buttonStyle}>
                  关闭
                </button>
              </div>
            </>
          ) : null}
        </Modal>
      ) : null}
    </>
  );
}
