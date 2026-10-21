/**
 * dock/rail 菜单迁移契约（Phase 2）：
 * 四个 useAirspaceMenu 调用点全部改走 PopoverSurface —— airspace 登记由
 * 「菜单矩形是否真实伸进 dock 占位」自动决定，不再有 dockMenuCount 计数。
 *
 * 这里做源码形状锚点（菜单交互与相交判据由 PopoverSurface.test 覆盖）：
 * - useAirspaceMenu.ts 已删除、chatStore 不再有 dockMenuCount；
 * - RightDock 两个菜单 bottom-end、保留 leaving 动效；
 * - ChatView TermRailButton / OpenInRail 向左展开、无动效类、Esc handler 仍在。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8');
}

describe('dock/rail 菜单 airspace 迁移', () => {
  it('useAirspaceMenu 与 dockMenuCount 已彻底删除', () => {
    expect(existsSync(join(process.cwd(), 'src/renderer/src/hooks/useAirspaceMenu.ts'))).toBe(false);
    expect(read('src/renderer/src/store/chatStore.ts')).not.toContain('dockMenuCount');
  });

  it('RightDock 两个菜单走 PopoverSurface bottom-end 并保留离场动效', () => {
    const text = read('src/renderer/src/components/RightDock.tsx');
    expect(text).not.toContain('useAirspaceMenu');
    expect(text).not.toContain('createPortal');
    expect(text).toContain('source="dock.allTabs"');
    expect(text).toContain('source="dock.addTab"');
    expect(text).toContain('align="bottom-end"');
    expect(text).toContain('leaving={listLeaving}');
    expect(text).toContain('leaving={menuLeaving}');
  });

  it('ChatView TermRailButton 走 PopoverSurface left-end、无动效类、保留 Esc', () => {
    const text = read('src/renderer/src/components/ChatView.tsx');
    expect(text).not.toContain('useAirspaceMenu');
    expect(text).toContain('source="rail.term"');
    expect(text).toContain('align="left-end"');
    expect(text).toContain('animated={false}');
    expect(text).toContain("if (e.key === 'Escape') setOpen(false);");
  });

  it('OpenInRail 走 PopoverSurface left-end、animated=false、保留 useEscClose', () => {
    const text = read('src/renderer/src/components/OpenInRail.tsx');
    expect(text).not.toContain('useAirspaceMenu');
    expect(text).toContain('source="rail.openIn"');
    expect(text).toContain('align="left-end"');
    expect(text).toContain('animated={false}');
    expect(text).toContain('useEscClose(open, () => setOpen(false))');
  });

  it('WebBrowserPanel「…」菜单走 PopoverSurface，保留 Esc 与 z-50/z-40', () => {
    const text = read('src/renderer/src/components/WebBrowserPanel.tsx');
    expect(text).toContain('source="web.more"');
    expect(text).toContain('backdropZ="z-40"');
    expect(text).toContain('useEscClose(menuOpen, () => setMenuOpen(false))');
    expect(text).not.toContain('moreDropStyle');
  });
});
