// @vitest-environment jsdom
/**
 * SettingsComposer WYSIWYG 契约（外观 → 输入框功能区设置）：
 * 1. 上方常驻展开「+ 菜单」（可排序动作项），下方紧贴模拟输入框；
 * 2. 电脑端支持区内上下/左右排序及 + 菜单 ↔ 输入框底栏跨区拖放与快捷移位；
 * 3. `expand` 标签统一为「放大输入框」（自动 / 仅加号）；移除语音配置与跨端复制；
 * 4. 手机端切为 Option B：常规动作全留 + 菜单，语音麦克风仅随 settings.stt.enabled 只读显隐；
 * 5. 恢复默认写 `{ [platform]: null }`；手机端展示 `mobileActiveShortcuts` 开关。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import { type ComposerLayout } from '@shared/composerLayout';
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

function zoneItems(container: HTMLElement, zone: 'menu' | 'inline'): string[] {
  const zoneEl = container.querySelector<HTMLElement>(`[data-composer-zone="${zone}"]`);
  if (!zoneEl) return [];
  return Array.from(zoneEl.querySelectorAll<HTMLElement>('[data-composer-zone-item]')).map(
    (el) => el.getAttribute('data-composer-zone-item') ?? '',
  );
}

function rowByText(container: HTMLElement, text: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-settings-row]')).find((el) =>
    (el.textContent ?? '').includes(text),
  );
  if (!row) throw new Error(`settings row not found: ${text}`);
  return row;
}

function clickButton(container: ParentNode, ariaLabel: string): void {
  const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
  if (!btn) throw new Error(`button not found: ${ariaLabel}`);
  act(() => btn.click());
}

function clickTextButton(container: ParentNode, text: string): void {
  const btn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(text),
  );
  if (!btn) throw new Error(`text button not found: ${text}`);
  act(() => btn.click());
}

function dispatchDragDrop(
  source: HTMLElement,
  target: HTMLElement,
  actionId: string,
  opts?: { edge?: 'before' | 'after'; axis?: 'vertical' | 'horizontal' },
): void {
  const store: Record<string, string> = {};
  const dataTransfer = {
    effectAllowed: 'move',
    setData: (type: string, value: string) => {
      store[type] = value;
    },
    getData: (type: string) => store[type] ?? actionId,
  };
  const origRect = target.getBoundingClientRect;
  const coords =
    opts?.edge === 'after'
      ? { clientX: opts.axis === 'horizontal' ? 85 : 20, clientY: opts.axis === 'horizontal' ? 20 : 35 }
      : opts?.edge === 'before'
        ? { clientX: opts.axis === 'horizontal' ? 15 : 20, clientY: opts.axis === 'horizontal' ? 20 : 5 }
        : {};
  if (opts?.edge) {
    target.getBoundingClientRect = () =>
      ({ top: 0, left: 0, width: 100, height: 40, right: 100, bottom: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  }
  try {
    act(() => {
      const startEv = new Event('dragstart', { bubbles: true, cancelable: true });
      Reflect.set(startEv, 'dataTransfer', dataTransfer);
      source.dispatchEvent(startEv);
    });
    act(() => {
      const overEv = new Event('dragover', { bubbles: true, cancelable: true });
      Reflect.set(overEv, 'dataTransfer', dataTransfer);
      for (const [k, v] of Object.entries(coords)) Reflect.set(overEv, k, v);
      target.dispatchEvent(overEv);
    });
    act(() => {
      const dropEv = new Event('drop', { bubbles: true, cancelable: true });
      Reflect.set(dropEv, 'dataTransfer', dataTransfer);
      for (const [k, v] of Object.entries(coords)) Reflect.set(dropEv, k, v);
      target.dispatchEvent(dropEv);
    });
  } finally {
    target.getBoundingClientRect = origRect;
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
  useChatStore.setState({ settings: null, sessions: [], activeSessionId: null });
});

describe('SettingsComposer · 所见即所得菜单与输入栏', () => {
  it('呈现常驻展开的 + 菜单与下方模拟输入栏，按新默认序分栏且无固定控制项与复制按钮', () => {
    const settings = makeSettings();
    const container = mount(settings, vi.fn());

    expect(container.querySelector('button[aria-label="引擎"]')).toBeNull();
    expect(zoneItems(container, 'menu')).toEqual(['files', 'expand', 'prompts', 'sessionLink']);
    expect(zoneItems(container, 'inline')).toEqual(['permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent']);

    const inlineZone = container.querySelector<HTMLElement>('[data-composer-zone="inline"]')!;
    expect(inlineZone.textContent?.trim()).toBe('');
    for (const item of Array.from(inlineZone.querySelectorAll<HTMLElement>('[data-composer-zone-item]'))) {
      expect(item.querySelector('svg')).not.toBeNull();
      expect(item.textContent?.trim()).toBe('');
    }

    const menuZone = container.querySelector('[data-composer-zone="menu"]')!;
    const menuText = menuZone.textContent ?? '';
    expect(menuText).toContain('放大输入框');
    expect(menuText).not.toContain('长文展开');
    expect(menuText).not.toContain('浏览器控制');
    expect(menuText).not.toContain('电脑控制');
    expect(menuZone.querySelector('[data-composer-fixed-item]')).toBeNull();

    expect(container.textContent).not.toContain('从手机端复制');
    expect(container.textContent).not.toContain('语音输入');
  });

  it('跨区移位与拖放（+ 菜单 ↔ 输入框底栏）写出最小稀疏 placements + order patch', () => {
    const settings = makeSettings();
    const commit = vi.fn();
    const container = mount(settings, commit);

    // 1) 点击移入输入框 / 收进加号
    clickButton(container, '移入输入框 文件');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { placements: { files: 'inline' } } },
    });

    clickButton(container, '收进加号 Goal');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: {
        desktop: {
          placements: { goal: 'menu' },
        },
      },
    });

    // 2) 直接拖拽：把 files 从 + 菜单拖到输入框底栏的 permission 上，插入 permission 之前
    const filesRow = container.querySelector<HTMLElement>('[data-composer-zone="menu"] [data-composer-zone-item="files"]')!;
    const permChip = container.querySelector<HTMLElement>('[data-composer-zone="inline"] [data-composer-zone-item="permission"]')!;
    dispatchDragDrop(filesRow, permChip, 'files');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: {
        desktop: {
          placements: { files: 'inline' },
          order: ['expand', 'files', 'permission', 'plan', 'prompts', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'],
        },
      },
    });
  });

  it('放大输入框在 + 菜单内可切自动 / 仅加号；菜单上下与内联左右可排序', () => {
    const layout: ComposerLayout = {
      desktop: { placements: { swarm: 'menu', tower: 'menu' } },
    };
    const settings = makeSettings({ composerLayout: layout });
    const commit = vi.fn();
    const container = mount(settings, commit);

    expect(rowByText(container, 'Swarm').textContent).toContain('仅 Kimi Code / Antigravity');
    expect(rowByText(container, 'Tower').textContent).toContain('仅 Kimi Code');

    // 下移文件（跳过 expand 后到 swarm 之后，或把 swarm 上移到 files/expand 之前）
    clickButton(container, '上移 Swarm');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: {
        desktop: {
          order: ['files', 'expand', 'permission', 'plan', 'swarm', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'],
        },
      },
    });

    // 切换放大输入框：仅加号
    clickTextButton(rowByText(container, '放大输入框'), '仅加号');
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { placements: { expand: 'menu' } } },
    });

    // 恢复默认
    clickTextButton(container, '恢复默认');
    expect(commit).toHaveBeenLastCalledWith({ composerLayout: { desktop: null } });
  });

  it('手机端 Option B：取消输入栏投放区，全项进 + 菜单，语音麦克风仅随 stt.enabled 只读显隐', () => {
    const offContainer = mount(makeSettings({ stt: { enabled: false } as never }), vi.fn());
    clickTextButton(rowByText(offContainer, '设备'), '手机端');

    expect(offContainer.querySelector('[data-composer-zone="inline"]')).toBeNull();
    expect(zoneItems(offContainer, 'menu')).toEqual([
      'photos',
      'files',
      'expand',
      'permission',
      'plan',
      'prompts',
      'goal',
      'swarm',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);
    expect(offContainer.querySelector('[data-composer-preview-voice="on"]')).toBeNull();
    expect(offContainer.textContent).toContain('手机端典型宽度（347px）');
    expect(offContainer.textContent).toContain('激活模式显示快捷图标');

    const commit = vi.fn();
    const onContainer = mount(makeSettings({ stt: { enabled: true } as never }), commit);
    clickTextButton(rowByText(onContainer, '设备'), '手机端');
    expect(onContainer.querySelector('[data-composer-preview-voice="on"]')).toBeTruthy();
    expect(onContainer.querySelectorAll('[data-composer-preview-shortcuts="on"] svg')).toHaveLength(7);
    const shortcutsPill = onContainer.querySelector<HTMLElement>('[data-composer-preview-shortcuts="on"]')!;
    expect(shortcutsPill.className).toContain('min-w-0');
    expect(shortcutsPill.className).toContain('overflow-hidden');
    expect(shortcutsPill.firstElementChild?.className).toContain('px-3');
    expect(onContainer.textContent).not.toContain('常用尺寸可完整放下当前输入框内联按钮');

    const groups = onContainer.querySelectorAll('[data-settings-group]');
    expect(groups).toHaveLength(1);
    const toggle = rowByText(onContainer, '激活模式显示快捷图标').querySelector<HTMLButtonElement>(
      'button[aria-label="激活模式显示快捷图标"]',
    )!;
    expect(groups[0]!.contains(onContainer.querySelector('[data-composer-preview="mobile"]'))).toBe(true);
    expect(groups[0]!.contains(toggle)).toBe(true);
    act(() => toggle.click());
    expect(commit).toHaveBeenCalledWith({ composerLayout: { mobileActiveShortcuts: false } });
  });

  it('同区前后拖拽落点（before/after）正确重排，自落不产生补丁', () => {
    const commit = vi.fn();
    const container = mount(makeSettings(), commit);
    const filesRow = container.querySelector<HTMLElement>('[data-composer-zone="menu"] [data-composer-zone-item="files"]')!;
    dispatchDragDrop(filesRow, filesRow, 'files', { edge: 'before', axis: 'vertical' });
    expect(commit).not.toHaveBeenCalled();

    const permChip = container.querySelector<HTMLElement>('[data-composer-zone="inline"] [data-composer-zone-item="permission"]')!;
    const goalChip = container.querySelector<HTMLElement>('[data-composer-zone="inline"] [data-composer-zone-item="goal"]')!;
    dispatchDragDrop(permChip, goalChip, 'permission', { edge: 'after', axis: 'horizontal' });
    const afterPatch = commit.mock.calls[0]?.[0] as { composerLayout?: ComposerLayout };
    const afterOrder = afterPatch.composerLayout?.desktop?.order ?? [];
    expect(afterOrder.indexOf('permission')).toBe(afterOrder.indexOf('goal') + 1);

    commit.mockClear();
    const planChip = container.querySelector<HTMLElement>('[data-composer-zone="inline"] [data-composer-zone-item="plan"]')!;
    const swarmChip = container.querySelector<HTMLElement>('[data-composer-zone="inline"] [data-composer-zone-item="swarm"]')!;
    dispatchDragDrop(swarmChip, planChip, 'swarm', { edge: 'before', axis: 'horizontal' });
    const beforePatch = commit.mock.calls[0]?.[0] as { composerLayout?: ComposerLayout };
    const beforeOrder = beforePatch.composerLayout?.desktop?.order ?? [];
    expect(beforeOrder.indexOf('swarm')).toBe(beforeOrder.indexOf('plan') - 1);

    // 聚焦图标按钮按 ArrowRight / ArrowLeft 也可调整底栏顺序
    commit.mockClear();
    act(() => {
      permChip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    const keyOrder = (commit.mock.calls[0]?.[0] as { composerLayout?: ComposerLayout }).composerLayout?.desktop?.order ?? [];
    expect(keyOrder.indexOf('permission')).toBeGreaterThan(keyOrder.indexOf('plan'));
  });

  it('全项固定底栏超出典型桌面宽度时渲染溢出折叠提示', () => {
    const allInline: ComposerLayout = {
      desktop: {
        placements: {
          files: 'inline',
          expand: 'inline',
          permission: 'inline',
          plan: 'inline',
          goal: 'inline',
          swarm: 'inline',
          tower: 'inline',
          race: 'inline',
          xagent: 'inline',
          sessionLink: 'inline',
        },
      },
    };
    const container = mount(makeSettings({ composerLayout: allInline }), vi.fn());
    expect(container.textContent).toContain('窄宽下当前共有 10 个内联项');
    expect(container.textContent).not.toContain('常用尺寸可完整放下当前输入框内联按钮');
  });

  it('★ 输入框显示 Provider 名三态下拉 + 自定义站点地址（Host）正交副开关：默认 multi + host 关，按设备独立写回', () => {
    const commit = vi.fn();
    const container = mount(makeSettings(), commit);
    const selectBtn = container.querySelector<HTMLButtonElement>('button[aria-label="输入框显示 Provider 名"]')!;
    expect(selectBtn.textContent).toContain('仅多 Provider（默认）');
    expect(container.textContent).toContain('Claude/Sonnet');

    // 选「不显示」→ 写回 showModelProvider: false, showSingleProvider: false
    act(() => selectBtn.click());
    const neverOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (b) => b.textContent?.includes('不显示'),
    )!;
    act(() => neverOpt.click());
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { showModelProvider: false, showSingleProvider: false } },
    });

    // 关闭态渲染：预览隐藏 Provider，选「一律显示」→ showModelProvider: true, showSingleProvider: true
    const offContainer = mount(makeSettings({ composerLayout: { desktop: { showModelProvider: false } } }), commit);
    const offSelectBtn = offContainer.querySelector<HTMLButtonElement>('button[aria-label="输入框显示 Provider 名"]')!;
    expect(offSelectBtn.textContent).toContain('不显示');
    expect(offContainer.textContent).not.toContain('Claude/Sonnet');
    expect(offContainer.textContent).toContain('Sonnet');

    act(() => offSelectBtn.click());
    const alwaysOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (b) => b.textContent?.includes('一律显示'),
    )!;
    act(() => alwaysOpt.click());
    expect(commit).toHaveBeenLastCalledWith({
      composerLayout: { desktop: { showModelProvider: true, showSingleProvider: true } },
    });

    // 正交副开关：显示自定义站点地址（Host），默认关闭，点击写入 desktop.showProviderHost: true
    expect(container.querySelector('[data-composer-preview-host]')).toBeNull();
    const hostToggle = container.querySelector<HTMLButtonElement>('button[aria-label="显示自定义站点地址（Host）"]')!;
    expect(hostToggle.className).toContain('bg-bg-active');
    act(() => hostToggle.click());
    expect(commit).toHaveBeenLastCalledWith({ composerLayout: { desktop: { showProviderHost: true } } });

    // always + showProviderHost=true 预览联动区分单 Provider 样例与 Host 预览行
    const alwaysHostContainer = mount(
      makeSettings({ composerLayout: { desktop: { showSingleProvider: true, showProviderHost: true } } }),
      commit,
    );
    expect(alwaysHostContainer.textContent).toContain('Anthropic/Sonnet');
    expect(alwaysHostContainer.querySelector('[data-composer-preview-host]')?.textContent).toContain('relay.example.com');

    // 窄宽预览提示必须挂载在 SettingRow 内部（不得作为 SettingGroup 的兄弟节点产生多余分割线）
    const group = container.querySelector('[data-settings-group]')!;
    expect(Array.from(group.children).every((el) => el.tagName !== 'P')).toBe(true);

    // 切到手机端页签：独立写入 mobile.showProviderHost
    commit.mockClear();
    clickTextButton(container, '手机端');
    const mobileHostToggle = container.querySelector<HTMLButtonElement>('button[aria-label="显示自定义站点地址（Host）"]')!;
    act(() => mobileHostToggle.click());
    expect(commit).toHaveBeenLastCalledWith({ composerLayout: { mobile: { showProviderHost: true } } });
  });

  it('桌面端预览语音按钮仅随 enabled && desktopEnabled 显隐', () => {
    const onlyMaster = mount(makeSettings({ stt: { enabled: true, desktopEnabled: false } as never }), vi.fn());
    expect(onlyMaster.querySelector('[data-composer-preview-voice="on"]')).toBeNull();

    const bothOn = mount(makeSettings({ stt: { enabled: true, desktopEnabled: true } as never }), vi.fn());
    expect(bothOn.querySelector('[data-composer-preview-voice="on"]')).not.toBeNull();
  });
});
