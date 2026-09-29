/**
 * @vitest-environment jsdom
 *
 * 运行台账里的换引擎交接披露（手机端 RunDetailSheet）：
 * 1. full 档 → 「全量交接 {turns} 轮 ≈{tokens} tokens」（tokens 走 fmtTokens，禁手搓第二份）；
 * 2. recent 档 → 「仅带最近 {turns} 轮（省略 {dropped} 轮）」—— 有损交接必须看得见；
 * 3. 没发生过交接的 item（handover 缺省）不渲染任何台账行。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { RunDetailSheet } from './RunDetailSheet';
import { useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import type { CronRun, EngineInfo, RemoteCronTask, SessionSummary } from '../../rpc/protocol';

const mkSession = (id: string, title: string): SessionSummary =>
  ({
    id,
    engine: 'codex',
    title,
    cwd: '',
    status: 'idle',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1,
    createdAt: 1,
  }) as SessionSummary;

const task: RemoteCronTask = {
  id: 't-ho',
  name: '批量巡检',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '巡检',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 1,
  sessionIds: ['s1', 's2', 's3'],
  switchEngine: 'omp',
};

/** 造一条 run：三个目标分别带 full / recent / 无交接台账。 */
function mkRun(items: CronRun['items']): CronRun {
  return {
    id: 'r1',
    taskId: task.id,
    firedAt: Date.now() - 60_000,
    trigger: 'schedule',
    status: 'done',
    endedAt: Date.now() - 30_000,
    items,
  };
}

describe('RunDetailSheet 交接台账披露', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [mkSession('s1', '订单服务重构'), mkSession('s2', '周报写作'), mkSession('s3', '数据清洗')] as never,
      engines: [{ id: 'omp', label: 'OMP', available: true }] as EngineInfo[] as never,
      cronRuns: [] as never,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    document.body.textContent = '';
  });

  it('full 档与已下线的 recent 旧档各渲染对应台账行，无 handover 的 item 不渲染', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun([
          { sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 12, droppedTurns: 0, estTokens: 4500 } },
          // `mode:'recent'` 已下线（2026-09-27），但旧 cron-runs.json 里仍有 —— cast 模拟
          // 的是**从磁盘读回的旧数据**，台账必须如实标注「旧档」而非冒充 keep-prose。
          { sessionId: 's2', status: 'done', handover: { mode: 'recent', turns: 6, droppedTurns: 9, estTokens: 820 } as never },
          { sessionId: 's3', status: 'done' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    // full：tokens 走共享 fmtTokens（4500 → 4.5k），不出现千分位逗号
    expect(text).toContain('全量交接 12 轮 ≈4.5k tokens');
    // 历史台账里的 {mode:'recent'} 是**已下线的旧档**，必须如实标注：它与 keep-prose
    // 的取舍完全不同（一个整轮丢正文、一个只裁工具输出原文），混报就是账目撒谎。
    expect(text).toContain('旧档（已下线）：仅带最近 6 轮（省略 9 轮）');
    expect(text).not.toContain('正文全留');
    expect(text).not.toContain('4,500');
    // 三个目标：只有两个台账行
    expect(text.match(/tokens/g)?.length).toBe(1);
  });

  it('★ keep-prose 档 → 按该档口径报，不冒充「全量」（手机端原三目会落进 full）', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun([{ sessionId: 's1', status: 'done', handover: { mode: 'keep-prose', turns: 31, droppedTurns: 0, estTokens: 719_000 } }]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});
    const text = document.body.textContent ?? '';
    expect(text).toContain('正文全留 31 轮 ≈719k tokens');
    expect(text).not.toContain('全量交接');
    expect(text).not.toContain('仅带最近');
  });

  it('★ keep-prose 的「留几条 / 裁几条」真账必须落在台账上（cron 无人值守的唯一披露面）', async () => {
    // 该档 droppedTurns 正常为 0，**光看轮数会读成「零损失」** —— 回执的
    // keptToolOutputs/droppedToolOutputs 是这层损失的唯一对外通道，断了就无人知晓。
    useRemoteStore.setState({
      cronRuns: [
        mkRun([
          {
            sessionId: 's1',
            status: 'done',
            handover: { mode: 'keep-prose', turns: 31, droppedTurns: 0, estTokens: 719_000, keptToolOutputs: 24, droppedToolOutputs: 7 },
          },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});
    const text = document.body.textContent ?? '';
    expect(text).toContain('工具输出保留 24 条、裁掉 7 条');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('NaN');
  });

  it('全量档 tokens 为 0 / 缺省时不渲染 NaN，按 fmtTokens 口径给 0', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun([{ sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 3, droppedTurns: 0, estTokens: 0 } }]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});
    const text = document.body.textContent ?? '';
    expect(text).toContain('全量交接 3 轮 ≈0 tokens');
    expect(text).not.toContain('NaN');
  });

  it('★ 原生档（native）→ 披露件数、不报 token；件数缺省按 0', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun([
          {
            sessionId: 's1',
            status: 'done',
            handover: { mode: 'full', turns: 12, droppedTurns: 0, truncated: false, native: true, toolCalls: 42, images: 3, imagesSkipped: 1 },
          },
          // 件数缺省：不得渲染 undefined / NaN
          { sessionId: 's2', status: 'done', handover: { mode: 'recent', turns: 6, droppedTurns: 3, native: true } as never },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).toContain('原生交接 12 轮（42 次工具调用、3 张图片，1 张未内联）');
    expect(text).toContain('原生交接 6 轮（0 次工具调用、0 张图片，0 张未内联）');
    // 原生档的种子字符数含 base64 图片，不许再按 1 token/字符 换算露出来
    expect(text).not.toContain('tokens');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('NaN');
  });

  it('所有 item 都无 handover：整屏不出现交接文案', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun([
          { sessionId: 's1', status: 'done' },
          { sessionId: 's2', status: 'error', error: '引擎超时' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('全量交接');
    expect(text).not.toContain('仅带最近');
  });
});
