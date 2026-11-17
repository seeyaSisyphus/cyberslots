/**
 * recordEvidence — 录制交付证据（每步网络关联 + 整轮 console/请求计数）。
 *
 * 为什么独立成叶子模块：这段逻辑只用「步骤时间戳 + 网络/console 缓冲」三样数据，
 * 与 Electron / WebContentsView 无关，留在 `WebBrowserService` 里既撑爆架构体量棘轮，
 * 又让「关联规则」无法单测。主进程只负责把缓冲递进来。
 *
 * **关联是 best-effort，不是因果证明**：落到窗口内的请求可能来自 debounce、轮询、
 * 或上一步的异步回调。产物文案用 `then:`（期间发生了什么）而不是 `because of this`。
 *
 * 局限（刻意不掩盖）：普通用户 tab 非 preserve 的 `consoleLog` / `netLog` 在 `did-start-navigation` 会清空（agent tab 按文档代次保留），
 * 跨页流程只剩最后一页的条目；URL 一律剥 query/hash 后才进产物。
 */

import type {
  WebConsoleEntry, WebNetworkEntry, WebRecordingEvidence, WebRecordingSignal, WebRecordingStep,
} from '../../shared/webBrowser';
import { shapeOf } from './netShape';
import { freezeRecordNet, materializeRecordNet } from './recordArtifacts';
import { errorLine, redactExportText } from './netHar';
import { POST_DATA_MAX } from './netBuffer';

/** 写操作动词（POST/PUT/PATCH/DELETE）：关联时优先于噪音型 GET。 */
const WRITE_METHOD_RE = /^(POST|PUT|PATCH|DELETE)$/i;
/** 数据类请求（xhr/fetch）：只有它们才有「接口语义」，document/script/image 只算背景噪声。 */
const DATA_TYPES = new Set(['xhr', 'fetch']);
/** 首屏数据来源的观察窗：起录后这段时间内的 xhr/fetch 视为「页面数据从哪来」。 */
const DATA_SOURCE_WINDOW_MS = 3000;

/** 步骤 → 请求的关联窗（毫秒）：起点略早于点击（请求可能先发），终点吸收异步回包。 */
const EFFECT_LEAD_MS = 150;
const EFFECT_TAIL_MS = 1200;

/** 网络条目 → `POST /path → 200`。**只出 method + path + 状态**：query/body/headers
 *  全剥（内网接口常把 token 放 query，body 里是业务数据）。 */
export function netEffectText(e: WebNetworkEntry): string {
  let path = '';
  try {
    const u = new URL(e.url);
    // 非 http(s)（data: / blob: / ws: / file:）没有「接口路径」语义，会被解析成
    // `image/png;base64,…` 这类假路径 —— 一律不产出摘要。
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    path = u.pathname.length > 60 ? `${u.pathname.slice(0, 59)}…` : u.pathname;
  } catch {
    path = ''; // 非法 URL 不参与摘要
  }
  if (!path) return '';
  const method = (e.method || 'GET').toUpperCase();
  const status = e.error ? 'failed' : String(e.status ?? '…');
  return `${method} ${path} → ${status}`;
}

/**
 * 给每步写 `effect`（就地修改步骤对象 —— 它们是主进程 SSOT 的引用）。
 *
 * 取「该步之后 1.2s 内**最后一条写请求**」；没有写请求时退回最后一条请求。
 * 取最后一条而不是第一条：真实流程里先发的常是埋点/校验，真正改状态的是后者。
 */
/** `type` 是 CDP ResourceType 原样字符串（实测可能是 `XHR`/`Fetch` 大写），比较前必须归一。 */
function isDataRequest(e: WebNetworkEntry): boolean {
  return DATA_TYPES.has((e.type || '').toLowerCase());
}

export function applyRecordEffects(steps: WebRecordingStep[], nets: WebNetworkEntry[]): void {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const start = step.createdAt - EFFECT_LEAD_MS;
    const end = Math.min(step.createdAt + EFFECT_TAIL_MS, steps[i + 1]?.createdAt ?? Number.MAX_SAFE_INTEGER);
    const hits = nets.filter((e) => e.ts >= start && e.ts <= end && e.url);
    if (!hits.length) continue;
    const write = hits.filter((e) => WRITE_METHOD_RE.test(e.method)).pop() ?? hits[hits.length - 1];
    if (!write) continue;
    const summary = netEffectText(write);
    if (summary) step.effect = summary;
    // 结构形状：**只出键名与类型**。被截断的 body 不解析（否则会把残片伪装成完整结构）。
    // postData 被静默切到 8KB 且无截断标记：达到上限就当作可能不完整，不出形状
    const req = write.postData && write.postData.length < POST_DATA_MAX ? shapeOf(write.postData) : undefined;
    const res = isDataRequest(write) && write.bodyTruncated !== true ? shapeOf(write.body) : undefined;
    if (req || res) step.flow = { req, res };
    // L1：这一步的请求失败时，把「状态 + 脱敏响应体」直接内联 —— 定位问题最需要这一段
    const line = errorLine(write);
    if (line) step.error = line;
  }
}

/** 整轮证据（console 错误/告警计数 + 请求/写请求计数 + 页面级信号）+ 每步 `effect`。 */
export function collectRecordEvidence(
  tab: {
    recordStartedAt: number;
    consoleLog: WebConsoleEntry[];
    netLog: WebNetworkEntry[];
    recordSignals?: WebRecordingSignal[];
    recordOutline?: string;
    recordOutlineAt?: number;
    recordNet?: WebRecordingEvidence['net'];
  },
  steps: WebRecordingStep[],
  includeNetwork?: boolean,
): WebRecordingEvidence | undefined {
  if (!steps.length) return undefined;
  const from = tab.recordStartedAt || steps[0]?.createdAt || Date.now();
  const to = Date.now();
  const inWindow = <T extends { ts: number }>(rows: T[]): T[] => rows.filter((r) => r.ts >= from && r.ts <= to);
  const nets = inWindow(tab.netLog);
  const logs = inWindow(tab.consoleLog);
  applyRecordEffects(steps, nets);
  const signals = (tab.recordSignals ?? []).filter((s) => s.at >= from && s.at <= to).slice(-12);
  // L1 错误面：失败请求（≤3）+ console error 正文（≤2）。成功请求与 warn 不进（噪声）。
  const errors = [
    ...nets.map(errorLine).filter((x): x is string => !!x).slice(0, 3),
    ...logs.filter((e) => e.level === 'error')
      .map((e) => redactExportText(e.text, 160))
      .filter((x): x is string => !!x)
      .slice(0, 2),
  ].slice(0, 5);
  const dataSources = nets
    .filter((e) => e.ts <= from + DATA_SOURCE_WINDOW_MS && isDataRequest(e))
    .slice(0, 3)
    .map(netEffectText)
    .filter(Boolean);
  const lastStepAt = steps[steps.length - 1]?.createdAt ?? from;
  const followUp = nets
    .filter((e) => e.ts > lastStepAt + EFFECT_TAIL_MS && isDataRequest(e))
    .slice(0, 3)
    .map(netEffectText)
    .filter(Boolean);
  // 大纲必须属于**本轮**录制：跨轮残留会把上一轮的页面骨架当成本轮证据。
  const outlineFresh = typeof tab.recordOutlineAt === 'number' && tab.recordOutlineAt >= from;
  const evidence: WebRecordingEvidence = {
    from,
    to,
    consoleErrors: logs.filter((e) => e.level === 'error').length,
    consoleWarns: logs.filter((e) => e.level === 'warn').length,
    requests: nets.length,
    posts: nets.filter((e) => WRITE_METHOD_RE.test(e.method)).length,
    errors: errors.length ? errors : undefined,
    dataSources: dataSources.length ? dataSources : undefined,
    followUp: followUp.length ? followUp : undefined,
    signals: signals.length ? signals : undefined,
    outline: outlineFresh ? tab.recordOutline : undefined,
  };
  // 明细只在用户勾选时附带；文件是停录时冻结的（事后取不到）
  if (includeNetwork && tab.recordNet) evidence.net = tab.recordNet;
  return evidence;
}

/** 交付用证据：优先用**停录时冻结**的快照（交付前导航会清空缓冲），
 *  勾选明细时再落盘并把指针挂上。 */
export function attachEvidence(
  tab: Parameters<typeof collectRecordEvidence>[0] & {
    recordEvidence?: WebRecordingEvidence;
    recordNetPayload?: { json: string; count: number; bytes: number };
  },
  steps: WebRecordingStep[],
  includeNetwork: boolean,
): WebRecordingEvidence | undefined {
  const evidence = tab.recordEvidence ?? collectRecordEvidence(tab, steps);
  if (!includeNetwork || !evidence) return evidence;
  const net = materializeRecordNet(tab);
  if (net) evidence.net = net;
  return evidence;
}

/** 渲染进程崩溃时的落定：骨架已采不到，但网络/console 缓冲还在主进程 ——
 *  先冻结证据，否则随后的重建/导航会清空缓冲，L1 与 L2 全部丢失。
 *  清单保留（用户仍可复核/交付），只把录制态关掉，避免面板一直显示「录制中」。 */
export function freezeEvidenceOnCrash(tab: Parameters<typeof collectRecordEvidence>[0] & {
  recording: boolean;
  recordPaused: boolean;
  recordSteps: WebRecordingStep[];
  recordEvidence?: WebRecordingEvidence;
  recordNetPayload?: { json: string; count: number; bytes: number };
}): void {
  if (!tab.recording) return;
  freezeRecordNet(tab);
  tab.recordEvidence = collectRecordEvidence(tab, tab.recordSteps);
  tab.recording = false;
  tab.recordPaused = false;
}

/** 记一条页面级信号（dialog / popup / download）。
 *
 * 为什么独立函数：三处调用点（CDP 弹窗事件、did-create-window、will-download）都要
 * 「仅录制中 + 上限 20 条」这一条判据，写三遍必然漂移。 */
export function noteRecordSignal(
  tab: { recording: boolean; recordPaused: boolean; recordSignals: WebRecordingSignal[] },
  kind: WebRecordingSignal['kind'],
  detail?: string,
): void {
  if (!tab.recording || tab.recordPaused) return;
  tab.recordSignals.push({ at: Date.now(), kind, detail: detail ? detail.slice(0, 80) : undefined });
  if (tab.recordSignals.length > 20) tab.recordSignals.shift();
}
