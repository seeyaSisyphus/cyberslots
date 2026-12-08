// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from './store/chatStore';
import { useConfirmStore } from './store/confirmStore';
import { useToastStore } from './store/toastStore';
import { activateLocalFileLink, activateWebLink, reportFileResolutionFailure } from './linkActions';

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

  it('K5: urlOpenPreference=ask 仅在用户选择内置浏览器时才回调 onInternalOpen 切入会话', async () => {
    const webOpen = vi.fn().mockResolvedValue({ ok: true });
    const openIn = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      sessionAppendNote: sessionAppendNoteMock,
      webOpen,
      openIn,
    };
    const workSession = {
      id: 's-1',
      engine: 'kimi',
      title: 's-1',
      cwd: '/repo',
      workspaceRoots: ['/repo'],
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 0,
      updatedAt: 0,
      pinned: false,
    };
    useChatStore.setState({
      sessions: [workSession as never],
      rightPanels: {},
      webViews: {},
      settings: { language: 'zh', browser: { urlOpenPreference: 'ask' } } as never,
    } as never);

    const onInternalOpen = vi.fn();
    activateWebLink(
      's-1',
      'https://example.com/docs',
      { altKey: false, ctrlKey: false, metaKey: false },
      { onInternalOpen },
    );
    // 三态弹窗未作答前不提前切走页面
    expect(onInternalOpen).not.toHaveBeenCalled();

    // 选择系统浏览器 -> 不回调 onInternalOpen
    useConfirmStore.getState().answer('secondary');
    await Promise.resolve();
    await Promise.resolve();
    expect(onInternalOpen).not.toHaveBeenCalled();
    expect(openIn).toHaveBeenCalledWith('browser', 'https://example.com/docs');

    // 再点一次选择内置浏览器 -> 回调 onInternalOpen('s-1') 并打开面板
    activateWebLink(
      's-1',
      'https://example.com/docs',
      { altKey: false, ctrlKey: false, metaKey: false },
      { onInternalOpen },
    );
    useConfirmStore.getState().answer('confirm');
    await Promise.resolve();
    await Promise.resolve();
    expect(onInternalOpen).toHaveBeenCalledWith('s-1');
    expect(webOpen).toHaveBeenCalledWith('s-1', 'https://example.com/docs');
  });

  it('K6: 本地文件按实际打开动作而非单纯 Ctrl 修饰决定是否回调 onInternalOpen', async () => {
    const openIn = vi.fn().mockResolvedValue(undefined);
    const fsResolve = vi.fn(async (_sid: string, raw: string) => `/repo/${raw}`);
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      sessionAppendNote: sessionAppendNoteMock,
      openIn,
      fsResolve,
      webOpen: vi.fn().mockResolvedValue({ ok: true }),
    };
    const workSession = {
      id: 's-1',
      engine: 'kimi',
      title: 's-1',
      cwd: '/repo',
      workspaceRoots: ['/repo'],
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 0,
      updatedAt: 0,
      pinned: false,
    };
    useChatStore.setState({
      sessions: [workSession as never],
      pendingFilePreview: {},
      settings: { language: 'zh', browser: { urlOpenPreference: 'ask' } } as never,
    } as never);

    // 1. Ctrl+Click .ts 回落文件预览面板 -> 必须触发 onInternalOpen
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    const onInternalOpen = vi.fn();
    activateLocalFileLink(
      's-1',
      { path: 'src/index.ts', rawReference: 'src/index.ts' },
      { altKey: false, ctrlKey: true, metaKey: false },
      { onInternalOpen },
    );
    await tick();
    expect(onInternalOpen).toHaveBeenCalledWith('s-1');

    // 2. Alt+Click .pdf 走系统浏览器 -> 不应触发 onInternalOpen
    onInternalOpen.mockClear();
    activateLocalFileLink(
      's-1',
      { path: 'docs/report.pdf', rawReference: 'docs/report.pdf' },
      { altKey: true, ctrlKey: false, metaKey: false },
      { onInternalOpen },
    );
    await tick();
    expect(openIn).toHaveBeenCalledWith('browser', '/repo/docs/report.pdf');
    expect(onInternalOpen).not.toHaveBeenCalled();

    // 3. 工作区外绝对路径普通点击走资源管理器 -> 不应触发 onInternalOpen
    openIn.mockClear();
    onInternalOpen.mockClear();
    activateLocalFileLink(
      's-1',
      { path: '/etc/hosts', rawReference: '/etc/hosts' },
      { altKey: false, ctrlKey: false, metaKey: false },
      { onInternalOpen },
    );
    expect(openIn).toHaveBeenCalledWith('explorer', '/etc/hosts');
    expect(onInternalOpen).not.toHaveBeenCalled();
  });
});
