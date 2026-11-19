/**
 * `approval.respond` 的**显式 null = 取消该提问**契约（2026-10-02）。
 *
 * 背景：桌面走 IPC（`ipc.ts` 直接透传 `optionId: undefined`），手机走 RPC ——
 * 而 `undefined` 在 JSON 里会**丢字段**，旧校验 `else if (!(card.isQuestion && note))`
 * 会把手机端的取消判成 `invalid_params: optionId required`，即手机端**无法表达取消**。
 * 现按 `'optionId' in params` 放行提问卡的显式 null（该判据能区分「显式 null」与
 * 「字段缺失」——两者反序列化后都是 null）。
 *
 * 两条不变量：
 *   1. 提问卡显式 null → 放行并落到适配器（各引擎 `!optionId` 分支 = 整批取消）；
 *   2. **审批卡**显式 null → 拒收。桌面审批卡刻意不设取消入口（审批必须明确
 *      「允许/拒绝」，不替用户做沉默的拒绝决定），RPC 不能开这个后门。
 *   3. 提问卡**字段缺失**且无 note → 仍拒收（不能把老客户端的畸形请求当成取消）。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  writeMobileLogs: vi.fn(),
  writeRendererLogs: vi.fn(),
}));

import { RpcHandler } from './rpcHandler';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'r1:c', deviceId: 'dev', deviceName: 'Mi14Ultra' };

/** 记录 answerPermission 的实参（= 校验通过后真正下发给适配器的载荷）。 */
const answered: Array<{ sessionId: string; requestId: string; optionId?: unknown; note?: unknown }> = [];

function handlerWith(card: Record<string, unknown> | undefined): RpcHandler {
  const tracker = { get: () => card };
  const sessions = {
    answerPermission: (sessionId: string, requestId: string, optionId?: unknown, note?: unknown) => {
      answered.push({ sessionId, requestId, optionId, note });
    },
  };
  const notifications = { markReadForRequest: vi.fn() };
  return new RpcHandler({ sessions, tracker, notifications } as never);
}

const QUESTION_CARD = {
  sessionId: 's1',
  requestId: 'q1',
  isQuestion: true,
  options: [{ optionId: 'skip', name: '跳过', kind: 'reject_once' }],
};
const APPROVAL_CARD = {
  sessionId: 's1',
  requestId: 'p1',
  isQuestion: false,
  options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
};

async function respond(h: RpcHandler, params: Record<string, unknown>): Promise<unknown> {
  return h.handle('approval.respond', params, ctx);
}

describe('approval.respond · 显式 null = 取消该提问', () => {
  it('★ 提问卡显式 null 放行，且**原样**落到适配器（undefined = 整批取消）', async () => {
    answered.length = 0;
    const res = (await respond(handlerWith(QUESTION_CARD), { sessionId: 's1', requestId: 'q1', optionId: null })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(answered).toHaveLength(1);
    expect(answered[0]!.optionId, 'null 必须归一为 undefined，适配器靠 `!optionId` 判取消').toBeUndefined();
  });

  it('★ 审批卡显式 null **拒收**（不替用户做沉默的拒绝决定）', async () => {
    answered.length = 0;
    await expect(
      respond(handlerWith(APPROVAL_CARD), { sessionId: 's1', requestId: 'p1', optionId: null }),
    ).rejects.toThrow(/optionId required/);
    expect(answered, '拒收时不得下发').toHaveLength(0);
  });

  it('★ 提问卡**字段缺失**且无 note 仍拒收（不把畸形请求当成取消）', async () => {
    answered.length = 0;
    await expect(
      respond(handlerWith(QUESTION_CARD), { sessionId: 's1', requestId: 'q1' }),
    ).rejects.toThrow(/optionId required/);
    expect(answered).toHaveLength(0);
  });

  it('回归：提问卡带合法 optionId 照常放行；未知 optionId 仍拒收', async () => {
    answered.length = 0;
    const h = handlerWith(QUESTION_CARD);
    const ok = (await respond(h, { sessionId: 's1', requestId: 'q1', optionId: 'skip' })) as { ok: boolean };
    expect(ok.ok).toBe(true);
    expect(answered[0]!.optionId).toBe('skip');
    await expect(respond(h, { sessionId: 's1', requestId: 'q1', optionId: '不存在' })).rejects.toThrow(/unknown optionId/);
  });

  it('★ allowFreeText:false 的提问卡带 note 时拒绝并返回 free_text_not_supported，不调 answerPermission；allowFreeText:true 正常放行', async () => {
    answered.length = 0;
    const hDisallow = handlerWith({
      ...QUESTION_CARD,
      allowFreeText: false,
    });
    await expect(
      respond(hDisallow, { sessionId: 's1', requestId: 'q1', optionId: null, note: 'custom text' }),
    ).rejects.toThrow(/free_text_not_supported/);
    expect(answered).toHaveLength(0);

    const hAllow = handlerWith({
      ...QUESTION_CARD,
      allowFreeText: true,
    });
    const res = (await respond(hAllow, {
      sessionId: 's1',
      requestId: 'q1',
      optionId: null,
      note: 'custom text',
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(answered).toHaveLength(1);
    expect(answered[0]!.note).toBe('custom text');
  });
});
