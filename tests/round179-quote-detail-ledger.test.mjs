import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import vm from "node:vm";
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
  return { cdp, evalJs, close() { ws.close(); chrome.kill(); } };
}

const delay = ms => new Promise(r => setTimeout(r, ms));

const bundled = fs.readFileSync(path.join(ROOT, "data.js"), "utf8");
const context = {};
vm.createContext(context);
vm.runInContext(bundled + ";this.result=DATA;", context);
const data = JSON.parse(JSON.stringify(context.result));

const prices = {
  hk07709: 10, hk09988: 11, hk00100: 12, hk01024: 13, hk06106: 14,
  usNVDA: 15, usMU: 16, usGOOGL: 17, usSPCX: 18, usSNDK: 19, usEUV: 20,
  hk02513: 21, hk00981: 22, hk09660: 23, usANT: 24, usPLTR: 25,
  sh688256: 26, sz300308: 27, sh688041: 28, sz300502: 29, sz002230: 30,
  sh588200: 1.2, sz159246: 1.3, sz159934: 6.1,
  whUSDHKD: 7.8, whUSDCNY: 7.1, whHKDCNY: 0.91,
  hk02526: 9, usSGOV: 100
};

const LEDGER_ONLY = [
  ["hk02513", "智谱"], ["hk00981", "中芯国际"], ["hk09660", "地平线机器人"],
  ["usANT", "Anthropic"], ["usPLTR", "Palantir"], ["sh688256", "寒武纪"],
  ["sz300308", "中际旭创"], ["sh688041", "海光信息"], ["sz300502", "新易盛"],
  ["sz002230", "科大讯飞"]
];
const FIXED = [
  "hk07709", "hk09988", "hk00100", "hk01024", "hk06106",
  "usNVDA", "usMU", "usGOOGL", "usSPCX", "usSNDK", "usEUV",
  "sh588200", "sz159246", "sz159934",
  "whUSDHKD", "whUSDCNY", "whHKDCNY"
];

// 周一 2027-01-04 11:00 北京时间：港股、A股、汇率盘中；美股休市。
const NOW = "2027-01-04T03:00:00Z";
const FRESH = "2027/01/04 10:50:00";
const LAGGED = "2027/01/04 10:10:00";

function initialScript() {
  return [
    "window.__NOW_OVERRIDE__ = " + JSON.stringify(NOW) + ";",
    "window.__PRICES__ = " + JSON.stringify(prices) + ";",
    "window.__TIMES__ = {};",
    "window.__NAMES__ = {};",
    "window.__MODE__ = 'live';",
    "(" + function () {
      const orig = window.fetch.bind(window);
      window.__REQUESTS__ = [];
      window.fetch = async (url, opts) => {
        if (String(url).includes("qt.gtimg.cn")) {
          const codes = String(url).split("/q=")[1].split(",");
          window.__REQUESTS__.push(codes);
          if (window.__MODE__ === "fail") throw new Error("offline");
          const body = codes.filter(code => Object.prototype.hasOwnProperty.call(window.__PRICES__, code)).map(code => {
            const f = Array(32).fill("0");
            f[1] = Object.prototype.hasOwnProperty.call(window.__NAMES__, code) ? window.__NAMES__[code] : "";
            f[3] = String(window.__PRICES__[code]);
            f[4] = f[3];
            const t = window.__TIMES__[code] || window.__TIMES__["*"] || "2027/01/04 10:50:00";
            f[5] = t;
            f[30] = t;
            return "v_" + code + '="' + f.join("~") + '";';
          }).join("");
          return new Response(new TextEncoder().encode(body), { status: 200 });
        }
        if (String(url).startsWith(location.origin)) return orig(url, opts);
        return new Response("", { status: 404 });
      };
    }.toString() + ")();"
  ].join("\n");
}

function readDetail() {
  const detail = document.querySelector("#quoteDetail");
  const summary = detail?.querySelector("summary")?.textContent || "";
  const rows = [...(detail?.querySelectorAll("table tr") || [])].slice(1).map(tr => ({
    name: tr.children[0]?.textContent || "",
    price: tr.children[1]?.textContent || "",
    time: tr.children[2]?.textContent || "",
    market: tr.children[3]?.textContent || "",
    state: tr.children[4]?.textContent || ""
  }));
  const snap = typeof buildQuoteSnapshot === "function" ? buildQuoteSnapshot() : null;
  return {
    status: document.querySelector("#quoteStatus")?.textContent || "",
    summary,
    rows,
    ackNeeded: typeof quoteAckNeeded === "function" ? quoteAckNeeded() : null,
    ackVisible: document.querySelector("#quoteAckWrap")?.style.display || "",
    metaQuotes: typeof quoteMeta !== "undefined" && quoteMeta ? quoteMeta.quotes.map(r => ({
      code: r.code, name: r.name, ref: r.ref, kind: r.kind, price: r.price, state: r.quote_state, stale: r.stale
    })) : null,
    snapshotQuotes: snap ? snap.quotes.map(r => ({
      code: r.code, name: r.name, ref: r.ref, kind: r.kind, price: r.price, state: r.quote_state, stale: r.stale, overridden: !!r.overridden
    })) : null
  };
}

async function withPage(fn) {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  try {
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source: initialScript() });
    await browser.cdp("Page.navigate", { url: baseUrl + "/" });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try {
        ready = await browser.evalJs('!!window.__HJM_V141__ && !!window.__REQUESTS__?.length && /实时|缓存|人工/.test(document.querySelector("#quoteStatus")?.textContent || "")');
      } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.equal(ready, true, "页面应完成首次行情加载");
    await fn(browser);
  } finally {
    browser.close();
    server.close();
    server.closeAllConnections();
  }
}

const detailState = browser => browser.evalJs("(" + readDetail.toString() + ")()");

test("正常打开演示页并取得行情后，逐标的报价明细包含台账证券且保留原有 17 条", async () => {
  await withPage(async browser => {
    const state = await detailState(browser);
    assert.match(state.status, /实时/, state.status);
    assert.ok(state.metaQuotes, "应能读取 quoteMeta.quotes");
    const codes = state.metaQuotes.map(r => r.code);
    const missingLedger = LEDGER_ONLY.filter(([code]) => !codes.includes(code)).map(([code, name]) => name + " " + code);
    assert.deepEqual(missingLedger, [], "明细缺少台账证券：" + missingLedger.join("、"));
    const missingFixed = FIXED.filter(code => !codes.includes(code));
    assert.deepEqual(missingFixed, [], "原有固定代码、ETF 或汇率丢失：" + missingFixed.join("、"));
    assert.equal(new Set(codes).size, codes.length, "明细应按代码去重");
    assert.equal(codes.length, 27, "原有 17 条加台账独有 10 条，实际 " + codes.length + "：" + codes.join(","));
    assert.match(state.summary, /27 条/);

    for (const [code, name] of LEDGER_ONLY) {
      const rec = state.metaQuotes.find(r => r.code === code);
      assert.equal(rec.price, prices[code], code + " 价格");
      assert.equal(rec.name, name, code + " 行情名为空时应使用台账名称");
      assert.equal(rec.stale, false, code + " 新鲜报价不应标为过旧");
      assert.ok(state.rows.some(r => r.name === name), "明细表格应显示 " + name);
    }
    for (const code of FIXED) {
      const rec = state.metaQuotes.find(r => r.code === code);
      assert.ok(rec, code);
    }

    const snapCodes = state.snapshotQuotes.map(r => r.code);
    for (const [code] of LEDGER_ONLY) {
      assert.ok(snapCodes.includes(code), "确认快照应包含台账证券 " + code);
      const meta = state.metaQuotes.find(r => r.code === code);
      const snap = state.snapshotQuotes.find(r => r.code === code);
      assert.equal(snap.price, meta.price, code + " 快照价格应与明细一致");
      assert.equal(snap.overridden, false, code + " 快照不应被无关现价输入框覆盖");
    }
    assert.equal(state.ackNeeded, false, "全部报价新鲜时不应要求行情确认");
  });
});

test("台账证券报价滞后时，明细标出滞后并要求行情确认", async () => {
  await withPage(async browser => {
    const fresh = await detailState(browser);
    assert.equal(fresh.ackNeeded, false, "新鲜行情不应要求确认");

    await browser.evalJs("window.__TIMES__ = { hk02513: " + JSON.stringify(LAGGED) + " }; fetchLive()");
    const lagged = await detailState(browser);
    assert.match(lagged.status, /实时/, lagged.status);
    const rec = lagged.metaQuotes.find(r => r.code === "hk02513");
    assert.ok(rec, "明细应包含智谱 hk02513");
    assert.equal(rec.state, "滞后");
    assert.equal(rec.stale, true);
    const othersStale = lagged.metaQuotes.filter(r => r.code !== "hk02513" && r.stale).map(r => r.code + ":" + r.state);
    assert.deepEqual(othersStale, [], "只有台账证券滞后时，其他标的不应过旧：" + othersStale.join(","));
    assert.equal(lagged.ackNeeded, true, "台账证券滞后应要求行情确认");
    assert.equal(lagged.ackVisible, "block");
    const row = lagged.rows.find(r => r.name === "智谱" || r.name === "hk02513");
    assert.ok(row, "明细表格应列出智谱");
    assert.match(row.state, /滞后/);
  });
});

test("行情获取失败退回缓存时，不因缓存缺少台账报价而新增过旧明细", async () => {
  await withPage(async browser => {
    await browser.evalJs("window.__MODE__ = 'fail'; fetchLive()");
    const cached = await detailState(browser);
    assert.match(cached.status, /缓存/, cached.status);
    const codes = cached.metaQuotes.map(r => r.code);
    assert.equal(codes.length, 17, "缓存没有台账证券报价时，明细仍为原有 17 条，实际 " + codes.join(","));
    for (const [code] of LEDGER_ONLY) assert.equal(codes.includes(code), false, code + " 不应以缺失报价进入明细");
    const cachedQuotes = data.QUOTES.quotes;
    const baselineStale = cached.metaQuotes.filter(r => r.stale).map(r => r.code);
    for (const code of FIXED) assert.ok(codes.includes(code), code);
    assert.ok(cachedQuotes);
    assert.deepEqual(baselineStale.filter(code => LEDGER_ONLY.some(([c]) => c === code)), []);
  });
});
