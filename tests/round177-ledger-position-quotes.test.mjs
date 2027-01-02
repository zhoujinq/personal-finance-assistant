import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function startStaticServer(dataFiles) {
  const server = http.createServer((req, res) => {
    const match = (req.url || "/").split("?")[0].match(/^\/(bundled|custom)\/(.*)$/);
    if (match) {
      if (match[2] === "data.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(dataFiles[match[1]]); return;
      }
      req.url = "/" + match[2];
    }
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


const bundled = fs.readFileSync(path.join(ROOT, "data.js"), "utf8");
const context = {};
vm.createContext(context);
vm.runInContext(bundled + ";this.result=DATA;", context);
const data = JSON.parse(JSON.stringify(context.result));
const custom = JSON.parse(JSON.stringify(data));
custom.POSITIONS.items = [
  { id: "aapl", ref: "C17", code: "usAAPL", name: "测试美股", market: "us", kind: "stock", shares: 2, cost: 8, cur: "USD" },
  { id: "aapl2", ref: "C17", code: "usAAPL", name: "测试重复美股", market: "us", kind: "stock", shares: 3, cost: 8, cur: "USD" },
  { id: "bj", ref: "I24", code: "bj920000", name: "测试北交所", market: "cn", kind: "stock", shares: 4, cost: 8, cur: "CNY" },
  { id: "missing", ref: "C10", code: "hk99999", name: "测试无行情", market: "hk", kind: "stock", shares: 5, cost: 8, cur: "HKD" },
  { id: "manual", ref: "C10", code: "", name: "测试手填", market: "hk", kind: "stock", shares: 6, price: 7, cost: 8, cur: "HKD" }
];
delete custom.POSITIONS.quote_fetched_at;
custom.POSITIONS.trades = [];
custom.QUOTES = { fetched_at: "2026-11-14 19:43:07", quotes: {} };

const prices = {
  hk07709: 10, hk09988: 11, hk00100: 12, hk01024: 13, hk06106: 14,
  usNVDA: 15, usMU: 16, usGOOGL: 17, usSPCX: 18, usSNDK: 19, usEUV: 20,
  hk02513: 21, hk00981: 22, hk09660: 23, usANT: 24, usPLTR: 25,
  sh688256: 26, sz300308: 27, sh688041: 28, sz300502: 29, sz002230: 30,
  usAAPL: 31, bj920000: 32
};

function initialScript(mode, initialPrices) {
  return [
    "window.__NOW_OVERRIDE__ = '2027-01-02T12:00:00Z';",
    "window.__MODE__ = " + JSON.stringify(mode) + ";",
    "window.__PRICES__ = " + JSON.stringify(initialPrices || prices) + ";",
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
            f[1] = "DEMO";
            f[3] = String(window.__PRICES__[code]);
            f[4] = f[3];
            f[30] = "2027/01/02 15:00:00";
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

function snapshot() {
  const rows = {};
  document.querySelectorAll("#ledgerTable tr[data-id]").forEach(tr => {
    rows[tr.dataset.id] = {
      code: tr.querySelector(".cd")?.textContent,
      px: tr.querySelector(".ledgerPx")?.textContent,
      mv: tr.querySelector(".ledgerMv")?.textContent
    };
  });
  const totals = {};
  document.querySelectorAll("#ledgerTable tr.tot[data-tot]").forEach(tr => {
    totals[tr.dataset.tot] = { label: tr.children[0].textContent, value: tr.children[3].textContent };
  });
  return {
    status: document.querySelector("#quoteStatus")?.textContent || "",
    meta: document.querySelector("#ledgerMeta")?.textContent || "",
    rows, totals,
    requests: window.__REQUESTS__ || [],
    focus: document.activeElement?.classList.contains("ledgerSh") ? document.activeElement.dataset.id : null
  };
}
const readState = browser => browser.evalJs("(" + snapshot.toString() + ")()");
const numeric = s => Number(String(s).replace(/,/g, ""));
function expectedMoney(v) {
  return v >= 10000 ? Math.round(v) : Number(v.toFixed(2));
}

async function withPage(mode, initial, fn) {
  const { server, baseUrl } = await startStaticServer({ bundled, custom: "const DATA = " + JSON.stringify(custom) + ";" });
  const browser = await launchBrowser();
  try {
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source: initialScript(initial) });
    await browser.cdp("Page.navigate", { url: baseUrl + "/" + mode + "/" });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try {
        ready = await browser.evalJs('!!window.__HJM_V141__ && !!window.__REQUESTS__?.length && /实时|缓存|人工/.test(document.querySelector("#quoteStatus")?.textContent || "")');
      } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.equal(ready, true, "页面应完成首次行情加载");
    await browser.evalJs("document.getElementById('btnStart').click()");
    await fn(browser);
  } finally {
    browser.close();
    server.close();
    server.closeAllConnections();
  }
}

test("打开页面时按台账证券代码获取三个市场的行情，刷新后价格和获取时间同步更新", async () => {
  await withPage("bundled", "live", async browser => {
    const first = await readState(browser);
    const missingRequest = data.POSITIONS.items.filter(item => !first.requests[0].includes(item.code)).map(item => item.code);
    assert.deepEqual(missingRequest, [], "首次行情请求缺少台账证券代码");
    for (const item of data.POSITIONS.items) {
      assert.equal(first.rows[item.id].px, prices[item.code].toFixed(2), item.code);
      assert.equal(numeric(first.rows[item.id].mv), expectedMoney(prices[item.code] * item.shares), item.code + " 市值");
    }
    for (const market of ["hk", "us", "cn"]) assert.doesNotMatch(first.totals[market].label, /未计入/);
    for (const market of ["hk", "us", "cn"]) {
      const sum = data.POSITIONS.items.filter(x => x.market === market).reduce((s, x) => s + prices[x.code] * x.shares, 0);
      const expected = market === "hk" ? Math.round(sum) : Number(sum.toFixed(2));
      assert.equal(numeric(first.totals[market].value), expected, market + " 合计");
    }
    assert.match(first.meta, /2027-01-02 20:00:00/);
    assert.doesNotMatch(first.meta, /使用缓存/);

    await browser.evalJs('trades = [{ uid: "trade177", market: "hk", name: "智谱", shares: "3", buy_price: "5", buy_date: "2027-01-02", sell_date: "", sell_price: "" }];');
    const trade = await browser.evalJs("newTradeDelta('hk')");
    assert.equal(trade.mv, 63, "新增交易应按台账中同名证券的行情估值");
    assert.deepEqual(trade.unpriced, []);
    await browser.evalJs('trades[0].name = "英伟达"; trades[0].market = "us";');
    assert.equal((await browser.evalJs("newTradeDelta('us')")).mv, 45, "原有交易名称映射保持不变");
    await browser.evalJs("trades = [];");

    await browser.evalJs("(() => { const input = document.querySelector('input.ledgerSh[data-id=\"I36\"]'); input.focus(); window.__NOW_OVERRIDE__ = '2027-01-02T12:05:06Z'; window.__PRICES__.hk02513 = 41; window.__PRICES__.sh688256 = 42; delete window.__PRICES__.usPLTR; delete window.__PRICES__.usNVDA; })(); fetchLive()");
    const second = await readState(browser);
    assert.equal(second.rows["02513"].px, "41.00");
    assert.equal(second.rows.I36.px, "42.00");
    assert.equal(second.rows.PLTR.px, "未知");
    assert.equal(second.rows.NVDA.px, data.QUOTES.quotes.usNVDA.price.toFixed(2));
    assert.match(second.totals.us.label, /1 项市值未知/);
    assert.equal(second.focus, "I36");
    assert.match(second.meta, /2027-01-02 20:05:06/);
    assert.match(second.meta, /1 项使用缓存或持仓价格/);
    assert.ok(second.requests[second.requests.length - 1].includes("sh688256"));

    await browser.evalJs("window.__MODE__='fail'; fetchLive()");
    const failed = await readState(browser);
    assert.match(failed.status, /缓存/);
    assert.equal(failed.rows["09988"].px, data.QUOTES.quotes.hk09988.price.toFixed(2));
    assert.equal(failed.rows["02513"].px, "未知");
    assert.ok(failed.meta.includes(data.QUOTES.fetched_at), failed.meta);
    assert.doesNotMatch(failed.meta, /2027-01-02/);
    assert.equal(failed.focus, "I36");
  });
});

test("只修改持仓数据也能获取自定义证券行情，重复代码只请求一次，无行情仍显示未知", async () => {
  await withPage("custom", "fail", async browser => {
    const initial = await readState(browser);
    assert.equal(initial.rows.aapl.px, "未知");
    assert.equal(initial.rows.manual.px, "7.00");
    await browser.evalJs("window.__MODE__='live'; window.__PRICES__={usAAPL:31,bj920000:32}; fetchLive()");
    const live = await readState(browser);
    assert.match(live.status, /实时/);
    const requested = live.requests[live.requests.length - 1];
    assert.equal(requested.filter(c => c === "usAAPL").length, 1);
    assert.equal(requested.filter(c => c === "bj920000").length, 1);
    assert.equal(requested.includes(""), false);
    assert.equal(new Set(requested).size, requested.length);
    assert.equal(live.rows.aapl.px, "31.00");
    assert.equal(live.rows.aapl2.mv, "93");
    assert.equal(live.rows.bj.mv, "128");
    assert.equal(live.rows.missing.px, "未知");
    assert.equal(live.rows.manual.px, "7.00");
    assert.match(live.meta, /2027-01-02 20:00:00/);
    assert.match(live.meta, /1 项使用缓存或持仓价格/);
    await browser.evalJs('trades = [{ uid: "custom177", market: "us", name: "测试美股", shares: "2", buy_price: "8", buy_date: "2027-01-02", sell_date: "", sell_price: "" }];');
    assert.equal((await browser.evalJs("newTradeDelta('us')")).mv, 62);
  });
});
