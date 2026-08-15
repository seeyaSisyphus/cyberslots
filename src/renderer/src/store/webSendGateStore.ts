/**
 * webSendGateStore — 内置浏览器「工程环境数据外发」脱敏确认闸（V1.5 §13 二档）。
 *
 * 三条发送路径统一先过本闸：批注（单条立即 / 清单合并）、调试抽屉
 * （console/network/storage/DOM）、一键反馈报错。ownership !== 'local' 且
 * settings.browser.envAnnotateConfirm 开启时挂起 pending，
 * WebSendConfirmDialog（App 根部挂载）展示内容摘要 + 敏感 key 命中，
 * 用户点「仍要发送」才放行。local 永不拦；设置关闭时全部直通。
 *
 * 独立成 store 的原因同 trustStore：chatStore 与 WebDebugDrawer 都要触发，
 * 避免与 chatStore 产生循环依赖。检测结果只在内存里过一遍，不进日志（隐私红线）。
 */

import { create } from 'zustand';

import type { WebNetworkEntry, WebUrlOwnership } from '@shared/webBrowser';

/** 外发数据类别（确认框摘要文案按类别选取）。 */
export type WebSendKind = 'annotations' | 'console' | 'network' | 'storage' | 'dom' | 'errorReport' | 'extShots' | 'mixed';

/** 待确认的外发请求（确认框数据源；resolve 由闸持有，答复后清掉）。 */
export interface WebSendGateRequest {
  kind: WebSendKind;
  /** 主计数：批注条数 / console 条数 / network 条数 / storage key 数 / 报错 console 条数。 */
  n: number;
  /** 次计数：批注附带截图数 / 报错含网络错误条数（其余类别为 0）。 */
  n2: number;
  /** 数据来源页面 URL（展示用，帮助用户辨认发往哪个环境的数据）。 */
  url: string;
  ownership: Exclude<WebUrlOwnership, 'local'>;
  /** 敏感字段检测命中的 key 名（只列名、绝不带值）。 */
  hits: string[];
  resolve: (ok: boolean) => void;
}

interface WebSendGateStore {
  pending: WebSendGateRequest | null;
  /** 答复（确认/取消）：清 pending 并兑现闸的 Promise。 */
  answer(ok: boolean): void;
}

export const useWebSendGateStore = create<WebSendGateStore>((set, get) => ({
  pending: null,
  answer(ok) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    p.resolve(ok);
  },
}));

// ---------- 敏感字段检测（从简：只测 key 名形态，命中只回传 key 名） ----------

/** 敏感 key 名正则（token/cookie/password…，大小写不敏感）。 */
const SENSITIVE_KEY_RE = /token|authoriz|cookie|password|passwd|secret|session|credential|api[-_]?key/i;
/** 自由文本里的 `key=` 形态（console 文本/报错串从简，不认引号与 JSON 冒号形态）。 */
const TEXT_KEY_RE = /([A-Za-z0-9_.-]{2,64})=/g;

function addIfSensitive(hits: Set<string>, key: string): void {
  if (SENSITIVE_KEY_RE.test(key)) hits.add(key);
}

/** 浅递归收集 JSON 对象里的敏感 key（postData 用；深度封顶防过深/循环引用）。 */
function collectJsonKeys(value: unknown, hits: Set<string>, depth: number): void {
  if (depth > 4 || value === null || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    addIfSensitive(hits, k);
    collectJsonKeys(v, hits, depth + 1);
  }
}

/** console 文本 / 报错串：扫 `key=value` 形态。 */
export function scanTextSensitive(texts: string[]): string[] {
  const hits = new Set<string>();
  for (const text of texts) {
    TEXT_KEY_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEXT_KEY_RE.exec(text))) {
      const key = m[1];
      if (key) addIfSensitive(hits, key);
    }
  }
  return [...hits];
}

/** network：reqHeaders 的 key + postData（合法 JSON 时）的 key。 */
export function scanNetworkSensitive(entries: WebNetworkEntry[]): string[] {
  const hits = new Set<string>();
  for (const e of entries) {
    for (const k of Object.keys(e.reqHeaders)) addIfSensitive(hits, k);
    for (const k of Object.keys(e.resHeaders ?? {})) addIfSensitive(hits, k);
    if (e.postData) {
      try {
        collectJsonKeys(JSON.parse(e.postData), hits, 0);
      } catch { /* 非 JSON 的 postData 从简跳过 */ }
    }
    if (e.body) {
      try {
        collectJsonKeys(JSON.parse(e.body), hits, 0);
      } catch { /* 非 JSON body 从简跳过 */ }
    }
  }
  return [...hits];
}

/** localStorage：只测 key 名（值不碰）。 */
export function scanStorageSensitive(rows: [string, string][]): string[] {
  const hits = new Set<string>();
  for (const [k] of rows) addIfSensitive(hits, k);
  return [...hits];
}

/**
 * 过闸入口：local 直通、设置关闭直通；否则挂确认框，答复兑现 Promise。
 * confirmEnabled 由调用方读 settings.browser.envAnnotateConfirm 传入
 * （本模块不反向依赖 chatStore）。无命中也要出确认框 —— 语义是
 * 「工程环境数据外发确认」，检测命中只是附加提示。
 */
export function gateWebSend(req: {
  kind: WebSendKind;
  n: number;
  n2?: number;
  url: string;
  ownership: WebUrlOwnership;
  confirmEnabled: boolean;
  hits?: string[];
}): Promise<boolean> {
  if (req.ownership === 'local' || !req.confirmEnabled) return Promise.resolve(true);
  // 已有待确认框时旧请求按取消兑现（用户注意力已被新动作抢走），新请求顶替。
  useWebSendGateStore.getState().pending?.resolve(false);
  return new Promise<boolean>((resolve) => {
    useWebSendGateStore.setState({
      pending: {
        kind: req.kind,
        n: req.n,
        n2: req.n2 ?? 0,
        url: req.url,
        ownership: req.ownership as Exclude<WebUrlOwnership, 'local'>,
        hits: req.hits ?? [],
        resolve,
      },
    });
  });
}
