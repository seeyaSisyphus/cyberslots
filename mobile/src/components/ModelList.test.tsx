/**
 * @vitest-environment jsdom
 *
 * 手机端 ModelList 包装器接线锚点（2026-10-27 收口）。
 *
 * 实现已下沉 `src/shared-ui/components/ModelList.tsx`（唯一真源，契约 455）：
 * 分组归并 / 首次出现序 / 当前值勾选 / 键盘 ARIA 的逐条断言在
 * `src/shared/modelCatalog.test.ts` 与 `src/shared-ui/components/ModelList.test.tsx`。
 * 本文件只钉「包装器能把共享件按公开 API 渲染出来」——防止 re-export 路径写错
 * 而两端行为静默分叉（改坏 re-export 会红）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelList } from './ModelList';

describe('mobile ModelList wrapper', () => {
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

  it('渲染共享件：分组头 + 当前项勾选 + 点击回传 value', () => {
    const onPick = vi.fn();
    act(() =>
      root.render(
        <ModelList
          items={[
            { value: 'inherit', label: '跟随引擎默认' },
            { value: 'wb/a', label: 'A', group: 'wb', groupLabel: 'WB' },
          ]}
          current="wb/a"
          onPick={onPick}
        />,
      ),
    );
    expect(host.querySelector('[data-model-list]')).not.toBeNull();
    expect(host.querySelector('[data-model-group="wb"]')?.textContent).toContain('WB');
    const current = host.querySelector('[data-value="wb/a"]');
    expect(current?.getAttribute('data-current')).toBe('');
    act(() => (host.querySelector('[data-value="wb/a"]') as HTMLButtonElement).click());
    expect(onPick).toHaveBeenCalledWith('wb/a');
  });
});
