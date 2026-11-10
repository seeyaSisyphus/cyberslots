/**
 * recordStep — 注入层上报的原始步骤 → `WebRecordingStep`（纯映射，零 Electron 依赖）。
 *
 * 为什么独立：这段是「页面原始载荷 → 产物形状」的唯一转换点，规则密集（每个字段都要
 * 挡 undefined/空串、URL 必须打码、源码路径必须归一化）却没有宿主依赖。留在
 * `WebBrowserService` 里既撑体量棘轮，也让「哪些字段会进产物」无法单测。
 *
 * **脱敏发生在入账这一步**（不是发送闸）：步骤对象会被面板展示、随快照推送、随消息
 * 落盘、再进引擎上下文 —— `gateWebSend` 只是确认框，管不了落盘与上下文。
 */

import type { WebRecordingStep, WebUrlOwnership } from '../../shared/webBrowser';
import { redactUrlForTool } from '../util/urlRedact';

/** 组装一步所需的环境（其余字段全部来自页面上报的 raw）。 */
export interface RecordStepContext {
  id: string;
  /** 采集时刻页面标题。 */
  title?: string;
  /** 页面当前顶层 URL（**未脱敏**；本模块统一打码后再入产物）。 */
  fallbackUrl?: string;
  /** 工程根（用于把框架源码绝对路径归一化为工程相对路径）。 */
  root: string;
  ownership: WebUrlOwnership;
  byAgent?: boolean;
  createdAt: number;
}

/** 录制接受的语义动作（页面侧上报；白名单挡住未知/拼错的动作进清单）。 */
export const RECORD_ACTIONS = new Set<WebRecordingStep['action']>([
  'click', 'dblclick', 'fill', 'select', 'press', 'check', 'uncheck', 'setInputFiles', 'navigate',
]);

/** 可选字符串归一：非字符串 / 空串一律 undefined，避免产物里出现空字段。 */
function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * 框架源码路径归一化（vuePath / reactPath 给的原始值 → 工程相对路径）。
 *
 * 纯字符串处理，无 `this` 依赖 —— 因此从 service 搬到叶子模块（体量棘轮 + 可测）。
 */
export function normalizeSourcePath(raw: string, root: string): string {
  let p = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!p) return '';
  p = p.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, ''); // 协议前缀（webpack-internal:///、webpack://<ns> 等）
  p = p.replace(/^\/+(?=[a-zA-Z]:\/)/, ''); // file:///D:/ 形式的多余前导斜杠
  const r = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (r && p.toLowerCase().startsWith(r.toLowerCase() + '/')) p = p.slice(r.length + 1);
  p = p.replace(/^\/+(?=\.\/)/, '').replace(/^(\.\/)+/, ''); // webpack 残留的 /./ 或 ./ 前缀
  return p;
}

/** 页面 raw → 步骤对象。不变式：产物里绝不出现未脱敏 URL。 */
export function buildRecordingStep(raw: Record<string, unknown>, ctx: RecordStepContext): WebRecordingStep {
  const box = raw.box as WebRecordingStep['box'];
  const source = optStr(raw.componentSource);
  const rawUrl = optStr(raw.url) ?? ctx.fallbackUrl ?? '';
  return {
    id: ctx.id,
    action: raw.action as WebRecordingStep['action'],
    selector: optStr(raw.selector),
    shadowPath: Array.isArray(raw.shadowPath)
      ? (raw.shadowPath as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined,
    componentPath: optStr(raw.componentPath),
    componentSource: source ? normalizeSourcePath(source, ctx.root) || undefined : undefined,
    elementText: optStr(raw.elementText),
    role: optStr(raw.role),
    testId: optStr(raw.testId),
    ariaSnapshot: optStr(raw.ariaSnapshot),
    context: optStr(raw.context),
    optionsSeen: Array.isArray(raw.optionsSeen)
      ? (raw.optionsSeen as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 8)
      : undefined,
    optionsTotal: typeof raw.optionsTotal === 'number' && raw.optionsTotal > 0 ? raw.optionsTotal : undefined,
    accessibleName: optStr(raw.accessibleName),
    value: typeof raw.value === 'string' ? raw.value : undefined,
    modifiers: Array.isArray(raw.modifiers)
      ? (raw.modifiers as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 4)
      : undefined,
    button: raw.button === 'right' || raw.button === 'middle' ? raw.button : undefined,
    locatorResolved: typeof raw.locatorResolved === 'boolean' ? raw.locatorResolved : undefined,
    // 结构形状：键名 + 类型，**不含值**（值永不出现在产物里，见 netShape 的模块说明）
    flow: (() => {
      const f = raw.flow as { req?: unknown; res?: unknown } | undefined;
      const req = typeof f?.req === 'string' && f.req ? f.req : undefined;
      const res = typeof f?.res === 'string' && f.res ? f.res : undefined;
      return req || res ? { req, res } : undefined;
    })(),
    // 页面表面新增项：'(none)' 表示已观测无新增；字段缺省表示未采样
    ui: Array.isArray(raw.ui)
      ? (raw.ui as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 3)
      : undefined,
    redacted: raw.redacted === true ? true : undefined,
    box: box && box.width > 0 && box.height > 0 ? box : undefined,
    // 每步都带站点 URL：navigate 步是目标 URL（页面侧上报），其余步取当前顶层站点
    //（外站录制里「哪个站」是唯一能定位对象的信息；序列化的 Site 行由它折叠）。
    // **必须打码**：URL 会进消息体、随会话落盘、再进引擎上下文 —— 内网 SSO 的
    // `session_state`、OAuth `code` 都是凭据类材料。
    url: rawUrl ? redactUrlForTool(rawUrl) : undefined,
    title: ctx.title,
    byAgent: ctx.byAgent,
    ownership: ctx.ownership,
    createdAt: ctx.createdAt,
  };
}
