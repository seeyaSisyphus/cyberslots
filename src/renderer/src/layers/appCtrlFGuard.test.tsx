// @vitest-environment jsdom
/**
 * App Ctrl+F 守卫 — 计划 I8 的可红锚点。
 *
 * 计划要求的文件名是 GlobalSearchDialog.shortcut.test.tsx；本会话允许面不包含
 * 该组件文件，故把同一契约收在 layers 测试目录：静态锚定 App.tsx 的守卫行 +
 * 行为验证 anyOverlayOpen() 随 LayerSurface 挂载/卸载变化。
 */

import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import LayerSurface from './LayerSurface';
import { anyOverlayOpen, reset } from './layerStore';
import { mountWithLayerRoot } from './testUtils';

beforeEach(() => {
  reset();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('App Ctrl+F 守卫', () => {
  it('App.tsx 在 anyOverlayOpen() 且搜索未开时拦截 Ctrl+F', () => {
    const source = readFileSync('src/renderer/src/App.tsx', 'utf8');
    expect(source).toContain(
      "if (key === 'f' && anyOverlayOpen() && !useChatStore.getState().sidebarSearchOpen) return;",
    );
  });

  it('anyOverlayOpen() 只认 active surface：打开为 true，关闭/卸载为 false', async () => {
    expect(anyOverlayOpen()).toBe(false);
    const h = await mountWithLayerRoot(
      'window',
      <LayerSurface mode="window" z="z-40" source="test.ctrlF">
        <div>layer</div>
      </LayerSurface>,
    );
    expect(anyOverlayOpen()).toBe(true);
    await h.unmount();
    expect(anyOverlayOpen()).toBe(false);
  });
});
