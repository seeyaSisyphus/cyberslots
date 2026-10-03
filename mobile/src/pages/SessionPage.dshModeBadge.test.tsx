/**
 * @vitest-environment jsdom
 *
 * SessionPage dsh 模式徽标：进入对话后必须能看出这一跑的是哪个 agent preset。
 *  - 模式是会话身份（引擎跑过首回合即锁死、本程序无事后切换入口），**手机端没有 hover**
 *    → 模式名必须外显成文字（不像分支徽标那样只进 aria-label）；
 *  - 清单（engine.settingsCatalog 的 dsh.presets）**后台**懒拉：未到时先显示 preset id，
 *    到达后升级为友好名，全程不阻塞渲染；
 *  - 非 dsh 会话、dsh 但 preset 尚未回填（legacy 会话）→ 不渲染（不拿设置默认值冒充）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

function seed(id: string, extra?: Partial<SessionSummary>): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'dsh',
        title: 'dsh 会话',
        updatedAt: 2000,
        ...extra,
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    runtimeBySession: {
      [id]: {
        models: { current: 'deepseek-official/deepseek-flash', available: ['deepseek-official/deepseek-flash'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

/** 模式徽标：只读 span（不是按钮），带 aria-label「模式: X」。 */
function modeBadge(host: HTMLElement): HTMLElement | null {
  return host.querySelector('[aria-label^="模式: "]');
}

describe('SessionPage dsh 模式徽标', () => {
  let host: HTMLDivElement;
  let presets: Array<{ id: string; label?: string; isDefault?: true }>;

  beforeEach(() => {
    presets = [
      // 真实 roster 形态：内置档不带 label（名字走 @shared/dshPresets 字典）。
      { id: 'standard', isDefault: true },
      { id: 'minimal' },
    ];
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: 0, items: [] };
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'deepseek-official/deepseek-flash', available: ['deepseek-official/deepseek-flash'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        };
      }
      if (method === 'engine.settingsCatalog') return { dsh: { models: [], presets } };
      return {};
    });
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
  });

  it('dsh 会话外显模式名文字（手机端无 hover，不能只进 aria-label）', async () => {
    seed('sess-dsh-1', { agentPreset: 'minimal' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-dsh-1" />);
    });

    const badge = modeBadge(host);
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain('极简模式');
    // 清单未到前显示的是裸 id，不该以 id 收场（这里是清单已回的稳态）
    expect(badge!.textContent).not.toBe('minimal');
    // 只读：不是按钮，点了也不该有副作用入口
    expect(badge!.tagName).toBe('SPAN');
    // 文字必须**真可见**：不接受 icon-only + aria-label / sr-only（手机端没有 hover，
    // 看不到就等于没有）。jsdom 的 textContent 抓不到视觉隐藏，故落到承载文字的 span 上查类名。
    const label = [...badge!.querySelectorAll('span')].find((s) => s.textContent?.includes('极简模式'));
    expect(label).toBeTruthy();
    expect(label!.className).not.toContain('sr-only');
    expect(label!.className).not.toContain('hidden');
    expect(badge!.getAttribute('aria-hidden')).not.toBe('true');

    await act(async () => root.unmount());
  });

  it('会话列表自带 preset 即触发清单懒拉（进入会话就能拿到友好名，且不阻塞首帧）', async () => {
    seed('sess-dsh-2', { agentPreset: 'standard' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-dsh-2" />);
    });

    expect(client.call).toHaveBeenCalledWith('engine.settingsCatalog', { force: false }, 60_000);
    expect(modeBadge(host)!.textContent).toContain('标准模式');

    await act(async () => root.unmount());
  });

  it('清单拿不到时不空白：先显示 preset id（后台升级，绝不挡住渲染）', async () => {
    vi.mocked(client.call).mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') {
        return { models: { current: 'x', available: ['x'] }, modes: { current: 'default', available: ['default'], planMode: false } };
      }
      if (method === 'engine.settingsCatalog') return { dsh: { models: [] } };
      return {};
    });
    seed('sess-dsh-3', { agentPreset: 'custom-preset' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-dsh-3" />);
    });

    expect(modeBadge(host)!.textContent).toContain('custom-preset');
    expect(modeBadge(host)!.querySelector('span.hidden')).toBeNull();

    await act(async () => root.unmount());
  });

  it('非 dsh 会话不渲染该徽标', async () => {
    seed('sess-dsh-4', { engine: 'kimi', agentPreset: 'minimal' } as Partial<SessionSummary>);
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-dsh-4" />);
    });

    expect(modeBadge(host)).toBeNull();

    await act(async () => root.unmount());
  });

  it('dsh 但 preset 尚未回填（legacy 会话）不渲染 —— 不拿设置默认值冒充', async () => {
    seed('sess-dsh-5');
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-dsh-5" />);
    });

    expect(modeBadge(host)).toBeNull();

    await act(async () => root.unmount());
  });
});
