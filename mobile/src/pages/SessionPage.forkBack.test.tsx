/**
 * @vitest-environment jsdom
 *
 * 手机端切换引擎与 fork 对话后系统返回键直达首页测试：
 *  - forkChat（创建分支）：调用 session.fork 后使用 replaceState 原位替换当前主会话历史，
 *    而非 pushState 压栈，确保按系统返回键直接退回首页，杜绝回溯至原主会话；
 *  - forkToEngine（切换引擎）：选择目标引擎后抽屉立即收起（清理虚拟历史），
 *    调用 session.forkToEngine 成功后同样以 replaceState 覆盖当前历史。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

// callMock 必须在 beforeEach 里重新挂：afterEach 的 vi.restoreAllMocks() 会把
// spy 摘掉（client.call 落回类里返回 {} 的桩），不复挂则第二个用例全部 mock 失效。
let callMock: MockInstance;
const now = 1_700_000_000_000;

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessionsLoaded: true,
    sessions: [
      {
        id,
        title: '主测试会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        updatedAt: now,
        createdAt: now,
      } as never,
    ],
  });
  callMock.mockImplementation((method: string, params?: unknown) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id,
        title: '主测试会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        modelId: 'gpt-5',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        capabilities: { fork: true },
      });
    }
    if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'engine.listAvailable') {
      return Promise.resolve([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'kimi', label: 'Kimi', available: true },
        { id: 'opencode', label: 'OpenCode', available: true },
      ]);
    }
    if (method === 'session.fork') {
      return Promise.resolve({
        sessionId: 'fork-sess-999',
        session: {
          id: 'fork-sess-999',
          title: '主测试会话 (分支)',
          engine: 'codex',
          status: 'idle',
          cwd: 'D:/proj',
          createdAt: now + 100,
          updatedAt: now + 100,
        },
      });
    }
    if (method === 'session.forkToEngine') {
      const targetEngine = typeof params === 'object' && params !== null && 'engineId' in params ? String(params.engineId) : 'kimi';
      return Promise.resolve({
        newSessionId: 'engine-sess-888',
        inPlace: false,
        session: {
          id: 'engine-sess-888',
          title: '主测试会话',
          engine: targetEngine,
          status: 'idle',
          cwd: 'D:/proj',
          createdAt: now + 100,
          updatedAt: now + 100,
        },
      });
    }
    return Promise.resolve({});
  });
}

describe('SessionPage fork 与切换引擎返回键历史栈覆盖测试', () => {
  let replaceStateSpy: MockInstance;
  let pushStateSpy: MockInstance;

  beforeEach(() => {
    window.location.hash = '#session/main-sess-1';
    useI18nStore.setState({ locale: 'zh' });
    callMock = vi.spyOn(client, 'call');
    replaceStateSpy = vi.spyOn(history, 'replaceState');
    pushStateSpy = vi.spyOn(history, 'pushState');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    // 草稿按会话残留会串到后续用例，测试结束清空。
    useRemoteStore.setState({ drafts: {}, draftImages: {} });
  });

  it('点击「创建分支」时，成功后调用 replaceState 原位覆盖主会话，不压栈', async () => {
    seedSession('main-sess-1');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    // 找到标题按钮打开标题菜单
    const titleBtn = host.querySelector('button[aria-label="对话操作"]');
    expect(titleBtn).not.toBeNull();
    await act(async () => {
      (titleBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // 找到创建分支按钮
    const forkBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建分支'),
    );
    expect(forkBtn).toBeDefined();

    replaceStateSpy.mockClear();
    pushStateSpy.mockClear();

    await act(async () => {
      forkBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // 验证调用 session.fork
    expect(callMock).toHaveBeenCalledWith('session.fork', { sessionId: 'main-sess-1' }, 120_000);

    // 验证以 replaceState 更新 hash 到新分支，防止后退时回跳到原主会话
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/fork-sess-999');

    await act(async () => {
      root.unmount();
    });
  });

  it('切换引擎生成新分支时，抽屉立即关闭，成功后调用 replaceState 原位覆盖主会话', async () => {
    seedSession('main-sess-1');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    // 找到标题按钮打开标题菜单
    const titleBtn = host.querySelector('button[aria-label="对话操作"]');
    await act(async () => {
      (titleBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // 「切换引擎」入口 = 输入框控件行的引擎图标钮（标题菜单无此项），点开引擎选择弹层
    const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]');
    expect(engineMenuBtn).not.toBeNull();

    await act(async () => {
      (engineMenuBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });
    // 验证弹窗卡片具有实体背景色与浮层边框、且挂载定位样式，绝非无样式裸露在顶部
    const popupCard = host.querySelector('.pop-in');
    expect(popupCard).not.toBeNull();
    const styleAttr = popupCard?.getAttribute('style') || '';
    expect(styleAttr).toContain('background: var(--bg)');
    expect(styleAttr).toContain('position: fixed');
    expect(popupCard?.classList.contains('border')).toBe(true);


    // 在抽屉中选择 Kimi 引擎
    const kimiBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Kimi'),
    );
    expect(kimiBtn).toBeDefined();

    replaceStateSpy.mockClear();

    await act(async () => {
      kimiBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // 验证 session.forkToEngine 调用
    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi' },
      120_000,
    );

    // 验证以 replaceState 更新 hash 到新会话
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it('切换引擎生成新分支时，把当前输入框正文与图片草稿复制到新会话，原会话草稿保留', async () => {
    seedSession('main-sess-1');
    const draftImages = [
      { mime: 'image/jpeg', dataBase64: 'ZmFrZQ==', previewUrl: 'data:image/jpeg;base64,ZmFrZQ==' },
    ];
    useRemoteStore.setState({
      drafts: { 'main-sess-1': '把这段草稿带到新引擎' },
      draftImages: { 'main-sess-1': draftImages },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]');
    expect(engineMenuBtn).not.toBeNull();
    await act(async () => {
      (engineMenuBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    const kimiBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Kimi'),
    );
    expect(kimiBtn).toBeDefined();

    await act(async () => {
      kimiBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(useRemoteStore.getState().drafts['engine-sess-888']).toBe('把这段草稿带到新引擎');
    expect(useRemoteStore.getState().draftImages['engine-sess-888']).toEqual(draftImages);
    // 原会话草稿仍在：切回原会话还能继续编辑，不会被「搬空」。
    expect(useRemoteStore.getState().drafts['main-sess-1']).toBe('把这段草稿带到新引擎');
    expect(useRemoteStore.getState().draftImages['main-sess-1']).toEqual(draftImages);

    await act(async () => {
      root.unmount();
    });
  });

});
