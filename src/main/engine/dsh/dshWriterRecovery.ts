import { randomUUID } from 'node:crypto';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { dshRpc, sessionPromptArgs, type DshConnection, type DshRpcCall } from './protocol';

export async function queueDshPromptWithWriterRecovery(
  conn: DshConnection,
  sessionId: string,
  content: Array<Record<string, unknown>>,
  reclaim: () => Promise<number>,
  timeoutMs: number,
): Promise<DshRpcCall> {
  const args = sessionPromptArgs(randomUUID(), sessionId, 'queue', content);
  let call = await dshRpc(conn, 'session/prompt', args, timeoutMs);
  if (call.ok || 'transport' in call || call.error.code !== 'session/writer-held') return call;
  const reclaimed = await reclaim().catch((err: unknown) => {
    log.warn('dsh', 'orphan writer recovery failed', { sessionId }, err);
    return 0;
  });
  if (reclaimed === 0) return call;
  log.info('dsh', 'orphan writer reclaimed; retrying prompt once', { sessionId, reclaimed });
  call = await dshRpc(conn, 'session/prompt', args, timeoutMs);
  return call;
}

export function dshWriterHeldMessage(): string {
  return L(
    '会话正被另一个仍在运行的 DSH 实例占用。请关闭该实例后重试；若是异常退出残留，请结束旧 dsh web 进程，勿删除 session.lock',
    'This session is owned by another running DSH instance. Close that instance and retry; if it is left over from an abnormal exit, stop the old dsh web process instead of deleting session.lock',
  );
}

export function dshPromptErrorText(call: Extract<DshRpcCall, { ok: false }>): string {
  const message = 'transport' in call
    ? call.transport
    : call.error.code === 'session/writer-held'
      ? dshWriterHeldMessage()
      : call.error.message;
  return L(`发送失败: ${message}`, `Send failed: ${message}`);
}
