// @vitest-environment jsdom
/**
 * EditorTabBar 关闭按钮热区扩展与交互回归测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setI18nLang } from '../../i18nLang';
import EditorTabBar from './EditorTabBar';

const roots: Root[] = [];

beforeEach(() => {
  setI18nLang('zh');
});

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return host;
}

afterEach(async () => {
  while (roots.length > 0) {
    const r = roots.pop()!;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('EditorTabBar 标签关闭按钮热区', () => {
  it('保持 16×16 视觉槽位的同时通过 ::before 向外扩展 4px 点击热区，且点击关闭不冒泡选中标签', async () => {
    const ROOT = '/repo/demo';
    const FILE_A = `${ROOT}/src/a.ts`;
    const FILE_B = `${ROOT}/src/b.ts`;
    const onSelectTab = vi.fn();
    const onRequestClose = vi.fn();

    const host = await mount(
      <EditorTabBar
        sessionId="s-editor-tab-test"
        tabs={[{ path: FILE_A }, { path: FILE_B }]}
        activePath={FILE_A}
        roots={[ROOT]}
        dirtyPaths={new Set([FILE_B])}
        showExpandTree={false}
        treeCollapsed={false}
        onExpandTree={vi.fn()}
        onSelectTab={onSelectTab}
        onRequestClose={onRequestClose}
        onCloseSaved={vi.fn()}
        onRevealInTree={vi.fn()}
        onCopyRelPath={vi.fn()}
      />,
    );

    const closeBtnA = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!;
    const closeBtnB = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_B}"]`)!;
    expect(closeBtnA).toBeTruthy();
    expect(closeBtnB).toBeTruthy();

    for (const btn of [closeBtnA, closeBtnB]) {
      expect(btn.className).toContain('relative');
      expect(btn.className).toContain('h-4');
      expect(btn.className).toContain('w-4');
      expect(btn.className).toContain('before:absolute');
      expect(btn.className).toContain('before:-inset-1');
      expect(btn.className).toContain("before:content-['']");
    }

    await act(async () => {
      closeBtnB.click();
    });

    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith([FILE_B]);
    expect(onSelectTab).not.toHaveBeenCalled();
  });

  it('工作区外标签展示只读锁标识并写入 data-readonly，工作区内标签不显示', async () => {
    const ROOT = '/repo/demo';
    const INSIDE = `${ROOT}/src/a.ts`;
    const OUTSIDE = '/home/u/.claude/plans/plan.md';

    const host = await mount(
      <EditorTabBar
        sessionId="s-editor-tab-ro"
        tabs={[{ path: INSIDE }, { path: OUTSIDE }]}
        activePath={OUTSIDE}
        roots={[ROOT]}
        dirtyPaths={new Set()}
        showExpandTree={false}
        treeCollapsed={false}
        onExpandTree={vi.fn()}
        onSelectTab={vi.fn()}
        onRequestClose={vi.fn()}
        onCloseSaved={vi.fn()}
        onRevealInTree={vi.fn()}
        onCopyRelPath={vi.fn()}
      />,
    );

    const insideTab = host.querySelector<HTMLElement>(`[data-editor-tab="${INSIDE}"]`)!;
    const outsideTab = host.querySelector<HTMLElement>(`[data-editor-tab="${OUTSIDE}"]`)!;
    expect(insideTab.hasAttribute('data-readonly')).toBe(false);
    expect(insideTab.querySelector('[data-tab-readonly]')).toBeNull();
    expect(outsideTab.getAttribute('data-readonly')).toBe('true');
    expect(outsideTab.querySelector('[data-tab-readonly]')).toBeTruthy();
  });

  it('roots 为空或 readOnly 与 dirty 并存时正确保留只读与未保存语义', async () => {
    const OUTSIDE = '/home/u/.claude/plans/dirty.md';
    const host = await mount(
      <EditorTabBar
        sessionId="s-editor-tab-ro-dirty"
        tabs={[{ path: OUTSIDE }]}
        activePath={OUTSIDE}
        roots={[]}
        dirtyPaths={new Set([OUTSIDE])}
        showExpandTree={false}
        treeCollapsed={false}
        onExpandTree={vi.fn()}
        onSelectTab={vi.fn()}
        onRequestClose={vi.fn()}
        onCloseSaved={vi.fn()}
        onRevealInTree={vi.fn()}
        onCopyRelPath={vi.fn()}
      />,
    );

    const tab = host.querySelector<HTMLElement>(`[data-editor-tab="${OUTSIDE}"]`)!;
    expect(tab.getAttribute('data-readonly')).toBe('true');
    expect(tab.getAttribute('data-dirty')).toBe('true');
    expect(tab.querySelector('[data-tab-readonly]')).toBeTruthy();
    expect(tab.querySelector('[data-tab-dirty-dot]')).toBeTruthy();
    expect(tab.querySelector('.sr-only')?.textContent).toBe('只读');

    const allBtn = host.querySelector<HTMLButtonElement>('button[data-action="all-open-files"]')!;
    await act(async () => allBtn.click());
    const allMenu = document.body.querySelector<HTMLElement>('[data-menu="all-open-files"]')!;
    const menuLock = allMenu.querySelector('[data-menu-readonly]');
    expect(menuLock).toBeTruthy();
    expect(menuLock!.getAttribute('aria-hidden')).toBe('true');
    expect(menuLock!.closest('button')?.querySelector('.sr-only')?.textContent).toBe('只读');
  });
});
