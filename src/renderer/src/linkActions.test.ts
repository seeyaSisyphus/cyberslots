// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useToastStore } from './store/toastStore';
import { reportFileResolutionFailure } from './linkActions';

describe('linkActions 失败反馈契约', () => {
  const sessionAppendNoteMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    useToastStore.setState({ active: null });
    sessionAppendNoteMock.mockClear();
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      sessionAppendNote: sessionAppendNoteMock,
      openIn: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(() => {
    useToastStore.setState({ active: null });
    delete (window as unknown as { cyberslots?: unknown }).cyberslots;
  });

  it('★ 在工作区内找不到文件：触发 showToast 警告，严禁调用 sessionAppendNote 持久化到会话消息流', () => {
    reportFileResolutionFailure('s-1', {
      ok: false,
      reason: 'not-found',
      sessionId: 's-1',
      rawPath: '~/.config/opencode/opencode.json',
    });

    const active = useToastStore.getState().active;
    expect(active).not.toBeNull();
    expect(active?.message).toContain('在工作区内找不到文件：~/.config/opencode/opencode.json');
    expect(active?.kind).toBe('warn');

    // 绝对不调用主进程 sessionAppendNote（不写 messages.jsonl）
    expect(sessionAppendNoteMock).not.toHaveBeenCalled();
  });

  it('文件在工作区外：触发 showToast 警告且零持久化', () => {
    reportFileResolutionFailure('s-1', {
      ok: false,
      reason: 'outside-workspace',
      sessionId: 's-1',
      rawPath: '/etc/passwd',
    });

    const active = useToastStore.getState().active;
    expect(active?.message).toContain('文件不在当前工作区内：/etc/passwd');
    expect(active?.kind).toBe('warn');
    expect(sessionAppendNoteMock).not.toHaveBeenCalled();
  });

  it('非工作区会话：触发 showToast 警告且零持久化', () => {
    reportFileResolutionFailure('s-1', {
      ok: false,
      reason: 'not-work',
      sessionId: 's-1',
      rawPath: 'foo.ts',
    });

    const active = useToastStore.getState().active;
    expect(active?.message).toBe('该会话不是工作台模式，无法打开本地文件');
    expect(sessionAppendNoteMock).not.toHaveBeenCalled();
  });

  it('无会话时同样优雅触发 showToast', () => {
    reportFileResolutionFailure(undefined, {
      ok: false,
      reason: 'no-session',
      sessionId: undefined,
      rawPath: 'foo.ts',
    });

    const active = useToastStore.getState().active;
    expect(active?.message).toBe('没有可用的会话，无法打开本地文件');
    expect(sessionAppendNoteMock).not.toHaveBeenCalled();
  });
});
