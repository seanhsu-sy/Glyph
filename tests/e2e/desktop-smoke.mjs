// Glyph 桌面端端到端测试：启动真实程序（Windows 上是 WebView2 + Rust 后端），
// 通过 Chrome DevTools 协议（CDP）像用户一样点击、打字、保存，再直接检查磁盘上的文件。
//
// 用 WebView2 官方支持的环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 打开调试端口，
// 不依赖 tauri-driver / msedgedriver（它们找不到 Tauri 自定义数据目录里的调试端口文件）。
// 只用 Node 22 自带模块（含全局 WebSocket），不引入依赖。CI（.github/workflows/check.yml）在 Windows 上运行：
//   node tests/e2e/desktop-smoke.mjs --app <已安装的 Glyph.exe> --out <目录>
//
// 注意：会在当前用户的 文档/GlyphBooks 下创建测试书，只应在 CI 这类一次性环境里运行。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);
const APP = path.resolve(args.app ?? "");
const OUT = path.resolve(args.out ?? "e2e-artifacts");
const PORT = 9333; // WebView2 远程调试端口
fs.mkdirSync(OUT, { recursive: true });

if (!fs.existsSync(APP)) {
  console.error(`找不到程序: ${APP}`);
  process.exit(2);
}

// ---------- 测试数据 ----------
const BOOK = "E2E测试书";
const ROOT = path.join(os.homedir(), "Documents", "GlyphBooks");
const BOOK_DIR = path.join(ROOT, BOOK);
const FILLER = 3000; // 大量章节：检查侧栏能否滚到底、Windows 上打开/切换是否卡顿
const ORIGINAL_1 = "# 第一章 开端\n\n原有正文。\n";
const LONG_CHARS = 1_000_000;
const pad = (n) => String(n).padStart(4, "0");
const OUTLINE_TEXT = "# 人物设定\n\n主角：林夏。\n\n| 人物 | 年龄 |\n| --- | --- |\n| 林夏 | 18 |\n\n结尾。\n";

function seed() {
  fs.rmSync(BOOK_DIR, { recursive: true, force: true });
  fs.mkdirSync(BOOK_DIR, { recursive: true });
  const w = (name, text) => fs.writeFileSync(path.join(BOOK_DIR, name), text, "utf8");
  w("第0001章 开端.md", ORIGINAL_1);
  w("第0002章 旧名.md", "# 第二章\n\n第二章正文。\n");
  w("第0003章 待删除.md", "# 第三章\n\n要被删除。\n");
  const para = "夜色像一层薄薄的墨，慢慢晕开在城市的边缘，她在窗前站了很久。\n\n";
  w("第0000章 超长单章.md", "# 超长单章\n\n" + para.repeat(Math.ceil(LONG_CHARS / para.length)));
  for (let i = 4; i <= FILLER; i++) w(`第${pad(i)}章 填充.md`, `# 第${i}章\n\n填充正文${i}。\n`);
  w("_outline_人物设定.md", OUTLINE_TEXT);
}

// ---------- 与 src/shared/lib/wordCount.ts 相同的字数规则 ----------
function countWords(text) {
  if (!text.trim()) return 0;
  let count = 0;
  let inLatin = false;
  for (const c of text) {
    const code = c.codePointAt(0);
    const latin =
      (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
      (code >= 0xff21 && code <= 0xff3a) || (code >= 0xff41 && code <= 0xff5a);
    if (latin) {
      if (!inLatin) count++;
      inLatin = true;
      continue;
    }
    inLatin = false;
    const han =
      (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x20000 && code <= 0x2ebef) || (code >= 0x30000 && code <= 0x323af) ||
      (code >= 0xf900 && code <= 0xfaff) || (code >= 0x2f800 && code <= 0x2fa1f) || code === 0x3007;
    const digit = (code >= 0x30 && code <= 0x39) || (code >= 0xff10 && code <= 0xff19);
    const punct =
      (code >= 0x3001 && code <= 0x303f && code !== 0x3007) || (code >= 0xff01 && code <= 0xff0f) ||
      (code >= 0xff1a && code <= 0xff20) || (code >= 0xff3b && code <= 0xff40) ||
      (code >= 0xff5b && code <= 0xff65) || (code >= 0x2010 && code <= 0x2027) ||
      (code >= 0x2030 && code <= 0x205e) || (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe4f) || code === 0x00b7;
    if (han || digit || punct) count++;
  }
  return count;
}

// ---------- CDP 客户端 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws = null;
let msgId = 0;
const pending = new Map();

async function connect(wsUrl) {
  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`无法连接 ${wsUrl}`));
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`));
      else resolve(msg.result);
    }
  };
}

function cdp(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`CDP ${method} 超时`));
    }, 60000);
  });
}

/** 在页面里执行函数体（可用 arguments[i] 取参数），返回可序列化的结果 */
async function js(body, ...a) {
  const r = await cdp("Runtime.evaluate", {
    expression: `(function(){${body}}).apply(null, ${JSON.stringify(a)})`,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(`页面脚本出错：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  }
  return r.result.value;
}

/** 元素定位器：一段返回元素的函数体 + 参数；在页面里找到后取中心点坐标 */
const loc = (body, ...a) => ({ body, a });
async function center(l) {
  const p = await js(
    `const e = (function(){${l.body}}).apply(null, arguments[0]);
     if (!e) return null;
     e.scrollIntoView({ block: "nearest" });
     const r = e.getBoundingClientRect();
     return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 10) };`,
    l.a,
  );
  if (!p) throw new Error(`找不到元素：${l.body.slice(0, 120)} ${JSON.stringify(l.a)}`);
  return p;
}
async function click(l, button = "left") {
  const { x, y } = await center(l);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
}

// 按键：Windows 虚拟键码
const KEY = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};
const CTRL = 2;
async function press(name, n = 1, modifiers = 0) {
  const k =
    KEY[name] ??
    { key: name, code: `Key${name.toUpperCase()}`, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0), text: name };
  for (let i = 0; i < n; i++) {
    const down = { type: modifiers ? "rawKeyDown" : "keyDown", modifiers, ...k };
    if (modifiers) delete down.text;
    await cdp("Input.dispatchKeyEvent", down);
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
  }
}
const ctrl = (name) => press(name, 1, CTRL);

/** 逐字输入：ASCII 字符发真实按键事件；中文与全角标点像输入法上屏一样插入文字 */
async function typeText(text) {
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && c < 0x7f) {
      const upper = ch.toUpperCase();
      const isLetter = /[a-z]/i.test(ch);
      const isDigit = /[0-9]/.test(ch);
      await cdp("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ch,
        text: ch,
        unmodifiedText: ch,
        code: isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : ch === " " ? "Space" : "",
        windowsVirtualKeyCode: isLetter ? upper.charCodeAt(0) : isDigit ? c : ch === " " ? 32 : 0,
      });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
    } else {
      await cdp("Input.insertText", { text: ch });
    }
  }
}

async function waitFor(desc, fn, timeout = 20000, interval = 100) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时（${timeout}ms）：${desc}；最后结果：${String(last?.message ?? last).slice(0, 300)}`);
}

async function screenshot(name) {
  try {
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  } catch (e) {
    console.log(`  （截图 ${name} 失败：${e.message}）`);
  }
}

// ---------- 页面内查询 ----------
const ROW_BODY = `return [...document.querySelectorAll("button")].find((b) => (b.title || "").startsWith(arguments[0])) || null;`;
const rowButton = (prefix) => loc(ROW_BODY, prefix);
const hasRow = (prefix) => js(`return !!(function(){${ROW_BODY}}).apply(null, arguments);`, prefix);
const CM = loc(`return document.querySelector(".cm-content");`);
const rowInfo = (prefix) =>
  js(
    `const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").startsWith(arguments[0]));
     if (!b) return null;
     const sp = b.querySelectorAll("span");
     return { name: sp[0]?.textContent ?? "", words: Number(sp[1]?.textContent ?? NaN), active: getComputedStyle(b).backgroundColor };`,
    prefix,
  );
const editorText = () =>
  js(`const c = document.querySelector(".cm-content"); return c ? c.innerText : null;`);
/** 编辑器完整内容（CodeMirror 只渲染可见行，长文档不能用 innerText） */
const editorDoc = () =>
  js(`const c = document.querySelector(".cm-content");
      const v = c && ((c.cmTile && c.cmTile.root && c.cmTile.root.view) || (c.cmView && c.cmView.view));
      return v ? v.state.doc.toString() : null;`);
const bodyText = () => js(`return document.body.innerText;`);
const readDisk = (name) => fs.readFileSync(path.join(BOOK_DIR, name), "utf8");

/** 页面里装一个帧计时器：两次 rAF 间隔超过 50ms 记为卡顿 */
const startFrames = () =>
  js(`window.__frames = []; let last = performance.now(); window.__frameStop = false;
      const tick = (t) => { window.__frames.push(t - last); last = t; if (!window.__frameStop) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);`);
const stopFrames = async () => {
  const f = await js(`window.__frameStop = true; return window.__frames || [];`);
  const sorted = [...f].sort((a, b) => a - b);
  return {
    frames: f.length,
    over50ms: f.filter((x) => x > 50).length,
    maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
    p95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
  };
};

// ---------- 用例框架 ----------
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  process.stdout.write(`▶ ${name}\n`);
  try {
    const detail = (await fn()) ?? {};
    results.push({ name, ok: true, ms: Date.now() - t0, ...detail });
    console.log(`  ✓ ${Date.now() - t0}ms ${Object.keys(detail).length ? JSON.stringify(detail) : ""}`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: e.message });
    console.log(`  ✗ ${e.message}`);
    const safe = name.replace(/[^\p{L}\p{N}]+/gu, "_");
    await screenshot(`失败_${safe}`);
    try {
      fs.writeFileSync(path.join(OUT, `失败_${safe}.txt`), (await bodyText()) ?? "");
    } catch {}
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---------- 主流程 ----------
async function main() {
  seed();
  console.log(`测试书：${BOOK_DIR}（${FILLER + 1} 章 + 1 大纲，含 ${LONG_CHARS} 字单章）`);

  const t0 = Date.now();
  const app = spawn(APP, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const appLog = fs.createWriteStream(path.join(OUT, "app.log"));
  app.stdout.pipe(appLog);
  app.stderr.pipe(appLog);
  let exited = null;
  app.on("exit", (code) => (exited = code));

  try {
    const target = await waitFor(
      "WebView2 调试端口出现页面",
      async () => {
        if (exited !== null) throw new Error(`程序已退出，退出码 ${exited}`);
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? null;
      },
      60000,
      300,
    );
    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    console.log(`已连接（${Date.now() - t0}ms）：${version.Browser}，页面 ${target.url}`);
    fs.writeFileSync(path.join(OUT, "webview2.json"), JSON.stringify({ version, target }, null, 2));
    await connect(target.webSocketDebuggerUrl);
    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await run();
  } finally {
    try {
      ws?.close();
    } catch {}
    app.kill();
  }
}

async function run() {
  await step("启动程序，书库显示测试书", async () => {
    await waitFor("书库出现「继续码字」", async () => (await bodyText())?.includes("继续码字"), 60000);
    await js(`window.__errs = [];
      addEventListener("error", (e) => __errs.push(String(e.message)));
      addEventListener("unhandledrejection", (e) => __errs.push(String(e.reason && (e.reason.message || e.reason))));`);
    const size = await js(`return innerWidth + "x" + innerHeight;`);
    await screenshot("01_书库");
    return { viewport: size };
  });

  await step(`打开测试书（${FILLER + 1} 章）`, async () => {
    const t0 = Date.now();
    await click(loc(`return [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "继续码字");`));
    await waitFor("侧栏出现章节", () => hasRow("第0001章 开端"), 60000);
    return { openMs: Date.now() - t0 };
  });

  await step("侧栏滚轮能滚到最后一章", async () => {
    const info = await js(`
      const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").startsWith("第0001章"));
      let el = b.parentElement;
      while (el && !(el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
      if (!el) return null;
      window.__sidebar = el;
      const r = el.getBoundingClientRect();
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };`);
    expect(info, "找不到可滚动的侧栏（条目多时无法拖动显示全部内容）");
    expect(info.scrollHeight > info.clientHeight * 5, `侧栏内容高度异常：${JSON.stringify(info)}`);
    await startFrames();
    for (let i = 0; i < 400; i++) {
      await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: info.x, y: info.y, deltaX: 0, deltaY: 3000 });
      if (await js(`const el = window.__sidebar; return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;`)) break;
    }
    const frames = await stopFrames();
    const end = await js(`
      const el = window.__sidebar;
      const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").startsWith(arguments[0]));
      const r = b.getBoundingClientRect(), c = el.getBoundingClientRect();
      return { atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2, lastVisible: r.top >= c.top - 1 && r.bottom <= c.bottom + 1 };`,
      `第${pad(FILLER)}章`);
    await screenshot("02_侧栏滚到底");
    expect(end.atBottom, "滚轮没能滚到侧栏底部");
    expect(end.lastVisible, `最后一章（第${pad(FILLER)}章）没有出现在可见区域`);
    await js(`window.__sidebar.scrollTop = 0;`);
    return { ...info, ...frames };
  });

  await step("侧栏大纲/章节分隔条可上下拖动", async () => {
    const geom = `const sep = document.querySelector(".library-section-divider");
      if (!sep) return null;
      const s = sep.getBoundingClientRect(), o = sep.previousElementSibling.getBoundingClientRect(), c = sep.nextElementSibling.getBoundingClientRect();
      return { x: Math.round(s.x + s.width / 2), y: Math.round(s.y + s.height / 2), outlineH: Math.round(o.height), chapterH: Math.round(c.height), bottom: Math.round(c.bottom) };`;
    const before = await js(geom);
    expect(before, "找不到大纲/章节分隔条");
    const drag = async (from, toY) => {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
      for (let k = 1; k <= 8; k++) {
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: Math.round(from.y + ((toY - from.y) * k) / 8), button: "left", buttons: 1 });
      }
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x, y: toY, button: "left", clickCount: 1 });
      await sleep(200);
      return js(geom);
    };
    const down = await drag(before, before.y + 150);
    expect(down.outlineH >= before.outlineH + 140, `向下拖动后大纲区没有变高：${JSON.stringify({ before, down })}`);
    const max = await drag(down, before.bottom + 300);
    expect(max.chapterH >= 90, `拖到底后章节区被挤没了：${JSON.stringify(max)}`);
    const up = await drag(max, 0);
    expect(up.outlineH <= 60, `向上拖到顶后大纲区没有收起：${JSON.stringify(up)}`);
    await screenshot("02b_大纲区收起");
    // 双击恢复自动高度，不影响后续步骤
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: up.x, y: up.y, button: "left", clickCount: 2 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: up.x, y: up.y, button: "left", clickCount: 2 });
    await sleep(200);
    const reset = await js(geom);
    expect(Math.abs(reset.outlineH - before.outlineH) <= 2, `双击分隔条没有恢复默认高度：${JSON.stringify({ before, reset })}`);
    return { before: before.outlineH, down: down.outlineH, maxChapter: max.chapterH, up: up.outlineH };
  });

  await step("章节列表按住拖动可滚动，且不会误开章节", async () => {
    const info = await js(`
      const sc = document.querySelector("[data-chapter-scroll]");
      if (!sc) return null;
      sc.scrollTop = 0;
      const c = sc.getBoundingClientRect();
      const rows = [...sc.querySelectorAll("button[title]")].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.top >= c.top && r.bottom <= c.bottom && (b.title || "").startsWith("第");
      });
      const b = rows[rows.length - 1];
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), title: b.title, clientH: Math.round(c.height) };`);
    expect(info, "找不到章节滚动区或可见章节");
    const dy = Math.min(200, info.clientH - 40);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: info.x, y: info.y, button: "left", buttons: 1, clickCount: 1 });
    for (let k = 1; k <= 20; k++) {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: Math.round(info.y - (dy * k) / 20), button: "left", buttons: 1 });
      await sleep(20);
    }
    await sleep(200); // 停住再松手，不触发惯性，便于核对距离
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: info.x, y: info.y - dy, button: "left", buttons: 0, clickCount: 1 });
    await sleep(800);
    const after = await js(`return { top: document.querySelector("[data-chapter-scroll]").scrollTop, cursor: document.body.style.cursor };`);
    const text = await editorText();
    await screenshot("02c_拖动滚动章节列表");
    expect(Math.abs(after.top - dy) <= 8, `按住向上拖 ${dy}px 后列表没有相应滚动：${JSON.stringify(after)}`);
    expect(after.cursor === "", "拖动结束后鼠标样式没有恢复");
    expect(!text || !text.includes("填充正文"), `拖动滚动后误打开了章节：${info.title}`);
    await js(`document.querySelector("[data-chapter-scroll]").scrollTop = 0;`);
    return { dy, scrollTop: after.top, row: info.title };
  });

  await step("打开第0001章", async () => {
    await click(rowButton("第0001章 开端"));
    await waitFor("编辑器显示第一章内容", async () => (await editorText())?.includes("原有正文"));
  });

  // 打字：英文、数字、中文、各种中文标点
  const typedAscii = "Hello Glyph 2026";
  const typedCjk = "“你好，世界！”她说：‘这是测试。’（括号）《书名》、顿号；分号？……——完";
  let expected = ORIGINAL_1;

  await step("键盘输入英文、数字、中文与中文标点", async () => {
    await click(CM);
    await ctrl("End");
    await press("Enter");
    await typeText(typedAscii);
    await typeText(typedCjk);
    expected += "\n" + typedAscii + typedCjk;
    const ok = await waitFor("编辑器内容与输入一致", async () => (await editorDoc()) === expected, 5000).catch(() => false);
    const actual = await editorDoc();
    expect(ok, `编辑器内容不一致\n期望末尾：${JSON.stringify(expected.slice(-60))}\n实际末尾：${JSON.stringify((actual ?? "").slice(-60))}`);
    const row = await rowInfo("第0001章 开端");
    expect(row.name.endsWith(" *"), `输入后侧栏应显示未保存标记 *，实际：${row.name}`);
  });

  await step("输入法组合输入（拼音→汉字、中文标点）", async () => {
    // 模拟输入法：先出现拼音组合串，再上屏为汉字。检查不会重复上屏、拼音不会残留
    await cdp("Input.imeSetComposition", { text: "n", selectionStart: 1, selectionEnd: 1 });
    await cdp("Input.imeSetComposition", { text: "ni'hao", selectionStart: 6, selectionEnd: 6 });
    await cdp("Input.imeSetComposition", { text: "你好", selectionStart: 2, selectionEnd: 2 });
    await cdp("Input.insertText", { text: "你好" });
    await cdp("Input.imeSetComposition", { text: "，", selectionStart: 1, selectionEnd: 1 });
    await cdp("Input.insertText", { text: "，" });
    await cdp("Input.insertText", { text: "。" });
    expected += "你好，。";
    const ok = await waitFor("组合输入上屏", async () => (await editorDoc()) === expected, 3000).catch(() => false);
    const actual = await editorDoc();
    expect(ok, `组合输入后内容不一致\n期望末尾：${JSON.stringify(expected.slice(-30))}\n实际末尾：${JSON.stringify((actual ?? "").slice(-30))}`);
  });

  await step("退格与撤销（Ctrl+Z）", async () => {
    await sleep(700); // 与前面的输入分成不同的撤销组
    await press("Backspace", 3);
    const afterBs = await editorDoc();
    expect(afterBs === expected.slice(0, -3), `退格 3 次后内容不对：${JSON.stringify(afterBs?.slice(-20))}`);
    await sleep(700);
    await ctrl("z");
    await sleep(200);
    const afterUndo = await editorDoc();
    expect(afterUndo === expected, `撤销后内容不对：${JSON.stringify(afterUndo?.slice(-20))}`);
  });

  await step("Ctrl+S 保存并核对磁盘文件", async () => {
    await ctrl("s");
    await waitFor("未保存标记消失", async () => !(await rowInfo("第0001章 开端")).name.endsWith(" *"), 10000);
    const disk = readDisk("第0001章 开端.md");
    expect(disk === expected, `磁盘内容与编辑器不一致\n期望末尾：${JSON.stringify(expected.slice(-40))}\n磁盘末尾：${JSON.stringify(disk.slice(-40))}`);
    expect(!disk.includes("\r"), "保存后出现了 CR 换行");
    const row = await rowInfo("第0001章 开端");
    expect(row.words === countWords(expected), `侧栏字数 ${row.words}，按规则应为 ${countWords(expected)}`);
    await screenshot("03_输入并保存后");
    return { words: row.words, bytes: Buffer.byteLength(disk) };
  });

  await step("自动保存（停止输入 1 秒后）", async () => {
    await typeText("自动保存");
    expected += "自动保存";
    await waitFor("磁盘出现自动保存的内容", async () => readDisk("第0001章 开端.md") === expected, 10000);
  });

  await step("切换章节再切回，内容保持", async () => {
    await click(rowButton("第0002章 旧名"));
    await waitFor("打开第二章", async () => (await editorText())?.includes("第二章正文"));
    await click(rowButton("第0001章 开端"));
    await waitFor("切回第一章", async () => (await editorDoc()) === expected);
    const times = [];
    for (let i = 4; i < 24; i++) {
      const t = Date.now();
      await click(rowButton(`第${pad(i)}章 填充`));
      await waitFor(`打开第${i}章`, async () => (await editorText())?.includes(`填充正文${i}。`), 10000, 20);
      times.push(Date.now() - t);
    }
    times.sort((a, b) => a - b);
    return { switchMedianMs: times[10], switchMaxMs: times[19] };
  });

  await step(`超长单章（${LONG_CHARS / 10000} 万字）打开、输入、保存`, async () => {
    const t0 = Date.now();
    await click(rowButton("第0000章 超长单章"));
    await waitFor("打开超长单章", async () => (await editorText())?.includes("超长单章"), 30000);
    const openMs = Date.now() - t0;
    await click(CM);
    await ctrl("End");
    await startFrames();
    const t1 = Date.now();
    const chunk = "长文末尾输入测试。";
    for (let i = 0; i < 10; i++) await typeText(chunk);
    const typeMs = Date.now() - t1;
    const frames = await stopFrames();
    await ctrl("s");
    await waitFor("超长单章保存到磁盘", async () => readDisk("第0000章 超长单章.md").endsWith(chunk.repeat(10)), 15000);
    expect(frames.maxMs < 1000, `输入时出现 ${frames.maxMs}ms 的卡顿`);
    return { openMs, typeMs, ...frames };
  });

  await step("右键菜单重命名（中文名，含 Windows 不允许的字符）", async () => {
    await click(rowButton("第0002章 旧名"), "right");
    await waitFor("出现右键菜单", () => js(`return !!document.querySelector('[role="menu"]');`));
    await click(loc(`return [...document.querySelector('[role="menu"]').querySelectorAll("button")].find((b) => b.textContent.trim() === "重命名");`));
    await waitFor("出现重命名输入框", () => js(`return document.activeElement && document.activeElement.tagName === "INPUT";`));
    await ctrl("a");
    await typeText("第0002章 新名：测试?*");
    await press("Enter");
    // ? * 在 Windows 文件名里不允许，后端会去掉；全角冒号保留
    const newName = "第0002章 新名：测试.md";
    await waitFor("磁盘上出现新文件名", async () => fs.existsSync(path.join(BOOK_DIR, newName)), 10000);
    expect(!fs.existsSync(path.join(BOOK_DIR, "第0002章 旧名.md")), "旧文件还在");
    expect(readDisk(newName) === "# 第二章\n\n第二章正文。\n", "重命名后内容变了");
    await waitFor("侧栏显示新名字", () => hasRow("第0002章 新名：测试"));
  });

  await step("删除章节（删除 → 确认）", async () => {
    const del = loc(`const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").startsWith("第0003章 待删除"));
      const row = b && b.closest("[data-drop-key]");
      return row ? [...row.querySelectorAll("button")].find((x) => ["删除", "确认"].includes(x.textContent.trim())) : null;`);
    await click(del);
    await waitFor("按钮变成「确认」", () =>
      js(`return [...document.querySelectorAll("[data-drop-key]")].some((r) => (r.textContent || "").includes("第0003章 待删除") && [...r.querySelectorAll("button")].some((b) => b.textContent.trim() === "确认"));`));
    await click(del);
    await waitFor("磁盘文件被删除", async () => !fs.existsSync(path.join(BOOK_DIR, "第0003章 待删除.md")), 10000);
    // 后端先删文件、前端随后才重新读取整本书（期间侧栏显示「读取中…」）：
    // 磁盘文件消失时侧栏可能还是旧列表，所以要等到列表重新出现且被删的章节不在了
    await waitFor(
      "侧栏重新加载完成且不再显示被删章节",
      async () => (await hasRow("第0001章 开端")) && !(await hasRow("第0003章 待删除")),
      20000,
    );
  });

  await step("打开大纲", async () => {
    await waitFor("侧栏显示大纲", () => hasRow("人物设定"), 20000);
    await click(rowButton("人物设定"));
    await waitFor("编辑器显示大纲", async () => (await editorText())?.includes("主角：林夏"));
  });

  await step("表格：点击格子输入（含输入法）、Tab、右键插入行、保存", async () => {
    const cell = (r, c) =>
      loc(`return document.querySelector('.cm-md-table .cm-md-cell[data-row="' + arguments[0] + '"][data-col="' + arguments[1] + '"]');`, r, c);
    const active = () =>
      js(`const a = document.activeElement; return a && a.classList.contains("cm-md-cell") ? a.dataset.row + "," + a.dataset.col : null;`);
    await waitFor("大纲里的表格渲染成表格控件", () => js(`return !!document.querySelector(".cm-md-table");`), 10000);
    await click(cell(1, 0));
    await waitFor("点击后聚焦格子", async () => (await active()) === "1,0", 3000);
    await press("End");
    await typeText("啊");
    await cdp("Input.imeSetComposition", { text: "xia", selectionStart: 3, selectionEnd: 3 });
    await cdp("Input.imeSetComposition", { text: "夏", selectionStart: 1, selectionEnd: 1 });
    await cdp("Input.insertText", { text: "夏" });
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await waitFor("Tab 到右侧格子", async () => (await active()) === "1,1", 3000);
    await typeText("19");
    const want = "| 林夏啊夏 | 19 |";
    await waitFor("格子输入写回 Markdown", async () => (await editorDoc())?.includes(want), 3000).catch(() => {});
    const doc = await editorDoc();
    expect(doc?.includes(want), `格子输入后正文不对：${JSON.stringify(doc?.split("\n").filter((l) => l.startsWith("|")))}`);
    await click(cell(1, 0), "right");
    await waitFor("右键菜单出现", () => js(`return !!document.querySelector(".glyph-table-menu");`), 3000);
    await screenshot("05_表格右键菜单");
    await click(loc(`return [...document.querySelectorAll(".glyph-table-menu button")].find((b) => b.textContent === "在下方插入行") || null;`));
    await waitFor("插入一行", () => js(`return document.querySelector(".cm-md-table table").rows.length === 3;`), 3000);
    await ctrl("s");
    const outline = fs.readdirSync(BOOK_DIR).find((f) => f.includes("人物设定"));
    await waitFor("保存到磁盘", async () => readDisk(outline).includes("林夏啊夏"), 10000);
    const lines = readDisk(outline).split("\n").filter((l) => l.startsWith("|"));
    expect(lines.length === 4, `磁盘上的表格行数不对：${JSON.stringify(lines)}`);
    expect(/^\| 林夏啊夏 +\| 19 +\|$/.test(lines[2]), `磁盘上的表格内容不对：${JSON.stringify(lines)}`);
    expect(readDisk(outline).includes("\n结尾。\n"), "表格后面的正文被改动了");
    await screenshot("05b_表格编辑后");
    return { lines };
  });

  await step("全书搜索（中文关键词）", async () => {
    const byText = (t) => loc(`return [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === arguments[0]) || null;`, t);
    const exists = (t) => js(`return [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === arguments[0]);`, t);
    if (!(await exists("搜索"))) {
      await click(byText("工具"));
      await waitFor("工具面板「搜索」按钮", () => exists("搜索"));
    }
    await click(byText("搜索"));
    const BOX = loc(`return document.querySelector('input[placeholder="搜索当前书内全文…"]');`);
    await waitFor("出现搜索框", () => js(`return !!document.querySelector('input[placeholder="搜索当前书内全文…"]');`));
    await click(BOX);
    await typeText("填充正文");
    const text = await waitFor("出现搜索结果", async () => {
      const t = await bodyText();
      return /共 \d+ 个文档命中/.test(t) ? t.match(/共 \d+ 个文档命中/)[0] : null;
    }, 30000);
    await screenshot("04_搜索");
    return { result: text };
  });

  await step("运行期间没有 JS 报错", async () => {
    const errs = await js(`return window.__errs || [];`);
    expect(errs.length === 0, `页面报错：${errs.join(" | ")}`);
  });

  await screenshot("99_结束");
}

const t0 = Date.now();
await main().catch((e) => {
  results.push({ name: "测试框架", ok: false, error: e.stack || e.message });
  console.error(e);
});
const failed = results.filter((r) => !r.ok);
const report = { platform: `${os.type()} ${os.release()} ${os.arch()}`, totalMs: Date.now() - t0, passed: results.length - failed.length, failed: failed.length, results };
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(`\n结果：${report.passed} 通过，${report.failed} 失败（${report.platform}）`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [`## 端到端测试（真实程序）— ${report.platform}`, "", "| 用例 | 结果 | 耗时 | 详情 |", "|---|---|---|---|"];
  for (const r of results) {
    const { name, ok, ms, error, ...rest } = r;
    lines.push(`| ${name} | ${ok ? "✅" : "❌"} | ${ms ?? ""}ms | ${(error ?? JSON.stringify(rest)).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  }
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}
process.exit(failed.length ? 1 : 0);
