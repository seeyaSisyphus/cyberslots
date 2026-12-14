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
import { resetUiPreferenceStoreForTest } from '../../store/uiPreferenceStore';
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
  resetUiPreferenceStoreForTest();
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
    fsRead: vi.fn(async (p: string) => ({ path: p, text: 'const a = 1;\n', truncated: false, ext: 'ts' })),
    fsTree: vi.fn(async () => [{ name: 'a.ts', path: `${ROOT}/a.ts`, dir: false }]),
    fsExists: vi.fn(async () => true),
    fsWatch: vi.fn(async () => undefined),
    gitBaseContent: vi.fn(async () => ({ base: 'const a = 0;\n', status: 'M' })),
    onFsFileChanged: vi.fn(() => () => {}),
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
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function renderPanel(
  changes: SessionChangeEntry[],
  treeWidth = 520,
  opts?: { loading?: boolean; nonce?: number; settledSeq?: number; onRefresh?: () => void; tab?: 'files' | 'changes' },
): Promise<void> {
  await act(async () => {
    root.render(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab={opts?.tab ?? 'changes'}
        treeWidth={treeWidth}
        changes={changes}
        changesLoading={opts?.loading ?? false}
        changesNonce={opts?.nonce ?? 0}
        changesSettledSeq={opts?.settledSeq}
        onRefreshChanges={opts?.onRefresh ?? (() => undefined)}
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

    const diffAside = host.querySelector('[data-workspace-pane="diff"]')!;
    expect(diffAside.textContent).toContain(translate('wsCommittedFile'));
    // DiffView 内无 RotateCcw 回退图标
    expect(diffAside.querySelector('.lucide-rotate-ccw')).toBeNull();

    // 模拟用户执行 git reset HEAD~1：清单刷新后 a.ts 退回 uncommitted，不关重开 DiffView 即恢复回退按钮
    await renderPanel([
      mkEntry('a.ts', { adds: 8, dels: 3, gitState: 'uncommitted' }),
      mkEntry('b.ts', { adds: 2, dels: 0, gitState: 'committed' }),
    ]);
    const diffAsideAfterReset = host.querySelector('[data-workspace-pane="diff"]')!;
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

    const diffAside = host.querySelector('[data-workspace-pane="diff"]')!;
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

  it('已忽略分组（1A/2A/3A）：并存时默认折叠、不计入批量操作、点击 untracked 忽略行直达文件预览，点击 tracked 忽略行展示 DiffView 提示条', async () => {
    const requestFilePreview = vi.fn(async () => ({ ok: true as const, path: `${ROOT}/.env.local` }));
    useChatStore.setState({
      requestFilePreview: requestFilePreview as unknown as ReturnType<typeof useChatStore.getState>['requestFilePreview'],
    });
    const changes: SessionChangeEntry[] = [
      mkEntry('done.ts', { adds: 10, dels: 2, gitState: 'committed' }),
      mkEntry('.env.local', { adds: 0, dels: 0, tracked: false, gitState: 'ignored' }),
      mkEntry('secret.txt', { adds: 3, dels: 1, gitState: 'ignored' }),
    ];
    await renderPanel(changes);

    // 已提交 + 已忽略：保持全已提交态并隐藏批量操作按钮
    expect(host.textContent).toContain('1 个变更已全部提交');
    expect(host.textContent).toContain('2 已忽略');
    expect(host.textContent).not.toContain(translate('wsAcceptAll'));
    expect(host.textContent).not.toContain(translate('wsRevertAll'));

    // 「已忽略 (2)」默认折叠（3A）
    const ignoredToggle = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已忽略 (2)'),
    )!;
    expect(ignoredToggle).not.toBeUndefined();
    expect(ignoredToggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('.env.local');

    // 展开后点击 untracked .env.local → 打开文件预览
    await act(async () => ignoredToggle.click());
    expect(ignoredToggle.getAttribute('aria-expanded')).toBe('true');
    const envBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('.env.local'))!;
    await act(async () => envBtn.click());
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/.env.local`, undefined);

    // 点击 tracked secret.txt（场景③）→ 打开 DiffView 并展示已忽略提示条且保留单文件回退按钮
    const secretBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('secret.txt'))!;
    await act(async () => secretBtn.click());
    await act(async () => {
      await Promise.resolve();
    });
    const diffAside = host.querySelector('[data-workspace-pane="diff"]')!;
    expect(diffAside.textContent).toContain(translate('changesIgnoredChip'));
    expect(diffAside.textContent).toContain(translate('changesIgnoredTip'));
    expect(diffAside.querySelector('.lucide-rotate-ccw')).not.toBeNull();
  });

  it('全忽略态：头部展示「N 个已忽略文件变更」，无批量按钮与假 +0/−0，直接平铺列表', async () => {
    const changes: SessionChangeEntry[] = [
      mkEntry('.env.local', { adds: 0, dels: 0, tracked: false, gitState: 'ignored' }),
    ];
    await renderPanel(changes);

    expect(host.textContent).toContain('1 个已忽略文件变更');
    expect(host.textContent).not.toContain(translate('wsAcceptAll'));
    expect(host.textContent).not.toContain(translate('wsRevertAll'));
    expect(host.textContent).not.toContain('已忽略 (1)');
    expect(host.textContent).not.toContain('+0');
    expect(host.textContent).toContain('.env.local');
  });

  it('P1-3 强跟无基线文件（tracked:false, gitState:uncommitted）：不渲染伪 +0/−0、无回退钮、保留接受钮，点击直达文件预览而非伪 Diff', async () => {
    const requestFilePreview = vi.fn(async () => ({ ok: true as const, path: `${ROOT}/.env.example` }));
    useChatStore.setState({
      requestFilePreview: requestFilePreview as unknown as ReturnType<typeof useChatStore.getState>['requestFilePreview'],
    });
    const changes: SessionChangeEntry[] = [
      mkEntry('.env.example', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' }),
    ];
    await renderPanel(changes);

    expect(host.textContent).toContain('.env.example');
    expect(host.textContent).not.toContain('+0');
    expect(host.querySelector('.lucide-rotate-ccw')).toBeNull();
    expect(host.querySelector('.lucide-check')).not.toBeNull();

    const fileBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('.env.example'))!;
    expect(fileBtn).not.toBeUndefined();
    await act(async () => fileBtn.click());
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/.env.example`, undefined);
    // 只有列表本体一个 aside，未打开 DiffView 侧栏，也未调用 sessionChangesDiff
    expect(host.querySelectorAll('aside')).toHaveLength(1);
    expect((window as unknown as { cyberslots: { sessionChangesDiff: ReturnType<typeof vi.fn> } }).cyberslots.sessionChangesDiff).not.toHaveBeenCalled();
  });

  it('P1-2 桌面硬闸：外部编辑卡点击 tracked:false 文件与 Diff 打开后在途翻转为 tracked:false 均绝不挂载 DiffView 并自动切文件预览', async () => {
    const requestFilePreview = vi.fn(async () => ({ ok: true as const, path: `${ROOT}/.env.example` }));
    useChatStore.setState({
      requestFilePreview: requestFilePreview as unknown as ReturnType<typeof useChatStore.getState>['requestFilePreview'],
    });
    const diffMock = (window as unknown as { cyberslots: { sessionChangesDiff: ReturnType<typeof vi.fn> } }).cyberslots
      .sessionChangesDiff;

    // 1. 外部编辑卡通过 pendingChangePreview 指向 tracked:false 文件 → 绝不挂载 DiffView，直达文件预览
    const untrackedChanges: SessionChangeEntry[] = [
      mkEntry('.env.example', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' }),
    ];
    useChatStore.setState({
      pendingChangePreview: { [SID]: { path: `${ROOT}/.env.example`, nonce: 1 } },
    });
    await renderPanel(untrackedChanges);
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/.env.example`, undefined);
    expect(diffMock).not.toHaveBeenCalled();
    expect(host.querySelectorAll('aside')).toHaveLength(1);

    // 2. 先以 tracked:true 打开 DiffView，随后在途刷新清单将该文件翻转为 tracked:false → 立即卸载 DiffView 并切文件预览
    requestFilePreview.mockClear();
    diffMock.mockClear();
    await renderPanel([mkEntry('flip.ts', { adds: 4, dels: 1, gitState: 'uncommitted' })]);
    const flipBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('flip.ts'))!;
    await act(async () => flipBtn.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffMock).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('aside')).toHaveLength(2);

    // 在途翻转为 tracked:false
    await renderPanel([mkEntry('flip.ts', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' })]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelectorAll('aside')).toHaveLength(1);
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/flip.ts`, undefined);
  });

  it('P1-4 桌面外部编辑卡门禁：changesLoading=false 且 matched=undefined 时绝不短暂挂载 DiffView，待刷新就绪后再按结果裁决', async () => {
    const requestFilePreview = vi.fn(async () => ({ ok: true as const, path: `${ROOT}/.env.local` }));
    useChatStore.setState({
      requestFilePreview: requestFilePreview as unknown as ReturnType<typeof useChatStore.getState>['requestFilePreview'],
    });
    const diffMock = (window as unknown as { cyberslots: { sessionChangesDiff: ReturnType<typeof vi.fn> } }).cyberslots
      .sessionChangesDiff;
    const onRefresh = vi.fn();

    // 1. 清单已就绪（loading=false）但尚未包含 .env.local：点编辑卡后必须延后挂载，零 sessionChangesDiff
    const initialChanges: SessionChangeEntry[] = [];
    useChatStore.setState({
      pendingChangePreview: { [SID]: { path: `${ROOT}/.env.local`, nonce: 1 } },
    });
    await renderPanel(initialChanges, 520, { loading: false, nonce: 0, settledSeq: 1, onRefresh });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(diffMock).not.toHaveBeenCalled();
    expect(requestFilePreview).not.toHaveBeenCalled();
    expect(host.querySelectorAll('aside')).toHaveLength(1);

    // 刷新就绪（settledSeq=2）且返回 tracked:false → 直接切文件预览，全程零 sessionChangesDiff
    await renderPanel(
      [mkEntry('.env.local', { adds: 0, dels: 0, tracked: false, gitState: 'ignored' })],
      520,
      { loading: false, nonce: 1, settledSeq: 2, onRefresh },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffMock).not.toHaveBeenCalled();
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/.env.local`, undefined);
    expect(host.querySelectorAll('aside')).toHaveLength(1);

    // 2. 刷新就绪后仍缺失（ghost.env 不在变更清单内）→ 切文件预览，不挂载伪 DiffView
    requestFilePreview.mockClear();
    useChatStore.setState({
      pendingChangePreview: { [SID]: { path: `${ROOT}/ghost.env`, nonce: 2 } },
    });
    await renderPanel([], 520, { loading: false, nonce: 1, settledSeq: 2, onRefresh });
    expect(diffMock).not.toHaveBeenCalled();
    expect(requestFilePreview).not.toHaveBeenCalled();
    await renderPanel([], 520, { loading: false, nonce: 2, settledSeq: 3, onRefresh });
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffMock).not.toHaveBeenCalled();
    expect(requestFilePreview).toHaveBeenCalledWith(SID, `${ROOT}/ghost.env`, undefined);

    // 3. 刷新就绪后命中真实 tracked 文件 real.ts → 延后阶段零调用，就绪后正常挂载 DiffView
    requestFilePreview.mockClear();
    useChatStore.setState({
      pendingChangePreview: { [SID]: { path: `${ROOT}/real.ts`, nonce: 3 } },
    });
    await renderPanel([], 520, { loading: false, nonce: 2, settledSeq: 3, onRefresh });
    expect(diffMock).not.toHaveBeenCalled();
    await renderPanel(
      [mkEntry('real.ts', { adds: 3, dels: 1, gitState: 'uncommitted' })],
      520,
      { loading: false, nonce: 3, settledSeq: 4, onRefresh },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffMock).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('aside')).toHaveLength(2);
    expect(requestFilePreview).not.toHaveBeenCalled();
  });

  it('窄栏与 Diff 展开态：顶栏锁定单行省略不换行、精简副文案并保留 Tip 完整摘要', async () => {
    const changes: SessionChangeEntry[] = [
      mkEntry('staged.ts', { adds: 5, dels: 1, gitState: 'staged' }),
      mkEntry('partial.ts', { adds: 3, dels: 2, gitState: 'partial' }),
      mkEntry('done.ts', { adds: 40, dels: 10, gitState: 'committed' }),
      mkEntry('local.env', { adds: 1, dels: 0, gitState: 'ignored' }),
    ];
    await renderPanel(changes, 520);

    // 宽态下展示完整多段汇总
    const header = host.querySelector('[data-changes-header]')!;
    const summaryEl = header.querySelector('[data-changes-summary]')!;
    expect(summaryEl.textContent).toContain('2 个待提交');
    expect(summaryEl.textContent).toContain('1 已提交');
    expect(summaryEl.textContent).toContain('1 已忽略');

    // 点开 diff（detailOpen=true，右栏收窄到 ~240px）：切紧凑文案且单行截断，不被撑成两行
    const rowBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('staged.ts'))!;
    await act(async () => rowBtn.click());
    await act(async () => {
      await Promise.resolve();
    });

    const compactHeader = host.querySelector('[data-changes-header]')!;
    const compactSummary = compactHeader.querySelector('[data-changes-summary]')!;
    expect(compactHeader.className).toContain('min-h-[39px]');
    expect(compactHeader.className).toContain('min-w-0');
    expect(compactSummary.className).toContain('min-w-0');
    expect(compactSummary.className).toContain('truncate');
    expect(compactSummary.textContent).toBe('2 个待提交');
    expect(compactSummary.textContent).not.toContain('1 已提交');
    expect(compactHeader.textContent).toContain('+8');
    expect(compactHeader.textContent).toContain('\u22123');

    // 悬停摘要弹出 Tip 展示被精简的完整汇总
    vi.useFakeTimers();
    await act(async () => {
      compactSummary.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain('2 个待提交');
    expect(tooltip?.textContent).toContain('1 已提交');
    expect(tooltip?.textContent).toContain('1 已忽略');
    vi.useRealTimers();
  });

  it('未开 Diff 但面板拖窄时（< 400px）：全已提交/常规态切短文案，批量按钮图标化并支持二次确认', async () => {
    const revertSpy = vi.fn(async () => ({ reverted: ['a.ts'], conflicts: [] }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.sessionChangesRevert = revertSpy;

    // 1. 全部已提交窄态：展示「2 已提交」而非长句「2 个变更已全部提交」
    await renderPanel(
      [
        mkEntry('a.ts', { adds: 4, dels: 1, gitState: 'committed' }),
        mkEntry('b.ts', { adds: 2, dels: 0, gitState: 'committed' }),
      ],
      240,
    );
    expect(host.querySelector('[data-changes-summary]')?.textContent).toBe('2 已提交');

    // 2. 待提交窄态：标题用「2 个变更」，全部接受/回退切图标钮并保留二段确认
    await renderPanel(
      [
        mkEntry('a.ts', { adds: 4, dels: 1, gitState: 'uncommitted' }),
        mkEntry('b.ts', { adds: 2, dels: 0, gitState: 'uncommitted' }),
      ],
      240,
    );
    expect(host.querySelector('[data-changes-summary]')?.textContent).toBe(
      translate('wsChangesCompactCount', { n: 2 }),
    );
    const acceptIconBtn = host.querySelector(`button[aria-label="${translate('wsAcceptAll')}"]`) as HTMLButtonElement;
    const revertIconBtn = host.querySelector(`button[aria-label="${translate('wsRevertAll')}"]`) as HTMLButtonElement;
    expect(acceptIconBtn).not.toBeNull();
    expect(revertIconBtn).not.toBeNull();
    expect(acceptIconBtn.textContent).toBe('');
    expect(revertIconBtn.textContent).toBe('');

    await act(async () => revertIconBtn.click());
    const confirmIconBtn = host.querySelector(
      `button[aria-label="${translate('wsConfirmRevertAll')}"]`,
    ) as HTMLButtonElement;
    expect(confirmIconBtn).not.toBeNull();
    await act(async () => {
      confirmIconBtn.click();
      await Promise.resolve();
    });
    expect(revertSpy).toHaveBeenCalledWith(SID, undefined, false);
  });
});


describe('WorkspacePanel 窄态单栏切换与状态保活', () => {
  it('变更清单收窄宽度从真实 key cs.changesWidthPreview 读回并夹紧到面板区间', async () => {
    localStorage.setItem('cs.changesWidthPreview', '300');
    const path = `${ROOT}/a.ts`;
    useChatStore.setState({ workspaceViews: { [SID]: { diff: { path, external: false } } } });
    await renderPanel([mkEntry('a.ts')], 700);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const list = host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
    expect(parseFloat(list.style.width)).toBe(300);
  });

  it('files < 384px：单栏隐藏分割线，列表 width:0 且保持挂载；切列表/点文件/拖宽恢复双栏且不写宽度设置', async () => {
    const path = `${ROOT}/a.ts`;
    useChatStore.setState({
      settings: { language: 'zh', panelDefaultWidth: 777, treeMiniWidth: 240 } as never,
      workspaceViews: { [SID]: { file: { path } } },
    });
    const settingsBefore = JSON.stringify(useChatStore.getState().settings);
    const dockWidthsBefore = localStorage.getItem('cs.rightPanelWidths.v1');

    await renderPanel([], 383, { tab: 'files' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const preview = host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')!;
    const list = host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
    expect(preview.dataset.paneMode).toBe('single');
    expect(list.dataset.paneMode).toBe('single');
    expect(host.querySelector('[data-workspace-divider]')).toBeNull();
    expect(list.style.width).toBe('0px');
    expect(list.className).toContain('overflow-clip');
    expect(list.classList.contains('hidden')).toBe(false);
    expect(list.getAttribute('aria-hidden')).toBe('true');
    expect(preview.style.width).toBe('383px');
    expect(preview.className).toContain('overflow-clip');

    // 预览顶栏 → 文件树：列表恢复全宽，预览 width:0 但组件仍挂载（草稿/展开态不丢）。
    const showList = preview.querySelector<HTMLButtonElement>('button[data-action="show-list"]')!;
    expect(showList).toBeTruthy();
    await act(async () => showList.click());
    expect(list.style.width).toBe('383px');
    expect(preview.style.width).toBe('0px');
    expect(preview.getAttribute('aria-hidden')).toBe('true');
    expect(list.getAttribute('aria-hidden')).toBeNull();

    // 列表顶栏回切钮 → 预览。
    const back = list.querySelector<HTMLButtonElement>(`button[aria-label="${translate('wsBackToPreview')}"]`)!;
    expect(back).toBeTruthy();
    await act(async () => back.click());
    expect(preview.style.width).toBe('383px');
    expect(list.style.width).toBe('0px');

    // 再次切到列表后点击文件行（即使打开同一文件）也必须回到预览。
    await act(async () => preview.querySelector<HTMLButtonElement>('button[data-action="show-list"]')!.click());
    const fileRow = Array.from(list.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.includes('a.ts'))!;
    expect(fileRow).toBeTruthy();
    await act(async () => fileRow.click());
    expect(preview.style.width).toBe('383px');
    expect(list.style.width).toBe('0px');

    // 跨过阈值拉宽：自动恢复双栏与分割线，详情和列表均可见。
    await renderPanel([], 500, { tab: 'files' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const widePreview = host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')!;
    const wideList = host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
    expect(widePreview.dataset.paneMode).toBe('split');
    expect(wideList.dataset.paneMode).toBe('split');
    expect(host.querySelector('[data-workspace-divider]')).toBeTruthy();
    expect(parseFloat(wideList.style.width)).toBeGreaterThan(0);
    expect(parseFloat(widePreview.style.width)).toBeGreaterThan(0);
    expect(wideList.getAttribute('aria-hidden')).toBeNull();

    expect(JSON.stringify(useChatStore.getState().settings)).toBe(settingsBefore);
    expect(localStorage.getItem('cs.rightPanelWidths.v1')).toBe(dockWidthsBefore);
  });

  it('changes < 404px：DiffView 单栏切换与列表保活同构生效', async () => {
    const path = `${ROOT}/a.ts`;
    useChatStore.setState({
      workspaceViews: { [SID]: { diff: { path, external: false } } },
    });
    await renderPanel([mkEntry('a.ts')], 403);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const diff = host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')!;
    const list = host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
    expect(diff.dataset.paneMode).toBe('single');
    expect(diff.style.width).toBe('403px');
    expect(list.style.width).toBe('0px');
    expect(list.className).toContain('overflow-clip');
    expect(host.querySelector('[data-workspace-divider]')).toBeNull();

    await act(async () => diff.querySelector<HTMLButtonElement>('button[data-action="diff-show-list"]')!.click());
    expect(list.style.width).toBe('403px');
    expect(diff.style.width).toBe('0px');
    const back = list.querySelector<HTMLButtonElement>(`button[aria-label="${translate('wsBackToDiff')}"]`)!;
    expect(back).toBeTruthy();
    await act(async () => back.click());
    expect(diff.style.width).toBe('403px');
    expect(list.style.width).toBe('0px');
  });
});
