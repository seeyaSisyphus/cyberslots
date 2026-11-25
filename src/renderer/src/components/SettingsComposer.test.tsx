// @vitest-environment jsdom
/**
 * SettingsComposer 契约（通用 → 输入框功能区设置）：
 * 1. 每行动作按设备写 placements / order 稀疏 patch，不再按引擎拆开；
 * 2. 展示全量动作并配共享能力派生的引擎短标注（通用动作无角标）；
 * 3. 支持上移/下移与拖拽排序写回 order，实时更新典型宽度预览条与软提醒；
 * 4. expand 三态（自动 / 输入框 / 加号）与默认 auto；
 * 5. 从另一端复制走 buildComposerDeviceCopyPatch，重置写 { [platform]: null }；
 * 6. 手机端才显示 mobileActiveShortcuts，默认开启。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import {
  COMPOSER_PLATFORM_ACTIONS,
  buildComposerDeviceCopyPatch,
  moveComposerActionInOrder,
  type ComposerLayout,
} from '@shared/composerLayout';
import { useChatStore } from '../store/chatStore';
import { SettingsComposer } from './SettingsComposer';

const roots: Root[] = [];

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    language: 'zh',
    engineOrder: ['codex', 'kimi', 'dsh', 'pi', 'antigravity'],
    ...overrides,
  } as never;
}

function mount(settings: AppSettings, commit: (patch: SettingsWritePatch) => void): HTMLDivElement {
  useChatStore.setState({ settings });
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

describe('SettingsComposer · 设备统一配置、排序与短标注', () => {
  it('不再出现按引擎选择框，按设备 × action 写稀疏 placements patch', () => {
    const settings = makeSettings();
    const commit = vi.fn();
    const container = mount(settings, commit);

    expect(container.querySelector('button[aria-label="引擎"]')).toBeNull();
    clickSegment(rowByText(container, 'Goal'), '加号');
    expect(commit).toHaveBeenCalledWith({
      composerLayout: { desktop: { placements: { goal: 'menu' } } },
    });

    clickSegment(rowByText(container, '文件'), '输入框');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { placements: { files: 'inline' } } },
    });
  });

  it('通用动作在前且无多余角标，受限引擎动作显示紧凑短标注', () => {
    const settings = makeSettings();
    const container = mount(settings, vi.fn());

    const actionRows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-composer-action-row]'),
    ).map((el) => el.getAttribute('data-composer-action-row'));
    expect(actionRows).toEqual([...COMPOSER_PLATFORM_ACTIONS.desktop]);

    // 通用动作无标注；受限动作派生短标注。
    expect(rowByText(container, '赛马').textContent).not.toContain('不支持');
    expect(rowByText(container, '权限').textContent).toContain('Pi 不支持');
    expect(rowByText(container, '计划模式').textContent).toContain('Oh My Pi / Pi 不支持 · DSH 随会话模式');
    expect(rowByText(container, 'Swarm').textContent).toContain('仅 Kimi Code / Antigravity');
    expect(rowByText(container, 'Tower').textContent).toContain('仅 Kimi Code');
  });

  it('点击上移/下移写出 order patch；expand 三态可切并写 placements', () => {
    const settings = makeSettings();
    const commit = vi.fn();
    const container = mount(settings, commit);

    const swarmRow = rowByText(container, 'Swarm');
    const moveUp = swarmRow.querySelector<HTMLButtonElement>('button[aria-label="上移 Swarm"]');
    expect(moveUp).toBeTruthy();
    act(() => moveUp!.click());

    const idx = COMPOSER_PLATFORM_ACTIONS.desktop.indexOf('swarm');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: {
        desktop: {
          order: moveComposerActionInOrder(COMPOSER_PLATFORM_ACTIONS.desktop, idx, idx - 1),
        },
      },
    });

    const expandRow = rowByText(container, '长文展开');
    const autoBtn = Array.from(expandRow.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('自动'),
    );
    expect(autoBtn?.getAttribute('data-active')).toBe('true');

    clickSegment(expandRow, '输入框');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { placements: { expand: 'inline' } } },
    });
  });

  it('宽度预览与手机端软提醒：窄屏手机内联过多时提示将收进加号', () => {
    const tightLayout: ComposerLayout = {
      mobile: {
        placements: {
          race: 'inline',
          xagent: 'inline',
          files: 'inline',
          photos: 'inline',
          permission: 'inline',
          plan: 'inline',
          goal: 'inline',
          swarm: 'inline',
          tower: 'inline',
        },
      },
    };
    const settings = makeSettings({ composerLayout: tightLayout });
    const container = mount(settings, vi.fn());

    expect(container.querySelector('[data-composer-preview]')?.textContent).toContain('电脑端典型宽度（640px）');
    clickSegment(rowByText(container, '设备'), '手机端');
    const previewText = container.querySelector('[data-composer-preview]')?.textContent ?? '';
    expect(previewText).toContain('手机端典型宽度（347px）');
    expect(previewText).toContain('窄屏手机约容纳 2–3 个内联按钮');
  });
});

describe('SettingsComposer · 复制、重置与手机端开关', () => {
  it('从另一端复制使用 buildComposerDeviceCopyPatch，恢复默认写 device null', () => {
    const layout: ComposerLayout = {
      mobile: {
        placements: { goal: 'inline', voice: 'menu' },
        order: ['goal', 'race', 'xagent', 'files', 'photos', 'voice', 'expand', 'permission', 'plan', 'swarm', 'tower'],
      },
    };
    const settings = makeSettings({ composerLayout: layout });
    const commit = vi.fn();
    const container = mount(settings, commit);

    act(() => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('从手机端复制'),
      );
      if (!btn) throw new Error('copy button not found');
      btn.click();
    });
    expect(commit).toHaveBeenCalledWith({
      composerLayout: buildComposerDeviceCopyPatch(layout, 'mobile', 'desktop'),
    });

    act(() => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('恢复默认'),
      );
      if (!btn) throw new Error('reset button not found');
      btn.click();
    });
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: null },
    });
  });

  it('桌面不显示 mobileActiveShortcuts；切到手机端后显示照片/语音/Swarm 与快捷开关', () => {
    const settings = makeSettings();
    const commit = vi.fn();
    const container = mount(settings, commit);

    expect(container.textContent).not.toContain('激活模式显示快捷图标');
    expect(container.textContent).not.toContain('照片');
    expect(container.textContent).toContain('Swarm');

    clickSegment(rowByText(container, '设备'), '手机端');

    expect(container.textContent).toContain('照片');
    expect(container.textContent).toContain('语音输入');
    expect(container.textContent).toContain('Swarm');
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
