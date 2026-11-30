/**
 * @vitest-environment jsdom
 *
 * WorkspaceFilesSheet（移动端变更 Tab + ChangeDiffView）提交态单测：
 * 1. Tab 角标只计待处理（非 accepted 且非 committed），全部已提交时不显示待办数字；
 * 2. 部分提交时展示「待提交 (U)」含细粒度微标（已暂存/部分已提交/已忽略）+ 可折叠「已提交 (C)」；
 * 3. 全部已提交时展示完成摘要 + 平铺弱化卡片；点击进 ChangeDiffView 展示「已提交」徽标。
 */
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../../i18n';
import { WorkspaceFilesSheet } from './WorkspaceFilesSheet';
import { client, useRemoteStore } from '../../store/remoteStore';
import type { RemoteSessionChangeEntry, SafeSessionMeta } from '../../rpc/protocol';

const ROOT = '/workspace/project';
const META: SafeSessionMeta = {
  id: 'sess-mobile-committed',
  title: '测试会话',
  engine: 'codex',
  chatMode: 'work',
  modelId: 'gpt-4',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  status: 'idle',
  cwd: ROOT,
  workspaceRoots: [ROOT],
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

beforeEach(() => {
  vi.restoreAllMocks();
  useRemoteStore.setState({ sessions: [] });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function mkEntry(name: string, over: Partial<RemoteSessionChangeEntry> = {}): RemoteSessionChangeEntry {
  return {
    path: `${ROOT}/${name}`,
    name,
    adds: 4,
    dels: 1,
    status: 'modified',
    sessions: 1,
    ...over,
  };
}

describe('WorkspaceFilesSheet 移动端变更 Tab 提交态展示', () => {
  it('部分提交：Tab 角标只计待提交数，列表分「待提交」与可折叠「已提交」两区并显示细粒度微标', async () => {
    const entries: RemoteSessionChangeEntry[] = [
      mkEntry('staged.ts', { gitState: 'staged' }),
      mkEntry('partial.ts', { gitState: 'partial' }),
      mkEntry('done.ts', { gitState: 'committed' }),
    ];
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') return entries;
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-partial"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    const text = document.body.textContent ?? '';
    // Tab 角标为 2（排除已提交的 done.ts），且待提交分组头展示未提交行数汇总（4+4=+8, 1+1=−2）
    expect(text).toContain('变更 2');
    expect(text).toContain('待提交 (2)');
    expect(text).toContain('+8');
    expect(text).toContain('\u22122');
    expect(text).toContain('已提交 (1)');
    expect(text).toContain('已暂存');
    expect(text).toContain('部分已提交');
    expect(text).toContain('done.ts');

    // 点击折叠「已提交 (1)」收起 done.ts
    const toggle = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已提交 (1)'),
    )!;
    await act(async () => toggle.click());
    expect(document.body.textContent ?? '').not.toContain('done.ts');

    // 点击部分已提交文件进入 ChangeDiffView：展示轻提示告知为本会话累计改动
    const partialCard = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('partial.ts'),
    )!;
    await act(async () => partialCard.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toContain('本会话累计改动');
  });

  it('从文件 Tab 打开时，通过 externalChanges 同步渲染准确的「变更」Tab 待办角标', async () => {
    const entries: RemoteSessionChangeEntry[] = [
      mkEntry('a.ts', { gitState: 'uncommitted' }),
      mkEntry('b.ts', { gitState: 'committed' }),
    ];
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return [];
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-files-badge"
          meta={META}
          refreshKey={1}
          initialTab="files"
          externalChanges={entries}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    const tabBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('变更'),
    )!;
    expect(tabBtn.textContent?.trim()).toBe('变更 1');
  });

  it('全部已提交：Tab 不显示待办数字，展示完成提示，点进 ChangeDiffView 展示「已提交」徽标', async () => {
    const entries: RemoteSessionChangeEntry[] = [
      mkEntry('a.ts', { gitState: 'committed' }),
      mkEntry('b.ts', { gitState: 'committed' }),
    ];
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') return entries;
      if (method === 'session.changesDiff') return { path: `${ROOT}/a.ts`, before: 'v1\n', after: 'v2\n' };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-all-committed"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    const tabBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('变更'),
    )!;
    expect(tabBtn.textContent?.trim()).toBe('变更');
    expect(document.body.textContent ?? '').toContain('2 个变更已全部提交');

    const card = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('a.ts'))!;
    await act(async () => card.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toContain('已提交');
  });

  it('移动端 ChangeDiffView 在途刷新保留未改动行展开态，且最后一条变更消失时自动关闭 Diff 详情', async () => {
    const entries: RemoteSessionChangeEntry[] = [mkEntry('only.ts', { gitState: 'partial' })];
    const longBefore = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n');
    const longAfter = `line-1-changed\n${Array.from({ length: 19 }, (_, i) => `line-${i + 2}`).join('\n')}`;
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesDiff') return { path: `${ROOT}/only.ts`, before: longBefore, after: longAfter };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return entries;
    });

    const onRequestRefresh = vi.fn(async () => entries);
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-diff-keep"
          meta={META}
          refreshKey="1"
          initialTab="changes"
          externalChanges={entries}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    const card = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('only.ts'))!;
    await act(async () => card.click());
    await act(async () => {
      await Promise.resolve();
    });
    const gapBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('行未改动'),
    )!;
    await act(async () => gapBtn.click());
    expect(document.body.textContent ?? '').toContain('line-15');

    // 在途刷新 refreshKey 变化后，展开的未改动行仍保持展开
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-diff-keep"
          meta={META}
          refreshKey="2"
          initialTab="changes"
          externalChanges={entries}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toContain('line-15');

    // 最后一条变更消失（externalChanges 变为空数组）→ 自动关闭 ChangeDiffView 回到列表空态
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-diff-keep"
          meta={META}
          refreshKey="3"
          initialTab="changes"
          externalChanges={[]}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').not.toContain('line-15');
    expect(document.body.textContent ?? '').toContain('暂无');
  });

  it('changesRefreshTick 递增驱动同增删行数外部修改重拉 Diff，且过期父页刷新报错不覆写有效清单', async () => {
    const entries: RemoteSessionChangeEntry[] = [mkEntry('same-stat.ts', { adds: 1, dels: 1, gitState: 'uncommitted' })];
    let diffCalls = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesDiff') {
        diffCalls += 1;
        return { path: `${ROOT}/same-stat.ts`, before: 'a\n', after: diffCalls === 1 ? 'b\n' : 'c\n' };
      }
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return entries;
    });

    let rejectFirst!: (err: Error) => void;
    const onRequestRefresh = vi.fn(
      () =>
        new Promise<{ entries: RemoteSessionChangeEntry[]; applied: boolean }>((_res, rej) => {
          rejectFirst = rej;
        }),
    );

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-tick-race"
          meta={META}
          refreshKey="1"
          changesRefreshTick={0}
          initialTab="changes"
          externalChanges={entries}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    // 期间父页新数据先到达（externalChanges 更新引用）→ 递增 changesSeqRef 屏蔽滞后的 rejectFirst
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-tick-race"
          meta={META}
          refreshKey="1"
          changesRefreshTick={1}
          initialTab="changes"
          externalChanges={[...entries]}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      rejectFirst(new Error('stale timeout'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toContain('same-stat.ts');
    expect(document.body.textContent ?? '').not.toContain('stale timeout');

    // 点开 Diff 后再递增 changesRefreshTick（条目行数与签名完全不变）→ 仍触发 session.changesDiff 重拉新正文
    const card = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('same-stat.ts'),
    )!;
    await act(async () => card.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffCalls).toBe(1);

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-tick-race"
          meta={META}
          refreshKey="1"
          changesRefreshTick={2}
          initialTab="changes"
          externalChanges={entries}
          onRequestRefreshChanges={onRequestRefresh}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(diffCalls).toBe(2);
  });

  it('移动端已忽略分组（1A/2A/3A）：Tab 角标排除已忽略、默认折叠、点 untracked 忽略项直达文件预览、点 tracked 忽略项展示已忽略提示条', async () => {
    const entries: RemoteSessionChangeEntry[] = [
      mkEntry('done.ts', { gitState: 'committed' }),
      mkEntry('.env.local', { adds: 0, dels: 0, tracked: false, gitState: 'ignored' }),
      mkEntry('secret.txt', { adds: 3, dels: 1, gitState: 'ignored' }),
    ];
    const readFileSpy = vi.fn(async () => ({
      path: `${ROOT}/.env.local`,
      text: 'SECRET=123\n',
      size: 11,
      ext: 'local',
      binary: false,
      truncated: false,
    }));
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') return entries;
      if (method === 'fs.read') return readFileSpy();
      if (method === 'fs.gitBase') return { base: null, status: '' };
      if (method === 'session.changesDiff') return { path: `${ROOT}/secret.txt`, before: 's0\n', after: 's1\n' };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-ignored"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    // Tab 角标不含已忽略文件（全已提交 + 2 已忽略 → 不显示数字）
    const tabBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('变更'),
    )!;
    expect(tabBtn.textContent?.trim()).toBe('变更');
    expect(document.body.textContent ?? '').toContain('1 个变更已全部提交');
    expect(document.body.textContent ?? '').toContain('2 已忽略');

    // 「已忽略 (2)」默认折叠（3A）
    const ignoredToggle = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已忽略 (2)'),
    )!;
    expect(ignoredToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.textContent ?? '').not.toContain('.env.local');

    // 展开后点击 .env.local（tracked:false）→ 打开 FilePreviewView 调 fs.readFile
    await act(async () => ignoredToggle.click());
    expect(ignoredToggle.getAttribute('aria-expanded')).toBe('true');
    const envCard = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('.env.local'),
    )!;
    await act(async () => envCard.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 返回列表后点击 secret.txt（tracked 场景③）→ 打开 ChangeDiffView 展示已忽略提示条
    const backBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('返回'),
    )!;
    await act(async () => backBtn.click());
    const secretCard = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('secret.txt'),
    )!;
    await act(async () => secretCard.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toContain('已被忽略规则排除，不会被提交');
  });

  it('P1-3/P2-2 移动端强跟无基线文件直达预览（无伪 diff 与 +0/−0）且全忽略态平铺展示', async () => {
    const readFileSpy = vi.fn(async () => ({
      path: `${ROOT}/.env.example`,
      text: 'EX=1\n',
      size: 5,
      ext: 'example',
      binary: false,
      truncated: false,
    }));
    const diffSpy = vi.fn(async () => ({ path: `${ROOT}/.env.example`, before: null, after: 'EX=1\n' }));
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') {
        return [mkEntry('.env.example', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' })];
      }
      if (method === 'fs.read') return readFileSpy();
      if (method === 'session.changesDiff') return diffSpy();
      if (method === 'fs.gitBase') return { base: null, status: '' };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-force-untracked"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    const card = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('.env.example'),
    )!;
    expect(card).not.toBeUndefined();
    expect(card.textContent).toContain('无基线');
    expect(card.textContent).not.toContain('+0');
    expect(card.textContent).not.toContain('\u22120');

    // 点击必须进入文件预览（调 fs.read），绝不调 session.changesDiff 打开伪全文 diff
    await act(async () => card.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).not.toHaveBeenCalled();
  });

  it('P2-2 移动端全忽略态平铺展示：标题为「N 个已忽略文件变更」，无折叠分组头与 +0/−0，点击直达文件预览', async () => {
    const readFileSpy = vi.fn(async () => ({
      path: `${ROOT}/.env.local`,
      text: 'SECRET=1\n',
      size: 9,
      ext: 'local',
      binary: false,
      truncated: false,
    }));
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.changesList') {
        return [mkEntry('.env.local', { adds: 0, dels: 0, tracked: false, gitState: 'ignored' })];
      }
      if (method === 'fs.read') return readFileSpy();
      if (method === 'fs.gitBase') return { base: null, status: '' };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-all-ignored"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('1 个已忽略文件变更');
    expect(text).toContain('.env.local');
    expect(text).not.toContain('已忽略 (1)');
    expect(text).not.toContain('+0');

    const envCard = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('.env.local'),
    )!;
    await act(async () => envCard.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });

  it('P1-2 移动端硬闸：已打开 ChangeDiffView 后清单在途翻转为 tracked:false 时立即切至文件预览，不再展示伪全文 Diff', async () => {
    const readFileSpy = vi.fn(async () => ({
      path: `${ROOT}/flip.ts`,
      text: 'const x = 1;\n',
      size: 13,
      ext: 'ts',
      binary: false,
      truncated: false,
    }));
    const diffSpy = vi.fn(async () => ({ path: `${ROOT}/flip.ts`, before: 'v0\n', after: 'const x = 1;\n' }));
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') return readFileSpy();
      if (method === 'session.changesDiff') return diffSpy();
      if (method === 'fs.gitBase') return { base: null, status: '' };
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-flip"
          meta={META}
          refreshKey={1}
          initialTab="changes"
          externalChanges={[mkEntry('flip.ts', { adds: 2, dels: 1, gitState: 'uncommitted' })]}
          onRequestRefreshChanges={async () => [mkEntry('flip.ts', { adds: 2, dels: 1, gitState: 'uncommitted' })]}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
    });

    // 先点击 tracked 条目打开 ChangeDiffView
    const card = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('flip.ts'))!;
    await act(async () => card.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(readFileSpy).not.toHaveBeenCalled();

    // 在途刷新使条目翻转为 tracked:false → 立即切至 FilePreviewView（调 fs.read），不再重拉 ChangeDiffView
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="sess-mobile-flip"
          meta={META}
          refreshKey={2}
          initialTab="changes"
          externalChanges={[mkEntry('flip.ts', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' })]}
          onRequestRefreshChanges={async () => [
            mkEntry('flip.ts', { adds: 0, dels: 0, tracked: false, gitState: 'uncommitted' }),
          ]}
          onClose={() => undefined}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(diffSpy).toHaveBeenCalledTimes(1);
  });

  it('P2-1 首帧同帧派生：externalChanges 到达当帧（useEffect 执行前）绝不闪旧 loading / error / 空态', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.tree') return { nodes: [], truncated: false };
      if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
      return {};
    });

    const layoutSnapshots: string[] = [];
    function FrameProbe(props: {
      sessionId: string;
      externalChanges?: RemoteSessionChangeEntry[];
      onRequestRefreshChanges: () => Promise<RemoteSessionChangeEntry[]>;
    }): JSX.Element {
      useLayoutEffect(() => {
        layoutSnapshots.push(document.body.textContent ?? '');
      });
      return (
        <WorkspaceFilesSheet
          open
          sessionId={props.sessionId}
          meta={META}
          refreshKey={1}
          initialTab="changes"
          externalChanges={props.externalChanges}
          onRequestRefreshChanges={props.onRequestRefreshChanges}
          onClose={() => undefined}
        />
      );
    }

    // 1. 初始 externalChanges=undefined 且父页刷新报错 → 内部进入 changesError 态
    let rejectFirst!: (err: Error) => void;
    const failingRefresh = () =>
      new Promise<RemoteSessionChangeEntry[]>((_, reject) => {
        rejectFirst = reject;
      });
    await act(async () => {
      root.render(
        <FrameProbe
          sessionId="sess-mobile-frame1"
          externalChanges={undefined}
          onRequestRefreshChanges={failingRefresh}
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      rejectFirst(new Error('network down'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('network down');

    // 2. 父页随后传入非空 externalChanges：在 useEffect 同步前（layoutSnapshots 首个新快照 = 首帧 DOM）
    //    必须直接渲染列表，不得闪「读取变更中」、旧错误「network down」或「暂无 AI 文件变更」
    layoutSnapshots.length = 0;
    const incoming = [mkEntry('first-frame.ts', { adds: 5, dels: 2, gitState: 'uncommitted' })];
    await act(async () => {
      root.render(
        <FrameProbe
          sessionId="sess-mobile-frame1"
          externalChanges={incoming}
          onRequestRefreshChanges={async () => incoming}
        />,
      );
    });
    expect(layoutSnapshots.length).toBeGreaterThanOrEqual(1);
    const firstFrame = layoutSnapshots[0]!;
    expect(firstFrame).toContain('first-frame.ts');
    expect(firstFrame).not.toContain('network down');
    expect(firstFrame).not.toContain('读取变更中');
    expect(firstFrame).not.toContain('暂无 AI 文件变更');
  });
});
