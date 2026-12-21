import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml"
};

function findChrome() {
  for (const p of [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Headless Chrome binary not found");
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function launchBrowser(baseUrl) {
  const chrome = spawn(findChrome(), [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "--window-size=1280,900", "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    chrome.stderr.on("data", c => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) resolve(m[1]);
    });
    chrome.on("exit", code => reject(new Error(`Chrome exited ${code}: ${buf}`)));
  });

  const targets = await (await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`)).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));

  let msgId = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  const localBadResponses = [];
  const localFailedRequests = [];
  const reqUrls = new Map();

  ws.addEventListener("message", ev => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) reject(new Error(JSON.stringify(d.error)));
      else resolve(d.result);
    } else if (d.method === "Network.requestWillBeSent") {
      reqUrls.set(d.params.requestId, d.params.request.url);
    } else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") {
      consoleErrors.push(d.params);
    } else if (d.method === "Runtime.exceptionThrown") {
      exceptions.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
    } else if (d.method === "Network.responseReceived" && d.params.response.status >= 400) {
      if (d.params.response.url.startsWith(baseUrl)) {
        localBadResponses.push({ url: d.params.response.url, status: d.params.response.status });
      }
    } else if (d.method === "Network.loadingFailed") {
      const url = reqUrls.get(d.params.requestId) || "";
      if (url.startsWith(baseUrl)) {
        localFailedRequests.push({ url, errorText: d.params.errorText });
      }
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
  await cdp("Network.enable");

  return {
    cdp, evalJs, consoleErrors, exceptions, localBadResponses, localFailedRequests,
    close() { ws.close(); chrome.kill(); }
  };
}

const delay = ms => new Promise(r => setTimeout(r, ms));

test("个人理财投资助手 端到端交互与核心计算验证", async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser(baseUrl);

  t.after(() => {
    browser.close();
    server.close();
  });

  await browser.cdp("Page.navigate", { url: baseUrl + "/" });
  await delay(600);

  await t.test("1. 总览首屏渲染完整（KPI、资产占比、市场结构、持仓结构）", async () => {
    const dash = await browser.evalJs(`({
      kpiCount: document.querySelectorAll("#kpiNow .kpi").length,
      allocLen: document.getElementById("allocNow").innerText.trim().length,
      marketLen: document.getElementById("marketNow").innerText.trim().length,
      holdingsLen: document.getElementById("holdingsNow").innerText.trim().length,
      chgCount: document.querySelectorAll("#chgNow .kpi").length,
      overflowX: document.documentElement.scrollWidth > window.innerWidth
    })`);
    assert.equal(dash.kpiCount, 4);
    assert.ok(dash.allocLen > 0);
    assert.ok(dash.marketLen > 0);
    assert.ok(dash.holdingsLen > 0);
    assert.equal(dash.chgCount, 4);
    assert.equal(dash.overflowX, false);
  });

  await t.test("2. 历史记账与使用说明弹窗可正常打开与关闭", async () => {
    await browser.evalJs("document.getElementById('btnHist').click()");
    assert.equal(await browser.evalJs("document.getElementById('histModal').classList.contains('show')"), true);
    await browser.evalJs("document.getElementById('btnHistClose').click()");
    assert.equal(await browser.evalJs("document.getElementById('histModal').classList.contains('show')"), false);

    await browser.evalJs("document.getElementById('btnHelpDash').click()");
    assert.equal(await browser.evalJs("document.getElementById('helpModal').style.display"), "flex");
    await browser.evalJs("document.getElementById('helpClose').click()");
    assert.equal(await browser.evalJs("document.getElementById('helpModal').style.display"), "none");
  });

  await t.test("3. 进入记账向导并校验核心公式与除零边界（无 NaN/Infinity 泄漏）", async () => {
    await browser.evalJs("document.getElementById('btnStart').click()");
    await delay(150);
    assert.equal(await browser.evalJs("document.getElementById('viewWizard').style.display !== 'none'"), true);

    const calcCheck = await browser.evalJs(`(() => {
      const i = collectInputs();
      const normal = compute(i);
      const zeroF5 = compute({ ...i, F5: 0 });
      const zeroF6 = compute({ ...i, F6: 0 });
      const zeroDen = compute({ ...i, H21: 0, H33: 0, F7: 0 });
      return {
        normalOk: Boolean(normal && isFinite(normal.B6) && isFinite(normal.B8) && isFinite(normal.F19)),
        zeroF5Null: zeroF5 === null,
        zeroF6Null: zeroF6 === null,
        i32Finite: isFinite(zeroDen.I32),
        i39Finite: isFinite(zeroDen.I39),
        fxFinite: isFinite(zeroDen._checks.find(x => x.k.includes("汇率")).v)
      };
    })()`);
    assert.equal(calcCheck.normalOk, true);
    assert.equal(calcCheck.zeroF5Null, true);
    assert.equal(calcCheck.zeroF6Null, true);
    assert.equal(calcCheck.i32Finite, true);
    assert.equal(calcCheck.i39Finite, true);
    assert.equal(calcCheck.fxFinite, true);
  });

  await t.test("4. 持仓台账、新增交易、台账推算 O3/O5 与实时校验闭环", async () => {
    const ledgerInfo = await browser.evalJs(`(() => {
      const rows = window.__HJM_V141__.ledgerRows();
      const beforeTrades = document.querySelectorAll("#tradeList > *").length;
      document.getElementById("btnAddTradeHK").click();
      const afterTrades = document.querySelectorAll("#tradeList > *").length;
      document.getElementById("btnFillO3").click();
      document.getElementById("btnFillO5").click();
      const checks = window.__HJM_V141__.runChecks();
      return {
        rowCount: rows.length,
        beforeTrades,
        afterTrades,
        o3Val: Number(document.getElementById("f_O3").value),
        checksLen: checks.length
      };
    })()`);
    assert.ok(ledgerInfo.rowCount > 0);
    assert.equal(ledgerInfo.afterTrades, ledgerInfo.beforeTrades + 1);
    assert.ok(ledgerInfo.o3Val > 0);
    assert.ok(ledgerInfo.checksLen >= 3);
  });

  await t.test("5. 记账日期偏差提醒与草稿保存/刷新恢复", async () => {
    await browser.evalJs(`(() => {
      const el = document.getElementById("f_date");
      el.value = "2026-01-01";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("f_note").value = "E2E测试草稿备注";
      saveDraft();
    })()`);
    const gapText = await browser.evalJs("document.getElementById('dateGap').innerText");
    assert.ok(gapText.includes("早") || gapText.includes("晚"));

    await browser.cdp("Page.reload");
    await delay(500);
    const restored = await browser.evalJs("({ note: document.getElementById('f_note').value, banner: document.getElementById('draftBanner').innerText })");
    assert.equal(restored.note, "E2E测试草稿备注");
    assert.ok(restored.banner.includes("草稿"));
    await browser.evalJs("localStorage.clear()");
  });

  await t.test("6. 移动端 390x844 视口在总览与记账向导下均无横向溢出", async () => {
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await browser.cdp("Page.reload");
    await delay(450);
    const dashMob = await browser.evalJs("({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })");
    assert.ok(dashMob.scrollW <= 390, `dash mobile overflow: ${dashMob.scrollW} > 390`);

    await browser.evalJs("document.getElementById('btnStart').click()");
    await delay(150);
    const wizMob = await browser.evalJs("({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })");
    assert.ok(wizMob.scrollW <= 390, `wizard mobile overflow: ${wizMob.scrollW} > 390`);
  });

  await t.test("7. 全程零控制台错误、零未捕获异常、零本地资源 404（含 favicon）", () => {
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.exceptions, []);
    assert.deepEqual(browser.localBadResponses, []);
    assert.deepEqual(browser.localFailedRequests, []);
  });
});
