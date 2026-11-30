// @vitest-environment jsdom
/**
 * RaceRoleRows — 桌面赛马角色行共用件的行为锚点（契约 261 / 350）。
 *
 * 为什么需要它：桌面此前三面各写一份行（发令 / 调整角色 / 设置默认），列宽与
 * DSH 附翼形态各自漂移；收口成一件后，「哪些差异是档位、哪些是 bug」只由本组件
 * 决定。本组锁住核心差异，防止后续有人把逻辑散回调用方：
 * 1. 默认与覆盖解析：通过共享 `resolveTarget` 直接加载 `settings.engineDefaults` → 目录默认；
 * 2. 附翼档位：引擎支持 preset 时，Builder 在会话创建前可切、创建后转只读锁形；
 *    非 Builder 恒为静态锁；引擎不支持 preset（非 dsh）则整行附翼不出现；
 * 3. `meta.phase`：总控档的环节归属徽标（`data-tune-phase`）由行渲染。
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import { createDesktopTargetResolver } from '../../hooks/useEngineTargetResolver';
import { RaceRoleRows, type RaceRoleRowsProps } from './RaceRoleRows';

const roots: Root[] = [];

beforeEach(() => {
  useChatStore.setState({ settings: { language: 'zh' } as never });
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

const emptyResolver = createDesktopTargetResolver({
  modelOptions: () => [],
  defaultModel: () => '',
  effortOptions: () => [],
});

function render(props: Partial<RaceRoleRowsProps> = {}): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <RaceRoleRows
        roles={['builder']}
        values={{ builder: { engine: 'codex', modelId: '', effort: '' } }}
        modelOptions={() => []}
        resolveTarget={emptyResolver}
        engineOrder={['codex', 'dsh']}
        onChange={() => {}}
        {...props}
      />,
    );
  });
  return container;
}

/** 触发钮/文本里是否出现某段文案。 */
const hasText = (c: HTMLElement, text: string): boolean => (c.textContent ?? '').includes(text);

describe('RaceRoleRows · 模型与思考深度默认加载', () => {
  it('设置档与发令档均直接回显引擎设置/目录默认，不出现「跟随引擎默认」或「默认（最大档）」', () => {
    const modelOptions = () => [{ value: 'm1', label: 'M1' }, { value: 'm2', label: 'M2' }];
    const c = render({
      modelOptions,
      resolveTarget: createDesktopTargetResolver(
        {
          modelOptions,
          defaultModel: () => 'm1',
          effortOptions: () => ['low', 'medium', 'high'],
          defaultEffort: () => 'high',
        },
        { codex: { modelId: 'm2', effort: 'low' } },
      ),
    });
    expect(hasText(c, 'M2')).toBe(true);
    expect(hasText(c, 'Low')).toBe(true);
    expect(hasText(c, '跟随引擎默认')).toBe(false);
    expect(hasText(c, '默认（最大档）')).toBe(false);
    expect(hasText(c, '引擎默认')).toBe(false);
  });

  it('目录为空时不渲染「引擎默认」哨兵，展示占位横杠', () => {
    const emptyCatalog = render({ modelOptions: () => [], resolveTarget: emptyResolver });
    expect(hasText(emptyCatalog, '引擎默认')).toBe(false);
    expect(hasText(emptyCatalog, '跟随引擎默认')).toBe(false);
    expect(hasText(emptyCatalog, '—')).toBe(true);
  });
});

describe('RaceRoleRows · DSH 模式附翼档位', () => {
  it('引擎不支持 preset（如 codex）→ 不渲染模式附翼', () => {
    const c = render({
      values: { builder: { engine: 'codex', modelId: '', effort: '', agentPreset: 'standard' } },
      modelOptions: () => [],
    });
    expect(hasText(c, '模式')).toBe(false);
  });

  it('发令/设置（editable）Builder 行给可切模式下拉', () => {
    const c = render({
      values: { builder: { engine: 'dsh', modelId: '', effort: '', agentPreset: 'standard' } },
    });
    expect(c.querySelector('[data-preset-wing="editable"]')).not.toBeNull();
    const combos = [...c.querySelectorAll('button[role="combobox"]')];
    expect(combos.some((b) => (b.textContent ?? '').includes('标准模式'))).toBe(true);
  });

  it('执行者会话已创建（builderPresetEditable=false）→ 转只读锁形并如实展示当前模式', () => {
    const c = render({
      values: { builder: { engine: 'dsh', modelId: '', effort: '', agentPreset: 'minimal' } },
      builderPresetEditable: false,
    });
    expect(hasText(c, '极简模式')).toBe(true);
    expect(c.querySelector('[data-preset-wing="readonly"]')).not.toBeNull();
    expect(c.querySelector('[data-preset-wing="editable"]')).toBeNull();
    expect([...c.querySelectorAll('button[role="combobox"]')].some((b) => (b.textContent ?? '').includes('极简模式'))).toBe(false);
  });

  it('执行者会话未创建（默认）→ 模式可切且保留草稿里的极简模式', () => {
    const c = render({
      values: { builder: { engine: 'dsh', modelId: '', effort: '', agentPreset: 'minimal' } },
    });
    const combos = [...c.querySelectorAll('button[role="combobox"]')];
    expect(combos.some((b) => (b.textContent ?? '').includes('极简模式'))).toBe(true);
  });

  it('发令/设置（editable）只读角色配 dsh → 静态标准模式锁，不可点', () => {
    const c = render({
      roles: ['racerA'],
      values: { racerA: { engine: 'dsh', modelId: '', effort: '' } },
    });
    expect(hasText(c, '标准模式')).toBe(true);
    expect([...c.querySelectorAll('button[role="combobox"]')].some((b) => (b.textContent ?? '').includes('标准模式'))).toBe(false);
  });
});

describe('RaceRoleRows · 总控档环节归属徽标', () => {
  it('meta.phase → data-tune-phase 落在行内', () => {
    const c = render({
      roles: ['auditor'],
      values: { auditor: { engine: 'codex', modelId: '', effort: '' } },
      meta: { auditor: { phase: 'upcoming' } },
    });
    const badge = c.querySelector('[data-tune-phase]');
    expect(badge?.getAttribute('data-tune-phase')).toBe('upcoming');
    expect(badge?.textContent).toBe('待执行');
  });
});
