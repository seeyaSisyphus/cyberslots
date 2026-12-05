/**
 * @vitest-environment jsdom
 *
 * 执行中切模型的提示与桌面同款（2026-10-07 用户报障：手机端执行中切模型只弹
 * 中性的「操作成功」，桌面端弹的是「已切换 模型 · 生效说明」卡片）。
 *
 * 覆盖三件事（都是对外可观察行为）：
 *  1. 执行中 + 热切换引擎（claude/omp/kimi/pi）→ 「已热切到引擎会话…」；
 *  2. 执行中 + 无热切换引擎（codex/opencode/dsh）→ 「下次提问生效…」；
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

import { EffortPicker, ModeSwitch, ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { SessionRuntimeView } from '../rpc/protocol';
import type { SessionSummary } from '../rpc/protocol';
import { zh } from '../i18n/zh';

const setModel = vi.fn((..._args: unknown[]) => Promise.resolve());
const setEffort = vi.fn((..._args: unknown[]) => Promise.resolve({}));
const setMode = vi.fn((..._args: unknown[]) => Promise.resolve({}));
vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  const realCall = (mod.client as { call: (...args: unknown[]) => Promise<unknown> }).call.bind(mod.client);
  return {
    ...mod,
    client: {
      call: (method: string, ...rest: unknown[]) => {
        if (method === 'session.setModel') return setModel(method, rest[0], rest[1]);
        if (method === 'session.setEffort') return setEffort(method, rest[0], rest[1]);
        if (method === 'session.setMode') return setMode(method, rest[0], rest[1]);
        if (method === 'session.getRuntime') {
          const arg = rest[0] as { sessionId?: string } | undefined;
          const sid = arg?.sessionId ?? 's1';
          const rt = (mod.useRemoteStore as typeof useRemoteStore).getState().runtimeBySession[sid];
          return Promise.resolve(rt ?? {});
        }
        return realCall(method, ...rest);
      },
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
  modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
  thinking: { current: 'low', available: ['low', 'medium', 'high'] },
});

/** 种会话投影：status 决定「执行中」判定，engine 决定生效文案。 */
function seedSession(engine: string, status: SessionSummary['status']): void {
  useRemoteStore.setState({
    sessions: [{ id: 's1', engine, status } as unknown as SessionSummary],
    runtimeBySession: { s1: runtime() },
  });
}

function render(engine: string, busy?: boolean, onToast: (s: string, opts?: { duration?: number }) => void = (s) => toasts.push(s)): void {
  act(() => {
    root.render(
      React.createElement(ModelEffortPicker, {
        sessionId: 's1',
        runtime: runtime(),
        engine,
        onToast,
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
  const mainRow = document.querySelector('[data-model-dashboard-row]');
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
  it('★ 执行中 + 热切换引擎（claude/omp/kimi/pi/antigravity）→ 已热切文案', async () => {
    for (const engine of ['claude', 'omp', 'kimi', 'pi', 'antigravity']) {
      toasts.length = 0;
      seedSession(engine, 'running');
      render(engine, true);
      await pickSecondModel();
      expect(toasts.at(-1), engine).toBe(zh.settingEffectModelHot);
    }
  });

  it('★ 执行中 + 无热切换引擎（codex/opencode/dsh）→ 下次提问生效', async () => {
    for (const engine of ['codex', 'opencode', 'dsh']) {
      toasts.length = 0;
      seedSession(engine, 'awaiting');
      render(engine, true);
      await pickSecondModel();
      expect(toasts.at(-1), engine).toBe(zh.settingEffectModelNextTurn);
    }
  });

  it('★ 空闲 / sidechat starting（busy=false）→ 保留中性「操作成功」', async () => {
    toasts.length = 0;
    seedSession('claude', 'idle');
    render('claude', false);
    await pickSecondModel();
    expect(toasts.at(-1)).toBe('操作成功');

    toasts.length = 0;
    seedSession('codex', 'starting');
    render('codex', undefined);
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

  it('★ 执行中切思考深度（全 8 引擎含 codex）→ settingEffectEffortNextTurn（4500ms），EffortPicker / ModeSwitch 同口径', async () => {
    const engines = ['codex', 'claude', 'kimi', 'omp', 'opencode', 'dsh', 'pi', 'antigravity'];
    for (const engine of engines) {
      const spy = vi.fn();
      seedSession(engine, 'running');
      render(engine, undefined, spy);
      const trigger = host.querySelector('button')!;
      act(() => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const slider = document.querySelector('[role="slider"]') as HTMLDivElement;
      await act(async () => {
        slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(spy, engine).toHaveBeenCalledWith(zh.settingEffectEffortNextTurn, { duration: 4500 });
    }

    // EffortPicker 独立选择器在 running 时弹 settingEffectEffortNextTurn，starting/idle 时弹 success
    const pickerToast = vi.fn();
    seedSession('codex', 'running');
    act(() => {
      root.render(
        React.createElement(EffortPicker, {
          sessionId: 's1',
          runtime: runtime(),
          engine: 'codex',
          onToast: pickerToast,
        }),
      );
    });
    const epTrigger = host.querySelector('button')!;
    act(() => {
      epTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const epSlider = document.querySelector('[role="slider"]') as HTMLDivElement;
    await act(async () => {
      epSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pickerToast).toHaveBeenCalledWith(zh.settingEffectEffortNextTurn, { duration: 4500 });

    const idlePickerToast = vi.fn();
    seedSession('codex', 'starting');
    act(() => {
      root.render(
        React.createElement(EffortPicker, {
          sessionId: 's1',
          runtime: runtime(),
          engine: 'codex',
          onToast: idlePickerToast,
        }),
      );
    });
    act(() => {
      host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      (document.querySelector('[role="slider"]') as HTMLDivElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(idlePickerToast).toHaveBeenCalledWith(zh.success, undefined);

    // ModeSwitch 执行中切权限档同样提示生效说明
    const modeToast = vi.fn();
    seedSession('codex', 'running');
    act(() => {
      root.render(
        React.createElement(ModeSwitch, {
          sessionId: 's1',
          runtime: runtime(),
          engine: 'codex',
          onToast: modeToast,
        }),
      );
    });
    act(() => {
      host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const yolo = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'YOLO')!;
    await act(async () => {
      yolo.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(modeToast).toHaveBeenCalledWith(zh.settingEffectPermNextTurn, { duration: 4500 });
  });
});
