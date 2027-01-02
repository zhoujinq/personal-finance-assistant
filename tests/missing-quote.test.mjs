import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findChrome() {
  for (const p of [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Headless Chrome binary not found");
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\/+/, "") || "index.html";
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, { "Content-Type": full.endsWith(".js") ? "application/javascript" : "text/html; charset=utf-8" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function openPage() {
  const server = await startStaticServer();
  const chrome = spawn(findChrome(), ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    chrome.stderr.on("data", c => { buf += c; const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) resolve(m[1]); });
    chrome.on("exit", code => reject(new Error("Chrome exited " + code)));
  });
  const targets = await (await fetch("http://127.0.0.1:" + new URL(wsUrl).port + "/json/list")).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let msgId = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
  });
  const cdp = (method, params = {}) => new Promise(resolve => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async expression => {
    const d = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (d.result && d.result.exceptionDetails) throw new Error(d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text);
    return d.result.result.value;
  };
  await cdp("Page.enable");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + "/index.html" });
  await new Promise(r => setTimeout(r, 2500));
  await evalJs(`document.getElementById("btnStart").click()`);
  await new Promise(r => setTimeout(r, 300));
  return { evalJs, close() { ws.close(); chrome.kill(); server.close(); } };
}
function installHelpers() {
  const api = window.__HJM_V141__;
  const item = (id, market, price, extra = {}) => {
    const it = { id, name: "测试" + id, code: "test" + id, market, shares: 10, kind: "stock", ...extra };
    if (price !== undefined) it.price = price;
    return it;
  };
  const edit = (id, value) => {
    const inp = document.querySelector("#ledgerTable input.ledgerSh[data-id='" + id + "']");
    inp.focus();
    inp.value = String(value);
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const view = () => {
    const box = document.getElementById("ledgerTable");
    const rows = {};
    box.querySelectorAll("tr[data-id]").forEach(tr => {
      rows[tr.dataset.id] = [tr.children[2].textContent, tr.children[3].textContent, tr.children[4].textContent];
    });
    const totals = {};
    box.querySelectorAll("tr.tot[data-tot]").forEach(tr => {
      totals[tr.dataset.tot] = [tr.children[0].textContent, tr.children[3].textContent];
    });
    return {
      rows, totals,
      split: box.querySelector("#ledgerUsSplit").textContent,
      data: Object.fromEntries(api.ledgerRows().map(r => [r.id, { px: r.px ?? null, mv: r.mv }]))
    };
  };
  const setup = (items, live = {}, cached = {}) => {
    api.POS.items.splice(0, api.POS.items.length, ...items);
    api.POS.trades = [];
    DATA.QUOTES.quotes = cached;
    applyQuotes({ testControl: { price: 1 }, ...live });
    const first = document.querySelector("#ledgerTable input.ledgerSh");
    edit(first.dataset.id, 1);
    document.getElementById("clearOvr").click();
  };
  const field = (id, value) => {
    const el = document.getElementById(id);
    if (value !== undefined) {
      el.value = String(value);
    }
    return id === "fillHint" ? el.textContent : el.value;
  };
  window.lq = { api, item, edit, view, setup, field };
}

test("台账回归：缺报价标为未知，与真实零值区分", async t => {
  const page = await openPage();
  try {
    await page.evalJs("(" + installHelpers.toString() + ")()");

    await t.test("实时行情不可用时，默认演示台账列出各市场未计入的缺报价项目", async () => {
      const r = await page.evalJs("(async () => { const original = window.fetch; window.fetch = (url, opts) => String(url).includes(\"qt.gtimg.cn\") ? Promise.reject(new Error(\"offline\")) : original(url, opts); try { await fetchLive(); return lq.view(); } finally { window.fetch = original; } })()");
      assert.deepEqual(r.rows["02513"], ["未知", "未知", "—"]);
      assert.match(r.totals.hk[0], /3 项市值未知，未计入合计/);
      assert.match(r.totals.us[0], /2 项市值未知，未计入合计/);
      assert.match(r.totals.cn[0], /5 项市值未知，未计入合计/);
      assert.equal(r.totals.cn[1], "未知");
      const hkKnown = await page.evalJs(`String(Math.round(window.__HJM_V141__.ledgerRows().filter(row => row.market === "hk" && row.mv != null).reduce((sum, row) => sum + row.mv, 0)))`);
      assert.equal(r.totals.hk[1], hkKnown, "港股已知合计应与当前台账取价一致，而不是固定停在打开时的缓存价");
    });

    await t.test("零报价、零持仓显示为零，缺报价不计入小计", async () => {
      const r = await page.evalJs("(() => { const { item, setup, view } = lq; setup([" +
        "item('missing','hk',undefined)," +
        "item('zero','hk',0)," +
        "item('closed','hk',undefined,{shares:0})," +
        "item('valued','hk',12.5)," +
        "item('usValue','us',20)," +
        "item('fund','us',undefined,{kind:'mmf'})" +
        "]); return view(); })()");
      assert.deepEqual(r.rows.missing, ["未知", "未知", "—"]);
      assert.deepEqual(r.rows.zero, ["0.00", "0", "0.0%"]);
      assert.deepEqual(r.rows.closed, ["未知", "0", "0.0%"]);
      assert.deepEqual(r.rows.valued, ["12.50", "125", "100.0%"]);
      assert.equal(r.data.missing.mv, null);
      assert.equal(r.data.zero.mv, 0);
      assert.equal(r.data.closed.mv, 0);
      assert.equal(r.totals.hk[1], "125");
      assert.match(r.totals.hk[0], /1 项市值未知/);
      assert.match(r.totals.hk[0], /占比仅按已知市值计算/);
      assert.match(r.split, /SGOV 未知/);
      assert.match(r.split, /美股个股 0 项、SGOV 1 项/);
    });

    const run = fn => page.evalJs("(" + fn.toString() + ")()");

    await t.test("最新报价为零时不回退到旧报价，缺失时才使用备用价格", async () => {
      const r = await run(() => {
        const { item, setup, view } = window.lq;
        setup([
          item("liveZero", "hk", 30),
          item("cacheZero", "hk", 40),
          item("fallback", "hk", 50),
          item("invalid", "hk", -2),
          item("blank", "hk", ""),
          item("text", "hk", "invalid")
        ], {
          testliveZero: { price: 0 },
          testcacheZero: { price: null },
          testfallback: { price: "" }
        }, {
          testliveZero: { price: 15 },
          testcacheZero: { price: "0" },
          testinvalid: { price: false },
          testblank: { price: null }
        });
        return view();
      });
      assert.deepEqual(r.data.liveZero, { px: 0, mv: 0 });
      assert.deepEqual(r.data.cacheZero, { px: 0, mv: 0 });
      assert.deepEqual(r.data.fallback, { px: 50, mv: 500 });
      for (const id of ["invalid", "blank", "text"]) assert.deepEqual(r.data[id], { px: null, mv: null });
      assert.match(r.totals.hk[0], /3 项市值未知/);
      assert.equal(r.totals.hk[1], "500");
    });

    await t.test("编辑股数时同步更新未计入数量且保留输入焦点", async () => {
      const r = await run(() => {
        const { item, setup, view, edit } = window.lq;
        setup([item("closed", "cn", undefined), item("zero", "cn", 7)]);
        const before = view();
        const input = document.querySelector("#ledgerTable input.ledgerSh[data-id='closed']");
        edit("closed", 0);
        const closed = view();
        const focused = document.activeElement === input && input.isConnected;
        edit("closed", 3);
        const reopened = view();
        return { before, closed, focused, reopened };
      });
      assert.match(r.before.totals.cn[0], /1 项市值未知/);
      assert.deepEqual(r.closed.rows.closed, ["未知", "0", "0.0%"]);
      assert.deepEqual(r.closed.totals.cn, ["A股券商合计", "70.00"]);
      assert.equal(r.focused, true);
      assert.deepEqual(r.reopened.rows.closed, ["未知", "未知", "—"]);
      assert.deepEqual(r.reopened.totals.cn, r.before.totals.cn);
    });

    await t.test("部分缺报价时推算提示与勾稽校验不会把小计当成完整市值", async () => {
      const r = await run(() => {
        const { api, item, setup, field } = window.lq;
        setup([item("hkA", "hk", 10), item("hkB", "hk", undefined),
               item("usA", "us", 10), item("usB", "us", undefined),
               item("cnA", "cn", undefined)]);
        k5Dirty = true; field("f_K3", 0); field("f_K5", 0); field("f_O3", ""); field("f_O5", "");
        document.getElementById("btnFillO3").click();
        const hkHint = field("fillHint");
        document.getElementById("btnFillO5").click();
        const usHint = field("fillHint");
        return { hkHint, usHint, o3: field("f_O3"), o5: field("f_O5"), checks: api.runChecks() };
      });
      assert.equal(r.o3, "100");
      assert.equal(r.o5, "100");
      assert.match(r.hkHint, /仅为已知市值，1 项市值未知/);
      assert.match(r.usHint, /仅为已知市值，1 项市值未知/);
      for (const prefix of ["港股市值", "美股+SGOV", "A股台账"]) {
        const c = r.checks.find(x => x.t.startsWith(prefix));
        assert.ok(c, prefix);
        assert.equal(c.lvl, "warn", prefix);
        assert.match(c.t, /1 项市值未知/);
      }
    });

    await t.test("某市场全部缺报价时合计未知，推算不覆盖已有输入", async () => {
      const r = await run(() => {
        const { item, setup, field, view } = window.lq;
        setup([item("hkA", "hk", undefined), item("usA", "us", null), item("cnA", "cn", undefined)]);
        field("f_O3", 321); field("f_O5", 654);
        document.getElementById("btnFillO3").click();
        const hkHint = field("fillHint");
        document.getElementById("btnFillO5").click();
        const usHint = field("fillHint");
        return { hkHint, usHint, o3: field("f_O3"), o5: field("f_O5"), view: view() };
      });
      for (const m of ["hk", "us", "cn"]) {
        assert.equal(r.view.totals[m][1], "未知");
        assert.match(r.view.totals[m][0], /1 项市值未知/);
      }
      assert.equal(r.o3, "321");
      assert.equal(r.o5, "654");
      assert.match(r.hkHint, /O3 未修改/);
      assert.match(r.usHint, /O5 未修改/);
    });

    await t.test("全部报价恢复后不再显示缺报价警告，真实零合计仍显示零", async () => {
      const r = await run(() => {
        const { api, item, setup, field, view } = window.lq;
        setup([item("hkA", "hk", undefined), item("usA", "us", 0), item("cnA", "cn", 0)]);
        const before = view();
        setup([item("hkA", "hk", 10), item("usA", "us", 0), item("cnA", "cn", 0)]);
        k5Dirty = true; field("f_K3", 0); field("f_K5", 0);
        document.getElementById("btnFillO3").click();
        const hkHint = field("fillHint");
        document.getElementById("btnFillO5").click();
        const usHint = field("fillHint");
        return { before, after: view(), hkHint, usHint, checks: api.runChecks() };
      });
      assert.equal(r.before.totals.hk[1], "未知");
      assert.deepEqual(r.after.totals.hk, ["港股合计", "100"]);
      assert.deepEqual(r.after.totals.us, ["美股合计", "0.00"]);
      assert.deepEqual(r.after.totals.cn, ["A股券商合计", "0.00"]);
      assert.equal(r.after.split, "美股个股 $0.00 ＋ SGOV $0.00 ＝ $0.00");
      assert.doesNotMatch(r.hkHint + r.usHint, /未知|未计入/);
      assert.equal(r.checks.some(c => /台账不完整/.test(c.t)), false);
      assert.equal(r.checks.find(c => c.t.startsWith("港股市值")).lvl, "pass");
    });
  } finally {
    page.close();
  }
});
