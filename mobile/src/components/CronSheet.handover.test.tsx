/**
 * @vitest-environment jsdom
 *
 * 切引擎「交接策略」配置面（手机端 CronSheet）回归：
 * 1. 绑定模式「统一切换到」且**已选目标引擎**时才露出档位选择器（两档：auto / full-or-fail），
 *    2026-09-27 下线的第三档「仅带最近 N 轮」及其轮数编辑框必须彻底消失；
 * 2. auto 档是缺省语义 —— 保存时**不写** handover 字段；
 * 3. full-or-fail 档保存写回字面量；磁盘上遗留的 `{recent:N}` 脏值落回 auto 档、保存即清除；
 * 4. 未选引擎 / 跟随各对话时**不渲染**选择器（不动必选引擎校验）；
 * 5. 切回「跟随各对话」后保存，switchEngine 与 handover 一并清除（不残留脏值）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask, SessionSummary } from '../rpc/protocol';

const mkSession = (over: Partial<SessionSummary>): SessionSummary =>
  ({
    id: 's1',
    engine: 'codex',
    title: '会话',
    cwd: '',
    status: 'idle',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1,
    createdAt: 1,
    ...over,
  }) as SessionSummary;

const sessions: SessionSummary[] = [
  mkSession({ id: 's1', title: '订单服务重构', engine: 'codex', cwd: 'D:/a', chatMode: 'work' }),
  mkSession({ id: 's2', title: '周报写作', engine: 'kimi', chatMode: 'chat' }),
];

const baseTask: RemoteCronTask = {
  id: 't-ho',
  name: '交接策略用例',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '巡检',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 1,
  sessionIds: ['s1', 's2'],
  switchEngine: 'omp-rpc',
};

/** 进入编辑态：点任务行的「编辑」按钮。 */
async function openEditor(host: HTMLElement): Promise<void> {
  const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
  expect(editBtn).toBeDefined();
  await act(async () => {
    editBtn!.click();
  });
  await act(async () => {});
}

/** 点保存并返回 cron.save 的 task 载荷。 */
async function saveAndGetTask(host: HTMLElement): Promise<RemoteCronTask> {
  const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
  expect(saveBtn).toBeDefined();
  await act(async () => {
    saveBtn!.click();
  });
  await act(async () => {});
  const saveCall = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'cron.save');
  expect(saveCall).toBeDefined();
  return (saveCall![1] as { task: RemoteCronTask }).task;
}

function findSeg(host: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
}

describe('CronSheet 切引擎交接策略', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.mocked(client.call).mockClear();
    useRemoteStore.setState({
      sessions: sessions as never,
      settings: {} as never,
      crons: [baseTask] as never,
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
  });

  it('已选 switchEngine：交接策略两档露出，auto 档带 hint；已下线的 recent 档不出现', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    // 两档齐备 + auto 档 hint（缺省 = auto，hint 常驻）
    expect(host.textContent).toContain('交接策略');
    expect(host.textContent).toContain('自动');
    expect(host.textContent).toContain('装得下就全量交接');
    // hint 里不再有可渲染的数字（降级出路是「正文全留」，与轮数无关）
    expect(host.textContent).not.toContain('{n}');
    expect(findSeg(host, '装不下即失败')).toBeDefined();
    // 已下线的第三档：选项、轮数编辑框、文案一律不在
    expect(findSeg(host, '仅带最近 6 轮')).toBeUndefined();
    expect(host.textContent).not.toContain('仅带最近');
    expect(host.querySelector('input[aria-label^="轮数"]')).toBeNull();
  });

  it('auto 档（缺省）保存不写 handover 字段', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    const payload = await saveAndGetTask(host);
    expect(payload.switchEngine).toBe('omp-rpc');
    expect(payload.handover).toBeUndefined();
  });

  it('★ 磁盘上的历史 {recent:12} 脏值 → 落回 auto 档，保存即清除（不残留不崩）', async () => {
    // 值域收敛后 'recent' 已不在 handover 内，但旧 cron 配置里仍有：当成「自动」档
    // （装得下全量 / 装不下正文全留，信息量都 ≥ 旧的只带 N 轮），保存后字段消失。
    useRemoteStore.setState({ crons: [{ ...baseTask, handover: { recent: 12 } }] as never });
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    expect(findSeg(host, '仅带最近 12 轮')).toBeUndefined();
    expect(host.textContent).not.toContain('仅带最近');
    const payload = await saveAndGetTask(host);
    expect(payload.handover).toBeUndefined();
  });

  it('full-or-fail 档保存写回字面量', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    await act(async () => {
      findSeg(host, '装不下即失败')!.click();
    });
    await act(async () => {});
    const payload = await saveAndGetTask(host);
    expect(payload.handover).toBe('full-or-fail');
  });

  it('未选 switchEngine（跟随各对话 / 切模式但未点引擎）时不渲染选择器', async () => {
    useRemoteStore.setState({ crons: [{ ...baseTask, switchEngine: undefined, handover: 'full-or-fail' }] as never });
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    // 跟随各对话：无选择器
    expect(host.textContent).not.toContain('交接策略');

    // 切到「统一切换到」但还没点引擎：仍无选择器（中间态，保存本就被校验拦截）
    const switchSeg = findSeg(host, '统一切换到');
    expect(switchSeg).toBeDefined();
    await act(async () => {
      switchSeg!.click();
    });
    await act(async () => {});
    expect(host.textContent).not.toContain('交接策略');
  });

  it('切回「跟随各对话」保存：handover 与 switchEngine 一并清除', async () => {
    useRemoteStore.setState({ crons: [{ ...baseTask, handover: { recent: 6 } }] as never });
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    await act(async () => {
      findSeg(host, '跟随各对话')!.click();
    });
    await act(async () => {});

    const payload = await saveAndGetTask(host);
    expect(payload.switchEngine).toBeUndefined();
    expect(payload.handover).toBeUndefined();
  });

});
