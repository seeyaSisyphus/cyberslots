/**
 * @vitest-environment jsdom
 *
 * 执行中切模型的提示与桌面同款（2026-10-07 用户报障：手机端执行中切模型只弹
 * 中性的「操作成功」，桌面端弹的是「已切换 模型 · 生效说明」卡片）。
 *
 * 覆盖三件事（都是对外可观察行为）：
 *  1. 执行中 + 热切换引擎（claude/omp-rpc/kimi）→ 「已热切到引擎会话…」；
 *  2. 执行中 + 无热切换引擎（codex/opencode/dsh/agy）→ 「下次提问生效…」；
 *  3. 空闲（或仅引擎启动中）→ 保留中性「操作成功」（与桌面 effectBusy 同口径，
 *     不把「切换即对即将起跑的回合生效」谎报成等待）。
 *
 * 判定必须走 `@shared/modelSwitchEffect` 单一真源（契约 311），故本用例同时钉住
 * 「同一份判定在两端给出同一答案」。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { SessionRuntimeView } from '../rpc/protocol';
import type { SessionSummary } from '../rpc/protocol';
import { zh } from '../i18n/zh';

const setModel = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  const realCall = (mod.client as { call: (...args: unknown[]) => Promise<unknown> }).call.bind(mod.client);
  return {
    ...mod,
    client: {
      call: (method: string, ...rest: unknown[]) =>
        method === 'session.setModel' ? setModel(method, rest[0], rest[1]) : realCall(method, ...rest),
    },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const runtime = (): SessionRuntimeView => ({
  models: { current: 'm-old', available: ['m-old', 'm-new'] },
  modes: { current: 'default', available: ['default'], planMode: false },
});

/** 种会话投影：status 决定「执行中」判定，engine 决定生效文案。 */
function seedSession(engine: string, status: SessionSummary['status']): void {
  useRemoteStore.setState({
    sessions: [{ id: 's1', engine, status } as unknown as SessionSummary],
  });
}

function render(engine: string, busy?: boolean): void {
  act(() => {
    root.render(
      React.createElement(ModelEffortPicker, {
        sessionId: 's1',
        runtime: runtime(),
        engine,
        onToast: (s: string) => toasts.push(s),
        ...(busy === undefined ? {} : { busy }),
      }),
    );
  });
}

const toasts: string[] = [];

/** 打开抽屉 → 进模型列表 → 点第二条模型（下发 RPC 并弹提示）。 */
async function pickSecondModel(): Promise<void> {
  const trigger = host.querySelector('button')!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const mainRow = Array.from(document.querySelectorAll('div')).find(
    (d) => d.className?.includes?.('cursor-pointer') && (d.textContent ?? '').includes('m-old'),
  );
  act(() => {
    mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const option = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === 'm-new');
  expect(option).toBeTruthy();
  await act(async () => {
    option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('执行中切模型的生效提示（桌面同款）', () => {
  it('★ 执行中 + 热切换引擎（claude/omp-rpc/kimi）→ 已热切文案', async () => {
    for (const engine of ['claude', 'omp-rpc', 'kimi']) {
      toasts.length = 0;
      seedSession(engine, 'running');
      render(engine, true);
      await pickSecondModel();
      expect(toasts.at(-1), engine).toBe(zh.settingEffectModelHot);
    }
  });

  it('★ 执行中 + 无热切换引擎（codex/opencode/dsh/antigravity）→ 下次提问生效', async () => {
    for (const engine of ['codex', 'opencode', 'dsh', 'antigravity']) {
      toasts.length = 0;
      seedSession(engine, 'awaiting');
      render(engine, true);
      await pickSecondModel();
      expect(toasts.at(-1), engine).toBe(zh.settingEffectModelNextTurn);
    }
  });

  it('★ 空闲 → 保留中性「操作成功」（不谎报生效时机）', async () => {
    toasts.length = 0;
    seedSession('claude', 'idle');
    render('claude', false);
    await pickSecondModel();
    expect(toasts.at(-1)).toBe('操作成功');
  });

  it('★ 未显式传 busy 时按会话列表状态兜底（running → 生效说明）', async () => {
    toasts.length = 0;
    seedSession('codex', 'running');
    render('codex', undefined);
    await pickSecondModel();
    expect(toasts.at(-1)).toBe(zh.settingEffectModelNextTurn);
  });
});
