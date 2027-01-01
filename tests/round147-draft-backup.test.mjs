import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

async function openWithDraft(browser, baseUrl, raw) {
  await browser.cdp("Page.navigate", { url: baseUrl + "/" });
  await delay(800);
  await browser.evalJs("localStorage.clear();" + (raw == null ? "" : "localStorage.setItem('hajimi_draft_v1', " + JSON.stringify(raw) + ");"));
  await browser.cdp("Page.reload", { ignoreCache: true });
  await delay(1200);
  return browser.evalJs(`(() => {
    const backups = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf("hajimi_draft_v1.unreadable.") === 0) backups.push(localStorage.getItem(k));
    }
    return {
      draft: localStorage.getItem("hajimi_draft_v1"),
      backups,
      banner: (document.getElementById("draftBanner") || {}).textContent || "",
      note: (document.getElementById("f_note") || {}).value || ""
    };
  })()`);
}

test("无法读取的未提交草稿在打开页面后仍保留原文备份", async () => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  try {
    const broken = '{"f_note":"keep-me"';
    const invalid = await openWithDraft(browser, baseUrl, broken);
    assert.ok(invalid.backups.includes(broken), "truncated draft should be backed up, got " + JSON.stringify(invalid));
    assert.match(invalid.banner, /备份/);

    const arrayRaw = "[1,2]";
    const arrayCase = await openWithDraft(browser, baseUrl, arrayRaw);
    assert.ok(arrayCase.backups.includes(arrayRaw), "array draft should be backed up, got " + JSON.stringify(arrayCase));

    const badTrades = JSON.stringify({ f_note: "trade-note", _trades: "{bad" });
    const tradeCase = await openWithDraft(browser, baseUrl, badTrades);
    assert.ok(tradeCase.backups.includes(badTrades), "draft with unreadable trades should be backed up, got " + JSON.stringify(tradeCase));

    const good = JSON.stringify({ f_note: "still-here", _trades: "[]" });
    const goodCase = await openWithDraft(browser, baseUrl, good);
    assert.equal(goodCase.backups.length, 0, "readable draft should not create a backup");
    assert.equal(goodCase.note, "still-here");
    const saved = JSON.parse(goodCase.draft);
    assert.equal(saved.f_note, "still-here");
  } finally {
    browser.close();
    server.close();
  }
});
