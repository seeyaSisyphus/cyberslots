/**
 * rpcErrorMessage  RPC 错误的手机端可读文案。
 * method_not_found（-32601）通常表示桌面主机还在跑旧版本：手机端不无限转圈，
 * 给出明确升级/重启提示。
 *
 * 原因码映射：主进程 fs.* 系列用**英文原因码**表达失败原因（file_not_found /
 * path_not_absolute / no_workspace / path_outside_workspace / file_unavailable …），
 * 这些码直接显示给用户毫无意义（实测：点开 AI 正文里的相对引用，预览错误条上写着
 * `path_not_absolute`）。这里把已知码翻成词典文案，未知码才回落原文 —— 原文仍保留
 * 在返回值里可作诊断线索，但已知码一律不再裸露。
 *
 * 带 `{path}` 的键：失败提示必须点出**是哪个引用**失败。只给一句「找不到该文件」时，
 * 用户无从区分「引用写错了 / 文件被删了」与「解析功能又坏了」（实测困惑点）。
 */
import { RpcError } from './client';
import { translate, type MobileMsgKey } from '../i18n';

/** 已知原因码 → 词典键（键必须在 mobile/src/i18n 四处齐备，契约 206）。 */
const REASON_KEYS: Record<string, MobileMsgKey> = {
  file_not_found: 'fileOpenNotFound',
  path_not_absolute: 'fileOpenUnavailable',
  path_outside_workspace: 'fileOpenOutsideWorkspace',
  no_workspace: 'fileOpenUnavailable',
  file_unavailable: 'fileOpenUnavailable',
  file_too_large: 'htmlPreviewTooLarge',
};

function errorDataPath(err: unknown): string | undefined {
  if (!(err instanceof RpcError) || typeof err.data !== 'object' || err.data === null) return undefined;
  const path = (err.data as { path?: unknown }).path;
  return typeof path === 'string' && path ? path : undefined;
}

/**
 * @param params 词典占位符（如 `{ path }`）。键本身不含该占位符时无害。
 */
export function rpcErrorMessage(
  err: unknown,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  if (err instanceof RpcError && err.code === -32601) {
    return translate('desktopTooOld');
  }
  const msg = err instanceof Error ? err.message : '';
  if (!msg) return fallback;
  // 主进程的 message 形如 `file_not_found` 或 `invalid_params: xxx`；按整串与尾段各试一次。
  const key = REASON_KEYS[msg] ?? REASON_KEYS[msg.slice(msg.lastIndexOf(':') + 1).trim()];
  if (key) {
    const dataPath = errorDataPath(err);
    const resolvedParams = dataPath && params?.path === undefined ? { ...params, path: dataPath } : params;
    const text = translate(key, resolvedParams);
    // 缺键或缺少路径参数时宁可给调用方兜底文案，也不把键名或 {path} 直接抛给用户。
    return text === key || text.includes('{path}') ? fallback : text;
  }
  return msg;
}
