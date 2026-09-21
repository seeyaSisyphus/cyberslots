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
});
