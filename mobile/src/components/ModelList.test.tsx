/**
 * @vitest-environment jsdom
 *
 * ModelList — 模型选择列表的共享渲染件（2026-10-17 双端统一）。
 *
 * 由来：对话内模型抽屉与设置页子代理角色选择器各自渲染同一份「provider 分组 +
 * 当前项勾选」列表，样式/分组口径分叉（子代理侧没有 provider 分类）。本文件钉住
 * 共享件的三条契约：
 *  ① 分组按**首次出现顺序**（目录顺序即引擎顺序，不重排）；
 *  ② 空 group 不渲染组头（claude 别名 / inherit 这类无 provider 槽位）；
 *  ③ 当前项 = 强调色 + ✓，点击回传 value；disabled 不可点。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelList, groupModelItems, modelSlugProvider } from './ModelList';

describe('modelSlugProvider', () => {
  it('provider/model → provider；无斜杠槽位 → 空串（不分组）', () => {
    expect(modelSlugProvider('wb/g:deepseek-flash')).toBe('wb');
    expect(modelSlugProvider('google-antigravity/claude-opus-4-6')).toBe('google-antigravity');
    expect(modelSlugProvider('sonnet')).toBe('');
    expect(modelSlugProvider('/leading')).toBe(''); // 空 provider 不当作分组
  });

  it('★ 引擎权威 provider 表优先于 id 前缀（kimi 的 id 是用户别名，可无 `/`）', () => {
    const providers = { 'GLM 5.3': 'wb', 'Kimi K3': 'wb', 'kimi/k3.1-pro': 'moonshot' };
    // 无 `/` 的别名 → 表里有就按真实 provider 归组（否则会落入无组头的中间块）。
    expect(modelSlugProvider('GLM 5.3', providers)).toBe('wb');
    expect(modelSlugProvider('Kimi K3', providers)).toBe('wb');
    // 表值覆盖前缀：id 前缀只是兜底，不是真源。
    expect(modelSlugProvider('kimi/k3.1-pro', providers)).toBe('moonshot');
    // 表里没有的条目仍按前缀 / 不分组。
    expect(modelSlugProvider('wb/deepseek-flash', providers)).toBe('wb');
    expect(modelSlugProvider('sonnet', providers)).toBe('');
  });
});

describe('groupModelItems', () => {
  it('★ 按首次出现顺序归并（不按字母重排，目录顺序即引擎顺序）', () => {
    const groups = groupModelItems([
      { value: 'b/1', label: 'B1', group: 'b' },
      { value: 'a/1', label: 'A1', group: 'a' },
      { value: 'b/2', label: 'B2', group: 'b' },
    ]);
    expect(groups.map((g) => g.group)).toEqual(['b', 'a']);
    expect(groups[0]?.items.map((i) => i.value)).toEqual(['b/1', 'b/2']);
  });
});

describe('ModelList', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (ui: JSX.Element): void => {
    act(() => root.render(ui));
  };
  const buttons = (): HTMLButtonElement[] => Array.from(host.querySelectorAll('button'));

  it('★ 有 group 渲染等宽组头；空 group 不渲染组头', () => {
    render(
      <ModelList
        items={[
          { value: 'inherit', label: '跟随引擎默认' },
          { value: 'wb/a', label: 'A', group: 'wb' },
          { value: 'wb/b', label: 'B', group: 'wb' },
        ]}
        onPick={() => undefined}
      />,
    );
    const headers = Array.from(host.querySelectorAll('div')).filter((d) => d.className.includes('font-mono'));
    expect(headers.map((h) => h.textContent)).toEqual(['wb']);
    expect(host.textContent).toContain('跟随引擎默认');
  });

  it('★ 当前项 = 强调色 + ✓；点击回传 value；disabled 不可点', () => {
    const onPick = vi.fn();
    render(
      <ModelList
        items={[
          { value: 'wb/a', label: 'A', group: 'wb' },
          { value: 'wb/b', label: 'B', group: 'wb' },
          { value: 'wb/c', label: 'C', group: 'wb', disabled: true },
        ]}
        current="wb/a"
        onPick={onPick}
      />,
    );
    const [a, b, c] = buttons();
    expect(a?.textContent).toContain('✓');
    expect(a?.className).toContain('text-accent');
    expect(b?.textContent).not.toContain('✓');

    act(() => b?.click());
    expect(onPick).toHaveBeenCalledWith('wb/b');
    act(() => c?.click());
    expect(onPick).toHaveBeenCalledTimes(1); // disabled 不派发
  });
});
