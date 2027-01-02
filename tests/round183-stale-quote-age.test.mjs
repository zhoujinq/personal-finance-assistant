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

// 周一 2027-01-04 11:00 北京时间：港股、A股、汇率盘中；美股休市。
let NOW = "2027-01-04T03:00:00Z";
let INITIAL_MODE = "live";

function initialScript() {
  return [
    "window.__NOW_OVERRIDE__ = " + JSON.stringify(NOW) + ";",
    "window.__PRICES__ = " + JSON.stringify(prices) + ";",
    "window.__TIMES__ = {};",
    "window.__NAMES__ = {};",
    "window.__MODE__ = " + JSON.stringify(INITIAL_MODE) + ";",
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



test("正常打开页面且实时行情不可用时，内置的旧缓存报价标为过旧并要求确认", async () => {
  INITIAL_MODE = "fail";
  try {
    for (const now of ["2027-01-04T03:00:00Z", "2027-01-03T03:00:00Z"]) {
      NOW = now;
      await withPage(async browser => {
        const s = await browser.evalJs(`({
          status: document.querySelector("#quoteStatus").textContent,
          mode: quoteMeta.mode,
          quotes: quoteMeta.quotes.map(r => ({code:r.code, price:r.price, state:r.quote_state, stale:r.stale})),
          ack: quoteAckNeeded(),
          ackVisible: document.querySelector("#quoteAckWrap").style.display,
          warning: document.querySelector("#quoteWarn").textContent,
          detail: document.querySelector("#quoteDetail").textContent,
          snapshot: buildQuoteSnapshot().quotes.filter(r => r.kind !== "na_stock").map(r => ({code:r.code,state:r.quote_state,stale:r.stale}))
        })`);
        assert.equal(s.mode, "cache", s.status);
        assert.equal(s.quotes.length, 17);
        for (const q of s.quotes) {
          assert.ok(data.QUOTES.quotes[q.code], q.code);
          assert.equal(q.state, "报价过旧", now + " " + q.code);
          assert.equal(q.stale, true, now + " " + q.code);
        }
        assert.equal(s.ack, true);
        assert.equal(s.ackVisible, "block");
        assert.match(s.warning, /无法确认记账/);
        assert.match(s.detail, /报价过旧/);
        for (const q of s.quotes) {
          const snap = s.snapshot.find(r => r.code === q.code);
          assert.equal(snap.state, "报价过旧", q.code);
          assert.equal(snap.stale, true, q.code);
        }
      });
    }
  } finally {
    INITIAL_MODE = "live";
    NOW = "2027-01-04T03:00:00Z";
  }
});

test("实时返回数天前的旧报价时，固定标的和台账证券都标为过旧", async () => {
  await withPage(async browser => {
    for (const code of ["hk07709", "hk02513", "sh588200", "whUSDCNY", "usNVDA"]) {
      await browser.evalJs(`window.__TIMES__ = {${JSON.stringify(code)}: "2026/12/28 10:50:00"}; fetchLive()`);
      const s = await browser.evalJs(`({
        mode: quoteMeta.mode,
        stale: quoteMeta.quotes.filter(r => r.stale).map(r => [r.code, r.quote_state]),
        ack: quoteAckNeeded()
      })`);
      assert.equal(s.mode, "live");
      assert.deepEqual(s.stale, [[code, "报价过旧"]], code);
      assert.equal(s.ack, true, code);
    }
    await browser.evalJs("window.__TIMES__ = {}; fetchLive()");
    const fresh = await browser.evalJs("({ack:quoteAckNeeded(), stale:quoteMeta.quotes.filter(r=>r.stale).length})");
    assert.deepEqual(fresh, {ack:false, stale:0});
  });
});

test("报价按实际日期间隔判断，4 天边界、跨月跨年、闰日和夏令时均正确", async () => {
  await withPage(async browser => {
    // code, 报价当地时间, 当前 UTC, 期望状态
    const cases = [
      // 周一开盘，周五收盘仍是有效收盘价
      ["hk07709", "2027/01/01 16:08:00", "2027-01-04T03:00:00Z", "收盘价"],
      // 周日休市，周五收盘仍有效
      ["hk07709", "2027/01/01 16:08:00", "2027-01-03T03:00:00Z", "收盘价"],
      // 盘中恰好 4 天 / 超过 1 分钟（2026-12-31 周四 → 2027-01-04 周一）
      ["hk07709", "2026/12/31 11:00:00", "2027-01-04T03:00:00Z", "收盘价"],
      ["hk07709", "2026/12/31 10:59:00", "2027-01-04T03:00:00Z", "报价过旧"],
      // 休市恰好 4 天 / 超过 1 分钟（2026-12-31 → 2027-01-04 美股 18:00 当地时间）
      ["usNVDA", "2026-12-31 18:00:00", "2027-01-04T23:00:00Z", "收盘价"],
      ["usNVDA", "2026-12-31 17:59:00", "2027-01-04T23:00:00Z", "报价过旧"],
      ["sz159934", "20261231123000", "2027-01-04T04:30:00Z", "收盘价"], // 午休，恰好 4 天
      ["sz159934", "20261231122900", "2027-01-04T04:30:00Z", "报价过旧"],
      ["whUSDCNY", "20261231110000", "2027-01-04T03:01:00Z", "报价过旧"],
      // 2028 闰日
      ["hk07709", "2028/02/28 11:00:00", "2028-03-03T03:00:00Z", "收盘价"],
      ["hk07709", "2028/02/27 11:00:00", "2028-03-03T03:00:00Z", "报价过旧"],
      // 美国 2027-03-14 进入夏令时：当地时间差仍按日历计算
      ["usNVDA", "2027-03-11 11:00:00", "2027-03-15T15:00:00Z", "收盘价"],
      ["usNVDA", "2027-03-11 10:59:00", "2027-03-15T15:00:00Z", "报价过旧"],
      // 同日行情保持原判断
      ["hk07709", "2027/01/04 10:30:00", "2027-01-04T03:00:00Z", "盘中"],
      ["hk07709", "2027/01/04 10:29:00", "2027-01-04T03:00:00Z", "滞后"],
      ["hk07709", "2027/01/03 16:08:00", "2027-01-03T15:00:00Z", "收盘价"],
      ["hk07709", "2026/11/13 16:08:00", "2027-01-03T15:00:00Z", "报价过旧"],
      // 未来报价不会被当成过去的过旧报价
      ["hk07709", "2027/01/05 10:00:00", "2027-01-04T03:00:00Z", "收盘价"]
    ];
    const results = await browser.evalJs(`${JSON.stringify(cases)}.map(([code,time,now]) => {
      const r = quoteRecord(code, "", "stock", null, {[code]:{name:"",price:10,prev_close:10,time}}, new Date(now));
      return [r.quote_state, r.stale];
    })`);
    for (let i = 0; i < cases.length; i++) {
      const [code, time, now, expected] = cases[i];
      const stale = expected === "报价过旧" || expected === "滞后";
      assert.deepEqual(results[i], [expected, stale], [code, time, now].join(" | "));
    }
  });
});
