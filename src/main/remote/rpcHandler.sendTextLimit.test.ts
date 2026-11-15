/**
 * 手机端发送类文本**无产品级字数上限**的回归守卫（2026-09-28 用户裁定）。
 *
 * 背景：`session.send` / `goalSet` / `enqueue` / `steerQueued` 四个方法此前各自把
 * 入参文本卡在 `200_000` 字符，超限抛 `invalid_params: text too long`。手机端
 * `doSend` 的 catch 只识别 attachment 关键字，用户看到的是笼统的「发送失败，请重试」
 * —— 长文被整条拒收且无从得知原因。现口径：**去掉业务闸**，只留传输层护栏
 * （`MAX_SEND_TEXT_CHARS`，防整帧越过 relay ⇄ host 的 32MiB 解压后硬闸导致 1009 断连）。
 *
 * 本用例锁两件事：
 *   1. 旧上限（200k）不再是拒绝阈值 —— 20 万字符的正文必须被正常接收；
 *   2. 护栏仍然存在且**严格低于**传输层硬闸（32MiB），否则「干净的 RPC 报错」会
 *      退化成「用户看到掉线」。
 *
 * 不覆盖：真实 ws 帧超限的断连行为（由 `ws` 库保证，见 relayPayloadLimit.test.ts）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AppSettings, SessionMeta } from '@shared/types';
import { MAX_SEND_TEXT_CHARS, RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: 'D:/repo',
    chatMode: 'chat',
    modelId: 'gpt-x',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

/** 最小 RPC 替身：只保留发送链路真正碰到的面（可见性/忙碌判定/落账/投递）。 */
function makeRpc() {
  const announceUser = vi.fn();
  const prompt = vi.fn(async () => ({ delivered: true }));
  const sessions = {
    list: vi.fn(() => [metaOf('s1')]),
    require: vi.fn(() => metaOf('s1')),
    isUndoing: vi.fn(() => false),
    isDispatching: vi.fn(() => false),
    announceUser,
    prompt,
    autoTitleRemote: vi.fn(),
  };
  const rpc = new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', engineOrder: ['codex'], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: sessions as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: {
      push: vi.fn(),
      invalidateRuntime: vi.fn(),
      pushRuntimeFor: vi.fn(),
      promptEffort: vi.fn(() => undefined),
    } as never,
    webPush: {} as never,
    onSettingsChanged: vi.fn(),
  } as never);
  return { rpc, sessions };
}

const NONCE = 'n-0123456789ab';

describe('发送类文本无产品级字数上限', () => {
  it('★ 20 万字符正文不再被拒（旧 200_000 闸已删）', async () => {
    const { rpc, sessions } = makeRpc();
    const text = 'x'.repeat(200_000);
    await rpc.handle('session.send', { sessionId: 's1', text, nonce: NONCE }, ctx);
    // 必须原样落账，一字不差
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
    expect((sessions.prompt.mock.calls[0] as unknown as [string, string])[1].length).toBe(200_000);
  });

  it('★ 远超旧上限的长文（100 万字符）同样放行', async () => {
    const { rpc, sessions } = makeRpc();
    const text = 'y'.repeat(1_000_000);
    // nonce 必须换：sendInFlight 按 deviceId|sessionId|nonce 去重（120s TTL），
    // 复用同一个 nonce 会命中上一用例的缓存而不再落账。
    await rpc.handle('session.send', { sessionId: 's1', text, nonce: 'n-ffffffffffff' }, ctx);
    expect((sessions.prompt.mock.calls[0] as unknown as [string, string])[1].length).toBe(1_000_000);
  });

  it('护栏 + 附件体积（按字节）严格低于 relay ⇄ host 的 32MiB 单帧硬闸', () => {
    // 32MiB 硬闸见 resources/relay-server/relay.js 的 MAX_PAYLOAD 与
    // src/main/remote/relayLeg.ts 的 maxPayload（两处同口径，由 relayPayloadLimit.test.ts 守）。
    //
    // ⚠ 口径必须是**字节对字节**：MAX_SEND_TEXT_CHARS 计的是 JS `length`（UTF-16 码元），
    // 而硬闸计的是 UTF-8 字节。全中文 3 字节/码元 —— 拿字符数直接和 32MiB 比是假绿
    //（32M 字符中文 = 96MiB 必炸帧）。这里按 3 字节/码元 + 附件上限 5MB 折算。
    const textBytesWorst = MAX_SEND_TEXT_CHARS * 3;
    const attachmentBytes = 5 * 1024 * 1024;
    expect(textBytesWorst + attachmentBytes).toBeLessThan(32 * 1024 * 1024);
    // 同时必须远高于任何人工输入：8M 字符 ≈ 24MiB（全中文）仍留 8MiB 余量。
    expect(MAX_SEND_TEXT_CHARS).toBe(8 * 1024 * 1024);
  });

  it('空文本（且无附件）仍被拒 —— 去掉的是字数上限，不是非空校验', async () => {
    const { rpc } = makeRpc();
    await expect(rpc.handle('session.send', { sessionId: 's1', text: '   ', nonce: NONCE }, ctx)).rejects.toThrow(/invalid_params: text/);
  });
});
