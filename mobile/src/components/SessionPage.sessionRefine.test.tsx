/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

// vi.mock 被 Vitest 提升至静态 import 之前，工厂内需动态加载共享 mock 辅助模块
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from '../pages/SessionPage';
import { ToolStandalone } from './TurnParts';
import { ContextRing } from './SessionToolbar';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, SessionRuntimeView } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

describe('对话页与输入框精修验证', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
  });

  it('EditCard 采用 rounded-lg py-1.5 与柔和半透底衬 bg-bg-panel/35 border-line/45，彻底消除粗重方框感', async () => {
    const editMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'tc-edit-1',
      turnId: 1,
      title: 'edit src/test.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['src/test.ts'],
      changeKind: 'modify',
      additions: 5,
      deletions: 2,
    };

    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={editMsg} />);
    });

    const cardOuter = host.firstElementChild as HTMLElement;
    expect(cardOuter).not.toBeNull();
    expect(cardOuter.className).toContain('rounded-lg');
    expect(cardOuter.className).not.toContain('rounded-xl');
    expect(cardOuter.className).toContain('border-line/45');
    expect(cardOuter.className).toContain('bg-bg-panel/35');

    const btn = cardOuter.querySelector('button');
    expect(btn?.className).toContain('py-1.5');
    expect(btn?.className).toContain('px-2.5');

    await act(async () => root.unmount());
  });

  it('ContextRing 保持清晰闭合底环 var(--line) 与 2px 精致描边（避免高占用时像残缺 loading 圈）', async () => {
    const runtime: SessionRuntimeView = {
      usage: {
        used: 9400,
        size: 10000,
      },
      capabilities: {
        compact: true,
      },
    } as unknown as SessionRuntimeView;

    const root = createRoot(host);
    await act(async () => {
      root.render(<ContextRing sessionId="s1" runtime={runtime} busy={false} />);
    });

    const circles = host.querySelectorAll('svg circle');
    expect(circles).toHaveLength(2);

    const bgCircle = circles[0]!;
    expect(bgCircle.getAttribute('stroke-width')).toBe('2');
    expect(bgCircle.getAttribute('r')).toBe('6.5');
    expect(bgCircle.getAttribute('stroke')).toBe('var(--line)');

    const activeCircle = circles[1]!;
    expect(activeCircle.getAttribute('stroke-width')).toBe('2');
    expect(activeCircle.getAttribute('r')).toBe('6.5');

    await act(async () => root.unmount());
  });

  it('输入框胶囊：无桌面 Enter 文案、32px 同心圆钮、未输入中性灰底、TopRails 独立悬浮不削角', async () => {
    const now = 1_700_000_000_000;
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        { id: 's-comp', title: '测试输入框', engine: 'omp', status: 'idle', cwd: '/proj', updatedAt: now, createdAt: now } as never,
      ],
      queues: {
        's-comp': [{ id: 'q1', text: '待发消息', createdAt: now }] as never,
      },
    });
    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 's-comp', title: '测试输入框', engine: 'omp', status: 'idle', cwd: '/proj', modelId: 'gemini', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gemini', available: ['gemini'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: 0, items: [] });
      }
      if (method === 'session.changes') {
        return Promise.resolve([{ path: 'src/a.ts', status: 'modified', adds: 10, dels: 2, tracked: true }]);
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="s-comp" />);
    });
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 40);
      await promise;
    });

    const textarea = host.querySelector('textarea')!;
    expect(textarea).toBeTruthy();
    // 1. 纯净触屏占位符（不含桌面端 Enter 发送误导文案）+ 遵循契约 36 的 52px 保底比例
    expect(textarea.className).toContain('min-h-[52px]');
    expect(textarea.placeholder).toBe('输入消息…');
    expect(textarea.placeholder).not.toContain('Enter');

    // 2. 会话选项按钮采用矢量 SVG Plus 图标而非全角文本字符，且尺寸 32px（h-8 w-8）
    const moreBtn = host.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    expect(moreBtn.className).toContain('h-8 w-8');
    expect(moreBtn.querySelector('svg')).not.toBeNull();

    // 3. 发送按钮 32px 同心圆（h-8 w-8），空输入禁用态与桌面端完全统一采用 bg-accent + disabled:opacity-30
    const sendBtn = host.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    expect(sendBtn.className).toContain('h-8 w-8');
    expect(sendBtn.className).toContain('bg-accent');
    expect(sendBtn.className).toContain('disabled:opacity-30');
    // 4. 输入框外层始终保持完整四向 rounded-modal，TopRails 独立 mb-1.5 rounded-2xl 悬浮
    const composerCard = textarea.parentElement!;
    expect(composerCard.className).toContain('rounded-modal');
    const railContainer = host.querySelector('.rail-in') as HTMLElement | null;
    expect(railContainer).not.toBeNull();
    expect(railContainer!.className).toContain('mb-1.5');
    expect(railContainer!.className).toContain('rounded-[18px]');
    expect(railContainer!.className).not.toContain('-mb-px');

    await act(async () => root.unmount());
  });

  it('当会话存在 runtime.retry 但无真实行条时，严禁渲染空壳 TopRails 容器（根除输入框上方幽灵灰线）', async () => {
    const now = 1_700_000_000_000;
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        { id: 's-retry-clean', title: '测试干净重试会话', engine: 'deepseek', status: 'idle', cwd: '/proj', updatedAt: now, createdAt: now } as never,
      ],
      queues: {},
    });
    vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: 's-retry-clean', title: '测试干净重试会话', engine: 'deepseek', status: 'idle', cwd: '/proj', modelId: 'deepseek', createdAt: now, updatedAt: now });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'deepseek', available: ['deepseek'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          retry: { count: 1, max: 3, phase: 'exhausted' },
        });
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: 0, items: [] });
      }
      return Promise.resolve({});
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="s-retry-clean" />);
    });
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 40);
      await promise;
    });

    // 无真实行条时，TopRails 容器绝对不能存在于 DOM 中（消除 2px 灰线空壳）
    const railContainer = host.querySelector('.session-top-rails, .rail-in, .rail-out');
    expect(railContainer).toBeNull();

    await act(async () => root.unmount());
  });
});
