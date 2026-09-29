/**
 * @vitest-environment jsdom
 *
 * 草稿持久化裁剪回归：persist partialize 按插入顺序保留最近 10 个会话草稿。
 * setDraft 更新既有键时必须把该键挪到对象末尾——否则「更晚首次写入」的其他会话
 * 会把刚编辑好的草稿挤出持久化集合，页面重载/OS 拉起后草稿即"丢失"（用户现象：
 * 识别文字没回写到输入框，重载后更看不到）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from './remoteStore';

describe('remoteStore 草稿持久化裁剪', () => {
  beforeEach(() => {
    useRemoteStore.setState({ drafts: {}, draftFiles: {} });
  });

  it('setDraft 更新既有键须挪到末尾，保证按"最近写入"裁剪持久化', () => {
    const { setDraft } = useRemoteStore.getState();
    setDraft('s-a', 'A');
    setDraft('s-b', 'B');
    setDraft('s-a', 'A2');

    expect(Object.keys(useRemoteStore.getState().drafts)).toEqual(['s-b', 's-a']);
  });

  it('超过 10 个会话草稿时，刚更新的旧会话草稿必须留在持久化集合内', () => {
    const { setDraft } = useRemoteStore.getState();
    for (let i = 0; i < 11; i += 1) setDraft(`s-${i}`, `内容${i}`);
    // 更新最早写入的会话：若键顺序不动，它会被 .slice(-10) 裁掉（重载即丢）
    setDraft('s-0', '更新后的内容');

    const partialize = useRemoteStore.persist.getOptions().partialize;
    expect(partialize).toBeTruthy();
    const persisted = partialize!(useRemoteStore.getState()) as { drafts: Record<string, string> };

    expect(Object.keys(persisted.drafts)).toHaveLength(10);
    expect(persisted.drafts['s-0']).toBe('更新后的内容');
  });

  it('★ 超长草稿整条不持久化，但绝不裁剪内容（内存里始终是全量）', () => {
    const { setDraft } = useRemoteStore.getState();
    // 刚好在上限内：必须原样持久化（证明上限本身不裁剪）
    const withinLimit = 'a'.repeat(200_000);
    setDraft('s-ok', withinLimit);
    // 超限：整条跳过持久化，而不是存一份被砍掉尾巴的残稿
    const tooLong = 'b'.repeat(200_001);
    setDraft('s-huge', tooLong);

    const partialize = useRemoteStore.persist.getOptions().partialize;
    const persisted = partialize!(useRemoteStore.getState()) as { drafts: Record<string, string> };

    expect(persisted.drafts['s-ok']).toBe(withinLimit);
    expect(persisted.drafts['s-ok']).toHaveLength(200_000);
    // 关键回归：超限草稿要么完整、要么不在持久化集合里 —— 绝不能是「半截」
    expect(persisted.drafts['s-huge']).toBeUndefined();
    // 内存草稿不受影响：本次会话内仍可正常编辑/发送
    expect(useRemoteStore.getState().drafts['s-huge']).toBe(tooLong);
  });
});
