// Glyph 桌面端端到端测试：启动真实打包出来的程序（Windows 上是 WebView2 + Rust 后端），
// 通过 WebDriver（tauri-driver → msedgedriver）像用户一样点击、打字、保存，再直接检查磁盘上的文件。
//
// 只用 Node 自带模块，不引入依赖。CI（.github/workflows/check.yml）在 Windows 上运行：
//   node tests/e2e/desktop-smoke.mjs --app <exe> --driver <tauri-driver> --native-driver <msedgedriver> --out <目录>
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
const PORT = 4444;
const BASE = `http://127.0.0.1:${PORT}`;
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
  w("_outline_人物设定.md", "# 人物设定\n\n主角：林夏。\n");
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

// ---------- WebDriver 客户端 ----------
let sid = null;
const ELEM = "element-6066-11e4-a52e-4f735466cecf";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wd(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${p}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  if (!res.ok || json?.value?.error) {
    throw new Error(`${method} ${p}: ${JSON.stringify(json.value).slice(0, 600)}`);
  }
  return json.value;
}
const S = (p) => `/session/${sid}${p}`;
const js = (script, ...a) => wd("POST", S("/execute/sync"), { script, args: a });
const click = (el) => wd("POST", S(`/element/${el[ELEM]}/click`), {});
const typeInto = (el, text) => wd("POST", S(`/element/${el[ELEM]}/value`), { text });
const keys = (...seq) =>
  wd("POST", S("/actions"), {
    actions: [{ type: "key", id: "kb", actions: seq }],
  }).then(() => wd("DELETE", S("/actions")));
const CTRL = "";
const SHIFT = "";
const ENTER = "";
const BACKSPACE = "";
const END = "";
const ESC = "";
const chord = (...ks) => [
  ...ks.map((k) => ({ type: "keyDown", value: k })),
  ...[...ks].reverse().map((k) => ({ type: "keyUp", value: k })),
];
const press = (k, n = 1) => keys(...Array.from({ length: n }, () => chord(k)).flat());

async function cdp(cmd, params) {
  // msedgedriver 的厂商前缀是 ms；万一不支持再试 goog
  let last;
  for (const vendor of ["ms", "goog"]) {
    try {
      return await wd("POST", S(`/${vendor}/cdp/execute`), { cmd, params });
    } catch (e) {
      last = e;
    }
  }
  throw last;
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
    const b64 = await wd("GET", S("/screenshot"));
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(b64, "base64"));
  } catch (e) {
    console.log(`  （截图 ${name} 失败：${e.message}）`);
  }
}

// ---------- 页面内查询 ----------
const rowButton = (prefix) =>
  js(
    `return [...document.querySelectorAll("button")].find((b) => (b.title || "").startsWith(arguments[0])) || null;`,
    prefix,
  );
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

  const driver = spawn(args.driver, ["--port", String(PORT), "--native-driver", args["native-driver"]], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const driverLog = fs.createWriteStream(path.join(OUT, "tauri-driver.log"));
  driver.stdout.pipe(driverLog);
  driver.stderr.pipe(driverLog);
  await waitFor("tauri-driver 启动", async () => (await fetch(`${BASE}/status`)).ok, 30000, 300);

  try {
    const t0 = Date.now();
    const session = await wd("POST", "/session", {
      capabilities: { alwaysMatch: { "tauri:options": { application: APP } } },
    });
    sid = session.sessionId;
    console.log(`会话已建立（${Date.now() - t0}ms），浏览器：${session.capabilities?.browserName} ${session.capabilities?.browserVersion}`);
    fs.writeFileSync(path.join(OUT, "capabilities.json"), JSON.stringify(session.capabilities, null, 2));

    await run();
  } finally {
    if (sid) await wd("DELETE", S("")).catch(() => {});
    driver.kill();
  }
}

async function run() {
  await step("启动程序，书库显示测试书", async () => {
    await waitFor("书库出现「继续码字」", async () => (await bodyText())?.includes("继续码字"), 60000);
    await js(`window.__errs = [];
      addEventListener("error", (e) => __errs.push(String(e.message)));
      addEventListener("unhandledrejection", (e) => __errs.push(String(e.reason && (e.reason.message || e.reason))));`);
    const rect = await wd("GET", S("/window/rect"));
    await screenshot("01_书库");
    return { window: `${rect.width}x${rect.height}` };
  });

  await step(`打开测试书（${FILLER + 1} 章）`, async () => {
    const t0 = Date.now();
    await click(
      await js(`return [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "继续码字");`),
    );
    await waitFor("侧栏出现章节", () => rowButton("第0001章 开端"), 60000);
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
      await wd("POST", S("/actions"), {
        actions: [{ type: "wheel", id: "wheel", actions: [{ type: "scroll", x: info.x, y: info.y, deltaX: 0, deltaY: 3000, duration: 0 }] }],
      });
      const done = await js(`const el = window.__sidebar; return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;`);
      if (done) break;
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

  await step("打开第0001章", async () => {
    await click(await rowButton("第0001章 开端"));
    await waitFor("编辑器显示第一章内容", async () => (await editorText())?.includes("原有正文"));
  });

  // 打字：英文、数字、中文、各种中文标点
  const typedAscii = "Hello Glyph 2026";
  const typedCjk = "“你好，世界！”她说：‘这是测试。’（括号）《书名》、顿号；分号？……——完";
  let expected = ORIGINAL_1;

  await step("键盘输入英文、数字、中文与中文标点", async () => {
    const cm = await js(`return document.querySelector(".cm-content");`);
    await click(cm);
    await keys(...chord(CTRL, END));
    await press(ENTER);
    await typeInto(cm, typedAscii);
    await typeInto(cm, typedCjk);
    expected += "\n" + typedAscii + typedCjk;
    const doc = await waitFor("编辑器内容与输入一致", async () => ((await editorDoc()) === expected ? true : null), 5000).catch(async () => null);
    const actual = await editorDoc();
    expect(doc, `编辑器内容不一致\n期望末尾：${JSON.stringify(expected.slice(-60))}\n实际末尾：${JSON.stringify((actual ?? "").slice(-60))}`);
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
    await sleep(300);
    const actual = await editorDoc();
    expect(actual === expected, `组合输入后内容不一致\n期望末尾：${JSON.stringify(expected.slice(-30))}\n实际末尾：${JSON.stringify((actual ?? "").slice(-30))}`);
  });

  await step("退格与撤销（Ctrl+Z）", async () => {
    await sleep(700); // 与前面的输入分成不同的撤销组
    await press(BACKSPACE, 3);
    const afterBs = await editorDoc();
    expect(afterBs === expected.slice(0, -3), `退格 3 次后内容不对：${JSON.stringify(afterBs?.slice(-20))}`);
    await sleep(700);
    await keys(...chord(CTRL, "z"));
    await sleep(200);
    const afterUndo = await editorDoc();
    expect(afterUndo === expected, `撤销后内容不对：${JSON.stringify(afterUndo?.slice(-20))}`);
  });

  await step("Ctrl+S 保存并核对磁盘文件", async () => {
    await keys(...chord(CTRL, "s"));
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
    await typeInto(await js(`return document.querySelector(".cm-content");`), "自动保存");
    expected += "自动保存";
    await waitFor("磁盘出现自动保存的内容", async () => readDisk("第0001章 开端.md") === expected, 10000);
  });

  await step("切换章节再切回，内容保持", async () => {
    await click(await rowButton("第0002章 旧名"));
    await waitFor("打开第二章", async () => (await editorText())?.includes("第二章正文"));
    await click(await rowButton("第0001章 开端"));
    await waitFor("切回第一章", async () => (await editorDoc()) === expected);
    // 连续切换计时
    const times = [];
    for (let i = 4; i < 24; i++) {
      const t = Date.now();
      await click(await rowButton(`第${pad(i)}章 填充`));
      await waitFor(`打开第${i}章`, async () => (await editorText())?.includes(`填充正文${i}。`), 10000, 20);
      times.push(Date.now() - t);
    }
    times.sort((a, b) => a - b);
    return { switchMedianMs: times[10], switchMaxMs: times[19] };
  });

  await step(`超长单章（${LONG_CHARS / 10000} 万字）打开、输入、保存`, async () => {
    const t0 = Date.now();
    await click(await rowButton("第0000章 超长单章"));
    await waitFor("打开超长单章", async () => (await editorText())?.includes("超长单章"), 30000);
    const openMs = Date.now() - t0;
    const cm = await js(`return document.querySelector(".cm-content");`);
    await click(cm);
    await keys(...chord(CTRL, END));
    await startFrames();
    const t1 = Date.now();
    for (let i = 0; i < 10; i++) await typeInto(cm, "长文末尾输入测试。");
    const typeMs = Date.now() - t1;
    const frames = await stopFrames();
    await keys(...chord(CTRL, "s"));
    await waitFor("超长单章保存到磁盘", async () => readDisk("第0000章 超长单章.md").endsWith("长文末尾输入测试。".repeat(10)), 15000);
    expect(frames.maxMs < 1000, `输入时出现 ${frames.maxMs}ms 的卡顿`);
    return { openMs, typeMs, ...frames };
  });

  await step("右键菜单重命名（中文名，含 Windows 不允许的字符）", async () => {
    const btn = await rowButton("第0002章 旧名");
    await wd("POST", S("/actions"), {
      actions: [{
        type: "pointer", id: "mouse", parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", origin: btn, x: 0, y: 0, duration: 0 },
          { type: "pointerDown", button: 2 },
          { type: "pointerUp", button: 2 },
        ],
      }],
    });
    await wd("DELETE", S("/actions"));
    const item = await waitFor("出现右键菜单", () =>
      js(`const m = document.querySelector('[role="menu"]'); return m ? [...m.querySelectorAll("button")].find((b) => b.textContent.trim() === "重命名") || null : null;`));
    await click(item);
    const input = await waitFor("出现重命名输入框", () => js(`return document.activeElement && document.activeElement.tagName === "INPUT" ? document.activeElement : null;`));
    await keys(...chord(CTRL, "a"));
    await typeInto(input, "第0002章 新名：测试?*");
    await press(ENTER);
    // ? * 在 Windows 文件名里不允许，后端会去掉；全角冒号保留
    const newName = "第0002章 新名：测试.md";
    await waitFor("磁盘上出现新文件名", async () => fs.existsSync(path.join(BOOK_DIR, newName)), 10000);
    expect(!fs.existsSync(path.join(BOOK_DIR, "第0002章 旧名.md")), "旧文件还在");
    expect(readDisk(newName) === "# 第二章\n\n第二章正文。\n", "重命名后内容变了");
    await waitFor("侧栏显示新名字", () => rowButton("第0002章 新名：测试"));
    await press(ESC);
  });

  await step("删除章节（删除 → 确认）", async () => {
    const del = () =>
      js(`const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").startsWith("第0003章 待删除"));
          const row = b && b.closest("[data-drop-key]");
          return row ? [...row.querySelectorAll("button")].find((x) => ["删除", "确认"].includes(x.textContent.trim())) : null;`);
    await click(await del());
    await waitFor("按钮变成「确认」", async () => (await js(`return arguments[0].textContent.trim();`, await del())) === "确认");
    await click(await del());
    await waitFor("磁盘文件被删除", async () => !fs.existsSync(path.join(BOOK_DIR, "第0003章 待删除.md")), 10000);
    await waitFor("侧栏不再显示", async () => !(await rowButton("第0003章 待删除")));
  });

  await step("打开大纲", async () => {
    await click(await rowButton("人物设定"));
    await waitFor("编辑器显示大纲", async () => (await editorText())?.includes("主角：林夏"));
  });

  await step("全书搜索（中文关键词）", async () => {
    const byText = (t) => js(`return [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === arguments[0]) || null;`, t);
    let open = await byText("搜索");
    if (!open) {
      await click(await waitFor("工具栏「工具」按钮", () => byText("工具")));
      open = await waitFor("工具面板「搜索」按钮", () => byText("搜索"));
    }
    await click(open);
    const box = await waitFor("出现搜索框", () => js(`return document.querySelector('input[placeholder="搜索当前书内全文…"]');`));
    await click(box);
    await typeInto(box, "填充正文");
    const text = await waitFor("出现搜索结果", async () => {
      const t = await bodyText();
      return /共 \d+ 个文档命中/.test(t) ? t.match(/共 \d+ 个文档命中/)[0] : null;
    }, 30000);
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
  const lines = ["## Windows 端到端测试（真实程序 + WebView2）", "", "| 用例 | 结果 | 耗时 | 详情 |", "|---|---|---|---|"];
  for (const r of results) {
    const { name, ok, ms, error, ...rest } = r;
    lines.push(`| ${name} | ${ok ? "✅" : "❌"} | ${ms ?? ""}ms | ${(error ?? JSON.stringify(rest)).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  }
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}
process.exit(failed.length ? 1 : 0);
