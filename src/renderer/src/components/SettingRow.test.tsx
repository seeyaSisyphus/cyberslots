// @vitest-environment jsdom
/**
 * 桌面端 SettingRow / SettingInfoTip 与设置搜索隐藏说明索引回归测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { SettingGroup, SettingRow, applySettingsSearchHighlights } from './SettingRow';
import SettingsView, { Section } from './SettingsView';

let container: HTMLDivElement;
let root: Root;

function baseSettings(): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    sendKey: 'enter',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    workspaceAutoTrust: false,
    engineOrder: ['codex'],
    engineAvailability: null,
    displayCurrency: 'usd',
    cnyRate: 7.2,
    userPricing: [],
    pricingExcluded: [],
    engineDefaults: {},
    engineTurnTimeoutMin: 30,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMs: 60_000 },
    codeCollapseThreshold: 20,
    panelDefaultWidth: 800,
    treeMiniWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    pet: 'off',
    browserUse: {
      enabled: false,
      mode: 'managed',
      warmStart: false,
      agentTabs: false,
      devtoolsReadPolicy: 'ask',
      navWhitelist: [],
      devtoolsWhitelist: [],
    },
    computerUse: false,
    computerUseMode: 'foreground',
    mcpManager: true,
    mcpServers: [],
    skillManager: true,
    skills: [],
  } as never;
}

function firePointer(el: Element, type: string): void {
  const Evt = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  el.dispatchEvent(new Evt(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  window.cyberslots = new Proxy(
    {
      appLoginItemGet: () => Promise.resolve({ supported: true, enabled: false }),
      appContextMenuGet: () => Promise.resolve({ supported: true, enabled: false, platform: 'linux' }),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return undefined;
      },
    },
  );
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({ shellView: null, settings: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SettingRow & SettingInfoTip (desktop)', () => {
  it('静止态不在行内渲染小字；无 hint 时不渲染 ⓘ 按钮，有 hint 时 ⓘ 默认隐藏', () => {
    act(() => {
      root.render(
        <SettingGroup>
          <SettingRow label="语言">
            <span>ZH</span>
          </SettingRow>
          <SettingRow label="回合看门狗" hint="连续 N 分钟无协议帧判僵死">
            <span>30</span>
          </SettingRow>
        </SettingGroup>,
      );
    });

    const rows = container.querySelectorAll<HTMLElement>('[data-settings-row]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('[data-setting-info-btn]')).toBeNull();

    const infoBtn = rows[1]!.querySelector<HTMLButtonElement>('[data-setting-info-btn]');
    expect(infoBtn).toBeTruthy();
    expect(infoBtn!.className).toContain('opacity-0');
    expect(infoBtn!.className).toContain('group-hover/row:opacity-100');
    expect(container.textContent).not.toContain('连续 N 分钟无协议帧判僵死');
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('悬停 180ms 预览弹出 → 点击升级为 pinned 锁定不闪退 → 移出鼠标保持展开 → 点外部收起', () => {
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <label>
          <SettingRow label="开机自启" hint="Linux 写入 ~/.config/autostart">
            <input type="checkbox" onChange={onToggle} />
          </SettingRow>
        </label>,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('[data-setting-info-btn]')!;
    act(() => {
      firePointer(btn, 'pointerover');
      vi.advanceTimersByTime(180);
    });
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain('~/.config/autostart');
    expect(btn.getAttribute('data-open')).toBe('true');
    expect(btn.getAttribute('data-pinned')).toBeNull();

    // 在悬停展开态点击 ⓘ：升级为 pinned 常驻，绝不反向关闭，且不穿透触发外层 label 的 checkbox
    act(() => {
      firePointer(btn, 'pointerdown');
      btn.click();
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(btn.getAttribute('data-pinned')).toBe('true');
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    // 锁定后鼠标离开并等过宽限期：保持常驻不收起
    act(() => {
      firePointer(btn, 'pointerout');
      vi.advanceTimersByTime(500);
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();

    // 点击外部空白：立即释放锁定并收起
    act(() => {
      firePointer(document.body, 'pointerdown');
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('全局单实例互斥：打开第二个 ⓘ 时立即收起第一个已钉住的气泡', () => {
    act(() => {
      root.render(
        <SettingGroup>
          <SettingRow label="项 A" hint="说明 A">
            <span>1</span>
          </SettingRow>
          <SettingRow label="项 B" hint="说明 B">
            <span>2</span>
          </SettingRow>
        </SettingGroup>,
      );
    });

    const buttons = container.querySelectorAll<HTMLButtonElement>('[data-setting-info-btn]');
    act(() => {
      buttons[0]!.click();
    });
    expect(document.body.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('说明 A');

    act(() => {
      buttons[1]!.click();
    });
    const tips = document.body.querySelectorAll('[role="tooltip"]');
    expect(tips).toHaveLength(1);
    expect(tips[0]!.textContent).toBe('说明 B');
  });

  it('SettingsView 集成：Esc 先关已锁定的 ⓘ 气泡而不退出设置页，再按 Esc 才退出设置页', () => {
    useChatStore.setState({
      settings: baseSettings(),
      shellView: { kind: 'settings' },
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });
    act(() => {
      root.render(<SettingsView />);
    });

    const infoBtn = container.querySelector<HTMLButtonElement>('[data-setting-info-btn]');
    expect(infoBtn).toBeTruthy();
    act(() => {
      infoBtn!.click();
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    expect(useChatStore.getState().shellView?.kind).toBe('settings');

    // 第一次按 Esc：只关 tooltip，设置页保持打开
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
    expect(useChatStore.getState().shellView?.kind).toBe('settings');

    // 第二次按 Esc：关闭设置页
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useChatStore.getState().shellView).toBeNull();
  });

  it('SettingsView 搜索：输入仅在隐藏 hint 中出现的词条时仍命中对应行并标记 data-hint-matched', async () => {
    useChatStore.setState({
      settings: baseSettings(),
      shellView: { kind: 'settings' },
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });
    act(() => {
      root.render(<SettingsView />);
    });

    const searchInput = container.querySelector<HTMLInputElement>('aside input');
    expect(searchInput).toBeTruthy();
    // 挂空 scrollIntoView（jsdom 未实现平滑滚动）
    Element.prototype.scrollIntoView = vi.fn();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'autostart');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(32);
      await Promise.resolve();
    });
    const hit = container.querySelector<HTMLElement>('.settings-search-hit[data-hint-matched="true"]');
    expect(hit).toBeTruthy();
    expect(hit!.textContent).toContain('开机自启');
  });

  it('Section 包含多行时：Section 根节点不声明 group/section，各个 ⓘ 按钮只响应 group/row，避免 hover 单行时全部 ⓘ 级联浮现', () => {
    act(() => {
      root.render(
        <Section title="文档附件" hint="区块说明">
          <SettingGroup>
            <SettingRow label="Kimi KAP 文档通道" hint="KAP 说明">
              <span>自动</span>
            </SettingRow>
            <SettingRow label="opencode PDF" hint="opencode 说明">
              <span>自动</span>
            </SettingRow>
          </SettingGroup>
        </Section>,
      );
    });

    const section = container.querySelector<HTMLElement>('section[data-settings-section]');
    expect(section).toBeTruthy();
    // 根节点绝不能挂载 group/section，否则 hover 任意子行都会激活整个 section 导致全量 ⓘ 浮现
    expect(section!.className).not.toContain('group/section');

    const titleEl = container.querySelector<HTMLElement>('[data-settings-section-title]');
    expect(titleEl).toBeTruthy();
    // 标题行自带 group/row，其 ⓘ 仅在 hover 标题行自身时显现
    expect(titleEl!.className).toContain('group/row');

    const allInfoBtns = container.querySelectorAll<HTMLButtonElement>('[data-setting-info-btn]');
    expect(allInfoBtns).toHaveLength(3); // 标题 + 2行
    allInfoBtns.forEach((btn) => {
      expect(btn.className).toContain('group-hover/row:opacity-100');
      expect(btn.className).not.toContain('group-hover/section:opacity-100');
    });
  });

  it('SettingsView 浏览器与桌面子页渲染 MCP 工具集档位并支持跨页搜索 verify_page', async () => {
    useChatStore.setState({
      settings: baseSettings(),
      shellView: { kind: 'settings' },
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });
    act(() => {
      root.render(<SettingsView />);
    });

    Element.prototype.scrollIntoView = vi.fn();
    let browserNavBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('浏览器 / 桌面控制'),
    );
    if (!browserNavBtn) {
      const toolsBtn = [...container.querySelectorAll<HTMLButtonElement>('aside button')].find((b) =>
        b.textContent?.includes('工具'),
      );
      expect(toolsBtn).toBeDefined();
      await act(async () => {
        toolsBtn!.click();
      });
      browserNavBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('浏览器 / 桌面控制'),
      );
    }
    expect(browserNavBtn).toBeDefined();
    await act(async () => {
      browserNavBtn!.click();
    });
    expect(container.textContent).toContain('MCP 工具集档位');

    const searchInput = container.querySelector<HTMLInputElement>('aside input');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'verify_page');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(32);
      await Promise.resolve();
    });
    const hit = container.querySelector<HTMLElement>('.settings-search-hit[data-hint-matched="true"]');
    expect(hit).toBeTruthy();
    expect(hit!.textContent).toContain('MCP 工具集档位');
  });

  it('搜索命中非 border-line 的提示框或散落段落时，绝不能把整块 data-settings-section 染成高亮框', () => {
    act(() => {
      root.render(
        <div>
          <Section title="连接配置">
            <SettingGroup>
              <SettingRow label="启用同步">
                <span>开</span>
              </SettingRow>
              <SettingRow label="超时时长">
                <span>30</span>
              </SettingRow>
            </SettingGroup>
            <p className="text-xs text-ink-faint">说明：包含 remote 关键字的辅助段落</p>
            <div className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-[12px] text-warn">
              关闭窗口将退出应用，remote 服务会中断
            </div>
          </Section>
        </div>,
      );
    });

    const group = container.querySelector<HTMLElement>('[data-settings-group]');
    expect(group).toBeTruthy();
    expect(group!.className).toContain('bg-bg-panel');

    const hits = applySettingsSearchHighlights(container, 'remote');
    expect(hits.length).toBe(2);
    const section = container.querySelector<HTMLElement>('section[data-settings-section]')!;
    expect(section.classList.contains('settings-search-hit')).toBe(false);
    expect(hits.every((el) => !el.hasAttribute('data-settings-section'))).toBe(true);
    expect(hits.some((el) => el.textContent?.includes('remote 服务会中断'))).toBe(true);
  });
});
