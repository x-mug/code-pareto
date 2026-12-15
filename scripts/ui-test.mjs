// 静态导出产物功能门禁：本地静态服务 + jsdom 加载 out/，真实点击视角/滑杆/表头。
// 期望值从当前目录推导，每天刷新后仍能对照同一批数据。
import http from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "out");
const CATALOG_FILE = path.join(ROOT, "src/data/catalog.json");
const PREFIX = "/code-pareto";

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".png": "image/png",
};

// —— 以下常量与函数复刻 src/lib/models.ts 与 src/lib/view-logic.ts 的最简版本 ——
const PILLARS = ["coding", "akw", "science", "reasoning", "knowledge"];
const VIEW_PRESETS = {
  coding: { coding: 1 },
  codingEngineering: { coding: 0.6, akw: 0.4 },
  aaEngineering: { knowledge: 0.3, science: 0.2, reasoning: 0.2, coding: 0.15, akw: 0.15 },
};
const DEFAULT_CUSTOM_WEIGHTS = { coding: 0.6, akw: 0.4, science: 0, reasoning: 0, knowledge: 0 };
// 把 coding 滑杆从 60% 拖到 90% 时，其余支柱按原比例分走剩下的 10%
const DRAG_WEIGHTS = { coding: 0.9, akw: 0.1, science: 0, reasoning: 0, knowledge: 0 };

// 界面默认语言是 zh-CN，文案与 src/lib/i18n.ts 的 zh-CN 块一致
const VIEW_LABELS = [
  "综合智能",
  "纯编程",
  "编程 + 工程",
  "AA 工程指数",
  "自定义",
];
const OPEN_WEIGHTS_LABEL = "仅开源权重";
const EMPTY_CHART_LABEL = "当前数据中没有同时包含能力分数与任务成本的模型。";
// 对照轴页签文案，与 src/lib/i18n.ts 的 zh-CN 块一致
const AXIS_LABELS = { cost: "能力 / 价格", speed: "能力 / 速度" };

function normalizeWeights(input) {
  const out = {};
  let sum = 0;
  for (const pillar of PILLARS) {
    const value = Number(input[pillar]);
    out[pillar] = Number.isFinite(value) && value > 0 ? value : 0;
    sum += out[pillar];
  }
  if (sum <= 0) return { ...DEFAULT_CUSTOM_WEIGHTS };
  for (const pillar of PILLARS) out[pillar] /= sum;
  return out;
}

function weightsForView(view, customWeights) {
  if (view === "intelligence") return null;
  if (view === "custom") return normalizeWeights(customWeights);
  return normalizeWeights(VIEW_PRESETS[view]);
}

function applyView(models, view, customWeights) {
  if (view === "intelligence") return models;
  const weights = weightsForView(view, customWeights);
  if (!weights) return models;

  return models.map((model) => {
    const dimensions = model.dimensions;
    if (!dimensions || !dimensions.pillars || !dimensions.pillarCosts) {
      return { ...model, intelligence: null, costPerTask: null };
    }
    let score = 0;
    let cost = 0;
    for (const pillar of PILLARS) {
      const weight = weights[pillar];
      if (weight <= 0) continue;
      const pillarScore = dimensions.pillars[pillar];
      const pillarCost = dimensions.pillarCosts[pillar];
      if (
        typeof pillarScore !== "number" ||
        typeof pillarCost !== "number" ||
        !Number.isFinite(pillarScore) ||
        !Number.isFinite(pillarCost)
      ) {
        return { ...model, intelligence: null, costPerTask: null };
      }
      score += weight * pillarScore;
      cost += weight * pillarCost;
    }
    return { ...model, intelligence: score, costPerTask: cost };
  });
}

function isChartable(model) {
  return (
    !model.aaStale &&
    typeof model.intelligence === "number" &&
    Number.isFinite(model.intelligence) &&
    typeof model.costPerTask === "number" &&
    Number.isFinite(model.costPerTask) &&
    model.costPerTask > 0
  );
}

function formatNumber(value) {
  return Number.isFinite(value) ? value.toFixed(value >= 100 ? 0 : 1) : "—";
}

function formatCost(value) {
  return Number.isFinite(value) ? "$" + value.toFixed(value < 0.1 ? 3 : 2) : "—";
}

function costKneeCount(list, limit = 5) {
  let bestScore = Number.NEGATIVE_INFINITY;
  return Math.min(limit, list.filter(isChartable)
    .sort((a, b) => a.costPerTask - b.costPerTask || b.intelligence - a.intelligence)
    .filter((model) => {
      if (model.intelligence <= bestScore) return false;
      bestScore = model.intelligence;
      return true;
    }).length);
}

function matchingModels(list, query) {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/);
  return list.filter((model) => tokens.every((token) =>
    [model.name, model.slug, model.creator].some((field) => field.trim().toLocaleLowerCase().includes(token))));
}

function countRows(models, view, weights) {
  return applyView(models, view, weights).filter(isChartable).length;
}

function openOnlyRows(models, view, weights) {
  const openModels = models.filter((model) => !model.aaStale && (model.dimensions?.openWeights === true || model.aaOpenWeights === true));
  return countRows(openModels, view, weights);
}

// —— 断言与等待 ——
let passed = 0;
let failed = 0;
let warned = 0;

function warn(detail) {
  warned += 1;
  console.log("  WARN " + detail);
}

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log("  PASS " + name);
  } else {
    failed += 1;
    console.log("  FAIL " + name + (detail ? " :: " + detail : ""));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let hit = false;
    try {
      hit = Boolean(predicate());
    } catch {
      hit = false;
    }
    if (hit) return true;
    await sleep(100);
  }
  try {
    return Boolean(predicate());
  } catch {
    return false;
  }
}

// —— 前置检查：产物与数据必须存在 ——
if (!existsSync(path.join(OUT_DIR, "index.html"))) {
  console.log("缺少 out/index.html，请先运行 npm run build 生成静态导出产物。");
  process.exit(1);
}
if (!existsSync(CATALOG_FILE)) {
  console.log("缺少 src/data/catalog.json，请先运行 npm run data:build。");
  process.exit(1);
}

let catalog;
try {
  catalog = JSON.parse(await readFile(CATALOG_FILE, "utf8"));
} catch (error) {
  console.log("src/data/catalog.json 解析失败: " + error.message);
  process.exit(1);
}

const recentUpdates = JSON.parse(await readFile(path.join(ROOT, "src/data/recent-model-updates.json"), "utf8"));
const models = Array.isArray(catalog) ? catalog : catalog?.models;
if (!Array.isArray(models)) {
  console.log("catalog.json 必须包含模型数组。");
  process.exit(1);
}

// —— 速度轴：复刻 src/lib/speed-logic.ts 的最简版本 ——
// 能力有限且输出速度有限为正的模型才能上速度图
function hasOutputSpeed(model) {
  return (
    !model.aaStale &&
    typeof model.intelligence === "number" &&
    Number.isFinite(model.intelligence) &&
    typeof model.outputSpeed === "number" &&
    Number.isFinite(model.outputSpeed) &&
    model.outputSpeed > 0
  );
}

// 速度前沿：按输出速度降序，只留分数持续抬升的点
function speedFrontierOf(list) {
  const sorted = list
    .filter(hasOutputSpeed)
    .sort((a, b) => b.outputSpeed - a.outputSpeed || b.intelligence - a.intelligence);
  let bestScore = Number.NEGATIVE_INFINITY;
  return sorted.filter((model) => {
    if (model.intelligence <= bestScore) return false;
    bestScore = model.intelligence;
    return true;
  });
}

// 速度膝点：归一化后按 kneeScore 排序，退化区间按 0 处理
function speedKneeIds(list, limit) {
  const frontier = speedFrontierOf(list);
  if (frontier.length === 0) return [];
  if (frontier.length === 1) return [frontier[0].id];

  const fastest = frontier[0];
  const slowest = frontier[frontier.length - 1];
  const logFastestSpeed = Math.log10(fastest.outputSpeed);
  const logSpeedRange = logFastestSpeed - Math.log10(slowest.outputSpeed);
  const scoreRange = slowest.intelligence - fastest.intelligence;
  const safeRatio = (numerator, denominator) => {
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return 0;
    if (Math.abs(denominator) < 1e-12) return 0;
    const value = numerator / denominator;
    return Number.isFinite(value) ? value : 0;
  };

  return frontier
    .map((model) => {
      const normalizedSpeed = safeRatio(logFastestSpeed - Math.log10(model.outputSpeed), logSpeedRange);
      const normalizedScore = safeRatio(model.intelligence - fastest.intelligence, scoreRange);
      return {
        model,
        kneeScore: normalizedScore - normalizedSpeed,
        idealDistance: Math.hypot(normalizedSpeed, 1 - normalizedScore),
      };
    })
    .sort((a, b) => {
      const kneeDelta = b.kneeScore - a.kneeScore;
      if (Math.abs(kneeDelta) > 1e-12) return kneeDelta;
      const idealDelta = a.idealDistance - b.idealDistance;
      if (Math.abs(idealDelta) > 1e-12) return idealDelta;
      return b.model.outputSpeed - a.model.outputSpeed;
    })
    .slice(0, Math.max(0, Math.floor(limit)))
    .map((entry) => entry.model.id);
}

const chartableAll = applyView(models, "intelligence", DEFAULT_CUSTOM_WEIGHTS).filter(isChartable);
const expected = {
  total: models.length,
  recommendations: costKneeCount(models),
  codingRecommendations: costKneeCount(applyView(models, "coding", DEFAULT_CUSTOM_WEIGHTS)),
  openTotal: models.filter((model) => !model.aaStale && (model.dimensions?.openWeights === true || model.aaOpenWeights === true)).length,
  intelligence: countRows(models, "intelligence", DEFAULT_CUSTOM_WEIGHTS),
  coding: countRows(models, "coding", DEFAULT_CUSTOM_WEIGHTS),
  codingEngineering: countRows(models, "codingEngineering", DEFAULT_CUSTOM_WEIGHTS),
  custom: countRows(models, "custom", DEFAULT_CUSTOM_WEIGHTS),
  customDrag: countRows(models, "custom", DRAG_WEIGHTS),
  openCustomDrag: openOnlyRows(models, "custom", DRAG_WEIGHTS),
  openIntelligence: openOnlyRows(models, "intelligence", DEFAULT_CUSTOM_WEIGHTS),
  creators: new Set(chartableAll.map((model) => model.creator)).size,
  defaultShares: PILLARS.map(
    (pillar) => Math.round(normalizeWeights(DEFAULT_CUSTOM_WEIGHTS)[pillar] * 100) + "%",
  ),
  dragShares: PILLARS.map(
    (pillar) => Math.round(normalizeWeights(DRAG_WEIGHTS)[pillar] * 100) + "%",
  ),
};
// 链接里 w=coding:100 归一化后编程独占 100%，其余支柱为 0
const codingOnlyShares = PILLARS.map(
  (pillar) =>
    Math.round(
      normalizeWeights({ coding: 100, akw: 0, science: 0, reasoning: 0, knowledge: 0 })[pillar] * 100,
    ) + "%",
);
// 拖拽前后都可比且显示值有变化的模型才能验证指标联动。
const dragTarget = models.find((model) => {
  const before = applyView([model], "custom", DEFAULT_CUSTOM_WEIGHTS)[0];
  const after = applyView([model], "custom", DRAG_WEIGHTS)[0];
  return isChartable(before) && isChartable(after) &&
    formatNumber(before.intelligence) !== formatNumber(after.intelligence) &&
    formatCost(before.costPerTask) !== formatCost(after.costPerTask);
});
const dragTargetAfterMath = dragTarget
  ? applyView([dragTarget], "custom", DRAG_WEIGHTS).filter(isChartable)[0] ?? null
  : null;

// 速度轴期望包含可绘制模型和膝点推荐。
const speedKneeTopIds = speedKneeIds(models, 5);
const speedExpected = {
  rows: models.filter(hasOutputSpeed).length,
  recommendations: speedKneeTopIds.length,
  kneeTableRows: speedKneeTopIds.slice(0, 2).length,
};

console.log("catalog: " + expected.total + " 个模型（syncedAt " + catalog.syncedAt + "）");
console.log(
  "推导期望: 综合 " +
    expected.intelligence +
    " / 纯编程 " +
    expected.coding +
    " / 自定义 " +
    expected.custom +
    " / 自定义拖拽 " +
    expected.customDrag +
    " / 仅开源(综合) " +
    expected.openIntelligence +
    " / 仅开源(拖拽权重) " +
    expected.openCustomDrag +
    " / 厂商 " +
    expected.creators,
);
console.log(
  "速度轴推导: 可上图 " +
    speedExpected.rows +
    "（价格轴 " +
    expected.intelligence +
    "） / 膝点推荐 " +
    speedExpected.recommendations +
    " / 表格膝点行 " +
    speedExpected.kneeTableRows,
);

// —— 本地静态服务，把 out/ 挂在 /code-pareto 下 ——
const server = http.createServer(async (req, res) => {
  let url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith(PREFIX)) url = url.slice(PREFIX.length);
  if (url === "" || url.endsWith("/")) url += "index.html";
  const filePath = path.join(OUT_DIR, url);
  if (filePath !== OUT_DIR && !filePath.startsWith(OUT_DIR + path.sep)) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("forbidden");
    return;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      "content-type": MIME[path.extname(filePath)] ?? "application/octet-stream",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + server.address().port + PREFIX + "/";

let jsdomImport;
try {
  jsdomImport = await import("jsdom");
} catch (error) {
  console.log("缺少 jsdom 依赖（应在 devDependencies 里）：npm install -D jsdom");
  console.log(String(error && error.message));
  server.close();
  process.exit(1);
}
const { JSDOM, VirtualConsole } = jsdomImport;

const errors = [];
const warnings = [];
// URL 场景各自独立加载页面，统一登记以便收尾关闭
const extraPages = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (error) => {
  errors.push("jsdomError: " + String(error && error.message).slice(0, 240));
});
virtualConsole.on("error", (...args) => {
  errors.push("console.error: " + String(args[0]).slice(0, 240));
});
virtualConsole.on("warn", (...args) => {
  warnings.push("console.warn: " + String(args[0]).slice(0, 240));
});

// jsdom 不跑布局也不实现 canvas，这里补最小可用的替身，让首屏代码能真实水合
function installEnvironmentShims(window) {
  const nodeGlobals = [
    "ReadableStream",
    "WritableStream",
    "TransformStream",
    "TextEncoder",
    "TextDecoder",
    "MessageChannel",
    "MessagePort",
    "AbortController",
    "AbortSignal",
    "Blob",
    "File",
    "FormData",
    "Headers",
    "Request",
    "Response",
    "fetch",
    "structuredClone",
    "queueMicrotask",
    "setImmediate",
    "crypto",
  ];
  for (const key of nodeGlobals) {
    if (!(key in window) && key in globalThis) window[key] = globalThis[key];
  }

  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.devicePixelRatio = 1;
  // jsdom 没有 matchMedia，而主题与移动断点都依赖它
  window.matchMedia = (query) => ({
    media: query,
    matches: false,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false;
    },
  });

  const gradient = () => ({ addColorStop() {} });
  const contextBase = {
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    quadraticCurveTo() {},
    arc() {},
    arcTo() {},
    rect() {},
    fill() {},
    stroke() {},
    clip() {},
    fillRect() {},
    strokeRect() {},
    clearRect() {},
    fillText() {},
    strokeText() {},
    translate() {},
    scale() {},
    rotate() {},
    transform() {},
    setTransform() {},
    resetTransform() {},
    setLineDash() {},
    getLineDash() {
      return [];
    },
    measureText(text) {
      return {
        width: String(text ?? "").length * 7,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
      };
    },
    createLinearGradient: gradient,
    createRadialGradient: gradient,
    createPattern: () => ({}),
    getImageData: (x, y, width, height) => ({
      data: new Uint8ClampedArray(Math.max(1, (width | 0) * (height | 0) * 4)),
    }),
    putImageData() {},
    drawImage() {},
    isPointInPath: () => false,
  };
  window.HTMLCanvasElement.prototype.getContext = function getContext(type) {
    if (type !== "2d") return null;
    const context = Object.create(contextBase);
    context.canvas = this;
    return new Proxy(context, {
      get(target, property) {
        if (property in target) return target[property];
        if (typeof property === "string") return () => {};
        return undefined;
      },
      set(target, property, value) {
        target[property] = value;
        return true;
      },
    });
  };
  window.HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,";

  // Turbopack 运行时依赖 document.currentScript 取 basePath，jsdom 里它默认是 null
  const currentScriptDescriptor = Object.getOwnPropertyDescriptor(
    window.Document.prototype,
    "currentScript",
  );
  const fallbackScript = window.document.createElement("script");
  fallbackScript.src = baseUrl + "_next/static/chunks/turbopack-fallback.js";
  Object.defineProperty(window.Document.prototype, "currentScript", {
    configurable: true,
    get() {
      const real =
        currentScriptDescriptor && currentScriptDescriptor.get
          ? currentScriptDescriptor.get.call(this)
          : null;
      return real || fallbackScript;
    },
  });

  // 固定中文，保证按 zh-CN 文案定位元素稳定
  window.localStorage.setItem("parallax-locale", "zh-CN");
}

process.on("uncaughtException", (error) => {
  errors.push("uncaughtException: " + String(error && error.message).slice(0, 240));
});
process.on("unhandledRejection", (reason) => {
  errors.push("unhandledRejection: " + String(reason && reason.message ? reason.message : reason).slice(0, 240));
});

const dom = await JSDOM.fromURL(baseUrl, {
  runScripts: "dangerously",
  resources: "usable",
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse: installEnvironmentShims,
});

const window = dom.window;
const document = window.document;
const q = (selector) => Array.from(document.querySelectorAll(selector));
const click = (element) => {
  element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
};
// React 的受控 input 只认原生 setter 触发的 input/change 事件
const setRangeValue = (input, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(input, String(value));
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
};

const viewChips = () => q(".view-switch .legend-chip").filter((chip) => !chip.classList.contains("view-switch__toggle"));
const activeViewChip = () => viewChips().find((chip) => chip.classList.contains("is-active"));
const openToggle = () => document.querySelector(".view-switch__toggle");
const rows = () => q(".model-table__row");
const rowCount = () => rows().length;
const metricValues = () => q(".metric-grid__value").map((element) => element.textContent.trim());
const weightShares = () => q(".view-weights__value").map((element) => element.textContent.trim());
const weightSliders = () => q(".view-weights input[type=range]");
const kneeBadges = () => q(".knee-badge");
const kneeToggle = () => document.querySelector('.chart-card__actions button[aria-label="膝点"]');
const kneeTogglePressed = () => kneeToggle()?.getAttribute("aria-pressed") === "true";
const tableCountBadge = () => document.querySelector(".model-table__count")?.textContent.trim() ?? "";
// 行数对不上时先怀疑 out/ 与 catalog.json 不是同批构建
const rowsDetail = (expectedValue) =>
  "实际 " + rowCount() + "，推导 " + expectedValue + "；若 out/ 早于 catalog.json 请先 npm run build";
const rowName = (row) => row.querySelector(".model-table__model strong")?.textContent.trim() ?? "";
const parseMoney = (text) => Number.parseFloat(String(text).replace(/[^0-9.+-]/g, ""));
const hasEmptyChart = (doc) => doc.querySelector(".chart-card .empty-chart")?.textContent.trim() === EMPTY_CHART_LABEL;
// 静态首页可能已经显示空图，等页面应用链接设置后再操作按钮。有图时还要确认已开始绘制。
const pageReady = (doc) => doc.querySelector(".empty-state") !== null ||
  (doc.querySelector('main[aria-busy="false"]') !== null &&
    (doc.querySelector(".model-chart svg") !== null || hasEmptyChart(doc)));
const chartReady = (count) => count > 0
  ? document.querySelector(".model-chart svg") !== null
  : hasEmptyChart(document);
const checkChart = async (name, count) => {
  await waitFor(() => chartReady(count), 15000);
  check(name, document.querySelector(".chart-card") !== null && chartReady(count),
    "可比 " + count + "，svg " + q(".model-chart svg").length + "，空图 " + q(".chart-card .empty-chart").length);
};
const subsetNotice = () => document.querySelector(".view-switch__subset");

async function checkModelInteractions() {
  console.log("\n=== 综合智能视角（默认） ===");
  const structureSelectors = [".site-header", ".hero", ".explorer", ".chart-card", ".model-table"];
  check(
    "主结构渲染",
    structureSelectors.every((selector) => document.querySelector(selector) !== null),
    structureSelectors.filter((selector) => document.querySelector(selector) === null).join(","),
  );
  await checkChart("价格轴绘图状态与可比数据一致", expected.intelligence);
  if (expected.intelligence === 0) warn("没有价格轴可比模型，跳过价格图 SVG 覆盖，仍检查空图状态。");
  const searchBar = document.querySelector(".search-bar");
  const searchInput = searchBar?.querySelector(".model-search input");
  check("模型搜索框存在", searchInput !== null && searchInput !== undefined);
  check(
    "搜索框不再挂在区块标题行里",
    document.querySelector(".explorer__heading .model-search") === null,
  );
  // 搜索要能一直够得着：排在对照轴之后、图表之前
  const axisBeforeSearch =
    searchBar !== null &&
    document.querySelector(".axis-switch") !== null &&
    Boolean(searchBar.compareDocumentPosition(document.querySelector(".axis-switch")) & dom.window.Node.DOCUMENT_POSITION_PRECEDING);
  const searchBeforeGrid =
    searchBar !== null &&
    document.querySelector(".analysis-grid") !== null &&
    Boolean(searchBar.compareDocumentPosition(document.querySelector(".analysis-grid")) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  check("搜索条排在对照轴之后、图表之前", axisBeforeSearch && searchBeforeGrid);
  check("视角 chip 数量 >= 5", viewChips().length >= 5, "实际 " + viewChips().length);
  const chipLabels = viewChips().map((chip) => chip.textContent.trim());
  check(
    "五个视角标签齐全",
    VIEW_LABELS.every((label) => chipLabels.includes(label)),
    chipLabels.join(" / "),
  );
  check(
    "默认激活 chip 是第一个（综合智能）",
    viewChips()[0]?.classList.contains("is-active") === true &&
      (viewChips()[0]?.textContent ?? "").includes("综合"),
    "激活的是 " + (activeViewChip()?.textContent.trim() ?? "无"),
  );
  check(
    "完整名单包含全部已收录模型",
    rowCount() === expected.total,
    rowsDetail(expected.total),
  );
  check(
    "表格计数徽章与行数一致",
    Number.parseInt(tableCountBadge(), 10) === rowCount(),
    "徽章 " + tableCountBadge() + "，行数 " + rowCount(),
  );
  const heroNumbers = q(".hero__stats strong").map((element) => Number.parseInt(element.textContent.trim(), 10));
  check(
    "hero 统计与推导一致（全部/可比/厂商）",
    heroNumbers[0] === expected.total &&
      heroNumbers[1] === expected.intelligence &&
      heroNumbers[2] === expected.creators,
    "页面 " + heroNumbers.join("/") + "，推导 " + [expected.total, expected.intelligence, expected.creators].join("/"),
  );
  check("推荐卡数量等于推导值", q(".recommendation-card").length === expected.recommendations, "实际 " + q(".recommendation-card").length + "，推导 " + expected.recommendations);
  if (expected.recommendations === 0) warn("没有价格轴推荐候选，跳过推荐卡交互覆盖。");

  const weightsToggle = document.querySelector(".view-panel__disclosure");
  const weightsBody = document.getElementById("view-weights-body");
  check("权重说明默认收起", weightsToggle?.getAttribute("aria-expanded") === "false" && weightsBody?.hidden === true);
  if (weightsToggle) {
    click(weightsToggle);
    await waitFor(() => weightsToggle.getAttribute("aria-expanded") === "true", 5000);
    check("可以展开权重说明", weightsBody?.hidden === false && (weightsBody.textContent ?? "").includes("AA"));
    click(weightsToggle);
    await waitFor(() => weightsToggle.getAttribute("aria-expanded") === "false", 5000);
    check("可以重新收起权重说明", weightsBody?.hidden === true);
  }

  const creatorToggle = document.querySelector(".creator-filter__trigger");
  check("厂商筛选默认收起", creatorToggle?.getAttribute("aria-expanded") === "false" && document.querySelector(".creator-filter__panel") === null);
  if (creatorToggle) {
    click(creatorToggle);
    await waitFor(() => document.querySelector(".creator-filter__panel") !== null, 5000);
    const creatorOptions = q(".creator-filter__panel .legend-chip");
    check("展开厂商筛选显示全部与推导厂商数", creatorOptions[0]?.getAttribute("aria-pressed") === "true" && creatorOptions.length === expected.creators + 1);
    const selectedCount = Math.min(2, expected.creators);
    if (expected.creators < 2) warn("可比厂商不足两家，跳过厂商多选覆盖，仍检查面板开关。");
    for (let index = 1; index <= selectedCount; index += 1) {
      const option = creatorOptions[index];
      if (option) click(option);
      await waitFor(() => option?.getAttribute("aria-pressed") === "true", 5000);
    }
    if (selectedCount > 0) {
      const summary = "已选 " + selectedCount + " 家";
      check("厂商选择生效并汇总已选数量", creatorOptions.slice(1, selectedCount + 1).length === selectedCount && creatorOptions.slice(1, selectedCount + 1).every((option) => option.getAttribute("aria-pressed") === "true") && creatorToggle.textContent.includes(summary) && creatorToggle.getAttribute("aria-label").includes(summary));
    }
    (creatorOptions[selectedCount] ?? creatorToggle).focus();
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => creatorToggle.getAttribute("aria-expanded") === "false", 5000);
    check("Escape 关闭厂商筛选并返回焦点", document.querySelector(".creator-filter__panel") === null && document.activeElement === creatorToggle);
    click(creatorToggle);
    await waitFor(() => document.querySelector(".creator-filter__panel"), 5000);
    const reopenedOptions = q(".creator-filter__panel .legend-chip");
    if (selectedCount > 0) check("重新打开保留厂商选择", reopenedOptions.slice(1, selectedCount + 1).length === selectedCount && reopenedOptions.slice(1, selectedCount + 1).every((option) => option.getAttribute("aria-pressed") === "true"));
    if (reopenedOptions[0]) click(reopenedOptions[0]);
    await waitFor(() => creatorToggle.textContent.includes("全部"), 5000);
    check("选择全部可清空厂商筛选", reopenedOptions[0]?.getAttribute("aria-pressed") === "true" && !creatorToggle.getAttribute("aria-label").includes("已选"));
    const done = document.querySelector(".creator-filter__done");
    if (done) click(done);
    await waitFor(() => creatorToggle.getAttribute("aria-expanded") === "false", 5000);
    check("完成按钮关闭筛选并返回焦点", done !== null && document.querySelector(".creator-filter__panel") === null && document.activeElement === creatorToggle);
    click(creatorToggle);
    await waitFor(() => document.querySelector(".creator-filter__panel"), 5000);
    const backdrop = document.querySelector(".creator-filter__backdrop");
    if (backdrop) click(backdrop);
    await waitFor(() => creatorToggle.getAttribute("aria-expanded") === "false", 5000);
    check("点击外部可以关闭厂商筛选", backdrop !== null && document.querySelector(".creator-filter__panel") === null);
  }

  check(
    "综合视角默认显示膝点",
    kneeTogglePressed() && kneeBadges().length === Math.min(1, expected.recommendations) &&
      q(".model-table__row.is-knee").length === Math.min(2, expected.recommendations),
    "徽章 " + kneeBadges().length + "，开关 " + kneeTogglePressed(),
  );

  const updatesToggle = document.querySelector(".recent-updates__title-toggle");
  const updatesContent = document.getElementById("recent-updates-content");
  const updateItems = () => q(".recent-updates__groups-viewport .recent-updates__item");
  const addedUpdates = new Set(recentUpdates.events.filter((event) => event.kind === "added").map((event) => event.modelId)).size;
  const changedUpdates = new Set(recentUpdates.events.filter((event) => event.kind === "updated").map((event) => event.modelId)).size;
  const partialUpdates = Math.min(3, addedUpdates) + Math.min(3, changedUpdates);
  const allUpdates = addedUpdates + changedUpdates;
  check(
    "近期更新默认收起为摘要",
    updatesToggle?.getAttribute("aria-expanded") === "false" && updatesContent?.getAttribute("aria-hidden") === "true" &&
      document.querySelector(".recent-updates__summary") !== null,
  );
  if (updatesToggle) {
    const summary = updatesToggle.querySelector(".recent-updates__summary");
    check("更新摘要属于可点击的整行标题", summary !== null);
    click(summary ?? updatesToggle);
    await waitFor(() => updatesToggle.getAttribute("aria-expanded") === "true", 5000);
    check(
      "近期更新先展开部分记录",
      updatesContent?.getAttribute("aria-hidden") === "false" && updateItems().length === partialUpdates,
    );
    const updateGroups = q(".recent-updates__groups-viewport .recent-updates__group");
    check(
      "近期更新分为新收录和数据变化",
      updateGroups.length === 2 &&
        updateGroups[0].textContent.includes("新收录") &&
        updateGroups[1].textContent.includes("数据变化"),
    );
    const visibleUpdateTimes = q(".recent-updates__groups-viewport .recent-updates__item time").map((item) => item.getAttribute("datetime"));
    check(
      "更新记录显示实际快照观察时间",
      visibleUpdateTimes.every((time) => recentUpdates.events.some((event) => event.observedAt === time)),
    );
    const showAll = document.querySelector(".recent-updates__more");
    if (allUpdates > partialUpdates) {
      check("可以用底部箭头展开全部记录", showAll?.getAttribute("aria-label") === "展开全部" && showAll.querySelector("svg") !== null);
      if (showAll) {
        click(showAll.querySelector("svg") ?? showAll);
        await waitFor(() => showAll.getAttribute("aria-expanded") === "true", 5000);
        check("全部展开显示所有记录", updateItems().length === allUpdates && showAll.getAttribute("aria-label") === "只看部分");
        click(showAll);
        await waitFor(() => showAll.getAttribute("aria-expanded") === "false", 5000);
        check("可以返回部分记录", updateItems().length === partialUpdates && showAll.getAttribute("aria-label") === "展开全部");
      }
    }
    const updateModel = document.querySelector(".recent-updates__item-button");
    if (updateModel) {
      const modelName = updateModel.querySelector(".recent-updates__model-name")?.textContent.trim();
      const rowInterior = updateModel.querySelector(".recent-updates__meta");
      check("模型信息属于可点击的整条记录", rowInterior !== null);
      click(rowInterior ?? updateModel);
      const selectedFromUpdate = await waitFor(
        () => document.querySelector(".selected-model__name > span:first-child")?.textContent.trim() === modelName,
        5000,
      );
      check("点击更新记录可查看模型", selectedFromUpdate, modelName);
    }
    click(updatesToggle);
    await waitFor(() => updatesToggle.getAttribute("aria-expanded") === "false", 5000);
    check("近期更新可直接收起", updatesContent?.getAttribute("aria-hidden") === "true");
  }

  const aaCandidate = models.find(
    (model) => model.catalogIdentity?.source === "aa-only" &&
      !model.aaStale && model.costPerTask === null &&
      Number.isFinite(model.intelligence) && Number.isFinite(model.dimensions?.pillars?.coding) &&
      !model.dimensions.pillarCosts,
  );
  const rosterSearch = document.querySelector(".model-table__search");
  check("完整名单有独立搜索框", rosterSearch !== null);
  if (!aaCandidate) warn("没有缺成本的 AA 补充模型，跳过该类模型的搜索与详情覆盖。");
  if (aaCandidate && rosterSearch) {
    const initialRow = rows().find((row) => rowName(row) === aaCandidate.name);
    const initialRank = initialRow?.children[0]?.textContent.trim();
    setRangeValue(rosterSearch, aaCandidate.slug);
    const matchingCount = matchingModels(models, aaCandidate.slug).length;
    if (matchingCount === expected.total) warn("名单搜索命中全部模型，跳过行数下降覆盖，仍检查匹配数和排名。");
    const found = await waitFor(() => rowCount() === matchingCount && rows().some((row) => rowName(row) === aaCandidate.name), 5000);
    const filteredRow = rows().find((row) => rowName(row) === aaCandidate.name);
    check(
      "名单可搜索缺成本的 AA 模型并显示未知成本",
      found && rowCount() === matchingCount && filteredRow?.children[3]?.textContent.trim() === "—" &&
        filteredRow?.children[2]?.textContent.trim() === formatNumber(aaCandidate.intelligence),
      aaCandidate.name,
    );
    check("名单搜索不改变模型排名", filteredRow?.children[0]?.textContent.trim() === initialRank);
    if (filteredRow) click(filteredRow);
    const rowSelected = await waitFor(
      () => document.querySelector(".selected-model__name > span:first-child")?.textContent.trim() === aaCandidate.name,
      5000,
    );
    check("点击无成本模型可查看详情", rowSelected && metricValues()[1] === "—");
    check(
      "无成本模型不会给出替代建议",
      document.querySelector(".alternatives-section h4")?.textContent.includes("缺少比较数据") === true,
    );
    setRangeValue(rosterSearch, "");
    await waitFor(() => rowCount() === expected.total, 8000);
    check("清空名单搜索恢复全部模型", rowCount() === expected.total);
  }
  if (aaCandidate && searchInput) {
    searchInput.focus();
    setRangeValue(searchInput, aaCandidate.slug);
    const resultVisible = await waitFor(
      () => q(".model-search__result strong").some((item) => item.textContent.trim() === aaCandidate.name),
      5000,
    );
    check("AA 补充模型可通过搜索找到", resultVisible, aaCandidate.name);
    const result = q(".model-search__result").find(
      (item) => item.querySelector("strong")?.textContent.trim() === aaCandidate.name,
    );
    if (result) click(result);
    const selected = await waitFor(
      () => document.querySelector(".selected-model__name > span:first-child")?.textContent.trim() === aaCandidate.name,
      5000,
    );
    check(
      "AA 补充模型可查看来源与真实空成本",
      selected && document.querySelector(".selected-model__source")?.textContent.includes("AA") && metricValues()[1] === "—",
    );
    const coding = viewChips().find((chip) => chip.textContent.trim() === VIEW_LABELS[1]);
    if (coding) click(coding);
    const hasCodingScore = await waitFor(
      () => metricValues()[0] === formatNumber(aaCandidate.dimensions.pillars.coding),
      5000,
    );
    check("缺成本时仍显示已知的编程评分", hasCodingScore && metricValues()[1] === "—");
    if (viewChips()[0]) click(viewChips()[0]);
    await waitFor(() => activeViewChip()?.textContent.trim() === VIEW_LABELS[0], 8000);
    const clearSearch = document.querySelector(".model-search__clear");
    if (clearSearch) click(clearSearch);
  }

  console.log("\n=== 切到纯编程 ===");
  const codingChip = viewChips().find((chip) => chip.textContent.trim() === VIEW_LABELS[1]);
  check("找到纯编程 chip", codingChip !== undefined);
  if (codingChip) click(codingChip);
  await waitFor(() => codingChip?.classList.contains("is-active") === true, 8000);
  check("纯编程视角已激活", codingChip?.classList.contains("is-active") === true, "激活的是 " + (activeViewChip()?.textContent.trim() ?? "无"));
  check(
    "纯编程视角保留完整名单",
    rowCount() === expected.total,
    rowsDetail(expected.total),
  );
  check(
    "子集提示出现且数字正确",
    subsetNotice() !== null && subsetNotice().textContent.includes(String(expected.coding)),
    subsetNotice()?.textContent.trim() ?? "无提示",
  );
  check("编程推荐卡数量等于推导值", q(".recommendation-card").length === expected.codingRecommendations, "实际 " + q(".recommendation-card").length + "，推导 " + expected.codingRecommendations);
  check("膝点徽章数量等于推导值", kneeBadges().length === Math.min(1, expected.codingRecommendations), "实际 " + kneeBadges().length);
  check("表格膝点行数量等于推导值", q(".model-table__row.is-knee").length === Math.min(2, expected.codingRecommendations), "实际 " + q(".model-table__row.is-knee").length);
  if (expected.codingRecommendations === 0) warn("没有编程视角可比模型，跳过膝点出现覆盖，仍检查零数量。");
  await checkChart("编程绘图状态与可比数据一致", expected.coding);

  console.log("\n=== 自定义视角 + 拖动权重 ===");
  const customChip = viewChips().find((chip) => chip.textContent.trim() === VIEW_LABELS[4]);
  check("找到自定义 chip", customChip !== undefined);
  if (customChip) click(customChip);
  await waitFor(() => customChip?.classList.contains("is-active") === true, 5000);
  check("自定义视角已激活", customChip?.classList.contains("is-active") === true, "激活的是 " + (activeViewChip()?.textContent.trim() ?? "无"));
  check("自定义视角自动展开权重", weightsToggle?.getAttribute("aria-expanded") === "true" && weightsBody?.hidden === false);
  check("自定义视角出现 5 支滑杆", weightSliders().length === PILLARS.length, "实际 " + weightSliders().length);
  check(
    "滑杆在自定义视角可交互",
    weightSliders().length === PILLARS.length && weightSliders().every((slider) => !slider.disabled),
    "disabled " + weightSliders().filter((slider) => slider.disabled).length + " 支",
  );
  check(
    "初始权重是默认自定义配比",
    weightShares().join("/") === expected.defaultShares.join("/"),
    "实际 " + weightShares().join("/") + "，推导 " + expected.defaultShares.join("/"),
  );

  let beforeScore;
  let beforeCost;
  if (dragTarget) {
    const targetRow = rows().find((row) => rowName(row) === dragTarget.name);
    check("拖拽目标模型出现在表格中", targetRow !== undefined, "目标 " + dragTarget.name);
    if (targetRow) click(targetRow);
    const selected = await waitFor(() => document.querySelector(".selected-model__name > span:first-child")?.textContent.trim() === dragTarget.name, 5000);
    beforeScore = metricValues()[0];
    beforeCost = metricValues()[1];
    check(
      "选中可比模型后指标卡显示数值",
      selected && Number.isFinite(Number.parseFloat(beforeScore)) && Number.isFinite(parseMoney(beforeCost)),
      beforeScore + " / " + beforeCost,
    );
  } else {
    warn("没有拖拽前后指标均可比且显示值有变化的模型，跳过整个数值联动分支，仍检查权重与模式。");
  }

  const codingSlider = weightSliders()[0];
  if (codingSlider) setRangeValue(codingSlider, 90);
  await waitFor(() => weightShares().join("/") === expected.dragShares.join("/"), 5000);
  const afterScore = metricValues()[0];
  const afterCost = metricValues()[1];
  check(
    "拖动后权重按比例重分配",
    weightShares().join("/") === expected.dragShares.join("/"),
    "实际 " + weightShares().join("/") + "，推导 " + expected.dragShares.join("/"),
  );
  if (dragTarget) {
    check("拖动后得分变化", afterScore !== beforeScore, beforeScore + " -> " + afterScore);
    check("拖动后成本变化", afterCost !== beforeCost, beforeCost + " -> " + afterCost);
  }
  check(
    "拖动后模式标签仍是自定义",
    (document.querySelector(".view-weights__mode")?.textContent ?? "").includes(VIEW_LABELS[4]),
    document.querySelector(".view-weights__mode")?.textContent ?? "无",
  );
  check(
    "拖动后保留完整名单",
    rowCount() === expected.total,
    rowsDetail(expected.total),
  );
  if (dragTargetAfterMath) {
    const derivedScore = Number.parseFloat(afterScore);
    const derivedCost = parseMoney(afterCost);
    const scoreTolerance = dragTargetAfterMath.intelligence >= 100 ? 0.500001 : 0.050001;
    const scoreOk = Number.isFinite(derivedScore) && Math.abs(derivedScore - dragTargetAfterMath.intelligence) <= scoreTolerance;
    const costTolerance = dragTargetAfterMath.costPerTask < 0.1 ? 0.000501 : 0.005001;
    const costOk = Number.isFinite(derivedCost) && Math.abs(derivedCost - dragTargetAfterMath.costPerTask) <= costTolerance;
    check(
      "拖动后指标与权重推导吻合",
      scoreOk && costOk,
      "页面 " + afterScore + " / " + afterCost + "，推导 " + dragTargetAfterMath.intelligence.toFixed(3) + " / " + dragTargetAfterMath.costPerTask.toFixed(4),
    );
  }

  console.log("\n=== 开源权重筛选 ===");
  const toggle = openToggle();
  check(
    "找到仅开源权重按钮",
    toggle !== null && (toggle.textContent ?? "").includes(OPEN_WEIGHTS_LABEL),
    toggle?.textContent.trim() ?? "无",
  );
  if (toggle) click(toggle);
  await waitFor(() => toggle?.getAttribute("aria-pressed") === "true", 5000);
  check("仅开源权重已开启", toggle?.getAttribute("aria-pressed") === "true");
  check(
    "开源筛选后行数等于推导值",
    rowCount() === expected.openTotal,
    rowsDetail(expected.openTotal) + "（筛选前 " + expected.total + "）",
  );
  if (expected.openTotal === expected.total) warn("全部模型都是开源权重，跳过开源筛选行数下降覆盖，仍检查开关和推导数量。");
  if (toggle) click(toggle);
  await waitFor(() => toggle?.getAttribute("aria-pressed") === "false", 5000);
  check("关闭筛选后行数回到筛选前", rowCount() === expected.total, rowsDetail(expected.total));

  console.log("\n=== 切回综合智能 ===");
  const intelligenceChip = viewChips().find((chip) => chip.textContent.trim() === VIEW_LABELS[0]);
  check("找到综合智能 chip", intelligenceChip !== undefined);
  if (intelligenceChip) click(intelligenceChip);
  await waitFor(() => intelligenceChip?.classList.contains("is-active") === true, 8000);
  check(
    "切回综合视角行数复原",
    rowCount() === expected.total,
    rowsDetail(expected.total),
  );
  check("综合视角无子集提示", subsetNotice() === null);
  const officialNote = document.querySelector(".view-weights__note");
  check(
    "综合视角不显示支柱权重滑杆",
    weightSliders().length === 0,
    "实际 " + weightSliders().length + " 支",
  );
  check(
    "综合视角改为官方口径说明，不再冒充支柱配比",
    (officialNote?.textContent ?? "").trim().length > 0,
    officialNote ? "有说明" : "缺说明",
  );
  check("切回综合视角仍显示膝点", kneeTogglePressed() && kneeBadges().length === Math.min(1, expected.recommendations));

  console.log("\n=== 表格列头排序 ===");
  // 列定义来自 src/components/model-table.tsx 的 columns 表：rank/name/score/cost/speed/value/aaIndex/rankDelta 共 8 列
  const EXPECTED_TABLE_COLUMNS = [
    "#",
    "模型",
    "本视角得分",
    "每任务成本",
    "输出速度",
    "每美元得分",
    "AA 综合 v5",
    "排名变化",
  ];
  const tableHeaders = () => q(".model-table__sort");
  const headerLabels = () => tableHeaders().map((header) => header.textContent.replace(/[↑↓]/g, "").trim());
  check(
    "表格列头与 8 列定义一致",
    JSON.stringify(headerLabels()) === JSON.stringify(EXPECTED_TABLE_COLUMNS),
    "实际 " + headerLabels().join(" / "),
  );
  // 成本列按表头文字定位，避免加列后序号错位
  const costColumnIndex = headerLabels().indexOf("每任务成本");
  check("成本列可按表头定位", costColumnIndex >= 0, "index=" + costColumnIndex);
  const costColumn = () => rows().map((row) => parseMoney(row.children[costColumnIndex].textContent));
  const sortState = () => tableHeaders()[costColumnIndex]?.closest("th")?.getAttribute("aria-sort") ?? "";
  const costsInOrder = (values, descending) => {
    let sawMissing = false;
    let previous;
    for (const value of values) {
      if (!Number.isFinite(value)) {
        sawMissing = true;
        continue;
      }
      if (sawMissing || (previous !== undefined && (descending ? previous < value : previous > value))) return false;
      previous = value;
    }
    return true;
  };
  const clickCostHeader = () => {
    const header = tableHeaders()[costColumnIndex];
    if (header) click(header);
  };
  clickCostHeader();
  await waitFor(() => sortState() === "descending", 5000);
  const descendingCosts = costColumn();
  check(
    "点成本列头进入降序",
    sortState() === "descending" && costsInOrder(descendingCosts, true),
    "aria-sort=" + sortState() + "，首/末 " + descendingCosts[0] + " / " + descendingCosts[descendingCosts.length - 1],
  );
  clickCostHeader();
  await waitFor(() => sortState() === "ascending", 5000);
  const ascendingCosts = costColumn();
  check(
    "再点切换升序",
    sortState() === "ascending" && costsInOrder(ascendingCosts, false),
    "aria-sort=" + sortState() + "，首/末 " + ascendingCosts[0] + " / " + ascendingCosts[ascendingCosts.length - 1],
  );
  const distinctCosts = new Set(models.map((model) => parseMoney(formatCost(model.costPerTask))).filter(Number.isFinite));
  if (distinctCosts.size >= 2) {
    check("排序真实改变了首行", descendingCosts[0] !== ascendingCosts[0], descendingCosts[0] + " vs " + ascendingCosts[0]);
  } else {
    warn("可显示成本不足两种，跳过排序首值变化覆盖，仍检查排序状态与顺序。");
  }

  console.log("\n=== 语言与主题开关 ===");
  check("主题切换按钮存在", document.querySelector(".theme-toggle") !== null);
  const localeTrigger = document.querySelector(".locale-switcher__trigger");
  check("语言切换入口存在", localeTrigger !== null);
  if (localeTrigger) {
    const locales = [
      ["English", "en", "CODING & ENGINEERING LANDSCAPE"],
      ["日本語", "ja", "コーディング・エンジニアリングモデルマップ"],
      ["한국어", "ko", "코딩과 엔지니어링 모델 지도"],
      ["繁體中文", "zh-TW", "編程與工程模型版圖"],
      ["中文", "zh-CN", "编程与工程模型版图"],
    ];
    for (const [label, locale, tagline] of locales) {
      click(localeTrigger);
      await waitFor(() => document.querySelector(".locale-switcher__option") !== null, 5000);
      const option = q(".locale-switcher__option").find((item) => item.textContent.trim() === label);
      if (option) click(option);
      const changed = await waitFor(
        () => document.documentElement.lang === locale && document.querySelector(".brand small")?.textContent.trim() === tagline,
        5000,
      );
      check(
        "页头随语言切换 " + locale,
        changed && document.querySelector(".brand strong")?.textContent.trim() === "Code Pareto" &&
          document.querySelector(".brand small")?.textContent.trim() === tagline &&
          document.querySelector(".brand")?.getAttribute("aria-label")?.startsWith("Code Pareto") &&
          document.title.startsWith("Code Pareto"),
      );
    }
  }

  console.log("\n=== URL 状态 ===");
  // 每种链接参数都独立加载一次产物，避免上一个场景的交互污染下一个场景
  const openPage = async (search) => {
    const pageErrors = [];
    const pageConsole = new VirtualConsole();
    pageConsole.on("jsdomError", (error) => {
      pageErrors.push("jsdomError: " + String(error && error.message).slice(0, 240));
    });
    pageConsole.on("error", (...args) => {
      pageErrors.push("console.error: " + String(args[0]).slice(0, 240));
    });
    pageConsole.on("warn", () => {});
    const pageDom = await JSDOM.fromURL(baseUrl + search, {
      runScripts: "dangerously",
      resources: "usable",
      pretendToBeVisual: true,
      virtualConsole: pageConsole,
      beforeParse: installEnvironmentShims,
    });
    const pageWindow = pageDom.window;
    const pageDocument = pageWindow.document;
    const page = {
      dom: pageDom,
      window: pageWindow,
      document: pageDocument,
      errors: pageErrors,
      q: (selector) => Array.from(pageDocument.querySelectorAll(selector)),
    };
    page.rows = () => page.q(".model-table__row");
    page.rowCount = () => page.rows().length;
    page.viewChips = () => page.q(".view-switch .legend-chip").filter((chip) => !chip.classList.contains("view-switch__toggle"));
    page.activeChip = () => page.viewChips().find((chip) => chip.classList.contains("is-active"));
    page.weightLabels = () => page.q(".view-weights__label").map((element) => element.textContent.trim());
    page.weightShares = () => page.q(".view-weights__value").map((element) => element.textContent.trim());
    page.openToggle = () => pageDocument.querySelector(".view-switch__toggle");
    page.click = (element) => {
      element.dispatchEvent(new pageWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    };
    page.ready = () => pageReady(pageDocument);
    extraPages.push(page);
    return page;
  };

  // 1. 链接指定视角：?view=coding 必须直接进入纯编程
  const codingViewPage = await openPage("?view=coding");
  await waitFor(
    () => codingViewPage.ready() && codingViewPage.activeChip()?.textContent.trim() === VIEW_LABELS[1],
    30000,
  );
  check(
    "?view=coding 激活纯编程 chip",
    codingViewPage.activeChip()?.textContent.trim() === VIEW_LABELS[1],
    "激活的是 " + (codingViewPage.activeChip()?.textContent.trim() ?? "无"),
  );
  check(
    "?view=coding 保留完整名单",
    codingViewPage.rowCount() === expected.total,
    "实际 " + codingViewPage.rowCount() + "，推导 " + expected.total,
  );

  // 2. 链接打开仅开源权重：?open=1
  const openOnlyPage = await openPage("?open=1");
  await waitFor(
    () => openOnlyPage.ready() && openOnlyPage.openToggle()?.getAttribute("aria-pressed") === "true",
    30000,
  );
  check(
    "?open=1 打开仅开源权重",
    openOnlyPage.openToggle()?.getAttribute("aria-pressed") === "true",
    "aria-pressed=" + openOnlyPage.openToggle()?.getAttribute("aria-pressed"),
  );
  await waitFor(() => openOnlyPage.rowCount() === expected.openTotal, 5000);
  check(
    "?open=1 名单只包含开源模型",
    openOnlyPage.rowCount() === expected.openTotal,
    "实际 " + openOnlyPage.rowCount() + "，推导 " + expected.openTotal + "（全部 " + expected.total + "）",
  );

  // 3. 链接携带自定义权重：?view=custom&w=coding:100
  const customWeightsPage = await openPage("?view=custom&w=coding:100");
  await waitFor(
    () => customWeightsPage.ready() && customWeightsPage.activeChip()?.textContent.trim() === VIEW_LABELS[4],
    30000,
  );
  check(
    "?view=custom&w=coding:100 激活自定义 chip",
    customWeightsPage.activeChip()?.textContent.trim() === VIEW_LABELS[4],
    "激活的是 " + (customWeightsPage.activeChip()?.textContent.trim() ?? "无"),
  );
  check(
    "自定义链接自动展开权重",
    customWeightsPage.document.querySelector(".view-panel__disclosure")?.getAttribute("aria-expanded") === "true" &&
      customWeightsPage.document.getElementById("view-weights-body")?.hidden === false,
  );
  check(
    "?view=custom&w=coding:100 权重面板显示编程 100%",
    customWeightsPage.weightLabels().length === PILLARS.length &&
      (customWeightsPage.weightLabels()[0] ?? "").includes("Coding") &&
      customWeightsPage.weightShares().join("/") === codingOnlyShares.join("/"),
    "标签 " + customWeightsPage.weightLabels().join("/") + "，权重 " + customWeightsPage.weightShares().join("/") + "，推导 " + codingOnlyShares.join("/"),
  );

  // 4. 无参数加载：默认状态一个字符都不该写进地址栏
  const cleanPage = await openPage("");
  await waitFor(() => cleanPage.ready(), 30000);
  // 越过 200ms 防抖窗口再看，确认默认状态确实没有回写
  await sleep(400);
  check(
    "无参数加载地址栏保持空查询串",
    cleanPage.window.location.search === "",
    "location.search = " + JSON.stringify(cleanPage.window.location.search),
  );

  // 5. 交互回写地址栏：切到纯编程后出现 view=coding，且不新增历史条目
  const historyBefore = cleanPage.window.history.length;
  const cleanCodingChip = cleanPage.viewChips().find((chip) => chip.textContent.trim() === VIEW_LABELS[1]);
  check("无参数页面找到纯编程 chip", cleanCodingChip !== undefined);
  if (cleanCodingChip) cleanPage.click(cleanCodingChip);
  const viewWritten = await waitFor(() => cleanPage.window.location.search.includes("view=coding"), 5000);
  check(
    "点击纯编程后地址栏出现 view=coding",
    viewWritten && new URLSearchParams(cleanPage.window.location.search).get("view") === "coding",
    "location.search = " + JSON.stringify(cleanPage.window.location.search),
  );
  check(
    "地址栏同步不新增历史条目",
    cleanPage.window.history.length === historyBefore,
    "before " + historyBefore + "，after " + cleanPage.window.history.length,
  );

  // 6. 非法参数容错：未知视角、负数权重、不存在的模型都必须回落到默认
  const bogusPage = await openPage("?view=__bogus__&w=coding:-5&m=ghost");
  await waitFor(() => bogusPage.ready() && bogusPage.rowCount() === expected.total, 30000);
  check(
    "非法参数回落到综合视角",
    bogusPage.activeChip()?.textContent.trim() === VIEW_LABELS[0],
    "激活的是 " + (bogusPage.activeChip()?.textContent.trim() ?? "无"),
  );
  check(
    "非法参数下落回默认行数",
    bogusPage.rowCount() === expected.total,
    "实际 " + bogusPage.rowCount() + "，推导 " + expected.total,
  );
  check(
    "非法参数不导致页面崩溃",
    bogusPage.document.querySelector(".site-header") !== null &&
      bogusPage.document.querySelector(".model-table") !== null &&
      bogusPage.ready(),
    "主结构缺失或图表未挂载",
  );

  const urlScenarioErrors = extraPages.flatMap((page) => page.errors);
  check(
    "URL 场景页面无 console.error / jsdomError",
    urlScenarioErrors.length === 0,
    urlScenarioErrors.slice(0, 5).join(" || "),
  );

  console.log("\n=== 对照轴 ===");
  const axisChips = () => q(".axis-switch .legend-chip");
  const axisChip = (label) => axisChips().find((chip) => chip.textContent.trim() === label);
  const isActiveAxis = (label) => axisChip(label)?.classList.contains("is-active") === true;
  const axisSubset = () => document.querySelector(".axis-switch__subset");
  const axisChipsSummary = () =>
    axisChips().map((chip) => (chip.classList.contains("is-active") ? "*" : "") + chip.textContent.trim()).join(" / ");
  // 速度轴不是真子集时不显示子集提示。
  const speedIsSubset = speedExpected.rows < expected.intelligence;

  check(
    "对照轴默认激活能力/价格",
    axisChips().length === 2 && isActiveAxis(AXIS_LABELS.cost) && !isActiveAxis(AXIS_LABELS.speed),
    axisChipsSummary(),
  );
  check("表头文字包含输出速度", headerLabels().includes("输出速度"), headerLabels().join(" / "));

  const speedAxisChip = axisChip(AXIS_LABELS.speed);
  check("找到能力/速度 chip", speedAxisChip !== undefined);
  if (speedAxisChip) click(speedAxisChip);
  await waitFor(() => isActiveAxis(AXIS_LABELS.speed) && rowCount() === expected.total, 8000);
  check(
    "点击能力/速度后切换对照轴",
    isActiveAxis(AXIS_LABELS.speed) && !isActiveAxis(AXIS_LABELS.cost),
    axisChipsSummary(),
  );
  await checkChart("速度轴绘图状态与可比数据一致", speedExpected.rows);
  if (speedExpected.rows === 0) warn("没有速度轴可比模型，跳过速度图 SVG 覆盖，仍检查空图状态。");
  check(
    "速度轴下表格行数不变",
    rowCount() === expected.total,
    rowsDetail(expected.total) + "（速度轴可比 " + speedExpected.rows + "）",
  );
  check(
    "速度轴下推荐卡数量=推导值",
    q(".recommendation-card").length === speedExpected.recommendations,
    "实际 " + q(".recommendation-card").length + "，推导 " + speedExpected.recommendations,
  );
  check("速度轴下膝点徽章数量等于推导值", kneeBadges().length === Math.min(1, speedExpected.recommendations), "实际 " + kneeBadges().length);
  if (speedExpected.recommendations === 0) warn("没有速度轴推荐候选，跳过膝点出现覆盖，仍检查零数量和开关。");
  check("速度轴下图内膝点开关激活", kneeTogglePressed());
  check(
    "速度轴下表格膝点行=推导交集数",
    q(".model-table__row.is-knee").length === speedExpected.kneeTableRows,
    "实际 " + q(".model-table__row.is-knee").length + "，推导 " + speedExpected.kneeTableRows,
  );
  if (speedIsSubset) {
    check(
      "速度轴下子集提示含推导数字",
      axisSubset() !== null && axisSubset().textContent.includes(String(speedExpected.rows)),
      axisSubset()?.textContent.trim() ?? "无提示",
    );
  } else {
    check("速度轴不是价格轴真子集时无提示", axisSubset() === null);
    warn("速度轴不是真子集，跳过子集数字覆盖，仍检查无提示。");
  }

  const priceAxisChip = axisChip(AXIS_LABELS.cost);
  if (priceAxisChip) click(priceAxisChip);
  await waitFor(() => isActiveAxis(AXIS_LABELS.cost), 8000);
  check(
    "点回能力/价格后恢复激活",
    isActiveAxis(AXIS_LABELS.cost) && !isActiveAxis(AXIS_LABELS.speed),
    axisChipsSummary(),
  );
  check("点回价格轴后子集提示消失", axisSubset() === null);
  check(
    "点回价格轴后膝点仍显示",
    kneeTogglePressed() && kneeBadges().length === Math.min(1, expected.recommendations),
  );
  const priceKneeToggle = kneeToggle();
  if (priceKneeToggle) click(priceKneeToggle);
  await waitFor(() => kneeToggle()?.getAttribute("aria-pressed") === "false", 5000);
  check("综合视角可关闭膝点", !kneeTogglePressed() && kneeBadges().length === 0 && q(".model-table__row.is-knee").length === 0);
  if (priceKneeToggle) click(priceKneeToggle);
  await waitFor(kneeTogglePressed, 5000);
  check("综合视角可重新开启膝点", kneeTogglePressed() && kneeBadges().length === Math.min(1, expected.recommendations));

  // URL 直达：?axis=speed 必须一进来就是速度轴
  const pageAxisLabel = (page) =>
    page.q(".axis-switch .legend-chip").find((chip) => chip.classList.contains("is-active"))?.textContent.trim() ?? "无";
  const speedAxisPage = await openPage("?axis=speed");
  await waitFor(() => speedAxisPage.ready() && pageAxisLabel(speedAxisPage) === AXIS_LABELS.speed, 30000);
  check(
    "?axis=speed 直达速度轴",
    pageAxisLabel(speedAxisPage) === AXIS_LABELS.speed,
    "激活的是 " + pageAxisLabel(speedAxisPage),
  );
  check(
    "?axis=speed 保留完整名单",
    speedAxisPage.rowCount() === expected.total,
    "实际 " + speedAxisPage.rowCount() + "，推导 " + expected.total,
  );
  const speedPageSubset = speedAxisPage.document.querySelector(".axis-switch__subset");
  check(
    "?axis=speed 子集提示符合推导",
    speedIsSubset
      ? speedPageSubset !== null && speedPageSubset.textContent.includes(String(speedExpected.rows))
      : speedPageSubset === null,
    speedPageSubset?.textContent.trim() ?? "无提示",
  );

  const noAxisPage = await openPage("");
  await waitFor(() => noAxisPage.ready(), 30000);
  // 越过 200ms 防抖窗口，确认默认价格轴不会往地址栏写东西
  await sleep(400);
  check(
    "无参数加载仍是能力/价格轴且地址栏为空",
    pageAxisLabel(noAxisPage) === AXIS_LABELS.cost && noAxisPage.window.location.search === "",
    "激活 " + pageAxisLabel(noAxisPage) + "，location.search = " + JSON.stringify(noAxisPage.window.location.search),
  );

  const axisScenarioErrors = [speedAxisPage, noAxisPage].flatMap((page) => page.errors);
  check(
    "对照轴场景页面无 console.error / jsdomError",
    axisScenarioErrors.length === 0,
    axisScenarioErrors.slice(0, 5).join(" || "),
  );

}

let exitCode = 1;
try {
  // 空数据也有合法的首屏状态。
  const hydrated = await waitFor(() => pageReady(document), 30000);
  console.log("\n=== 首屏水合 ===");
  check(
    "静态产物显示图表或空状态",
    hydrated,
    hydrated ? "" : "等待 30s 仍没有图表或空状态；确认 out/ 与 catalog.json 是否同批构建",
  );
  if (!hydrated) {
    console.log("运行期错误: " + (errors.length ? errors.slice(0, 6).join(" || ") : "无"));
    exitCode = 1;
    throw new Error("水合失败，后续断言无意义");
  }

  if (expected.total === 0) {
    await sleep(400);
    const emptyState = document.querySelector(".empty-state");
    check("空 catalog 显示空状态", emptyState !== null && Boolean(emptyState.querySelector("h1")?.textContent.trim()));
    check("空 catalog 不显示模型行或图表", rowCount() === 0 && q(".model-chart").length === 0);
    warn("catalog 没有模型，跳过依赖模型数据的交互分支。");
  } else {
    await checkModelInteractions();
  }

  console.log("\n=== 运行期错误 ===");
  check(
    "运行期无 console.error / jsdomError",
    errors.length === 0,
    errors.length > 0 ? errors.slice(0, 5).join(" || ") : "",
  );
  if (errors.length > 0) {
    console.log("错误明细:");
    for (const entry of Array.from(new Set(errors)).slice(0, 10)) console.log("  " + entry);
  }
  if (warnings.length > 0) {
    console.log("运行期告警（不计失败）: " + warnings.length + " 条");
    for (const entry of Array.from(new Set(warnings)).slice(0, 5)) console.log("  " + entry);
  }

  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  if (error instanceof Error && error.message === "水合失败，后续断言无意义") {
    console.log("\n首屏没有跑起来，跳过后续交互断言。");
  } else {
    console.log("\n测试执行中断: " + (error && error.message ? error.message : String(error)));
  }
  exitCode = 1;
} finally {
  console.log("\n结果: " + passed + " passed, " + failed + " failed, " + warned + " warnings");
  try {
    server.close();
  } catch {
    // 服务已关闭时忽略
  }
  try {
    for (const page of extraPages) page.dom.window.close();
  } catch {
    // 额外页面已关闭时忽略
  }
  try {
    window.close();
  } catch {
    // jsdom 窗口已关闭时忽略
  }
}

process.exit(exitCode);
