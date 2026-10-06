/**
 * webNotifyPayload — 网页通知 binding 回包的形状校验与截断（纯函数，可单测）。
 *
 * 输入是**不可信页面数据**（页面主世界注入层经 CDP binding 回传的 JSON 字符串）。
 * 本模块只做「结构校验 + 限长 + 白名单 type」，绝不解析 HTML、绝不落日志。
 *
 * 与注入层 `webNotifyLayer.ts` 的裁剪常量**同口径**（那边先裁一道防超大 IPC，
 * 这边再裁一道防注入层被页面篡改后塞超长值 —— 纵深防御）。
 */

/** 主进程侧硬上限（与 webNotifyLayer.ts 的 TITLE_MAX/BODY_MAX/TAG_MAX 对齐）。 */
export const NOTIFY_TITLE_MAX = 200;
export const NOTIFY_BODY_MAX = 500;
export const NOTIFY_TAG_MAX = 120;

export interface WebNotifyNotification {
  type: 'notification';
  title: string;
  body: string;
  tag: string;
  /** 创建时刻（页面侧 Date.now()；不可信，仅用于展示排序）。 */
  ts: number;
}

export interface WebNotifyBadge {
  type: 'badge';
  count: number;
}

export type WebNotifyPayload = WebNotifyNotification | WebNotifyBadge;

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? (v.length > max ? v.slice(0, max) : v) : '';
}

/**
 * 解析注入层回包。返回 null 表示：非法 JSON / 非对象 / 未知 type / 字段全空
 * （丢弃，不上报 —— 避免空通知刷屏）。
 */
export function parseWebNotifyPayload(raw: string): WebNotifyPayload | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;

  if (o.type === 'badge') {
    // 上限与文本字段同口径：页面可控值，防后续接入角标展示时被 1e9 撑爆。
    const n = typeof o.count === 'number' && Number.isFinite(o.count)
      ? Math.min(9999, Math.max(0, Math.floor(o.count)))
      : 0;
    return { type: 'badge', count: n };
  }

  if (o.type === 'notification') {
    const title = str(o.title, NOTIFY_TITLE_MAX);
    const body = str(o.body, NOTIFY_BODY_MAX);
    // 标题与正文都空 = 无信息量，丢弃（页面 new Notification('') 的噪声）。
    if (!title && !body) return null;
    const ts = typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : Date.now();
    return { type: 'notification', title, body, tag: str(o.tag, NOTIFY_TAG_MAX), ts };
  }

  return null; // 未知 type 一律丢弃（白名单）
}
