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


test("台账回归：部分缺报价时推算不覆盖已有值", async t => {
  const page = await openPage();
  try {
    await page.evalJs("(" + installHelpers.toString() + ")()");
    const run = fn => page.evalJs("(" + fn.toString() + ")()");
    await run(() => {
      const { item, setup, field } = window.lq;
      window.partialSetup = (o3 = "", o5 = "", complete = false) => {
        setup([
          item("hkA", "hk", 10), item("hkB", "hk", complete ? 2 : undefined),
          item("usA", "us", 10.125), item("usB", "us", complete ? 2 : undefined),
          item("usC", "us", complete ? 3 : undefined)
        ]);
        k5Dirty = true; field("f_K3", 0); field("f_K5", 0);
        field("f_O3", o3); field("f_O5", o5);
      };
      window.derive = key => {
        const original = window.confirm;
        let dialogs = 0;
        window.confirm = () => { dialogs++; return false; };
        try {
          document.getElementById("btnFill" + key).click();
        } finally {
          window.confirm = original;
        }
        return { value: field("f_" + key), hint: field("fillHint"), dialogs };
      };
    });

    await t.test("O3 已有手填值（含零和负数）时保留现值并提示未覆盖", async () => {
      const results = await run(() => ["321", "0", "-12"].map(value => {
        partialSetup(value, "");
        dArmed = false;
        document.getElementById("f_D23").value = "777";
        const related = () => ({ dArmed, d23: document.getElementById("f_D23").value,
                                 o5: document.getElementById("f_O5").value });
        const before = related();
        const result = derive("O3");
        return { ...result, before, after: related() };
      }));
      results.forEach((r, n) => {
        assert.equal(r.value, ["321", "0", "-12"][n]);
        assert.match(r.hint, /O3 未覆盖/);
        assert.match(r.hint, /1 项市值未知，未计入合计/);
        assert.match(r.hint, /保留当前值/);
        assert.equal(r.dialogs, 0);
        assert.deepEqual(r.after, r.before);
      });
    });

    await t.test("O5 已有手填值（含零和负数）时保留现值并提示未覆盖", async () => {
      const results = await run(() => ["654.32", "0", "-8.5"].map(value => {
        partialSetup("", value);
        dArmed = false;
        document.getElementById("f_D25").value = "888";
        return { ...derive("O5"), dArmed, d25: document.getElementById("f_D25").value,
                 o3: document.getElementById("f_O3").value };
      }));
      results.forEach((r, n) => {
        assert.equal(r.value, ["654.32", "0", "-8.5"][n]);
        assert.match(r.hint, /O5 未覆盖/);
        assert.match(r.hint, /2 项市值未知，未计入合计/);
        assert.match(r.hint, /保留当前值/);
        assert.equal(r.dialogs, 0);
        assert.equal(r.dArmed, false);
        assert.equal(r.d25, "888");
        assert.equal(r.o3, "");
      });
    });

    await t.test("空字段独立填入并标明结果不完整，再次推算保留该值", async () => {
      const r = await run(() => {
        partialSetup("321", "");
        const firstO5 = derive("O5");
        const againO5 = derive("O5");
        partialSetup("", "654");
        const firstO3 = derive("O3");
        const againO3 = derive("O3");
        return { firstO5, againO5, firstO3, againO3 };
      });
      assert.equal(r.firstO5.value, "101.25");
      assert.equal(r.firstO3.value, "100");
      assert.match(r.firstO5.hint, /仅为已知市值，2 项市值未知，未计入合计；结果不完整/);
      assert.match(r.firstO3.hint, /仅为已知市值，1 项市值未知，未计入合计；结果不完整/);
      assert.equal(r.againO5.value, "101.25");
      assert.equal(r.againO3.value, "100");
      assert.match(r.againO5.hint, /O5 未覆盖/);
      assert.match(r.againO3.hint, /O3 未覆盖/);
    });

    await t.test("清空后可重新填入不完整小计，补齐报价后仍正常覆盖", async () => {
      const r = await run(() => {
        partialSetup("321", "654");
        const kept = [derive("O3"), derive("O5")];
        lq.field("f_O3", ""); lq.field("f_O5", "");
        const cleared = [derive("O3"), derive("O5")];
        partialSetup("321", "654", true);
        const complete = [derive("O3"), derive("O5")];
        return { kept, cleared, complete };
      });
      assert.deepEqual(r.kept.map(x => x.value), ["321", "654"]);
      assert.deepEqual(r.cleared.map(x => x.value), ["100", "101.25"]);
      for (const x of r.cleared) assert.match(x.hint, /结果不完整/);
      assert.equal(r.complete[0].value, "120");
      assert.equal(r.complete[1].value, "151.25");
      for (const x of r.complete) assert.doesNotMatch(x.hint, /未知|未计入|不完整|未覆盖/);
    });
  } finally {
    page.close();
  }
});
