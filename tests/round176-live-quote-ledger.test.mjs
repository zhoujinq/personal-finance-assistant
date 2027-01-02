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
    chrome.stderr.on("data", c => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) resolve(m[1]);
    });
    chrome.on("exit", code => reject(new Error("Chrome exited " + code + ": " + buf)));
  });
  const targets = await (await fetch("http://127.0.0.1:" + new URL(wsUrl).port + "/json/list")).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let msgId = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p.reject(new Error(JSON.stringify(d.error)));
      else p.resolve(d.result);
    }
  });
  const cdp = (method, params = {}) => {
    const id = ++msgId;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const evalJs = async expression => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  return { cdp, evalJs, close() { ws.close(); chrome.kill(); } };
}

const delay = ms => new Promise(r => setTimeout(r, ms));

function quoteBody(prices) {
  return Object.entries(prices).map(([code, price]) => {
    const fields = Array(32).fill("0");
    fields[1] = "DEMO";
    fields[3] = String(price);
    fields[4] = String(price);
    fields[30] = "2027/01/02 15:00:00";
    return "v_" + code + '=\"' + fields.join("~") + '\";';
  }).join("");
}

const firstQuotes = quoteBody({ hk09988: 11.11, hk01024: 22.22, usNVDA: 33.33, usMU: 44.44, usGOOGL: 55.55 });
const secondQuotes = quoteBody({ hk09988: 12.34, hk01024: 23.45, usNVDA: 34.56, usMU: 45.67, usGOOGL: 56.78 });
const thirdQuotes = quoteBody({ hk09988: 13.57, hk01024: 24.68, usNVDA: 35.79, usMU: 46.80, usGOOGL: 57.91 });

const mockScript = `(() => {
  const orig = window.fetch.bind(window);
  window.__QUOTE_BODY__ = ${JSON.stringify(firstQuotes)};
  window.fetch = async (url, opts) => {
    if (String(url).includes("qt.gtimg.cn")) {
      return new Response(new TextEncoder().encode(window.__QUOTE_BODY__), { status: 200 });
    }
    return orig(url, opts);
  };
})();`;

async function waitFor(evalJs, expression, timeoutMs = 8000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await evalJs(expression);
      if (last && last.ready) return last;
    } catch (e) {
      last = { ready: false, error: String(e && e.message || e) };
    }
    await delay(100);
  }
  return last;
}

const readLedger = `(() => {
  const status = document.querySelector("#quoteStatus")?.innerText || "";
  const px = id => document.querySelector('#ledgerTable tr[data-id="' + id + '"] .ledgerPx')?.textContent || "";
  const cache = (typeof DATA !== "undefined" ? DATA : window.DATA).QUOTES.quotes;
  return {
    ready: status.includes("实时") && !status.includes("获取中"),
    status,
    shown: { baba: px("09988"), ks: px("01024"), nvda: px("NVDA") },
    inputC11: document.querySelector("#p_C11")?.value || "",
    cache: { baba: cache.hk09988.price, ks: cache.hk01024.price, nvda: cache.usNVDA.price },
    focusId: document.activeElement && document.activeElement.classList.contains("ledgerSh") ? document.activeElement.dataset.id : null, active: document.activeElement ? (document.activeElement.tagName + "." + document.activeElement.className + "#" + document.activeElement.id + ":" + (document.activeElement.dataset && document.activeElement.dataset.id || "")) : null
  };
})()`;

test("取得实时行情后，持仓台账显示的现价应更新为实时价，而不是停在缓存价", async () => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  try {
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source: mockScript });
    await browser.cdp("Page.navigate", { url: baseUrl + "/" });
    await delay(800);
    await browser.evalJs('document.getElementById("btnStart").click()');
    const afterOpen = await waitFor(browser.evalJs, readLedger);
    assert.equal(afterOpen.ready, true, "模拟实时行情应成功：" + JSON.stringify(afterOpen));
    assert.equal(Number(afterOpen.inputC11), 11.11, "行情输入框应已换成模拟实时价");
    assert.notEqual(Number(afterOpen.cache.baba), 11.11, "模拟实时价应不同于缓存价");
    assert.equal(afterOpen.shown.baba, "11.11", "打开页面并取得实时行情后，台账阿里现价仍是缓存价：" + JSON.stringify(afterOpen));
    assert.equal(afterOpen.shown.ks, "22.22", "打开页面并取得实时行情后，台账快手现价仍是缓存价：" + JSON.stringify(afterOpen));
    assert.equal(afterOpen.shown.nvda, "33.33", "打开页面并取得实时行情后，台账英伟达现价仍是缓存价：" + JSON.stringify(afterOpen));

    await browser.evalJs("window.__QUOTE_BODY__ = " + JSON.stringify(secondQuotes) + "; document.querySelector('#btnQuote').click();");
    await delay(600);
    const buttonState = await browser.evalJs(readLedger);
    assert.equal(buttonState.shown.baba, "12.34", "点击「刷新实时行情」后，台账仍显示旧价格：" + JSON.stringify(buttonState));
    assert.equal(buttonState.shown.ks, "23.45", "点击「刷新实时行情」后，台账快手仍显示旧价格：" + JSON.stringify(buttonState));
    assert.equal(buttonState.shown.nvda, "34.56", "点击「刷新实时行情」后，台账英伟达仍显示旧价格：" + JSON.stringify(buttonState));

    await browser.evalJs(`(() => { const inp = document.querySelector('input.ledgerSh[data-id="09988"]'); inp.focus(); })()`);
    await browser.evalJs("window.__QUOTE_BODY__ = " + JSON.stringify(thirdQuotes) + "; fetchLive();");
    await delay(600);
    const editing = await browser.evalJs(readLedger);
    assert.equal(editing.focusId, "09988", "刷新行情时不应抢走正在编辑的股数输入焦点：" + JSON.stringify(editing));
    assert.equal(editing.shown.baba, "13.57", "编辑股数期间刷新行情，台账现价也应更新：" + JSON.stringify(editing));
  } finally {
    browser.close();
    server.close();
  }
});
