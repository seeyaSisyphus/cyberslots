/**
 * ipcHandle — 主进程 IPC handler 的统一包装（全仓唯一实现）。
 *
 * 行为：handler 抛错一律记 error 日志（含通道名 + 入参摘要）后**原样回抛**渲染层
 * —— 任何 UI 操作失败都能在日志里定位到具体通道与调用形状。此前 `ipc.ts` 与
 * `remote/remoteIpc.ts` 各持一份，而 `webbrowser/WebBrowserService.ts` 的 68 个
 * handler 完全绕过包装，那些通道抛错时日志里查不到通道名（可观测性缺口）。
 *
 * 入参摘要的口径（**只记形状，不记正文**）：字段名全量保留（定位靠它），值按
 * 「可定位且不违规」处理 ——
 *  - ASCII 无空白的短串（id / 路径 / URL / 枚举）原样记，截断 200 字符；
 *  - 其余字符串（含 CJK 的正文、消息流）只记长度；
 *  - 数组记长度 + 前两项形状，嵌套深度封顶 3；
 *  - number / boolean 直记。
 * 密钥类字段名（password / secret / token / …）由 `log/logger` 的递归脱敏再兜一层，
 * 本函数不依赖它 —— 摘要阶段就已把长文本降级为长度。
 */

import { ipcMain } from 'electron';

import { log } from '../log/logger';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type IpcHandler = (e: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

/** 值可原样记的字段名（以这些词结尾 = 标识/路径/枚举类，日志规范明确允许）。 */
const IDENT_KEY = /(id|path|url|origin|dir|file|name|kind|mode|type|lang|channel|action|tier|scope|host|provider|engine)$/i;
/** 原样记的值：ASCII 可打印、无空白、长度上限 —— 正文（含空格的英文句、CJK）一律被排除。 */
const SCALAR_MAX = 200;
const ASCII_NO_SPACE = /^[\x21-\x7e]{1,200}$/;

/** 可作为定位线索的标量：返回原串，否则返回 undefined（调用方改记长度）。 */
function asLocator(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length > SCALAR_MAX) return undefined;
  return ASCII_NO_SPACE.test(value) ? value : undefined;
}

/** 只记长度（正文 / 密钥的兜底形态）。 */
function lenOnly(value: string): { len: number } {
  return { len: value.length };
}

/**
 * 对象 / 数组**内部**的值：字符串默认只记长度 —— 这是正文与密钥的防线
 * （只有字段名像标识/路径时才用 `locatorOrLen` 放行，见下）。
 */
function summarizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return lenOnly(value);
  if (typeof value !== 'object') return value;
  if (depth >= 3) return '<deep>';
  if (Array.isArray(value)) {
    // 数组元素多为 id 列表 → 走宽松的顶层口径（正文串仍会被降级为长度）。
    return { arr: value.length, head: value.slice(0, 2).map((v) => summarizeArg(v, depth + 1)) };
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (IDENT_KEY.test(key)) {
      out[key] = locatorOrLen(val, depth + 1);
      continue;
    }
    out[key] = summarizeValue(val, depth + 1);
  }
  return out;
}

/**
 * 标识名字段 / 裸串的宽松口径：ASCII 无空白短串原样，其余记长度。
 *
 * `depth` 必须由调用方透传（**不得归零**）：入参经 Electron structured clone
 * 而来，循环引用是真会到的形状，而标识名字段恰好是最容易成环的位置
 * （`a.url = b; b.url = a`）。归零会让环永远走不到封顶 → 摘要自身栈溢出，
 * 顶掉原始错误、日志也落不下来 —— 恰是本模块要防的事。
 */
function locatorOrLen(value: unknown, depth: number): unknown {
  if (typeof value !== 'string') return summarizeValue(value, depth);
  return asLocator(value) ?? lenOnly(value);
}

/** 顶层入参：裸串按宽松口径（多数是 id / 路径），对象逐字段判定。 */
function summarizeArg(arg: unknown, depth = 0): unknown {
  if (typeof arg === 'string') return locatorOrLen(arg, depth);
  return summarizeValue(arg, depth);
}

/** 入参摘要（仅失败路径调用，不进热路径）。 */
export function summarizeIpcArgs(args: unknown[]): unknown {
  return args.map((arg) => summarizeArg(arg));
}

/** 注册一个带统一错误日志（含通道名 + 入参摘要）的 invoke handler。`scope` 缺省 `ipc`。 */
export function handleIpc(
  channel: string,
  fn: IpcHandler,
  scope = 'ipc',
  summarize: (args: unknown[]) => unknown = summarizeIpcArgs,
): void {
  ipcMain.handle(channel, async (e, ...args) => {
    try {
      return await fn(e, ...args);
    } catch (err) {
      // err 原样交给 logger（不筛 Error）：`throw 'string'` 这类非 Error 抛值
      // 也要能落进 err 字段 —— logger 的 serializeErr 接受任意值，此前的
      // `instanceof Error` 筛法会把它们静默丢成 undefined。
      log.error(scope, 'handler failed', { channel, args: summarize(args) }, err);
      throw err;
    }
  });
}
