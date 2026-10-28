/**
 * @vitest-environment jsdom
 *
 * 手机端＋菜单权限入口：Pi 等单档权限引擎不渲染无效选择器；隐藏权限行
 * 不得连坐 Plan / Goal 等独立模式开关。三档引擎仍可打开完整权限列表。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { EngineId } from '../rpc/protocol';
import type { SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;
const roots: Root[] = [];

function seedSession(id: string, engine: EngineId, runtime?: Partial<SessionRuntimeView>): void {
  useRemoteStore.setState({
    sessions: [
      { id, title: '测试会话', engine, status: 'idle', cwd: '/tmp/proj', updatedAt: now, createdAt: now } as never,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine, status: 'idle', cwd: '/tmp/proj', modelId: 'model', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'model', available: ['model'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        capabilities: { goal: true, steer: true, fork: true, compact: true },
        ...runtime,
      });
    }
    if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    return Promise.resolve({});
  });
}

async function mountAndOpenMore(id: string): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SessionPage sessionId={id} />);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  const moreButton = Array.from(document.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === '会话选项',
  )!;
  await act(async () => { moreButton.click(); });
}

describe('SessionPage · 权限入口可见性', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockClear();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('Pi 单档权限不渲染权限行', async () => {
    seedSession('s-pi-single-mode', 'pi', { capabilities: { goal: false, steer: true, fork: true, compact: true } });
    await mountAndOpenMore('s-pi-single-mode');

    expect(document.body.textContent).not.toContain('权限模式');
  });

  it('隐藏单档权限不连坐 Plan 与 Goal 独立开关', async () => {
    seedSession('s-independent-modes', 'codex');
    await mountAndOpenMore('s-independent-modes');

    expect(document.body.textContent).not.toContain('权限模式');
    expect(document.body.textContent).toContain('计划模式');
    expect(document.body.textContent).toContain('目标模式');
  });

  it('三档引擎保留权限行，并可展开完整列表', async () => {
    seedSession('s-three-modes', 'codex', {
      modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
    });
    await mountAndOpenMore('s-three-modes');

    const permissionLabel = Array.from(document.querySelectorAll('span')).find((s) => s.textContent === '权限模式');
    expect(permissionLabel).toBeTruthy();
    const trigger = permissionLabel!.closest('div.flex.items-center')!.querySelector('button')!;
    await act(async () => { trigger.click(); });
    expect(document.body.textContent).toContain('手动审批');
    expect(document.body.textContent).toContain('全自动');
    expect(document.body.textContent).toContain('YOLO');
  });
});
