// @vitest-environment jsdom
/**
 * SettingsComposer 契约：
 * 1. 每行动作只写当前 platform × engine × action 的稀疏 patch；
 * 2. expand 三态（自动 / 输入框 / 加号）与默认 auto；
 * 3. 从另一端复制走 buildComposerDeviceCopyPatch，重置写 engine null；
 * 4. 手机端才显示 mobileActiveShortcuts，默认开启；
 * 5. 能力过滤来自 shared helper：codex 无 swarm/tower、Pi 无 permission、DSH plan 仍展示并标 conditional。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineId } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import {
  buildComposerDeviceCopyPatch,
  type ComposerLayout,
} from '@shared/composerLayout';
import { useChatStore } from '../store/chatStore';
import { SettingsComposer } from './SettingsComposer';

const ENGINE_ORDER: EngineId[] = ['codex', 'kimi', 'dsh', 'pi'];
const roots: Root[] = [];

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    language: 'zh',
    engineOrder: ENGINE_ORDER,
    ...overrides,
  } as never;
}

function setStore(settings: AppSettings, activeEngine?: EngineId): void {
  useChatStore.setState({
    settings,
    sessions: activeEngine
      ? [{ id: 's-active', engine: activeEngine, capabilities: {} } as never]
      : [],
    activeSessionId: activeEngine ? 's-active' : null,
  });
}

function mount(settings: AppSettings, commit: (patch: SettingsWritePatch) => void): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<SettingsComposer settings={settings} commit={commit} />);
  });
  return container;
}

function rowByText(container: HTMLElement, text: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-settings-row]')).find((el) =>
    (el.textContent ?? '').includes(text),
  );
  if (!row) throw new Error(`settings row not found: ${text}`);
  return row;
}

function clickSegment(row: HTMLElement, label: string): void {
  const button = Array.from(row.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!button) throw new Error(`segment not found: ${label}`);
  act(() => button.click());
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
  useChatStore.setState({ settings: null, sessions: [], activeSessionId: null });
});

describe('SettingsComposer · 逐行 patch', () => {
  it('只写当前 platform/engine/action，不夹带其他项', () => {
    const settings = makeSettings();
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    clickSegment(rowByText(container, 'Goal'), '加号');

    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith({
      composerLayout: { desktop: { kimi: { goal: 'menu' } } },
    });
  });

  it('files 行同样只写目标 patch', () => {
    const settings = makeSettings();
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    clickSegment(rowByText(container, '文件'), '输入框');

    expect(commit).toHaveBeenCalledWith({
      composerLayout: { desktop: { kimi: { files: 'inline' } } },
    });
  });

  it('expand 默认 auto，三档可切并分别写 patch', () => {
    const settings = makeSettings();
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    const row = rowByText(container, '长文展开');
    const autoBtn = Array.from(row.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('自动'),
    );
    expect(autoBtn, 'expand 默认应为自动档').toBeTruthy();
    expect(autoBtn!.getAttribute('data-active')).toBe('true');

    clickSegment(row, '输入框');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { kimi: { expand: 'inline' } } },
    });

    clickSegment(row, '加号');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { kimi: { expand: 'menu' } } },
    });

    clickSegment(row, '自动');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { kimi: { expand: 'auto' } } },
    });
  });
});

describe('SettingsComposer · 复制与重置', () => {
  it('从另一端复制使用 buildComposerDeviceCopyPatch', () => {
    const layout: ComposerLayout = {
      mobile: { kimi: { goal: 'inline', voice: 'menu' } },
    };
    const settings = makeSettings({ composerLayout: layout });
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    act(() => {
      const button = Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('从手机端复制'),
      );
      if (!button) throw new Error('copy button not found');
      button.click();
    });

    expect(commit).toHaveBeenCalledWith({
      composerLayout: buildComposerDeviceCopyPatch(layout, 'mobile', 'desktop'),
    });
  });

  it('恢复此引擎默认写 engine null patch', () => {
    const settings = makeSettings({
      composerLayout: { desktop: { kimi: { goal: 'menu' } } },
    });
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    act(() => {
      const button = Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('恢复此引擎默认'),
      );
      if (!button) throw new Error('reset button not found');
      button.click();
    });

    expect(commit).toHaveBeenCalledWith({
      composerLayout: { desktop: { kimi: null } },
    });
  });
});

describe('SettingsComposer · 手机端', () => {
  it('桌面不显示 mobileActiveShortcuts；切到手机端后出现并可写回', () => {
    const settings = makeSettings();
    setStore(settings, 'kimi');
    const commit = vi.fn();
    const container = mount(settings, commit);

    expect(container.textContent).not.toContain('激活模式显示快捷图标');
    expect(container.textContent).not.toContain('照片');
    expect(container.textContent).toContain('Swarm');

    clickSegment(rowByText(container, '设备'), '手机端');

    expect(container.textContent).toContain('照片');
    expect(container.textContent).toContain('语音输入');
    expect(container.textContent).not.toContain('Swarm');
    expect(container.textContent).toContain('激活模式显示快捷图标');

    const toggle = rowByText(container, '激活模式显示快捷图标').querySelector<HTMLButtonElement>(
      'button[aria-label="激活模式显示快捷图标"]',
    );
    expect(toggle).toBeTruthy();
    act(() => toggle!.click());

    expect(commit).toHaveBeenCalledWith({
      composerLayout: { mobileActiveShortcuts: false },
    });
  });
});

describe('SettingsComposer · 共享能力过滤', () => {
  it('codex 不出现 swarm/tower', () => {
    const settings = makeSettings();
    setStore(settings, 'codex');
    const container = mount(settings, vi.fn());

    expect(container.textContent).toContain('Goal');
    expect(container.textContent).not.toContain('Swarm');
    expect(container.textContent).not.toContain('Tower');
  });

  it('Pi 不出现 permission 行', () => {
    const settings = makeSettings();
    setStore(settings, 'pi');
    const container = mount(settings, vi.fn());

    const labels = Array.from(container.querySelectorAll<HTMLElement>('[data-settings-row]')).map(
      (el) => el.textContent ?? '',
    );
    expect(labels.some((text) => text.includes('权限'))).toBe(false);
  });

  it('DSH 的 plan 仍出现，并标「随会话模式可用」', () => {
    const settings = makeSettings();
    setStore(settings, 'dsh');
    const container = mount(settings, vi.fn());

    const planRow = rowByText(container, 'Plan');
    expect(planRow).toBeTruthy();
    expect(planRow.textContent).toContain('随会话模式可用');
  });

  it('无活跃会话时引擎默认 codex', () => {
    const settings = makeSettings();
    setStore(settings);
    const container = mount(settings, vi.fn());

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="引擎"]');
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain('Codex');
  });

  it('活跃引擎不在 engineOrder 内时回落到第一有效引擎', () => {
    const settings = makeSettings({ engineOrder: ['codex', 'pi'] });
    // 退役/未知引擎 id：不在 useEngineOrder 的已知集合内。
    setStore(settings, 'omp-rpc' as never);
    const container = mount(settings, vi.fn());

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="引擎"]');
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain('Codex');
  });
});
