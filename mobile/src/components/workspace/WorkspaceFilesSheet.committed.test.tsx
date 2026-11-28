/**
 * @vitest-environment jsdom
 *
 * WorkspaceFilesSheet（移动端变更 Tab + ChangeDiffView）提交态单测：
 * 1. Tab 角标只计待处理（非 accepted 且非 committed），全部已提交时不显示待办数字；
 * 2. 部分提交时展示「待提交 (U)」含细粒度微标（已暂存/部分已提交/已忽略）+ 可折叠「已提交 (C)」；
 * 3. 全部已提交时展示完成摘要 + 平铺弱化卡片；点击进 ChangeDiffView 展示「已提交」徽标。
 */
import { act } from 'react';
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
});
