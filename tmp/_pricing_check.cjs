var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main/usage/pricing.ts
var pricing_exports = {};
__export(pricing_exports, {
  BUILTIN_TABLE_FOR_TEST: () => BUILTIN_TABLE_FOR_TEST,
  effectivePricingTable: () => effectivePricingTable,
  entryCurrency: () => entryCurrency,
  estimateRowCost: () => estimateRowCost,
  estimateRowCostUsd: () => estimateRowCostUsd,
  findPricing: () => findPricing,
  inOffpeakWindow: () => inOffpeakWindow,
  pricingFingerprint: () => pricingFingerprint,
  pricingTable: () => pricingTable,
  refreshModelPricing: () => refreshModelPricing,
  setPricingExcluded: () => setPricingExcluded,
  setUserPricing: () => setUserPricing
});
module.exports = __toCommonJS(pricing_exports);
var import_node_fs2 = require("node:fs");
var import_promises = require("node:fs/promises");

// src/main/log/logger.ts
var import_electron = require("electron");
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var DATA_MAX_CHARS = 4096;
var LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 };
var FILE_LEVEL = process.env.CS_LOG_LEVEL === "debug" ? "debug" : "info";
var SENSITIVE_KEY = /key|token|secret|password|authorization|credential/i;
var REDACTED = "<redacted>";
var dirReady = false;
var writeFailureReported = false;
function logDir() {
  return (0, import_node_path.join)(import_electron.app.getPath("userData"), "logs");
}
function dayKey(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function tsString(d) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}
function sanitize(value, depth = 0) {
  if (value === null || value === void 0) return value;
  if (typeof value === "string") return value.length > 500 ? value.slice(0, 500) + "\u2026" : value;
  if (typeof value !== "object") return value;
  if (depth > 4) return "<deep>";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : sanitize(v, depth + 1);
  }
  return out;
}
function serializeErr(err) {
  if (err instanceof Error) {
    const code = err.code;
    return { name: err.name, message: err.message, stack: err.stack, ...code ? { code } : {} };
  }
  return { message: typeof err === "string" ? err : JSON.stringify(err) };
}
function writeLine(file, line) {
  try {
    if (!dirReady) {
      (0, import_node_fs.mkdirSync)(logDir(), { recursive: true });
      dirReady = true;
    }
    (0, import_node_fs.appendFileSync)(file, line + "\n", "utf8");
  } catch (err) {
    if (!writeFailureReported) {
      writeFailureReported = true;
      console.error("[log] write failed (further failures muted):", err);
    }
  }
}
function mirror(level, scope, msg, data, err) {
  const text = `[${scope}] ${msg}`;
  const extra = [];
  if (data !== void 0) extra.push(data);
  if (err !== void 0) extra.push(err);
  if (level === "error") console.error(text, ...extra);
  else if (level === "warn") console.warn(text, ...extra);
  else console.log(text, ...extra);
}
function buildLine(ts, level, scope, msg, data, err) {
  const line = { ts: tsString(ts), level, scope, msg };
  if (data !== void 0) {
    let json = JSON.stringify(sanitize(data));
    if (json && json.length > DATA_MAX_CHARS) json = json.slice(0, DATA_MAX_CHARS) + "\u2026";
    line.data = JSON.parse(json);
  }
  if (err !== void 0) line.err = serializeErr(err);
  return JSON.stringify(line);
}
function record(stream, ts, level, scope, msg, data, err) {
  if (stream === "main") mirror(level, scope, msg, data, err);
  if (LEVEL_ORDER[level] < LEVEL_ORDER[FILE_LEVEL]) return;
  try {
    writeLine((0, import_node_path.join)(logDir(), `${stream}-${dayKey(ts)}.jsonl`), buildLine(ts, level, scope, msg, data, err));
  } catch (err2) {
    if (!writeFailureReported) {
      writeFailureReported = true;
      console.error("[log] write failed (further failures muted):", err2);
    }
  }
}
var log = {
  debug: (scope, msg, data) => record("main", /* @__PURE__ */ new Date(), "debug", scope, msg, data),
  info: (scope, msg, data) => record("main", /* @__PURE__ */ new Date(), "info", scope, msg, data),
  warn: (scope, msg, data, err) => record("main", /* @__PURE__ */ new Date(), "warn", scope, msg, data, err),
  error: (scope, msg, data, err) => record("main", /* @__PURE__ */ new Date(), "error", scope, msg, data, err)
};

// src/main/usage/pricing.ts
var DEEPSEEK_OFFPEAK_WINDOWS = [
  { start: 10, end: 1 },
  { start: 4, end: 6 }
];
function inOffpeakWindow(hourUtc, windows) {
  return windows.some((w) => w.start <= w.end ? hourUtc >= w.start && hourUtc < w.end : hourUtc >= w.start || hourUtc < w.end);
}
var CNY_SNAPSHOT_RATE = 7.2;
var cny = (usd) => Number((usd * CNY_SNAPSHOT_RATE).toFixed(2));
var BUILTIN_PRICING = [
  // DeepSeek V4（官网人民币标价：高峰 = 北京时间 09–12 / 14–18，
  // 其余为空闲；空闲价 = 高峰半价。input = 缓存未命中价，cacheRead = 命中价）
  {
    model: "deepseek-v4-pro",
    currency: "cny",
    input: 9,
    output: 27,
    cacheRead: 0.3,
    offpeak: { input: 4.5, output: 13.5, cacheRead: 0.15, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: "beijing" }
  },
  {
    model: "deepseek-v4-flash",
    currency: "cny",
    input: 3,
    output: 9,
    cacheRead: 0.1,
    offpeak: { input: 1.5, output: 4.5, cacheRead: 0.05, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: "beijing" }
  },
  // DeepSeek V4.1 Flash（官网 2026-09-10 12:00 生效：上行 2 / 下行 8 / 缓存命中 0.04；空闲半价）
  {
    model: "deepseek-v4.1-flash",
    currency: "cny",
    input: 2,
    output: 8,
    cacheRead: 0.04,
    offpeak: { input: 1, output: 4, cacheRead: 0.02, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: "beijing" }
  },
  {
    model: "deepseek-flash",
    currency: "cny",
    input: 2,
    output: 8,
    cacheRead: 0.04,
    offpeak: { input: 1, output: 4, cacheRead: 0.02, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: "beijing" }
  },
  // 裸 `deepseek-v4`（catalog 别名）按 Pro 档
  {
    model: "deepseek-v4",
    currency: "cny",
    input: 9,
    output: 27,
    cacheRead: 0.3,
    offpeak: { input: 4.5, output: 13.5, cacheRead: 0.15, windows: DEEPSEEK_OFFPEAK_WINDOWS, timezone: "beijing" }
  },
  // V3.2 时代（官网人民币标价，不分段）
  { model: "deepseek-chat", currency: "cny", input: cny(0.28), output: cny(0.42), cacheRead: cny(0.028) },
  { model: "deepseek-reasoner", currency: "cny", input: cny(0.55), output: cny(2.19), cacheRead: cny(0.14) },
  // Kimi（Moonshot，官网人民币标价）
  { model: "kimi-k3", currency: "cny", input: 20, output: 100, cacheRead: 2 },
  { model: "kimi-k2-thinking", currency: "cny", input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  { model: "kimi-k2", currency: "cny", input: cny(0.6), output: cny(2.5), cacheRead: cny(0.15) },
  // MiniMax（官网人民币标价；M3 按上下文长度分档，下为「永久五折」生效价）
  {
    model: "minimax-m3",
    currency: "cny",
    input: 2.1,
    output: 8.4,
    cacheRead: 0.42,
    contextTiers: [
      { max: 512e3, input: 2.1, output: 8.4, cacheRead: 0.42 },
      { max: 1e6, input: 4.2, output: 16.8, cacheRead: 0.84 }
    ]
  },
  { model: "minimax-m2", currency: "cny", input: cny(0.3), output: cny(1.2), cacheRead: 0 },
  // 智谱 GLM（官网人民币标价；5.2 / 5.3 同价：上行 8 / 下行 28 / 缓存命中 2）
  { model: "glm-5.2", currency: "cny", input: 8, output: 28, cacheRead: 2 },
  { model: "glm-5.3", currency: "cny", input: 8, output: 28, cacheRead: 2 },
  { model: "glm-4-flash", currency: "cny", input: 0, output: 0, cacheRead: 0 },
  // Anthropic Claude（cache write 溢价不计，只按 read）
  { model: "claude-fable-5", input: 10, output: 50, cacheRead: 1 },
  { model: "claude-mythos-5", input: 10, output: 50, cacheRead: 1 },
  { model: "claude-opus-5", input: 5, output: 25, cacheRead: 0.5 },
  { model: "claude-opus-4.8", input: 5, output: 25, cacheRead: 0.5 },
  { model: "claude-opus-4.7", input: 5, output: 25, cacheRead: 0.5 },
  { model: "claude-opus-4.6", input: 5, output: 25, cacheRead: 0.5 },
  { model: "claude-sonnet-5", input: 2, output: 10, cacheRead: 0.2 },
  { model: "claude-sonnet-4.6", input: 3, output: 15, cacheRead: 0.3 },
  { model: "claude-sonnet-4.5", input: 3, output: 15, cacheRead: 0.3 },
  { model: "claude-haiku-4.5", input: 1, output: 5, cacheRead: 0.1 },
  { model: "claude-haiku-4", input: 0.8, output: 4, cacheRead: 0.08 },
  // OpenAI GPT
  { model: "gpt-5.6-sol", input: 5, output: 30, cacheRead: 0.5 },
  { model: "gpt-5.6-terra", input: 2.5, output: 15, cacheRead: 0.25 },
  { model: "gpt-5.6-luna", input: 1, output: 6, cacheRead: 0.1 },
  { model: "gpt-5.5", input: 5, output: 30, cacheRead: 0.5 },
  { model: "gpt-5.4-mini", input: 0.75, output: 4.5, cacheRead: 0.075 },
  { model: "gpt-5.4", input: 2.5, output: 15, cacheRead: 0.25 },
  { model: "gpt-5", input: 1.25, output: 10, cacheRead: 0.125 },
  // Google Gemini
  { model: "gemini-3.1-pro", input: 2, output: 12, cacheRead: 0.2 },
  { model: "gemini-3-pro", input: 2, output: 12, cacheRead: 0.2 },
  { model: "gemini-3.6-flash", input: 1.5, output: 7.5, cacheRead: 0.15 },
  { model: "gemini-3.5-flash-lite", input: 0.3, output: 2.5, cacheRead: 0.03 },
  { model: "gemini-2.5-pro", input: 1.25, output: 10, cacheRead: 0.31 },
  { model: "gemini-2.5-flash", input: 0.3, output: 2.5, cacheRead: 0.075 },
  // xAI Grok
  { model: "grok-4", input: 3, output: 15, cacheRead: 0.3 },
  { model: "grok-3", input: 3, output: 15, cacheRead: 0.3 }
];
var BUILTIN_TABLE_FOR_TEST = BUILTIN_PRICING;
function modelVariants(model) {
  const out = [model];
  const hyphen = model.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (hyphen !== model) out.push(hyphen);
  if (/\d-\d/.test(model)) out.push(model.replace(/(\d)-(\d)/g, "$1.$2"));
  if (/\d\.\d/.test(model)) out.push(model.replace(/(\d)\.(\d)/g, "$1-$2"));
  return [...new Set(out)];
}
function queryVariants(model) {
  const out = modelVariants(model);
  for (const v of [...out]) {
    if (v === "k3" || v.startsWith("k3-")) out.push(`kimi-${v}`);
  }
  return [...new Set(out)];
}
function findPricing(model, table) {
  if (!model) return void 0;
  const query = model.trim().toLowerCase();
  if (!query) return void 0;
  let hit;
  const mvs = queryVariants(query);
  for (const e of table) {
    for (const v of modelVariants(e.model)) {
      for (const m of mvs) {
        if (m === v) return e;
        if (m.startsWith(`${v}-`) && (!hit || e.model.length > hit.model.length)) hit = e;
      }
    }
  }
  return hit;
}
function entryCurrency(entry) {
  return entry?.currency === "cny" ? "cny" : "usd";
}
function selectContextTier(entry, contextUsed) {
  if (entry.contextTiers?.length && contextUsed != null && Number.isFinite(contextUsed)) {
    const tiers = [...entry.contextTiers].sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY));
    for (const tier of tiers) {
      if (tier.max == null || contextUsed <= tier.max) return tier;
    }
  }
  return void 0;
}
function estimateRowCost(entry, ts, input, output, cached, contextUsed) {
  const tier = selectContextTier(entry, contextUsed) ?? (entry.offpeak && inOffpeakWindow(new Date(ts).getUTCHours(), entry.offpeak.windows) ? entry.offpeak : entry);
  const fresh = Math.max(0, input - cached);
  return (fresh * tier.input + cached * tier.cacheRead + output * tier.output) / 1e6;
}
function estimateRowCostUsd(entry, ts, input, output, cached, cnyRate = 7.2, contextUsed) {
  const native = estimateRowCost(entry, ts, input, output, cached, contextUsed);
  return entryCurrency(entry) === "cny" ? native / (cnyRate > 0 ? cnyRate : 7.2) : native;
}
function pricingFingerprint(e) {
  const r = (v) => Math.round(v * 1e6) / 1e6;
  return JSON.stringify([
    entryCurrency(e),
    r(e.input),
    r(e.output),
    r(e.cacheRead),
    e.contextTiers?.length ? [...e.contextTiers].sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY)).map((t) => [t.max ?? null, r(t.input), r(t.output), r(t.cacheRead)]) : null,
    e.offpeak ? [r(e.offpeak.input), r(e.offpeak.output), r(e.offpeak.cacheRead), e.offpeak.windows.map((w) => [w.start, w.end])] : null
  ]);
}
var MODELS_DEV_URL = "https://models.dev/api.json";
var REFRESH_EVERY_MS = 7 * 24 * 36e5;
var FETCH_TIMEOUT_MS = 15e3;
var CNY_MODELS_DEV_PROVIDERS = /* @__PURE__ */ new Set([
  "alibaba",
  "baidu",
  "baidu-cloud",
  "bytedance",
  "deepseek",
  "longcat",
  "minimax-cn",
  "moonshotai",
  "stepfun",
  "tencent",
  "volcengine",
  "xiaomi",
  "zai",
  "zhipu"
]);
var onlineEntries = [];
var userEntries = [];
var excludedModels = [];
var mergedTable = null;
var refreshInFlight;
function setUserPricing(entries) {
  userEntries = entries;
  mergedTable = null;
}
function setPricingExcluded(entries) {
  excludedModels = entries;
  mergedTable = null;
}
function pricingTable() {
  if (mergedTable) return mergedTable;
  const byKey = /* @__PURE__ */ new Map();
  for (const e of BUILTIN_PRICING) byKey.set(e.model, e);
  for (const e of onlineEntries) {
    const cur = byKey.get(e.model);
    if (cur?.offpeak || entryCurrency(cur) === "cny") continue;
    byKey.set(e.model, e);
  }
  for (const e of userEntries) byKey.set(e.model, e);
  const userKeys = new Set(userEntries.map((e) => e.model));
  for (const model of excludedModels) {
    if (!userKeys.has(model)) byKey.delete(model);
  }
  mergedTable = [...byKey.values()];
  return mergedTable;
}
function effectivePricingTable() {
  const officialByKey = /* @__PURE__ */ new Map();
  for (const e of BUILTIN_PRICING) officialByKey.set(e.model, { entry: e, origin: "builtin" });
  for (const e of onlineEntries) {
    const cur = officialByKey.get(e.model);
    if (cur?.entry.offpeak || entryCurrency(cur?.entry) === "cny") continue;
    officialByKey.set(e.model, { entry: e, origin: "online" });
  }
  const byKey = /* @__PURE__ */ new Map();
  for (const [model, { entry, origin }] of officialByKey) byKey.set(model, { ...entry, source: origin });
  for (const e of userEntries) {
    const official = officialByKey.get(e.model);
    byKey.set(e.model, {
      ...e,
      source: "user",
      userFp: pricingFingerprint(e),
      official: official ? {
        input: official.entry.input,
        output: official.entry.output,
        cacheRead: official.entry.cacheRead,
        contextTiers: official.entry.contextTiers,
        offpeak: official.entry.offpeak,
        currency: entryCurrency(official.entry),
        origin: official.origin,
        fp: pricingFingerprint(official.entry)
      } : void 0
    });
  }
  const userKeys = new Set(userEntries.map((e) => e.model));
  for (const model of excludedModels) {
    if (!userKeys.has(model)) byKey.delete(model);
  }
  return [...byKey.values()].sort((a, b) => a.model.localeCompare(b.model));
}
function refreshModelPricing(file) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    let cache;
    try {
      if ((0, import_node_fs2.existsSync)(file)) cache = JSON.parse((0, import_node_fs2.readFileSync)(file, "utf8"));
    } catch (err) {
      log.warn("usage", "model pricing cache unreadable, refetching", { file }, err);
    }
    if (!cache || !Array.isArray(cache.models) || Date.now() - cache.fetchedAt >= REFRESH_EVERY_MS) {
      const fresh = await fetchModelsDev();
      if (fresh) {
        cache = { fetchedAt: Date.now(), models: fresh };
        try {
          await (0, import_promises.writeFile)(file, JSON.stringify(cache), "utf8");
        } catch (err) {
          log.warn("usage", "model pricing cache write failed", { file }, err);
        }
        log.info("usage", "model pricing refreshed from models.dev", { count: fresh.length });
      }
    }
    if (cache?.models?.length) {
      onlineEntries = cache.models;
      mergedTable = null;
    }
  })().catch((err) => {
    log.warn("usage", "model pricing refresh failed, using builtin table", void 0, err);
  }).finally(() => {
    refreshInFlight = void 0;
  });
  return refreshInFlight;
}
async function fetchModelsDev() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(MODELS_DEV_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const out = /* @__PURE__ */ new Map();
    for (const [providerId, provider] of Object.entries(data)) {
      const currency = CNY_MODELS_DEV_PROVIDERS.has(providerId.toLowerCase()) ? "cny" : "usd";
      const toNative = (v) => currency === "cny" ? Number((v * CNY_SNAPSHOT_RATE).toFixed(2)) : v;
      for (const [modelId, m] of Object.entries(provider.models ?? {})) {
        if (m?.status?.toLowerCase() === "deprecated") continue;
        const mods = Array.isArray(m?.modalities?.output) ? m.modalities.output : void 0;
        if (mods?.length && !mods.includes("text")) continue;
        const input = num(m?.cost?.input);
        const output = num(m?.cost?.output);
        if (input == null && output == null) continue;
        let key = modelId.slice(modelId.lastIndexOf("/") + 1).split(":")[0].replace(/@/g, "-").toLowerCase();
        if (key.endsWith("[1m]")) key = key.slice(0, -4);
        if (!key || key.includes("embed") || key.includes("whisper") || key.includes("tts") || key.includes("realtime")) continue;
        if (!out.has(key)) {
          out.set(key, {
            model: key,
            currency,
            input: toNative(input ?? 0),
            output: toNative(output ?? 0),
            cacheRead: toNative(num(m?.cost?.cache_read) ?? 0)
          });
        }
      }
    }
    return [...out.values()];
  } finally {
    clearTimeout(timer);
  }
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : void 0;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BUILTIN_TABLE_FOR_TEST,
  effectivePricingTable,
  entryCurrency,
  estimateRowCost,
  estimateRowCostUsd,
  findPricing,
  inOffpeakWindow,
  pricingFingerprint,
  pricingTable,
  refreshModelPricing,
  setPricingExcluded,
  setUserPricing
});
