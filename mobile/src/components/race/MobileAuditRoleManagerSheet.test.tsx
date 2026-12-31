// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS } from '@shared-ui/hooks/useRaceAuditRolePresetController';
import type { RaceAuditRolePreset } from '@shared/raceAuditRoles';
import { useI18nStore } from '../../i18n';
import { MobileAuditRoleManagerSheet } from './MobileAuditRoleManagerSheet';

vi.mock('../../hooks/useBackIntercept', () => ({ useBackIntercept: () => undefined }));
vi.mock('../../services/haptics', () => ({ haptics: { impact: vi.fn(), notification: vi.fn() } }));
vi.mock('../../store/promptsStore', () => ({
  useMobilePromptsStore: (selector: (state: unknown) => unknown) => selector({
    items: [],
    loaded: true,
    loading: false,
    hydrate: vi.fn(),
    recordUse: vi.fn(),
  }),
}));
vi.mock('../../store/remoteStore', () => ({
  useRemoteStore: (selector: (state: unknown) => unknown) => selector({ showToast: vi.fn() }),
}));
vi.mock('../Sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
}));
vi.mock('../EngineIcon', () => ({ EngineIcon: () => <span /> }));
vi.mock('../EnginePickerSheet', () => ({ EnginePickerSheet: () => null }));
vi.mock('../SelectSheet', () => ({ SelectSheet: () => null }));

const roots: Root[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  useI18nStore.setState({ locale: 'zh' });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  vi.useRealTimers();
  document.body.innerHTML = '';
});

async function mount(opts?: { rawPresets?: readonly RaceAuditRolePreset[]; initialPresetId?: string | null }) {
  const onCommit = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <MobileAuditRoleManagerSheet
        open
        onClose={onClose}
        rawPresets={opts?.rawPresets}
        initialPresetId={opts?.initialPresetId}
        lang="zh"
        engines={[]}
        catalog={{} as never}
        onCommit={onCommit}
      />,
    );
  });
  return { container, onCommit, onClose };
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function nameInput(container: HTMLElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('input[aria-label="角色名称"]')!;
}

function promptInput(container: HTMLElement): HTMLTextAreaElement {
  return container.querySelector<HTMLTextAreaElement>('textarea[aria-label="专注提示词"]')!;
}

describe('MobileAuditRoleManagerSheet 实时保存交互', () => {
  it('新建空白预设立即落盘并展示待补全提示，无保存按钮，补全后实时保存', async () => {
    const { container, onCommit } = await mount();

    await click(container.querySelector('[data-mobile-audit-preset-create]')!);
    expect(nameInput(container).value).toBe('');
    expect(promptInput(container).value).toBe('');
    expect(container.querySelector('[data-mobile-audit-preset-incomplete-hint]')?.textContent).toContain('待补全');
    expect(container.querySelector('[data-mobile-audit-preset-save]')).toBeNull();
    expect(container.querySelector('[data-mobile-audit-preset-delete]')).not.toBeNull();
    const firstId = (onCommit.mock.calls[0]?.[0]?.auditRolePresets?.[0]?.id) as string;
    expect(firstId.startsWith('custom:')).toBe(true);

    await click(container.querySelector('button[aria-label="返回"]')!);
    const row = container.querySelector(`[data-mobile-audit-preset="${firstId}"]`)!;
    expect(row.textContent).toContain('未命名角色');
    expect(row.querySelector('[data-mobile-audit-preset-incomplete]')).not.toBeNull();

    // 再次新建复用已有空白条目
    await click(container.querySelector('[data-mobile-audit-preset-create]')!);
    expect(container.querySelector('[data-mobile-audit-preset-incomplete-hint]')).not.toBeNull();
    expect(onCommit).toHaveBeenCalledTimes(1);

    await setValue(nameInput(container), '性能审计');
    await setValue(promptInput(container), '检查性能与并发');
    expect(container.querySelector('[data-mobile-audit-preset-incomplete-hint]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS);
    });
    expect(onCommit).toHaveBeenLastCalledWith({
      auditRolePresets: [{ id: firstId, name: '性能审计', focusPrompt: '检查性能与并发' }],
    });
  });

  it('关闭时立即 flush 且支持 initialPresetId 直达编辑页', async () => {
    const { container, onCommit, onClose } = await mount({
      rawPresets: [{ id: 'custom:todo', name: '待补全' }],
      initialPresetId: 'custom:todo',
    });

    expect(nameInput(container).value).toBe('待补全');
    expect(container.querySelector('[data-mobile-audit-preset-incomplete-hint]')).not.toBeNull();
    await setValue(promptInput(container), '补齐提示词');
    await click(container.querySelector('button[aria-label="关闭"]')!);

    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [{ id: 'custom:todo', name: '待补全', focusPrompt: '补齐提示词' }],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
