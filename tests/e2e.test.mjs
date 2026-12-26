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
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "--window-size=1440,900", "about:blank"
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
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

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

  await t.test("1. 桌面端 1440x900 总览首屏渲染完整（KPI、资产占比、市场结构、持仓结构、无溢出）", async () => {
    const dash = await browser.evalJs(`({
      kpiCount: document.querySelectorAll("#kpiNow .kpi").length,
      allocLen: document.getElementById("allocNow").innerText.trim().length,
      marketLen: document.getElementById("marketNow").innerText.trim().length,
      holdingsLen: document.getElementById("holdingsNow").innerText.trim().length,
      chgCount: document.querySelectorAll("#chgNow .kpi").length,
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      extLinksSafe: [...document.querySelectorAll('a[target="_blank"]')].every(a => (a.getAttribute("rel") || "").includes("noopener"))
    })`);
    assert.equal(dash.kpiCount, 4);
    assert.ok(dash.allocLen > 0);
    assert.ok(dash.marketLen > 0);
    assert.ok(dash.holdingsLen > 0);
    assert.equal(dash.chgCount, 4);
    assert.ok(dash.scrollW <= dash.innerW, `desktop overflow: ${dash.scrollW} > ${dash.innerW}`);
    assert.equal(dash.extLinksSafe, true);
  });

  await t.test("2. 历史记账与使用说明弹窗可正常打开、键盘导航与 Esc 关闭（含焦点回退）", async () => {
    const histRes = await browser.evalJs(`(() => {
      const trigger = document.getElementById("btnHist");
      trigger.focus();
      trigger.click();
      const opened = document.getElementById("histModal").classList.contains("show");
      const focusedClose = document.activeElement && document.activeElement.id === "btnHistClose";
      // data.js 的 EVENTS 为空，注入 3 条历史事件（其中一条标签带 XSS 载荷），确保键盘断言真正执行
      const evs = window.__HJM_V141__.EVENTS;
      evs.splice(0, evs.length,
        { serial: 46001, n: 1, date: "2026-12-01", label: "第一次", recorded_at: "2026-12-01 10:00", total: 100000, net: 90000, delta: 100, consume: 0, inv_change: 0, source: "e2e", run_id: "r1" },
        { serial: 46002, n: 2, date: "2026-12-08", label: '<img src=x onerror="window.__XSS_HIST__=1">', recorded_at: "2026-12-08 10:00", total: 110000, net: 95000, delta: 200, consume: 0, inv_change: 0, source: "e2e", run_id: "r2" },
        { serial: 46003, n: 3, date: "2026-12-15", label: "第三次", recorded_at: "2026-12-15 10:00", total: 120000, net: 99000, delta: 300, consume: 0, inv_change: 0, source: "e2e", run_id: "r3" },
      );
      trigger.focus();
      trigger.click(); // 重新渲染注入后的列表（焦点仍在触发按钮，便于验证关闭后的焦点回退）
      const tabs = [...document.querySelectorAll("#histRail .hm-ev")];
      const tabCount = tabs.length;
      const railOrder = tabs.map(x => x.dataset.s);
      const state = () => {
        const on = document.querySelector("#histRail .hm-ev.on");
        const ae = document.activeElement;
        return { on: on ? on.dataset.s : null, focus: ae && ae.classList && ae.classList.contains("hm-ev") ? ae.dataset.s : (ae ? ae.id : null),
          selectedCount: document.querySelectorAll('#histRail .hm-ev[aria-selected="true"]').length };
      };
      const press = key => {
        const ae = document.activeElement;
        ae.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        return state();
      };
      const steps = {};
      if (tabCount >= 2) {
        tabs[0].focus();
        steps.start = state();
        steps.down1 = press("ArrowDown");
        steps.down2 = press("ArrowDown");
        steps.downWrap = press("ArrowDown");
        steps.upWrap = press("ArrowUp");
        steps.home = press("Home");
        steps.end = press("End");
        steps.up1 = press("ArrowUp");
      }
      const histImgs = document.querySelectorAll("#histRail img, #histDetail img").length;
      const histXss = window.__XSS_HIST__ || null;
      const evilLabelShown = document.getElementById("histRail").textContent.includes('<img src=x onerror="window.__XSS_HIST__=1">');
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const closed = !document.getElementById("histModal").classList.contains("show");
      const restored = document.activeElement && document.activeElement.id === "btnHist";
      evs.splice(0, evs.length);
      return { opened, focusedClose, tabCount, railOrder, steps, histImgs, histXss, evilLabelShown, closed, restored };
    })()`);
    assert.equal(histRes.opened, true);
    assert.equal(histRes.focusedClose, true);
    assert.equal(histRes.tabCount, 3, "注入的 3 条历史事件应渲染为 3 个 tab");
    assert.deepEqual(histRes.railOrder, ["46003", "46002", "46001"]);
    const st = (on) => ({ on, focus: on, selectedCount: 1 });
    assert.deepEqual(histRes.steps.start, st("46003"));
    assert.deepEqual(histRes.steps.down1, st("46002"), "ArrowDown 应切到下一项并保住焦点");
    assert.deepEqual(histRes.steps.down2, st("46001"), "ArrowDown 应切到下一项并保住焦点");
    assert.deepEqual(histRes.steps.downWrap, st("46003"), "ArrowDown 在末项应循环回首项");
    assert.deepEqual(histRes.steps.upWrap, st("46001"), "ArrowUp 在首项应循环到末项");
    assert.deepEqual(histRes.steps.home, st("46003"), "Home 应回到首项");
    assert.deepEqual(histRes.steps.end, st("46001"), "End 应跳到末项");
    assert.deepEqual(histRes.steps.up1, st("46002"), "ArrowUp 应切到上一项并保住焦点");
    assert.equal(histRes.histImgs, 0, "历史标签中的 XSS 载荷不得生成 img 节点");
    assert.equal(histRes.histXss, null);
    assert.equal(histRes.evilLabelShown, true, "恶意标签应以纯文本显示");
    assert.equal(histRes.closed, true);
    assert.equal(histRes.restored, true, "Escape 关闭后焦点应回到触发按钮");

    const helpRes = await browser.evalJs(`(() => {
      const trigger = document.getElementById("btnHelpDash");
      trigger.focus();
      trigger.click();
      const opened = document.getElementById("helpModal").style.display === "flex";
      const focusedClose = document.activeElement && document.activeElement.id === "helpClose";
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const closed = document.getElementById("helpModal").style.display === "none";
      const restored = document.activeElement && document.activeElement.id === "btnHelpDash";
      return { opened, focusedClose, closed, restored };
    })()`);
    assert.deepEqual(helpRes, { opened: true, focusedClose: true, closed: true, restored: true });
  });

  await t.test("3. 进入记账向导并校验核心公式、除零边界与手风琴键盘无障碍", async () => {
    await browser.evalJs("document.getElementById('btnStart').click()");
    await delay(150);
    assert.equal(await browser.evalJs("document.getElementById('viewWizard').style.display !== 'none'"), true);

    const calcCheck = await browser.evalJs(`(() => {
      const i = collectInputs();
      const normal = compute(i);
      const zeroF5 = compute({ ...i, F5: 0 });
      const zeroF6 = compute({ ...i, F6: 0 });
      const zeroDen = compute({ ...i, H21: 0, H33: 0, F7: 0 });
      const heads = [...document.querySelectorAll(".apphead")];
      heads[0].focus();
      const beforeExp = heads[0].getAttribute("aria-expanded");
      heads[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const afterExp = heads[0].getAttribute("aria-expanded");
      heads[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      const focusedLast = document.activeElement === heads[heads.length - 1];
      heads[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return {
        normalOk: Boolean(normal && isFinite(normal.B6) && isFinite(normal.B8) && isFinite(normal.F19)),
        zeroF5Null: zeroF5 === null,
        zeroF6Null: zeroF6 === null,
        i32Finite: isFinite(zeroDen.I32),
        i39Finite: isFinite(zeroDen.I39),
        fxFinite: isFinite(zeroDen._checks.find(x => x.k.includes("汇率")).v),
        toggledAria: beforeExp !== afterExp,
        focusedLast,
        wizOverflowX: document.documentElement.scrollWidth > window.innerWidth
      };
    })()`);
    assert.equal(calcCheck.normalOk, true);
    assert.equal(calcCheck.zeroF5Null, true);
    assert.equal(calcCheck.zeroF6Null, true);
    assert.equal(calcCheck.i32Finite, true);
    assert.equal(calcCheck.i39Finite, true);
    assert.equal(calcCheck.fxFinite, true);
    assert.equal(calcCheck.toggledAria, true);
    assert.equal(calcCheck.focusedLast, true);
    assert.equal(calcCheck.wizOverflowX, false);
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

  await t.test("6. 恶意/损坏 localStorage 与交易名 XSS 注入防护（零脚本执行、零白屏）", async () => {
    await browser.evalJs(`(() => {
      localStorage.setItem("hajimi_draft_v1", JSON.stringify({
        f_date: '2026-01-01<img src=x onerror="window.__XSS__=1">',
        f_note: '"><img src=x onerror="window.__XSS__=2">',
        _trades: JSON.stringify([{
          market: 'hk" onclick="window.__XSS__=3',
          uid: 'x"><img src=x onerror="window.__XSS__=4">',
          name: '<img src=x onerror="window.__XSS__=5">',
          buy_date: "2026-12-20",
          buy_price: "100",
          shares: "10",
          sell_date: "",
          sell_price: "",
          note: '<svg onload="window.__XSS__=6">'
        }]),
        _saved: "not-a-date"
      }));
      localStorage.setItem("hajimi_runs_v1", JSON.stringify([{
        run_id: '<img src=x onerror="window.__XSS__=7">',
        created_at: "bad-date",
        status: '<img src=x onerror="window.__XSS__=8">'
      }]));
      localStorage.setItem("hajimi_income_v1", '{"__proto__":{"polluted":1},"2026-12":"<img src=x onerror=window.__XSS__=9>"}');
      localStorage.setItem("hjm.v141.overrides", "{broken json");
    })()`);

    await browser.cdp("Page.reload");
    await delay(500);

    const xssCheck = await browser.evalJs(`(() => {
      showRunBanner();
      document.getElementById("btnStart").click();
      renderNew();
      showReviewDialog([{ k: '<img src=x onerror="window.__XSS__=10">', info: '<img src=x onerror="window.__XSS__=11">', v: 0.2, tol: 0.05 }], () => {});
      const reviewOpen = !!document.getElementById("reviewOv");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const reviewClosed = !document.getElementById("reviewOv");
      const hasInjectedImg = document.querySelectorAll('#tradeList img, #runBanner img, #draftBanner img, #fxChecks img, #payMonths img').length;
      return {
        xss: window.__XSS__ || null,
        polluted: ({}).polluted || null,
        reviewOpen,
        reviewClosed,
        hasInjectedImg
      };
    })()`);
    assert.equal(xssCheck.xss, null);
    assert.equal(xssCheck.polluted, null);
    assert.equal(xssCheck.reviewOpen, true);
    assert.equal(xssCheck.reviewClosed, true);
    assert.equal(xssCheck.hasInjectedImg, 0);
    await browser.evalJs("localStorage.clear()");
  });

  await t.test("6b. 代持标注 refreshNaNote 行情时间 XSS 防护 + 动态 span.link 键盘可聚焦", async () => {
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await browser.cdp("Page.reload");
    await delay(500);
    const na = await browser.evalJs(`(() => {
      applyQuotes({
        hk02526: { name: "德适-B", price: 12.5, time: '<img src=x onerror="window.__XSS_NA__=1">' },
        usSGOV: { name: "SGOV", price: 100.4, time: '<img src=x onerror="window.__XSS_NA__=2">' },
      });
      refreshNaNote();
      const el = document.getElementById("naNote");
      return {
        imgs: el.querySelectorAll("img").length,
        xss: window.__XSS_NA__ || null,
        text: el.textContent,
      };
    })()`);
    assert.equal(na.imgs, 0, "行情时间中的 XSS 载荷不得生成 img 节点");
    assert.equal(na.xss, null, "行情时间中的 XSS 载荷不得执行");
    assert.ok(na.text.includes('报价时间 <img src=x onerror="window.__XSS_NA__=1">。'), "德适报价时间应以纯文本显示");
    assert.ok(na.text.includes('报价时间 <img src=x onerror="window.__XSS_NA__=2">。'), "SGOV 报价时间应以纯文本显示");

    const links = await browser.evalJs(`(() => {
      document.getElementById("btnStart").click();
      const inp = document.querySelector("input.ledgerSh");
      inp.value = String(Number(inp.value || 0) + 1);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      const clear = document.getElementById("clearOvr");
      const clearInfo = clear ? { role: clear.getAttribute("role"), tabindex: clear.getAttribute("tabindex") } : null;
      let clearFocusable = false, clearActivated = false;
      if (clear) {
        clear.focus();
        clearFocusable = document.activeElement === clear;
        clear.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        clearActivated = !document.getElementById("clearOvr");
      }
      const missing = [...document.querySelectorAll("span.link")].filter(e => e.getAttribute("tabindex") !== "0" || e.getAttribute("role") !== "button").map(e => e.id || e.className);
      return { clearInfo, clearFocusable, clearActivated, missing, hint: document.getElementById("confirmHint").innerHTML };
    })()`);
    assert.deepEqual(links.clearInfo, { role: "button", tabindex: "0" }, "动态生成的 #clearOvr 应可键盘聚焦");
    assert.equal(links.clearFocusable, true);
    assert.equal(links.clearActivated, true, "Enter 应触发 #clearOvr 清除覆盖");
    assert.deepEqual(links.missing, [], "页面上所有 span.link 都应可键盘聚焦");
    const srcHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
    const gi = srcHtml.indexOf('id="gotoAck"');
    const gotoTpl = gi < 0 ? "" : srcHtml.slice(gi, srcHtml.indexOf(">", gi) + 1);
    assert.match(gotoTpl, /role="button"/, "动态生成的 #gotoAck 模板应带 role=button");
    assert.match(gotoTpl, /tabindex="0"/, "动态生成的 #gotoAck 模板应带 tabindex=0");
  });
  await t.test("7. 移动端 390x844 视口在总览与记账向导下均无横向溢出", async () => {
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

  await t.test("8. 全程零控制台错误、零未捕获异常、零本地资源 404（含 favicon）", () => {
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.exceptions, []);
    assert.deepEqual(browser.localBadResponses, []);
    assert.deepEqual(browser.localFailedRequests, []);
  });
});
