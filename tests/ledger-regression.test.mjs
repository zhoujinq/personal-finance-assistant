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

test("台账回归：交易映射、股数输入焦点、手填 D 值保留", async t => {
  const page = await openPage();
  try {
    await t.test("本周新增交易按行情 ref 计入对应台账股数，卖出则扣减", async () => {
      const r = await page.evalJs(`(() => {
        const api = window.__HJM_V141__;
        const items = api.POS.items;
        const byRef = ref => items.find(x => x.ref === ref);
        const shares = () => Object.fromEntries(items.map(x => [x.id, api.sharesOf(x.id)]));
        const add = (market, name, shares, sell) => {
          document.getElementById(market === "hk" ? "btnAddTradeHK" : "btnAddTradeUS").click();
          const uid = [...document.querySelectorAll("#tradeList .trade")].pop().dataset.uid;
          const set = (f, v) => { const el = document.getElementById("tr_" + uid + "_" + f); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
          set("name", name); set("buy_date", "2026-12-20"); set("buy_price", "10"); set("shares", String(shares));
          if (sell) { set("sell_date", "2026-12-22"); set("sell_price", "12"); }
        };
        const before = shares();
        add("hk", "阿里", 50);
        add("hk", "快手", 20);
        add("us", "英伟达", 5);
        add("hk", "阿里", 30, true);
        const after = shares();
        const pick = ref => [byRef(ref).id, before[byRef(ref).id], after[byRef(ref).id]];
        return {
          ali: pick("C11"), ks: pick("C13"), nvda: pick("C17"),
          other: items.filter(x => !["C11","C13","C17"].includes(x.ref)).map(x => [x.id, before[x.id], after[x.id]]),
        };
      })()`);
      assert.equal(r.ali[2], r.ali[1] + 50, "阿里买入 50 股应使台账 +50；同周买入又卖出的 30 股净变化为 0");
      assert.equal(r.ks[2], r.ks[1] + 20, "快手买入 20 股后台账股数应 +20");
      assert.equal(r.nvda[2], r.nvda[1] + 5, "英伟达买入 5 股后台账股数应 +5");
      for (const [id, b, a] of r.other) assert.equal(a, b, id + " 不应被其他交易改变");
    });

    await t.test("台账股数输入过程中保留焦点，清空后不会被推导值立刻覆盖", async () => {
      const r = await page.evalJs(`(() => {
        const inp = document.querySelector("input.ledgerSh[data-id='09988']");
        const derived = String(window.__HJM_V141__.sharesOf("09988"));
        inp.focus();
        inp.value = "2";
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        const mid = document.querySelector("input.ledgerSh[data-id='09988']");
        const keptAfterDigit = document.activeElement === mid && mid === inp;
        mid.value = "25";
        mid.dispatchEvent(new Event("input", { bubbles: true }));
        const keptAfterSecond = document.activeElement === document.querySelector("input.ledgerSh[data-id='09988']");
        const stored = JSON.parse(localStorage.getItem("hjm.v141.overrides") || "{}")["09988"];
        const cur = document.querySelector("input.ledgerSh[data-id='09988']");
        cur.value = "";
        cur.dispatchEvent(new Event("input", { bubbles: true }));
        const afterClear = document.querySelector("input.ledgerSh[data-id='09988']");
        const clearState = { value: afterClear.value, focus: document.activeElement === afterClear, stored: JSON.parse(localStorage.getItem("hjm.v141.overrides") || "{}")["09988"] ?? null };
        afterClear.dispatchEvent(new Event("blur"));
        const afterBlur = document.querySelector("input.ledgerSh[data-id='09988']").value;
        return { keptAfterDigit, keptAfterSecond, stored, clearState, afterBlur, derived };
      })()`);
      assert.equal(r.keptAfterDigit, true, "输入一位数字后焦点应仍在该股数框");
      assert.equal(r.keptAfterSecond, true, "继续输入后焦点应仍在该股数框");
      assert.equal(r.stored, 25);
      assert.equal(r.clearState.value, "", "清空输入框后不应立刻回填推导股数");
      assert.equal(r.clearState.focus, true, "清空输入框后焦点不应丢失");
      assert.equal(r.clearState.stored, null, "清空后应取消手工覆盖");
      assert.equal(r.afterBlur, r.derived, "失焦后空输入恢复为推导股数");
    });

    await t.test("编辑台账股数不会覆盖用户手填的 D23", async () => {
      const r = await page.evalJs(`(() => {
        const d = document.getElementById("f_D23");
        d.value = "12345";
        d.dispatchEvent(new Event("input", { bubbles: true }));
        const inp = document.querySelector("input.ledgerSh[data-id='NVDA']");
        inp.focus();
        inp.value = "31";
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("blur"));
        const afterEdit = document.getElementById("f_D23").value;
        const clear = document.getElementById("clearOvr");
        if (clear) clear.click();
        return { afterEdit, afterClear: document.getElementById("f_D23").value };
      })()`);
      assert.equal(r.afterEdit, "12345", "编辑台账股数后手填 D23 应保留");
      assert.equal(r.afterClear, "12345", "恢复台账自动推导后手填 D23 应保留");
    });
  } finally {
    page.close();
  }
});
