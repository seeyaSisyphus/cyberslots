/**
 * @vitest-environment jsdom
 *
 * 回归：中间层（二级）会话归档后，三级会话必须沿 parentId 链挂到最近存活祖先
 * （一级）下并保留缩进与导轨，严禁被提升为一级 root（层级塌陷）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RpcClientModule from '../rpc/client';

Object.assign(globalThis, {
  ResizeObserver: class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
});

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  class RpcClientMock {
    call = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.pendingSummary') return {};
      return {};
    });
    onEvent(): () => void {
      return () => undefined;
    }
    onState(): () => void {
      return () => undefined;
    }
    onRefresh(): () => void {
      return () => undefined;
    }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import HomePage from './HomePage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

function mk(id: string, title: string, parentId?: string): SessionSummary {
  return {
    id, engine: 'kimi', title, cwd: 'D:/repo/cyberslots', status: 'idle',
    chatMode: 'work', modelId: 'k1', permissionMode: 'default', planMode: false,
    pinned: false, updatedAt: Date.now(), parentId,
  } as SessionSummary;
}

const L1 = mk('L1', '一级会话');
const L2 = mk('L2', '二级会话', 'L1');
const L3 = mk('L3', '三级会话', 'L2');

describe('HomePage 归档中间层后的层级挂靠', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  const rowOf = (title: string): HTMLElement | null => {
    const card = Array.from(host.querySelectorAll<HTMLElement>('div.select-none.relative')).find(
      (el) => (el.textContent ?? '').includes(title),
    );
    let el: HTMLElement | null = card ?? null;
    while (el && !el.className.includes('pl-[')) el = el.parentElement;
    return el;
  };

  beforeEach(async () => {
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [L1, L2, L3],
      archivedSessions: [],
      approvals: [], notifications: [], crons: [], races: [], toast: null,
      sessionsLoaded: true, pendingMergeOnly: false, pendingMerge: null,
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshArchivedSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  it('归档二级会话后三级会话挂到一级会话下（缩进 + 导轨），而非退化为一级 root', async () => {
    expect(rowOf('二级会话')?.className).toContain('pl-[18px]');
    expect(rowOf('三级会话')?.className).toContain('pl-[34px]');

    await act(async () => {
      await useRemoteStore.getState().archiveSession('L2');
    });

    // 归档卡已离场，但子会话仍保持层级（depth=1 挂到一级会话下）
    expect(host.textContent).not.toContain('二级会话');
    expect(useRemoteStore.getState().archivedSessions.map((s) => s.id)).toEqual(['L2']);
    const row = rowOf('三级会话')!;
    expect(row.className).toContain('pl-[18px]');
    expect(row.querySelector('[aria-hidden]')).toBeTruthy();
  });
});
