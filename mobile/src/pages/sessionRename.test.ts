import { describe, expect, it, vi } from 'vitest';

import { submitRenameFlow } from './sessionRename';

type Deps = Parameters<typeof submitRenameFlow>[0];

function makeDeps(overrides: Partial<Deps> = {}) {
  const calls = {
    setRenaming: vi.fn(),
    setShowRename: vi.fn(),
    showToast: vi.fn(),
    renameSession: vi.fn(async () => true),
  };
  const deps: Deps = {
    text: '新标题',
    renaming: false,
    isZh: true,
    sessionId: 's1',
    ...calls,
    ...overrides,
  };
  return { deps, calls };
}

describe('submitRenameFlow', () => {
  it('成功才关闭弹层并提示成功', async () => {
    const { deps, calls } = makeDeps();
    await submitRenameFlow(deps);
    expect(calls.renameSession).toHaveBeenCalledWith('s1', '新标题');
    expect(calls.setShowRename).toHaveBeenCalledWith(false);
    expect(calls.showToast).toHaveBeenCalledWith('已重命名');
    expect(calls.setRenaming).toHaveBeenLastCalledWith(false);
  });

  it('失败保留弹层并只提示失败', async () => {
    const { deps, calls } = makeDeps({ renameSession: vi.fn(async () => false) });
    await submitRenameFlow(deps);
    expect(calls.setShowRename).not.toHaveBeenCalled();
    expect(calls.showToast).toHaveBeenCalledWith('重命名失败');
    expect(calls.showToast).not.toHaveBeenCalledWith('已重命名');
  });

  it('RPC 抛错按失败处理，不误报成功', async () => {
    const { deps, calls } = makeDeps({ renameSession: vi.fn(async () => { throw new Error('network'); }) });
    await submitRenameFlow(deps);
    expect(calls.setShowRename).not.toHaveBeenCalled();
    expect(calls.showToast).toHaveBeenCalledWith('重命名失败');
  });

  it('空输入或提交中不调用 RPC', async () => {
    const empty = makeDeps({ text: '   ' });
    await submitRenameFlow(empty.deps);
    expect(empty.calls.renameSession).not.toHaveBeenCalled();
    const busy = makeDeps({ renaming: true });
    await submitRenameFlow(busy.deps);
    expect(busy.calls.renameSession).not.toHaveBeenCalled();
  });
});
