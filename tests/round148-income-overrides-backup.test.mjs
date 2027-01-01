import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INCOME_KEY = "hajimi_income_v1";
const OVR_KEY = "hjm.v141.overrides";
const INCOME_BACKUP = "hajimi_income_v1.unreadable.";
const OVR_BACKUP = "hjm.v141.overrides.unreadable.";

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); res.end("Not found"); return;
    }
    res.writeHead(200, { "Content-Type": full.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: "http://127.0.0.1:" + server.address().port })));
}

async function launchBrowser() {
  const chrome = spawn("/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    chrome.stderr.on("data", c => { buf += c.toString(); const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) resolve(m[1]); });
    chrome.on("exit", code => reject(new Error("Chrome exited " + code + ": " + buf)));
  });
  const targets = await (await fetch("http://127.0.0.1:" + new URL(wsUrl).port + "/json/list")).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let msgId = 0; const pending = new Map();
  ws.addEventListener("message", ev => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id); pending.delete(d.id);
      if (d.error) p.reject(new Error(JSON.stringify(d.error))); else p.resolve(d.result);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expression => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  return { cdp, evalJs, close() { ws.close(); chrome.kill(); } };
}

const delay = ms => new Promise(r => setTimeout(r, ms));

// 打开页面，清空存储，写入指定原文，再刷新，让页面按原文加载
async function openWith(browser, baseUrl, entries) {
  await browser.cdp("Page.navigate", { url: baseUrl + "/" });
  await delay(800);
  let js = "localStorage.clear();";
  for (const [k, v] of Object.entries(entries)) {
    if (v != null) js += "localStorage.setItem(" + JSON.stringify(k) + ", " + JSON.stringify(v) + ");";
  }
  await browser.evalJs(js);
  await browser.cdp("Page.reload", { ignoreCache: true });
  await delay(1200);
}

const SNAPSHOT = `(() => {
  const backups = { income: [], ovr: [], draft: [] };
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k) continue;
    if (k.indexOf(${JSON.stringify(INCOME_BACKUP)}) === 0) backups.income.push(localStorage.getItem(k));
    if (k.indexOf(${JSON.stringify(OVR_BACKUP)}) === 0) backups.ovr.push(localStorage.getItem(k));
    if (k.indexOf("hajimi_draft_v1.unreadable.") === 0) backups.draft.push(localStorage.getItem(k));
  }
  const text = id => (document.getElementById(id) || {}).textContent || "";
  return {
    income: localStorage.getItem(${JSON.stringify(INCOME_KEY)}),
    ovr: localStorage.getItem(${JSON.stringify(OVR_KEY)}),
    draft: localStorage.getItem("hajimi_draft_v1"),
    backups,
    incomeBanner: text("incomeBackupBanner"),
    ovrBanner: text("ovrBackupBanner"),
    incomeDownload: !!document.getElementById("btnDownloadIncomeBackup"),
    ovrDownload: !!document.getElementById("btnDownloadOvrBackup"),
    draftBanner: text("draftBanner")
  };
})()`;

// 演示数据没有历史块，发薪月收入输入框不会渲染；直接调用输入框 change 时使用的同一个保存函数
function changeIncome(month, value) {
  return `(() => {
    if (typeof saveIncome !== "function") throw new Error("saveIncome missing");
    saveIncome(${JSON.stringify(month)}, ${JSON.stringify(value)});
    return ${JSON.stringify(month)};
  })()`;
}

function editShares(id, value) {
  return `(() => {
    const inp = document.querySelector("input.ledgerSh[data-id='${id}']");
    if (!inp) throw new Error("no share input ${id}");
    inp.value = ${JSON.stringify(value)};
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`;
}

const BLOCK_BACKUP_WRITES = `(() => {
  const orig = Storage.prototype.setItem;
  Storage.prototype.setItem = function(k, v) {
    if (String(k).indexOf(".unreadable.") >= 0) throw new DOMException("quota", "QuotaExceededError");
    return orig.call(this, k, v);
  };
})()`;

async function withPage(fn) {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  try { await fn(browser, baseUrl); }
  finally { browser.close(); server.close(); }
}

const UNREADABLE_INCOME = [
  ["截断 JSON", '{"2026-11":12000,"2026-12":130'],
  ["数组", '[{"2026-11":12000}]'],
  ["null", "null"],
  ["字符串", '"12000"'],
  ["数字", "42"],
];

test("收入记录损坏后，后续保存收入前应先完整备份原文", async () => {
  await withPage(async (browser, baseUrl) => {
    for (const [label, raw] of UNREADABLE_INCOME) {
      await openWith(browser, baseUrl, { [INCOME_KEY]: raw });
      const month = await browser.evalJs(changeIncome("2026-11", "8888"));
      const s = await browser.evalJs(SNAPSHOT);
      assert.ok(s.backups.income.includes(raw), label + "：收入原文应被完整备份，实际 " + JSON.stringify(s));
      const saved = JSON.parse(s.income);
      assert.equal(saved[month], 8888, label + "：备份成功后应允许保存新的收入");
      assert.match(s.incomeBanner, /备份/, label + "：应提示原文已备份");
      assert.equal(s.incomeDownload, true, label + "：应提供下载损坏原文的按钮");
    }
  });
});

test("股数覆盖损坏后，后续改股数或清空覆盖前应先完整备份原文", async () => {
  await withPage(async (browser, baseUrl) => {
    const cases = [
      ["截断 JSON", '{"09988":300,"NVDA":2'],
      ["数组", '["09988",300]'],
      ["null", "null"],
      ["布尔", "true"],
    ];
    for (const [label, raw] of cases) {
      await openWith(browser, baseUrl, { [OVR_KEY]: raw });
      await browser.evalJs(editShares("09988", "321"));
      const s = await browser.evalJs(SNAPSHOT);
      assert.ok(s.backups.ovr.includes(raw), label + "：股数覆盖原文应被完整备份，实际 " + JSON.stringify(s));
      assert.equal(JSON.parse(s.ovr)["09988"], 321, label + "：备份成功后应允许保存新的股数");
      assert.match(s.ovrBanner, /备份/, label + "：应提示原文已备份");
      assert.equal(s.ovrDownload, true, label + "：应提供下载损坏原文的按钮");

      await browser.evalJs(`(() => { const c = document.getElementById("clearOvr"); if (c) c.click(); })()`);
      const after = await browser.evalJs(SNAPSHOT);
      assert.ok(after.backups.ovr.includes(raw), label + "：清空覆盖后备份仍应保留");
    }
  });
});

test("损坏原文备份失败时，收入和股数覆盖都不得被覆盖", async () => {
  await withPage(async (browser, baseUrl) => {
    const incomeRaw = '{"2026-11":12000,"2026-1';
    await openWith(browser, baseUrl, { [INCOME_KEY]: incomeRaw });
    await browser.evalJs(BLOCK_BACKUP_WRITES);
    await browser.evalJs(changeIncome("2026-11", "7777"));
    let s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.income, incomeRaw, "收入备份失败时应保留原文，实际 " + JSON.stringify(s));
    assert.match(s.incomeBanner, /备份失败/, "收入备份失败时应提示已停止覆盖");

    const ovrRaw = '{"09988":300,"NV';
    await openWith(browser, baseUrl, { [OVR_KEY]: ovrRaw });
    await browser.evalJs(BLOCK_BACKUP_WRITES);
    await browser.evalJs(editShares("09988", "654"));
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.ovr, ovrRaw, "股数覆盖备份失败时应保留原文，实际 " + JSON.stringify(s));
    assert.match(s.ovrBanner, /备份失败/, "股数覆盖备份失败时应提示已停止覆盖");
  });
});

test("可读收入、缺失键、合法空对象和局部无效字段不应被当成损坏", async () => {
  await withPage(async (browser, baseUrl) => {
    await openWith(browser, baseUrl, {});
    const m0 = "2026-11", m1 = "2026-12";
    await browser.evalJs(changeIncome(m0, "100"));
    await browser.evalJs(changeIncome(m1, "200"));
    let s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.income.length, 0, "缺失键不应产生备份");
    assert.deepEqual(JSON.parse(s.income), { [m0]: 100, [m1]: 200 });

    await openWith(browser, baseUrl, { [INCOME_KEY]: "{}" });
    await browser.evalJs(changeIncome("2026-11", "300"));
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.income.length, 0, "合法空对象不应产生备份");
    assert.equal(JSON.parse(s.income)[m0], 300);

    const partial = JSON.stringify({ [m1]: 456, "bad-month": 1, [m0]: "not-a-number", note: "x" });
    await openWith(browser, baseUrl, { [INCOME_KEY]: partial });
    await browser.evalJs(changeIncome("2026-11", "500"));
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.income.length, 0, "含局部无效字段的对象不应被当成整段损坏");
    assert.equal(JSON.parse(s.income)[m0], 500);
    assert.equal(JSON.parse(s.income)[m1], 456, "原有有效月份应保留");
    assert.equal(s.incomeBanner, "");
  });
});

test("可读股数覆盖、缺失键、合法空对象和未知股票 id 不应被当成损坏", async () => {
  await withPage(async (browser, baseUrl) => {
    await openWith(browser, baseUrl, {});
    await browser.evalJs(editShares("09988", "111"));
    let s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.ovr.length, 0, "缺失键不应产生备份");
    assert.equal(JSON.parse(s.ovr)["09988"], 111);

    await openWith(browser, baseUrl, { [OVR_KEY]: "{}" });
    await browser.evalJs(editShares("09988", "112"));
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.ovr.length, 0, "合法空对象不应产生备份");
    assert.equal(JSON.parse(s.ovr)["09988"], 112);

    await openWith(browser, baseUrl, { [OVR_KEY]: JSON.stringify({ NVDA: 40, UNKNOWN_ID: 9, MU: "bad" }) });
    await browser.evalJs(editShares("09988", "113"));
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.ovr.length, 0, "含未知股票 id 的对象不应被当成整段损坏");
    assert.equal(JSON.parse(s.ovr)["09988"], 113);
    assert.equal(JSON.parse(s.ovr).NVDA, 40, "原有有效覆盖应保留");
    assert.equal(s.ovrBanner, "");

    await browser.evalJs(`(() => { const c = document.getElementById("clearOvr"); if (c) c.click(); })()`);
    s = await browser.evalJs(SNAPSHOT);
    assert.equal(s.backups.ovr.length, 0, "可读覆盖被清空时不应产生备份");
  });
});

test("收入和股数覆盖的备份不影响已有的草稿备份行为", async () => {
  await withPage(async (browser, baseUrl) => {
    const draft = '{"f_note":"keep-draft"';
    await openWith(browser, baseUrl, { hajimi_draft_v1: draft, [INCOME_KEY]: "{bad", [OVR_KEY]: "[1" });
    let s = await browser.evalJs(SNAPSHOT);
    assert.ok(s.backups.draft.includes(draft), "打开页面时损坏草稿仍应备份");
    assert.match(s.draftBanner, /备份/);
    await browser.evalJs(changeIncome("2026-11", "1"));
    await browser.evalJs(editShares("09988", "9"));
    s = await browser.evalJs(SNAPSHOT);
    assert.ok(s.backups.draft.includes(draft), "收入和覆盖备份后草稿备份仍在");
    assert.ok(s.backups.income.includes("{bad"));
    assert.ok(s.backups.ovr.includes("[1"));
  });
});
