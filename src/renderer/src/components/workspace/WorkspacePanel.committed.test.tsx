// @vitest-environment jsdom
/**
 * WorkspacePanel（桌面「变更」Tab）+ DiffView 的已提交 / 部分提交回归单测：
 * 1. 部分提交：头部展示「N 个待提交 · M 已提交」、仅计未提交行数；列表分「待提交」与可折叠「已提交」两区；
 *    已提交行隐藏接受/回退 hover 钮；批量按钮 Tooltip 明确说明仅作用于未提交文件；
 * 2. 全部已提交：头部展示「N 个变更已全部提交」、隐藏全部接受/全部回退按钮、平铺弱化已提交行；
 * 3. 点击已提交行打开 DiffView：展示「已提交」徽标并隐藏回退按钮；点击部分已提交行展示「部分已提交」chip 且保留回退按钮。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useToastStore } from '../../store/toastStore';
import { translate } from '../../i18n';
import WorkspacePanel from './WorkspacePanel';

const SID = 'sess-ws-committed';
const ROOT = '/repo/demo';

function mkEntry(name: string, over: Partial<SessionChangeEntry> = {}): SessionChangeEntry {
  return {
    path: `${ROOT}/${name}`,
    name,
    adds: 10,
    dels: 2,
    status: 'modified',
    sessions: 1,
    ...over,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionChangesList: vi.fn(async () => []),
    sessionChangesRevertSafety: vi.fn(async () => null),
    sessionChangesDiff: vi.fn(async (_sid: string, p: string) => ({
      path: p,
      before: 'old line\n',
      after: 'new line\n',
    })),
    sessionChangesAccept: vi.fn(async () => undefined),
    sessionChangesRevert: vi.fn(async () => ({ reverted: [], conflicts: [] })),
    sessionChangesUndoRevert: vi.fn(async () => []),
  };
  useChatStore.setState({
    sessions: [
      {
        id: SID,
        title: 'demo',
        cwd: ROOT,
        chatMode: 'work',
        engine: 'codex',
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as unknown as SessionMeta,
    ],
    workspaceViews: {},
    diffComments: {},
    pendingFilePreview: {},
    pendingChangePreview: {},
    fsEvents: {},
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function renderPanel(changes: SessionChangeEntry[]): Promise<void> {
  await act(async () => {
    root.render(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="changes"
        treeWidth={520}
        changes={changes}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );
  });
}

describe('WorkspacePanel 文件变更 Tab 提交态展示与交互', () => {
  it('部分提交：分组展示待提交与可折叠已提交，汇总仅计未提交行数，已提交行无回退/接受钮', async () => {
    const changes: SessionChangeEntry[] = [
      mkEntry('staged.ts', { adds: 5, dels: 1, gitState: 'staged' }),
      mkEntry('partial.ts', { adds: 7, dels: 2, gitState: 'partial' }),
      mkEntry('done.ts', { adds: 100, dels: 50, gitState: 'committed' }),
    ];
    await renderPanel(changes);

    expect(host.textContent).toContain('2 个待提交');
    expect(host.textContent).toContain('1 已提交');
    // 头部统计只汇总未提交（5+7=+12, 1+2=−3），不混入 done.ts 的 +100/−50
    const header = host.querySelector('.border-b.border-line')!;
    expect(header.textContent).toContain('+12');
    expect(header.textContent).toContain('\u22123');
    expect(header.textContent).not.toContain('+112');
    // 保留全部接受/全部回退
    expect(header.textContent).toContain(translate('wsAcceptAll'));
    expect(header.textContent).toContain(translate('wsRevertAll'));
    // 分组标题与中性微标
    expect(host.textContent).toContain('待提交 (2)');
    expect(host.textContent).toContain('已提交 (1)');
    expect(host.textContent).toContain('已暂存');
    expect(host.textContent).toContain('部分已提交');
    expect(host.textContent).toContain('done.ts');

    // 点击折叠「已提交 (1)」后收起 done.ts
    const toggleBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已提交 (1)'),
    )!;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    await act(async () => toggleBtn.click());
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('done.ts');
  });

  it('全部已提交：头部展示全部已提交并隐藏批量接受/回退钮；点开 DiffView 呈已提交徽标且无回退钮', async () => {
    const changes: SessionChangeEntry[] = [
      mkEntry('a.ts', { adds: 8, dels: 3, gitState: 'committed' }),
      mkEntry('b.ts', { adds: 2, dels: 0, gitState: 'committed' }),
    ];
    await renderPanel(changes);

    expect(host.textContent).toContain('2 个变更已全部提交');
    expect(host.textContent).not.toContain(translate('wsAcceptAll'));
    expect(host.textContent).not.toContain(translate('wsRevertAll'));
    // 不多套冗余分组头
    expect(host.textContent).not.toContain('已提交 (2)');

    // 点击 a.ts 打开 DiffView
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('a.ts'))!;
    await act(async () => rowBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const diffAside = host.querySelector('aside')!;
    expect(diffAside.textContent).toContain(translate('wsCommittedFile'));
    // DiffView 内无 RotateCcw 回退图标
    expect(diffAside.querySelector('.lucide-rotate-ccw')).toBeNull();

    // 模拟用户执行 git reset HEAD~1：清单刷新后 a.ts 退回 uncommitted，不关重开 DiffView 即恢复回退按钮
    await renderPanel([
      mkEntry('a.ts', { adds: 8, dels: 3, gitState: 'uncommitted' }),
      mkEntry('b.ts', { adds: 2, dels: 0, gitState: 'committed' }),
    ]);
    const diffAsideAfterReset = host.querySelector('aside')!;
    expect(diffAsideAfterReset.querySelector('.lucide-rotate-ccw')).not.toBeNull();
  });

  it('部分已提交文件点开 DiffView 展示「部分已提交」微标、累计改动轻提示条并保留回退按钮', async () => {
    const changes: SessionChangeEntry[] = [
      mkEntry('part.ts', { adds: 6, dels: 1, gitState: 'partial' }),
    ];
    await renderPanel(changes);

    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('part.ts'))!;
    await act(async () => rowBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const diffAside = host.querySelector('aside')!;
    expect(diffAside.textContent).toContain(translate('changesPartialChip'));
    expect(diffAside.textContent).toContain(translate('changesPartialTip'));
    expect(diffAside.querySelector('.lucide-rotate-ccw')).not.toBeNull();
  });

  it('批量回退被后端安全闸 fail-closed 拒绝时，弹出 warn Toast 并复位二次确认态', async () => {
    useToastStore.setState({ active: null });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.sessionChangesRevert = vi.fn(async () => {
      throw new Error("Error invoking remote method 'session:changes-revert': Error: 无法确认文件 Git 提交状态，已中止回退以保护已提交内容");
    });
    const changes: SessionChangeEntry[] = [mkEntry('a.ts', { adds: 3, dels: 1, gitState: 'uncommitted' })];
    await renderPanel(changes);

    const revertAllBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === translate('wsRevertAll'),
    )!;
    await act(async () => revertAllBtn.click());
    expect(revertAllBtn.textContent).toBe(translate('wsConfirmRevertAll'));

    await act(async () => {
      revertAllBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(revertAllBtn.textContent).toBe(translate('wsRevertAll'));
    expect(useToastStore.getState().active?.kind).toBe('warn');
    expect(useToastStore.getState().active?.message).toBe('无法确认文件 Git 提交状态，已中止回退以保护已提交内容');
  });
});
