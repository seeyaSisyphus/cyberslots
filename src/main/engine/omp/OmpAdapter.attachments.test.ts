/**
 * OmpAdapter 附件分拣单测（非图片附件不再被静默丢弃）。
 *
 * 背景：OMP 的 `prompt` / `steer` RPC 只接受 `images`，没有文件块。此前适配器把
 * 非图片附件直接丢掉（只留一条 debug 日志），而 SessionManager 的文档文本提取
 * 只覆盖 `nativeExtensions` 之外的扩展名 —— 命中 native 名单的文档仍以原路径
 * 下发，于是 `.txt/.md/.csv/.json/代码` 在 OMP 上对模型完全不可见；纯文档消息
 * 还会被「空消息」红线直接拒绝。
 *
 * 本文件钉住：
 *   · 非图片路径 → `[附件] path` 注记进正文（与 SessionManager goal 通道同格式）；
 *   · 纯文档消息不再被判空（prompt 不抛错 / steer 返回 true）；
 *   · 声明为图片但读不出内联数据（缺失 / 超大 / 损坏）同样降级为注记，不消失；
 *   · 无正文且无附件仍被前置拦截（红线 8 不放松）。
 *
 * 破坏性自检：把 `partitionAttachments` 的 `else notes.push(...)` 删掉，前三条即红。
 *
 * 时间：**不用真实定时器**。`prompt` 在 `transport.request` 之前就建好
 * `pendingPrompt`，而假 transport 的 `request` 同步记录出站帧 —— 出站帧与收口
 * 句柄在调用返回时都已在位，无需 flush。
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeOmpSession,
  type FakeOmpSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { promptResultOk } from './fixtures/rpcSamples';

const sessions: FakeOmpSession[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

async function makeAdapter() {
  const session = createFakeOmpSession();
  sessions.push(session);
  await session.start();
  return session;
}

describe('OmpAdapter 非图片附件 → 路径注记', () => {
  it('纯文档（无正文）：不再被判空，逐条注记 `[附件] path` 下发', async () => {
    const s = await makeAdapter();
    const p = s.adapter.prompt('', ['/tmp/需求规格.pdf', '/tmp/notes.md']);

    const frame = s.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('[附件] /tmp/需求规格.pdf\n[附件] /tmp/notes.md');
    expect(frame.images).toBeUndefined();

    s.emitFrame(promptResultOk(String(frame.id)));
    await p;
  });

  it('正文 + 文档：注记追加在正文之后（先诉求后路径）', async () => {
    const s = await makeAdapter();
    const p = s.adapter.prompt('看下这份表', ['/tmp/报价.xlsx']);

    const frame = s.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('看下这份表\n[附件] /tmp/报价.xlsx');

    s.emitFrame(promptResultOk(String(frame.id)));
    await p;
  });

  it('声明为图片但读不出内联数据（文件缺失）：降级为注记，而不是静默消失', async () => {
    const s = await makeAdapter();
    const p = s.adapter.prompt('', ['/tmp/not-there.png']);

    const frame = s.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('[附件] /tmp/not-there.png');
    expect(frame.images).toBeUndefined();

    s.emitFrame(promptResultOk(String(frame.id)));
    await p;
  });

  it('无正文且无附件：仍被前置拦截（红线 8 不放松）', async () => {
    const s = await makeAdapter();
    await expect(s.adapter.prompt('   ')).rejects.toThrow();
    expect(s.requests.some((r) => r.type === 'prompt')).toBe(false);
  });
});

describe('OmpAdapter steer 非图片附件 → 路径注记', () => {
  it('纯文档 steer：不再返回 false，注记随 message 下发', async () => {
    const s = await makeAdapter();
    s.emitFrame({ type: 'agent_start' });
    const ok = await s.adapter.steer('', ['/tmp/spec.txt']);

    expect(ok).toBe(true);
    const frame = s.requests.find((r) => r.type === 'steer')!;
    expect(frame.message).toBe('[附件] /tmp/spec.txt');
  });

  it('正文 + 文档 steer：正文在前、注记在后', async () => {
    const s = await makeAdapter();
    s.emitFrame({ type: 'agent_start' });
    const ok = await s.adapter.steer('换个方向', ['/tmp/a.json']);

    expect(ok).toBe(true);
    const frame = s.requests.find((r) => r.type === 'steer')!;
    expect(frame.message).toBe('换个方向\n[附件] /tmp/a.json');
  });

  it('无正文且无附件：仍返回 false（不下发命令）', async () => {
    const s = await makeAdapter();
    expect(await s.adapter.steer('   ')).toBe(false);
    expect(s.requests.some((r) => r.type === 'steer')).toBe(false);
  });
});
