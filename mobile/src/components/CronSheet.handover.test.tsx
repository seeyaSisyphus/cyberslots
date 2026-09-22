/**
 * @vitest-environment jsdom
 *
 * 切引擎「交接策略」配置面（手机端 CronSheet）回归：
 * 1. 绑定模式「统一切换到」且**已选目标引擎**时才露出三档选择器（auto / full-or-fail / recent:N）；
 * 2. 选 recent 档保存写回 `handover:{recent:6}`（6 = 共享真源 DEFAULT_ENGINE_SWITCH_RECENT_TURNS）；
 * 3. auto 档是缺省语义 —— 保存时**不写** handover 字段；
 * 4. 未选引擎 / 跟随各对话时**不渲染**选择器（不动 :1020-1022 的必选引擎校验）；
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
import { DEFAULT_ENGINE_SWITCH_RECENT_TURNS } from '@shared/types';
// 上界真源：与渲染层同源取用（禁止在测试里写 200 副本）
import { CRON_HANDOVER_MAX_RECENT } from '../../../src/main/cron/cronHandover';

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
  switchEngine: 'omp',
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

/** 受控 input 写入：绕过 React 的 value tracker；事件必须在 act 内派发才被冲刷。 */
async function typeInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 失焦落定：React 18 的 onBlur 只由原生 focusout 驱动（blur 不冒泡、无注册）。 */
async function blurInput(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.focus();
    input.blur();
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

/** recent 档的轮数编辑框（标签携带范围，取前缀定位）。 */
function turnsInput(host: HTMLElement): HTMLInputElement {
  const el = host.querySelector('input[aria-label^="轮数"]');
  if (!el) throw new Error('找不到轮数输入框');
  return el as HTMLInputElement;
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

  it('已选 switchEngine：交接策略三档露出，auto 档带 6 轮 hint；选 recent 保存写回 {recent:6}', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    // 三档齐备 + auto 档 hint（缺省 = auto，hint 常驻）
    expect(host.textContent).toContain('交接策略');
    expect(host.textContent).toContain('自动');
    expect(host.textContent).toContain('装得下就全量交接');
    // 降级轮数由共享常量渲染，占位符不得漏渲染成 {n}
    expect(host.textContent).toContain(`装不下只带最近 ${DEFAULT_ENGINE_SWITCH_RECENT_TURNS} 轮`);
    expect(host.textContent).not.toContain('{n}');
    expect(findSeg(host, '装不下即失败')).toBeDefined();
    expect(findSeg(host, '仅带最近 6 轮')).toBeDefined();
    // 非 recent 档不露轮数编辑框
    expect(host.querySelector('input[aria-label^="轮数"]')).toBeNull();

    await act(async () => {
      findSeg(host, '仅带最近 6 轮')!.click();
    });
    await act(async () => {});

    const payload = await saveAndGetTask(host);
    expect(payload.switchEngine).toBe('omp');
    expect(payload.handover).toEqual({ recent: 6 });
  });

  it('auto 档（缺省）保存不写 handover 字段', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    const payload = await saveAndGetTask(host);
    expect(payload.switchEngine).toBe('omp');
    expect(payload.handover).toBeUndefined();
  });

  it('full-or-fail 档保存写回字面量；已存的 recent 档编辑时标签回显该轮数', async () => {
    useRemoteStore.setState({ crons: [{ ...baseTask, handover: { recent: 12 } }] as never });
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    // 回显不撒谎：存的是 12 轮就写 12 轮
    expect(findSeg(host, '仅带最近 12 轮')).toBeDefined();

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

  // ── N 可编辑（此前 recent 档的 N 恒为缺省 6 / 存值，用户改不了）───────────

  it('recent 档的 N 可编辑：改 12 → 标签与保存载荷同步为 12', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    await act(async () => {
      findSeg(host, '仅带最近 6 轮')!.click();
    });
    await act(async () => {});

    // recent 档才露出编辑框，初值 = 共享缺省常量
    const input = turnsInput(host);
    expect(input.value).toBe(String(DEFAULT_ENGINE_SWITCH_RECENT_TURNS));
    expect(input.getAttribute('aria-label')).toContain(String(CRON_HANDOVER_MAX_RECENT));

    await typeInput(input, '12');
    await blurInput(input);
    // 档位标签跟着改 —— 用户改的 N 与保存的值必须同一个
    expect(turnsInput(host).value).toBe('12');
    expect(findSeg(host, '仅带最近 12 轮')).toBeDefined();

    const payload = await saveAndGetTask(host);
    expect(payload.handover).toEqual({ recent: 12 });
  });

  it('改完 N 未失焦直接保存：存的就是界面上看到的 N（不回落旧值）', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);
    await act(async () => {
      findSeg(host, '仅带最近 6 轮')!.click();
    });
    await act(async () => {});

    // 只输入、不失焦：真机点「保存」会先 blur，但存到几轮不该取决于焦点时序
    await typeInput(turnsInput(host), '15');
    const payload = await saveAndGetTask(host);
    expect(payload.handover).toEqual({ recent: 15 });
  });

  it('N 越界落定即夹取：999 → 200（上界与主进程同真源）', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);
    await act(async () => {
      findSeg(host, '仅带最近 6 轮')!.click();
    });
    await act(async () => {});

    await typeInput(turnsInput(host), '999');
    await blurInput(turnsInput(host));
    expect(turnsInput(host).value).toBe(String(CRON_HANDOVER_MAX_RECENT));

    const payload = await saveAndGetTask(host);
    expect(payload.handover).toEqual({ recent: CRON_HANDOVER_MAX_RECENT });
  });

  it('N 下界：0/空串落定为 1（绝不保存出 0 轮）', async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);
    await act(async () => {
      findSeg(host, '仅带最近 6 轮')!.click();
    });
    await act(async () => {});

    await typeInput(turnsInput(host), '0');
    await blurInput(turnsInput(host));
    expect(turnsInput(host).value).toBe('1');

    const payload = await saveAndGetTask(host);
    expect(payload.handover).toEqual({ recent: 1 });
  });
});
