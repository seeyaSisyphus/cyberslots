// @vitest-environment jsdom
/**
 * ContextSeedEditor 渲染测试：
 * - 块头（选项文案 / 已勾选计数 / 字符数）与展开收起
 * - 条目勾选、就地编辑（只改摘录，不动宿主对话）、全选/全不选回调
 * - 关闭「携带」时条目勾选框禁用
 * - 说明图标的收件人清单取自共享契约表（执行/审计恒定不收）
 * - 双模式分段（仅我的要求 / 完整对话脉络）与单轮助手分析胶囊
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serializeContextSeed, type RaceSeedItem } from '@shared/raceSeed';

import { translate } from '../../i18n';
import { setI18nLang } from '../../i18nLang';
import ContextSeedEditor, { seedRecipientLabels } from './ContextSeedEditor';

const seedItems = (): RaceSeedItem[] => [
  { id: 'u1', text: '先看 A 模块', kind: 'normal', checked: true },
  { id: 'u2', text: '继续', kind: 'ack', checked: false },
  { id: 'u3', text: '把设置页的旧版按钮删掉', kind: 'dup', checked: false },
];

/** 一轮带助手正文 + 两个文件锚点的宿主轮次（驱动双模式与胶囊）。 */
const ASSISTANT_TEXT = '涉及文件：a.ts、b.ts\n\n助手分析正文';
const seedItemsWithAssistant = (): RaceSeedItem[] => [
  {
    id: 'u1',
    text: '先看 A 模块',
    kind: 'normal',
    checked: true,
    assistantText: ASSISTANT_TEXT,
    fileCount: 2,
    includeAssistant: true,
  },
  { id: 'u2', text: '继续', kind: 'ack', checked: false },
];

const roots: Root[] = [];
let container: HTMLDivElement;
let onToggle: ReturnType<typeof vi.fn>;
let onEdit: ReturnType<typeof vi.fn>;
let onToggleAll: ReturnType<typeof vi.fn>;
let onToggleEnabled: ReturnType<typeof vi.fn>;
let onModeChange: ReturnType<typeof vi.fn>;
let onToggleAssistant: ReturnType<typeof vi.fn>;

function render(props: Partial<React.ComponentProps<typeof ContextSeedEditor>> = {}): void {
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <ContextSeedEditor
        items={seedItems()}
        enabled
        recipients={['racerA', 'racerB', 'judge']}
        lang="zh"
        onToggleEnabled={onToggleEnabled as never}
        onToggle={onToggle as never}
        onEdit={onEdit as never}
        onToggleAll={onToggleAll as never}
        onModeChange={onModeChange as never}
        onToggleAssistant={onToggleAssistant as never}
        {...props}
      />,
    );
  });
}

const click = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

/** 按可见文案找按钮（模式分段与胶囊都是原生 button）。 */
const buttonByText = (text: string | RegExp): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof text === 'string' ? b.textContent === text : text.test(b.textContent ?? ''),
  );

const textareaEdit = (el: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const boxes = (): HTMLInputElement[] => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];

describe('ContextSeedEditor', () => {
  beforeEach(() => {
    setI18nLang('zh');
    container = document.createElement('div');
    document.body.appendChild(container);
    onToggle = vi.fn();
    onEdit = vi.fn();
    onToggleAll = vi.fn();
    onToggleEnabled = vi.fn();
    onModeChange = vi.fn();
    onToggleAssistant = vi.fn();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = '';
    setI18nLang('en');
  });

  it('收起态只显示块头：选项文案 + 已勾选计数 + 字符数，条目不外露', () => {
    render();
    const text = container.textContent ?? '';
    expect(text).toContain(translate('raceWithContext'));
    expect(text).toContain('已勾选 1/3 条');
    expect(text).toMatch(/约 \d+ 字/);
    expect(text).not.toContain('先看 A 模块');
  });

  it('展开后列出条目，非正式要求带原因标签', () => {
    render();
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const text = container.textContent ?? '';
    expect(text).toContain('先看 A 模块');
    expect(text).toContain('确认类，默认不带');
    expect(text).toContain('与任务描述重复');
  });

  it('勾选条目回调 onToggle（块头开关不参与）', () => {
    render();
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const all = boxes();
    expect(all).toHaveLength(3); // 条目 3（块头已改用 Toggle 开关）
    click(all[1]!);
    expect(onToggle).toHaveBeenCalledWith('u2');
  });

  it('点击条目文本就地编辑，改动只经 onEdit 上报', () => {
    render();
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const row = [...container.querySelectorAll('button')].find((b) => b.textContent === '继续');
    expect(row).toBeTruthy();
    click(row!);
    const ta = container.querySelector('textarea');
    expect(ta).toBeTruthy();
    textareaEdit(ta!, '继续修 X 模块');
    expect(onEdit).toHaveBeenCalledWith('u2', '继续修 X 模块');
  });

  it('全选 / 全不选回调', () => {
    render();
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const btn = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
    click(btn('全选'));
    expect(onToggleAll).toHaveBeenCalledWith(true);
    click(btn('全不选'));
    expect(onToggleAll).toHaveBeenCalledWith(false);
  });

  it('关闭携带 → 条目勾选框禁用、不再显示字符数', () => {
    render({ enabled: false });
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(boxes().every((b) => b.disabled)).toBe(true);
    expect(container.textContent ?? '').not.toMatch(/约 \d+ 字/);
  });

  it('有助手分析时在块头下方渲染双模式分段，点击回调 onModeChange', () => {
    render({ items: seedItemsWithAssistant() });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')];
    const expand = container.querySelector<HTMLButtonElement>('button[aria-label="展开 / 收起"]')!;
    const userOnly = buttonByText(translate('raceContextModeUserOnly'));
    const conversation = buttonByText(translate('raceContextModeConversation'));
    expect(userOnly).toBeTruthy();
    expect(conversation).toBeTruthy();
    // 分段必须在块头（展开钮）之后 —— 不得插到块头第一行。
    expect(buttons.indexOf(expand)).toBeLessThan(buttons.indexOf(userOnly!));
    expect(buttons.indexOf(expand)).toBeLessThan(buttons.indexOf(conversation!));
    expect(userOnly!.getAttribute('aria-pressed')).toBe('true');
    expect(conversation!.getAttribute('aria-pressed')).toBe('false');
    click(conversation!);
    expect(onModeChange).toHaveBeenCalledWith('conversation');
  });

  it('mode=conversation 时高亮完整对话脉络档，切回仅我的要求同样回调', () => {
    render({ items: seedItemsWithAssistant(), mode: 'conversation' });
    const userOnly = buttonByText(translate('raceContextModeUserOnly'))!;
    const conversation = buttonByText(translate('raceContextModeConversation'))!;
    expect(conversation.getAttribute('aria-pressed')).toBe('true');
    expect(userOnly.getAttribute('aria-pressed')).toBe('false');
    click(userOnly);
    expect(onModeChange).toHaveBeenCalledWith('user-only');
  });

  it('无助手分析时不渲染模式分段（旧行为不变）', () => {
    render();
    expect(buttonByText(translate('raceContextModeUserOnly'))).toBeUndefined();
    expect(buttonByText(translate('raceContextModeConversation'))).toBeUndefined();
  });

  it('展开后助手胶囊显示字数与文件数，点击回调 onToggleAssistant', () => {
    render({ items: seedItemsWithAssistant() });
    const expected = translate('raceSeedAssistantOnFiles', {
      n: String(ASSISTANT_TEXT.length),
      files: '2',
    });
    // 收起态不展开条目内容，胶囊也不外露。
    expect(buttonByText(expected)).toBeUndefined();
    click(container.querySelector('button[aria-label="展开 / 收起"]')!); // 块头展开钮
    const chip = buttonByText(expected);
    expect(chip).toBeTruthy();
    click(chip!);
    expect(onToggleAssistant).toHaveBeenCalledWith('u1');
  });

  it('无文件锚点时助手胶囊只显示字数', () => {
    const first = seedItemsWithAssistant()[0]!;
    render({ items: [{ ...first, assistantText: '助手正文', fileCount: undefined }] });
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const chip = buttonByText(translate('raceSeedAssistantOn', { n: '4' }));
    expect(chip).toBeTruthy();
    expect(buttonByText(/个文件/)).toBeUndefined();
  });

  it('includeAssistant=false 时胶囊显示恢复文案，点击仍回调 onToggleAssistant', () => {
    const [first, second] = seedItemsWithAssistant();
    render({ items: [{ ...first!, includeAssistant: false }, second!] });
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const chip = buttonByText(translate('raceSeedAssistantOff'));
    expect(chip).toBeTruthy();
    click(chip!);
    expect(onToggleAssistant).toHaveBeenCalledWith('u1');
  });

  it('关闭携带时模式分段与助手胶囊均禁用', () => {
    render({ items: seedItemsWithAssistant(), enabled: false });
    expect(buttonByText(translate('raceContextModeUserOnly'))!.disabled).toBe(true);
    expect(buttonByText(translate('raceContextModeConversation'))!.disabled).toBe(true);
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const chip = buttonByText(
      translate('raceSeedAssistantOnFiles', { n: String(ASSISTANT_TEXT.length), files: '2' }),
    );
    expect(chip!.disabled).toBe(true);
  });

  it('未提供可选回调时模式分段与助手胶囊禁用（向后兼容）', () => {
    render({ items: seedItemsWithAssistant(), onModeChange: undefined, onToggleAssistant: undefined });
    expect(buttonByText(translate('raceContextModeUserOnly'))!.disabled).toBe(true);
    expect(buttonByText(translate('raceContextModeConversation'))!.disabled).toBe(true);
    click(container.querySelector('button[aria-label="展开 / 收起"]')!);
    const chip = buttonByText(
      translate('raceSeedAssistantOnFiles', { n: String(ASSISTANT_TEXT.length), files: '2' }),
    );
    expect(chip!.disabled).toBe(true);
  });

  it('默认 user-only 字符数不等于 conversation（硬编码完整脉络会红）', () => {
    const items = seedItemsWithAssistant();
    const userOnly = serializeContextSeed(items, 'zh', 'user-only').length;
    const conversation = serializeContextSeed(items, 'zh', 'conversation').length;
    expect(userOnly).not.toBe(conversation);
    render({ items });
    expect(container.textContent ?? '').toContain(translate('raceSeedChars', { n: String(userOnly) }));
    expect(container.textContent ?? '').not.toContain(translate('raceSeedChars', { n: String(conversation) }));
  });

  it('字符数按当前模式统计（完整脉络计入助手分析）', () => {
    render({ items: seedItemsWithAssistant(), mode: 'conversation' });
    const expected = serializeContextSeed(seedItemsWithAssistant(), 'zh', 'conversation').length;
    expect(container.textContent ?? '').toContain(translate('raceSeedChars', { n: String(expected) }));
  });

  it('收件人清单取自共享契约表：选手/裁判/初审收到，执行与审计不收', () => {
    const labels = seedRecipientLabels(['racerA', 'racerB', 'racerC', 'judge', 'preJudge'], translate);
    expect(labels.to).toBe('选手 A · 选手 B · 选手 C · 裁判 · 初审');
    expect(labels.not).toBe('执行者 · 审计 · 审计 2 · 审计 3');
  });

  it('双模式分段挂载 seg-track / seg-pill，禁态保持禁点与悬停隔离', () => {
    render({ items: seedItemsWithAssistant(), mode: 'conversation' });
    const track = container.querySelector('.seg-track');
    expect(track).toBeTruthy();

    const userOnly = buttonByText(translate('raceContextModeUserOnly'))!;
    const conversation = buttonByText(translate('raceContextModeConversation'))!;
    expect(conversation.getAttribute('data-active')).toBe('true');
    expect(conversation.className).toContain('seg-pill');
    expect(conversation.className).toContain('font-semibold');
    expect(conversation.className).toContain('whitespace-nowrap');
    expect(conversation.className).toContain('disabled:cursor-not-allowed');
    expect(userOnly.getAttribute('data-active')).toBe('false');
    expect(userOnly.className).not.toContain('seg-pill');
    expect(userOnly.className).toContain('enabled:hover:text-ink');
  });

  it('收起态在 conversation 且存在默认隔离轮次时明示轮数并提供一键全部带上', () => {
    const onIncludeAllAssistant = vi.fn<() => void>();
    render({
      items: seedItemsWithAssistant(),
      mode: 'conversation',
      defaultIsolatedCount: 2,
      onIncludeAllAssistant,
    });
    expect(container.textContent ?? '').toContain(translate('raceSeedDefaultIsolatedNotice', { n: '2' }));
    const includeAllBtn = buttonByText(translate('raceSeedIncludeAllAssistant'));
    expect(includeAllBtn).toBeTruthy();
    click(includeAllBtn!);
    expect(onIncludeAllAssistant).toHaveBeenCalledTimes(1);
  });

  it('分阶段超直带上限（100k）显示真实字数、分两档提示，并支持展开标记超限省略与将截断', () => {
    const onStartDistill = vi.fn();
    const overBItems: RaceSeedItem[] = [
      { id: 'u1', text: 'A'.repeat(40_000), kind: 'normal', checked: true },
      { id: 'u2', text: 'B'.repeat(55_000), kind: 'normal', checked: true },
      { id: 'u3', text: 'C'.repeat(55_000), kind: 'normal', checked: true },
      { id: 'u4', text: '最后方案', kind: 'normal', checked: true },
    ];
    render({
      items: overBItems,
      recipients: ['builder', 'auditor'],
      mode: 'conversation',
      onStartDistill,
    });
    const noticeB = container.querySelector('[data-testid="race-seed-budget-notice"]');
    expect(noticeB).not.toBeNull();
    expect(noticeB?.textContent).toContain('超出直带上限');
    expect(container.textContent).toContain('/ 100,000 字');
    const distillBtn = buttonByText(translate('raceDistillTrigger'));
    expect(distillBtn).toBeDefined();
    click(distillBtn!);
    expect(onStartDistill).toHaveBeenCalledTimes(1);

    const filterBtn = buttonByText(translate('raceSeedBudgetExpandFilter'));
    expect(filterBtn).toBeDefined();
    click(filterBtn!);
    expect(container.querySelector('[data-seed-clipped-badge]')?.textContent).toBe('将截断');
    expect(container.querySelector('[data-seed-omitted-badge]')?.textContent).toBe('超限省略');
    const u4Row = container.querySelectorAll('[data-seed-budget-status="kept"]');
    expect(u4Row.length).toBeGreaterThanOrEqual(1);

    // 超出提炼上限（160k）时切换为两上限并列的诚实提示
    act(() => roots.pop()?.unmount());
    container.innerHTML = '';
    const overAItems: RaceSeedItem[] = [
      { id: 'u1', text: 'A'.repeat(60_000), kind: 'normal', checked: true },
      { id: 'u2', text: 'B'.repeat(60_000), kind: 'normal', checked: true },
      { id: 'u3', text: 'C'.repeat(60_000), kind: 'normal', checked: true },
      { id: 'u4', text: '最后方案', kind: 'normal', checked: true },
    ];
    render({
      items: overAItems,
      recipients: ['builder', 'auditor'],
      mode: 'conversation',
      onStartDistill,
    });
    const noticeA = container.querySelector('[data-testid="race-seed-budget-notice"]');
    expect(noticeA?.textContent).toContain('100,000');
    expect(noticeA?.textContent).toContain('160,000');
    expect(noticeA?.textContent).toContain('写清最终要求');
  });
});
