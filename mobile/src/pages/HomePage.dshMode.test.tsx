/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage, { clearCreateCacheForTest } from './HomePage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
function makeSession(id: string): SessionSummary {
  return {
    id,
    title: 'DSH 会话',
    engine: 'dsh',
    cwd: 'D:\\repo\\alpha',
    status: 'idle',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
  } as SessionSummary;
}

describe('HomePage 新建对话 DSH 模式一体化附翼测试', () => {
  let host: HTMLDivElement;
  let createParams: Record<string, unknown> | null;

  /** 模式生效态只看 Segmented 的 aria-pressed（说明小字已于 2026-11-03 移除）。 */
  function presetPressed(label: string): boolean {
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
      | HTMLButtonElement
      | undefined;
    return btn?.getAttribute('aria-pressed') === 'true';
  }

  beforeEach(() => {
    createParams = null;
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'dsh', label: 'DeepSeek Harness', available: true },
        ];
      }
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'engine.settingsCatalog') {
        return {
          dsh: {
            presets: [
              // 真实 roster 形态：内置档不带 label（名字走 @shared/dshPresets 字典）。
              { id: 'standard', isDefault: true },
              { id: 'minimal' },
            ],
          },
        };
      }
      if (method === 'session.create') {
        createParams = (params ?? {}) as Record<string, unknown>;
        return { sessionId: 'sess-dsh-1', session: makeSession('sess-dsh-1') };
      }
      return {};
    });
    localStorage.clear();
    clearCreateCacheForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      toast: null,
      sessionsLoaded: true,
      settings: { engineDefaults: {} } as never,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    localStorage.clear();
    clearCreateCacheForTest();
    vi.restoreAllMocks();
  });

  async function openCreateSheet(): Promise<Root> {
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    const fab = host.querySelector('button[aria-label="新建对话"]') as HTMLButtonElement | null;
    expect(fab).not.toBeNull();
    await act(async () => {
      fab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    return root;
  }

  async function click(el: Element | null): Promise<void> {
    expect(el).not.toBeNull();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  it('未选择 dsh 时，不展示模式附翼', async () => {
    const root = await openCreateSheet();

    // 默认或选中 codex
    const codexBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Codex') ?? null;
    if (codexBtn) await click(codexBtn);

    // 模式标签与预设项不应该展开在 DOM 中
    expect(host.textContent).not.toContain('标准模式');
    expect(host.textContent).not.toContain('极简模式');

    await act(async () => root.unmount());
  });

  it('选择 dsh 时，模式附翼展开，且与引擎选择器位于同一个一体化卡片容器内', async () => {
    await openCreateSheet();

    // 切换到 DSH（空间敏感网格采用短名）
    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    expect(dshBtn).not.toBeNull();
    await click(dshBtn);

    // 模式标签与预设选项出现
    const standardBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '标准模式') ?? null;
    const minimalBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '极简模式') ?? null;
    expect(standardBtn).not.toBeNull();
    expect(minimalBtn).not.toBeNull();

    // 验证一体化卡片归属：dshBtn 和 standardBtn 位于同一个包含 rounded-2xl 的外层卡片容器中
    const engineCard = dshBtn!.closest('.rounded-2xl');
    expect(engineCard).not.toBeNull();
    expect(engineCard!.contains(standardBtn!)).toBe(true);
    expect(engineCard!.textContent).toContain('模式');

  });

  it('选择具体模式后新建对话，session.create 携带对应的 agentPreset', async () => {
    const root = await openCreateSheet();

    // 切换到 DSH
    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    expect(dshBtn).not.toBeNull();
    await click(dshBtn);
    // 点击切换到极简模式
    const minimalBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '极简模式') ?? null;
    expect(minimalBtn).not.toBeNull();
    await click(minimalBtn);

    // 点击 Chat 直建
    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) ?? null;
    expect(chatBtn).not.toBeNull();
    await click(chatBtn);

    expect(createParams).not.toBeNull();
    expect(createParams!.engineId).toBe('dsh');
    expect(createParams!.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });

  it('从 dsh 切换到其他引擎后，附翼收拢且新建对话不携带 agentPreset', async () => {
    const root = await openCreateSheet();

    // 先选 DSH
    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    expect(dshBtn).not.toBeNull();
    expect([...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '标准模式')).not.toBeNull();

    // 再切回 codex
    const codexBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Codex') ?? null;
    await click(codexBtn);

    // 点击 Chat 直建
    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) ?? null;
    await click(chatBtn);

    expect(createParams).not.toBeNull();
    expect(createParams!.engineId).toBe('codex');
    expect(createParams!.agentPreset).toBeUndefined();

    await act(async () => root.unmount());
  });

  it('设置默认 minimal 与 roster 默认 standard 不一致：附翼显示 minimal，新建携带 minimal', async () => {
    useRemoteStore.setState({ settings: { engineDefaults: { dsh: { agentPreset: 'minimal' } } } as never });
    const root = await openCreateSheet();

    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    expect(dshBtn).not.toBeNull();
    await click(dshBtn);

    // 设置默认值在 roster 内 → 滑块高亮它（而不是 roster isDefault 的 standard）
    expect(presetPressed('极简模式')).toBe(true);
    expect(presetPressed('标准模式')).toBe(false);

    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) ?? null;
    await click(chatBtn);

    expect(createParams).not.toBeNull();
    expect(createParams!.engineId).toBe('dsh');
    expect(createParams!.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });

  it('用户手选 standard 不被设置默认 minimal 覆盖，新建携带手选值', async () => {
    useRemoteStore.setState({ settings: { engineDefaults: { dsh: { agentPreset: 'minimal' } } } as never });
    const root = await openCreateSheet();

    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    await click(dshBtn);
    expect(presetPressed('极简模式')).toBe(true);

    const standardBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '标准模式') ?? null;
    expect(standardBtn).not.toBeNull();
    await click(standardBtn);
    expect(presetPressed('标准模式')).toBe(true);

    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) ?? null;
    await click(chatBtn);

    expect(createParams).not.toBeNull();
    expect(createParams!.agentPreset).toBe('standard');

    await act(async () => root.unmount());
  });

  it('设置默认不在 roster（cordis 未发布）→ 显示与新建都落回 roster 默认 standard', async () => {
    useRemoteStore.setState({ settings: { engineDefaults: { dsh: { agentPreset: 'cordis' } } } as never });
    const root = await openCreateSheet();

    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH') ?? null;
    await click(dshBtn);

    expect(presetPressed('标准模式')).toBe(true);
    expect(presetPressed('极简模式')).toBe(false);

    const chatBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Chat')) ?? null;
    await click(chatBtn);

    expect(createParams).not.toBeNull();
    expect(createParams!.agentPreset).toBe('standard');

    await act(async () => root.unmount());
  });
});
