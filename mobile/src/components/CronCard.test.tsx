/**
 * @vitest-environment jsdom
 *
 * 首页定时任务卡的「上次」行（手机端）：
 *  ① 跑过的任务（lastRunAt + lastResult 都在，即**常态**）时间与状态**同时**渲染 ——
 *     曾写成 `lastRunAt ? 时间 : 状态` 的二选一，把常态下成功/失败文字整个吃掉，
 *     只留一行时间，失败与成功在卡上无从区分；
 *  ② 有终态无时间戳时只渲染状态，且**不**出现「上次」（旧代码无 lastRunAt 也显示「上次」）；
 *  ③ 有时间戳无终态（历史「入库即排队」数据）不留悬空「 · 」；
 *  ④ 英文界面整行走 i18n（此前内联 `isZh ? '上次' : 'Last'` + ✓/✗ 字形）。
 * 与 CronSheet.lastRun.test.tsx / 桌面 ScheduledView 同口径。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { CronCard } from './CronCard';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask } from '../rpc/protocol';

const TASK: RemoteCronTask = {
  id: 't1',
  name: '2',
  cron: '0 9 * * *',
  crons: [],
  prompt: '干活',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 1,
  lastRunAt: 1789713382122,
};

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

async function render(over: Partial<RemoteCronTask>): Promise<HTMLDivElement> {
  useRemoteStore.setState({ sessions: [], settings: {}, crons: [], cronRuns: [] } as never);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<CronCard task={{ ...TASK, ...over }} />);
  });
  await act(async () => {});
  return host;
}

/** 「上次」行本身（不能拿整棵树判尾：后面还有 prompt 等兄弟节点）。 */
function lastRunLine(host: HTMLDivElement): string {
  const div = [...host.querySelectorAll('div')].find((d) => d.textContent?.startsWith('上次'));
  expect(div, '未找到「上次」行').toBeDefined();
  return div!.textContent ?? '';
}

describe('CronCard「上次」行', () => {
  let hosts: HTMLDivElement[] = [];

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    for (const h of hosts) h.remove();
    hosts = [];
  });

  it('跑过的任务：时间与状态同时渲染（回归点：曾把状态文字吃掉）', async () => {
    const host = await render({ lastResult: 'ok' });
    hosts.push(host);
    expect(lastRunLine(host)).toContain('上次运行');
    expect(lastRunLine(host)).toContain('· 成功');
  });

  it('lastResult=error → 时间后追加「· 失败」', async () => {
    const host = await render({ lastResult: 'error' });
    hosts.push(host);
    expect(lastRunLine(host)).toContain('· 失败');
  });

  it('无 lastRunAt 有终态：只渲染状态，且不出现「上次」', async () => {
    const host = await render({ lastRunAt: undefined, lastResult: 'ok' });
    hosts.push(host);
    expect(host.textContent).toContain('成功');
    expect(host.textContent).not.toContain('上次');
  });

  it('无终态：只渲染时间，不留悬空「 · 」', async () => {
    const host = await render({ lastResult: undefined });
    hosts.push(host);
    const line = lastRunLine(host);
    expect(line).toContain('上次运行');
    expect(line).not.toContain('成功');
    expect(line.trim().endsWith('·')).toBe(false);
  });

  it('英文界面：整行走 i18n，无中文残留', async () => {
    useI18nStore.setState({ locale: 'en' });
    const host = await render({ lastResult: 'ok' });
    hosts.push(host);
    expect(host.textContent).toContain('Last run');
    expect(host.textContent).toContain('· Success');
    expect(host.textContent).not.toContain('上次');
    expect(host.textContent).not.toContain('成功');
  });
});
