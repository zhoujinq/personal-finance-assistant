import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createMockElement(id = "") {
  const attrs = new Map();
  const classes = new Set();
  return {
    id,
    tagName: "DIV",
    type: "text",
    value: "",
    checked: false,
    disabled: false,
    innerHTML: "",
    textContent: "",
    title: "",
    className: "",
    style: {},
    dataset: {},
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (x, force) => {
        if (force === true) { classes.add(x); return true; }
        if (force === false) { classes.delete(x); return false; }
        if (classes.has(x)) { classes.delete(x); return false; }
        classes.add(x); return true;
      },
      contains: x => classes.has(x),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
    hasAttribute: k => attrs.has(k),
    addEventListener: () => {},
    dispatchEvent: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    appendChild: () => {},
    remove: () => {},
    focus: () => {},
    select: () => {},
    click: () => {},
  };
}

function loadAppSandbox() {
  const dataSrc = fs.readFileSync(path.join(ROOT, "data.js"), "utf8");
  const htmlSrc = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const scriptMatches = [...htmlSrc.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0, "inline script not found in index.html");
  const inlineScript = scriptMatches[scriptMatches.length - 1][1];

  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
  };

  const doc = {
    title: "",
    activeElement: null,
    body: createMockElement("body"),
    getElementById: id => getEl(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => { const el = createMockElement(""); el.tagName = tag.toUpperCase(); return el; },
    addEventListener: () => {},
    execCommand: () => true,
  };

  const ctx = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    document: doc,
    localStorage,
    Intl,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Error,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    btoa: s => Buffer.from(s, "binary").toString("base64"),
    atob: s => Buffer.from(s, "base64").toString("binary"),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    URL,
    Blob,
    Event: class Event { constructor(type) { this.type = type; } },
    AbortController,
    fetch: undefined, // disable live network in unit sandbox
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.createContext(ctx);
  vm.runInContext(dataSrc, ctx, { filename: "data.js" });
  vm.runInContext(inlineScript, ctx, { filename: "index.html" });
  return { ctx, utils: ctx.__PFA_UTILS__, v141: ctx.__HJM_V141__, data: vm.runInContext("DATA", ctx), localStorage };
}

test("核心纯函数与安全边界单元测试", async t => {
  const { utils, v141, data } = loadAppSandbox();

  await t.test("1. escapeHtml / safeColor / safeFilenamePart 注入与路径穿越防护", () => {
    assert.equal(
      utils.escapeHtml(`<img src=x onerror="alert('xss')">&`),
      "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;"
    );
    assert.equal(utils.escapeHtml(null), "");
    assert.equal(utils.safeColor("#1a73e8"), "#1a73e8");
    assert.equal(utils.safeColor("rgba(15, 23, 42, 0.45)"), "rgba(15, 23, 42, 0.45)");
    assert.equal(utils.safeColor("var(--blue)"), "var(--blue)");
    assert.equal(utils.safeColor("red; background-image:url(javascript:alert(1))", "#000"), "#000");
    assert.equal(utils.safeColor("expression(alert(1))", "#111"), "#111");

    assert.equal(utils.safeFilenamePart("../../etc/passwd"), "etc_passwd");
    assert.equal(utils.safeFilenamePart("RUN-20261226-120000-ABCD"), "RUN-20261226-120000-ABCD");
    assert.equal(utils.safeFilenamePart("   ...///   "), "manual");
    assert.equal(utils.safeFilenamePart(null), "manual");
  });

  await t.test("2. toFiniteNum / fmt / fmtY / fmt0 / 日期函数边界值处理（NaN/Infinity/-0/布尔/空串）", () => {
    assert.equal(utils.toFiniteNum(null), null);
    assert.equal(utils.toFiniteNum(undefined), null);
    assert.equal(utils.toFiniteNum(true), null);
    assert.equal(utils.toFiniteNum(false), null);
    assert.equal(utils.toFiniteNum(""), null);
    assert.equal(utils.toFiniteNum("   "), null);
    assert.equal(utils.toFiniteNum(NaN), null);
    assert.equal(utils.toFiniteNum(Infinity), null);
    assert.equal(utils.toFiniteNum(-Infinity), null);
    assert.equal(Object.is(utils.toFiniteNum(-0), 0), true);
    assert.equal(utils.toFiniteNum("123.45"), 123.45);

    assert.equal(utils.fmt(Infinity), "—");
    assert.equal(utils.fmt(-Infinity), "—");
    assert.equal(utils.fmt(NaN), "—");
    assert.equal(utils.fmt(true), "—");
    assert.equal(utils.fmt(""), "—");
    assert.equal(utils.fmt(-0), "0");
    assert.equal(utils.fmtY(Infinity), "—");
    assert.equal(utils.fmt0(-0.1), "0");
    assert.equal(utils.fmt0(NaN), "—");

    assert.equal(utils.serialStr(NaN), "—");
    assert.equal(utils.serialStr(Infinity), "—");
    assert.equal(utils.dateCn(null), "—");
    assert.equal(utils.dateCn(NaN), "—");
    assert.equal(utils.toSerial(new Date("invalid")), null);
    assert.match(utils.serialStr(46327), /^\d{4}-\d{2}-\d{2}$/);
  });

  await t.test("3. stackHtml 与 marketTableHtml 零值、负值、非有限数与 XSS 防护", () => {
    const html = utils.stackHtml([
      { n: "<script>alert(1)</script>", v: -500, c: "red;position:fixed" },
      { n: "正常项", v: 1000, c: "#0f9d58" },
      { n: "非法项", v: Infinity, c: "#1a73e8" },
    ], 'cls" onclick=alert(1)', "¥<x>");
    assert.ok(!html.includes("<script>"));
    assert.ok(!html.includes("position:fixed"));
    assert.ok(!html.includes("NaN"));
    assert.ok(!html.includes("width:-"));
    assert.ok(html.includes("&lt;script&gt;"));

    const zeroStack = utils.stackHtml([{ n: "A", v: 0 }, { n: "B", v: 0 }], "", "¥");
    assert.ok(!zeroStack.includes("NaN"));
    assert.ok(zeroStack.includes("0.0%"));

    // marketTableHtml total === 0 must render ¥0 and 0.0%, NOT ¥1 and 100.0%
    const zeroTbl = utils.marketTableHtml({ aCny: 0, hkd: 0, usd: 0, hkCny: 0, usCny: 0, total: 0 });
    assert.ok(zeroTbl.includes('<td>合计</td><td class="num">—</td><td class="num">¥0</td><td class="num">0.0%</td>'));
    assert.ok(!zeroTbl.includes("NaN"));
  });

  await t.test("4. compute() 核心公式与除零/非法输入边界", () => {
    const base = { ...data.INPUT_DEFAULTS };
    const normal = utils.compute(base);
    assert.ok(normal && Number.isFinite(normal.B6) && Number.isFinite(normal.B8));
    assert.equal(utils.compute(null), null);
    assert.equal(utils.compute({ ...base, F5: 0 }), null);
    assert.equal(utils.compute({ ...base, F6: -1 }), null);
    assert.equal(utils.compute({ ...base, D23: Infinity }), null);

    const allZero = utils.compute({
      F5: 1.1, F6: 7.2, F7: 0,
      D23: 0, D24: 0, D25: 0, D26: 0,
      H21: 0, H33: 0, D32: 40000, C33: 0, D34: 0,
      I22: 0, I24: 0, I25: 0, I26: 0, I27: 0, I28: 0, I30: 0, I31: 0,
      I34: 0, I36: 0, I37: 0, I38: 0,
      B14: 0, B15: 0, B16: 0, B17: 0,
      J5: 0, I6: 0, I7: 0, K3: 0, K4: 0, K5: 0, K6: 0, O3: 0, O4: 0, O5: 0, O6: 0,
    });
    assert.ok(allZero);
    for (const [k, v] of Object.entries(allZero)) {
      if (typeof v === "number") assert.ok(Number.isFinite(v), `compute().${k} should be finite, got ${v}`);
    }
    assert.equal(allZero.E13, 0);
    assert.equal(allZero.B36, 0);
    assert.equal(allZero.I32, 1);
    assert.equal(allZero.I39, 1);
  });

  await t.test("5. tradeValid / sanitizeTrades / sanitizeIncomeMap / sanitizeRuns / sanitizeOverrides 抗损坏与原型污染", () => {
    assert.equal(utils.tradeValid({ name: "英伟达", buy_date: "2026-12-20", buy_price: "120", shares: "10", sell_date: "", sell_price: "" }), true);
    assert.equal(utils.tradeValid({ name: "英伟达", buy_date: "2026-12-20", buy_price: "-10", shares: "10", sell_date: "", sell_price: "" }), false);
    assert.equal(utils.tradeValid({ name: "英伟达", buy_date: "2026-12-20", buy_price: "120", shares: "0", sell_date: "", sell_price: "" }), false);
    assert.equal(utils.tradeValid({ name: "英伟达", buy_date: "2026-12-20", buy_price: "120", shares: "10", sell_date: "2026-12-25", sell_price: "-5" }), false);

    const cleanedTrades = utils.sanitizeTrades([
      null,
      42,
      { market: "evil<script>", uid: '"><img onerror=1>', name: "阿里", buy_date: "2026-12-01", buy_price: 80, shares: 10 },
      { market: "hk", uid: "dup1", name: "快手", buy_date: "2026-12-01", buy_price: 50, shares: 10 },
      { market: "hk", uid: "dup1", name: "快手2", buy_date: "2026-12-02", buy_price: 51, shares: 10 },
    ]);
    assert.equal(cleanedTrades.length, 3);
    assert.equal(cleanedTrades[0].market, "us");
    assert.match(cleanedTrades[0].uid, /^[A-Za-z0-9]+$/);
    assert.notEqual(cleanedTrades[1].uid, cleanedTrades[2].uid);

    const inc = utils.sanitizeIncomeMap(JSON.parse('{"__proto__":{"polluted":1},"constructor":99,"2026-12":30000,"2026-11":"bad","2026-10":null,"evil":123}'));
    assert.equal(inc["2026-12"], 30000);
    assert.equal(inc["2026-11"], undefined);
    assert.equal(inc["evil"], undefined);
    assert.equal(({}).polluted, undefined);

    assert.deepEqual(Array.from(utils.sanitizeRuns({ not: "an array" })), []);
    assert.equal(utils.sanitizeRuns([null, {}, { run_id: "" }, { run_id: "RUN-1", status: "ok" }]).length, 1);

    const ovr = v141.sanitizeOverrides(JSON.parse('{"__proto__":{"p":1},"UNKNOWN_ID":10,"NVDA":50,"MU":-5,"BABA":"NaN"}'));
    assert.equal(ovr.NVDA, 50);
    assert.equal(ovr.MU, undefined);
    assert.equal(ovr.BABA, undefined);
    assert.equal(ovr.UNKNOWN_ID, undefined);
    assert.equal(({}).p, undefined);
  });

  await t.test("6. parseQt 与 parseQuoteTime 畸形输入容错", () => {
    const parsed = utils.parseQt('v_hk09988="100~阿里巴巴~09988~105.2~104.0~...~2026/12/25 16:08:12";v_bad="";v_nan="1~X~X~abc~0";');
    assert.equal(parsed.hk09988.price, 105.2);
    assert.equal(parsed.bad, undefined);
    assert.equal(parsed.nan, undefined);

    assert.deepEqual({ ...utils.parseQuoteTime("2026/10/07 16:08:12") }, { date: "2026-10-07", minutes: 968, hm: "16:08" });
    assert.deepEqual({ ...utils.parseQuoteTime("20260930161450") }, { date: "2026-09-30", minutes: 974, hm: "16:14" });
    assert.equal(utils.parseQuoteTime("not-a-time"), null);
  });
  await t.test("7. refreshNaNote 行情时间/价格 XSS 转义（q.time / sq.time）", () => {
    const { ctx } = loadAppSandbox();
    ctx.applyQuotes({
      hk02526: { name: "德适-B", price: 12.5, time: '<img src=x onerror="window.__XSS__=1">' },
      usSGOV: { name: "SGOV", price: 100.4, time: '<img src=x onerror="window.__XSS__=2">' },
    });
    ctx.document.getElementById("f_O3").value = "20000";
    ctx.refreshNaNote();
    const html = ctx.document.getElementById("naNote").innerHTML;
    assert.ok(html.includes("报价时间"), "应渲染报价时间");
    assert.ok(!html.includes("<img"), "行情时间不得以原始 HTML 写入");
    assert.equal((html.match(/&lt;img src=x onerror=&quot;window\.__XSS__=1&quot;&gt;/g) || []).length, 1);
    assert.equal((html.match(/&lt;img src=x onerror=&quot;window\.__XSS__=2&quot;&gt;/g) || []).length, 1);
    assert.ok(html.includes("HKD 12.5"));
    assert.ok(html.includes("$100.4"));
  });
});
