// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS } from '@shared-ui/hooks/useRaceAuditRolePresetController';
import type { RaceAuditRolePreset } from '@shared/raceAuditRoles';
import { setI18nLang } from '../../i18nLang';
import AuditRoleManagerDialog from './AuditRoleManagerDialog';

vi.mock('../../hooks/useEngineRoleSelection', () => ({
  useEngineRoleSelection: () => ({
    effectiveModelOptions: () => [],
    resolveTarget: (_engine: string, target: { modelId?: string; effort?: string }) => ({
      effectiveModelId: target.modelId ?? '',
      effectiveEffort: target.effort ?? '',
      efforts: [],
    }),
  }),
}));
vi.mock('../DialogFrame', () => ({
  default: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../EngineIcon', () => ({
  ENGINE_LABELS: { codex: 'Codex' },
  EngineIcon: ({ engine }: { engine: string }) => <span data-engine-icon={engine} />,
  useEngineOrder: () => ['codex'],
}));
vi.mock('../IconButton', () => ({
  IconButton: ({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) => (
    <button type="button" aria-label={label} onClick={onClick}>{children}</button>
  ),
}));
vi.mock('../Tip', () => ({ Tip: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('../Select', () => ({
  Select: ({
    id,
    quiet,
    optionIcon,
    triggerContent,
    value,
    onChange,
    children,
  }: {
    id?: string;
    quiet?: boolean;
    optionIcon?: (value: string) => ReactNode;
    triggerContent?: ReactNode;
    value: string;
    onChange: (value: string) => void;
    children?: ReactNode;
  }) => (
    <div data-select-wrap="" data-has-option-icon={optionIcon ? 'true' : 'false'}>
      {triggerContent ? <span data-select-trigger="">{triggerContent}</span> : null}
      {optionIcon ? <span data-select-opt-icon-preview="">{optionIcon('codex')}</span> : null}
      <select id={id} data-quiet={quiet ? 'true' : 'false'} value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </div>
  ),
}));
vi.mock('../composer/PromptTextInsertButton', () => ({ PromptTextInsertButton: () => null }));

const roots: Root[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  setI18nLang('zh');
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
      <AuditRoleManagerDialog
        open
        onClose={onClose}
        rawPresets={opts?.rawPresets}
        initialPresetId={opts?.initialPresetId}
        lang="zh"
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

describe('AuditRoleManagerDialog 实时保存交互', () => {
  it('新建空白自定义立即落盘，无保存按钮，并展示未命名角色与待补全提示', async () => {
    const { container, onCommit } = await mount();
    const create = container.querySelector<HTMLButtonElement>('button[data-audit-preset-create]')!;

    await click(create);
    const created = container.querySelector('[data-audit-preset-item^="custom:"]')!;
    const createdId = created.getAttribute('data-audit-preset-item')!;

    expect(nameInput(container).value).toBe('');
    expect(promptInput(container).value).toBe('');
    expect(created.textContent).toContain('未命名角色');
    expect(created.querySelector('[data-audit-preset-incomplete]')).not.toBeNull();
    expect(container.querySelector('[data-audit-preset-incomplete-hint]')?.textContent).toContain('待补全');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-audit-preset-save]')).toBeNull();
    expect(container.querySelector('[data-audit-preset-delete]')).not.toBeNull();
    expect(onCommit).toHaveBeenCalledWith({ auditRolePresets: [{ id: createdId }] });

    await setValue(nameInput(container), '性能审计');
    await setValue(promptInput(container), '检查性能与并发');
    expect(container.querySelector('[data-audit-preset-incomplete-hint]')).toBeNull();
    expect(created.querySelector('[data-audit-preset-incomplete]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS);
    });
    expect(onCommit).toHaveBeenLastCalledWith({
      auditRolePresets: [{ id: createdId, name: '性能审计', focusPrompt: '检查性能与并发' }],
    });
  });

  it('关闭时立即 flush 待发文本修改且不弹确认框', async () => {
    const { container, onCommit, onClose } = await mount();
    await setValue(nameInput(container), '综合审计（改）');
    expect(onCommit).not.toHaveBeenCalled();

    await click(container.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!);
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [expect.objectContaining({ id: 'builtin:general', name: '综合审计（改）' })],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('支持通过 initialPresetId 直接定位到待补全预设', async () => {
    const { container } = await mount({
      rawPresets: [{ id: 'custom:todo', name: '半成品' }],
      initialPresetId: 'custom:todo',
    });
    expect(nameInput(container).value).toBe('半成品');
    expect(container.querySelector('[data-audit-preset-incomplete-hint]')).not.toBeNull();
  });

  it('未绑定模型时整行标签联动右侧选择器，且选择器显式常显下拉箭头（非 quiet）', async () => {
    const { container } = await mount();
    const row = container.querySelector<HTMLElement>('[data-audit-preset-binding-row]')!;
    const label = row.querySelector<HTMLLabelElement>('label')!;
    const select = row.querySelector<HTMLSelectElement>('select')!;

    expect(label.textContent).toContain('默认模型绑定');
    expect(label.htmlFor).toBeTruthy();
    expect(label.htmlFor).toBe(select.id);
    expect(select.getAttribute('data-quiet')).toBe('false');
    expect(row.querySelector('[data-select-wrap]')?.getAttribute('data-has-option-icon')).toBe('true');
    expect(row.querySelector('[data-select-opt-icon-preview] [data-engine-icon="codex"]')).not.toBeNull();

    const onSelectClick = vi.fn();
    select.addEventListener('click', onSelectClick);
    await click(label);
    expect(onSelectClick).toHaveBeenCalledTimes(1);

    await act(async () => {
      select.value = 'codex';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-audit-preset-binding-row]')).toBeNull();
    expect(container.querySelectorAll('select').length).toBe(3);
    expect(container.querySelector('[data-select-trigger] [data-engine-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-select-wrap]')?.getAttribute('data-has-option-icon')).toBe('true');
  });
});
