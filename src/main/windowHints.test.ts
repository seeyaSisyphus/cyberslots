// @vitest-environment node
/**
 * 浮窗「不占任务栏/Dock」平台分流守卫。
 *
 * 背景（2026-10-11 实测，Electron 44.5.1 + XFCE/xfwm4 + libwnck）：Electron 的
 * `skipTaskbar` 官方标注 @platform darwin,win32，在 Linux 是 no-op —— 萌宠窗实测
 * `_NET_WM_STATE` 无 SKIP_TASKBAR、libwnck `is_skip_tasklist()=False`，与主窗并列
 * 多占一个任务栏/Dock 项；补 `type: 'toolbar'` 后 WM 才置 SKIP_TASKBAR/SKIP_PAGER。
 * 2026-10-15 按 Electron 44.5.1 源码补齐 win/mac：win32 的 `skipTaskbar` 走
 * `ITaskbarList::DeleteTab`（对 hide/show 循环不持久）→ 也改 `type:'toolbar'`
 * （WS_EX_TOOLWINDOW）；darwin 的 `SetSkipTaskbar` 是空实现 → 逐窗排除走
 * `hiddenInMissionControl`。
 *
 * 变异自检：删掉任一分支的 type/hiddenInMissionControl、或把 darwin 也塞 type，
 * 必须转红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { nonTaskbarWindowOptions, applyFloatingWindowTitle, FLOATING_WINDOW_TITLES } from './windowHints';

describe('透明浮窗的专属窗口名（Linux 合成器排除判据）', () => {
  it('linux：写入专属窗口名（picom 等按名排除圆角/阴影/背景模糊）', () => {
    const calls: string[] = [];
    applyFloatingWindowTitle({ setTitle: (t: string) => void calls.push(t) }, 'pet', 'linux');
    applyFloatingWindowTitle({ setTitle: (t: string) => void calls.push(t) }, 'bubble', 'linux');
    expect(calls).toEqual([FLOATING_WINDOW_TITLES.pet, FLOATING_WINDOW_TITLES.bubble]);
  });

  it('win32/darwin：不写标题（既有行为零变化）', () => {
    const calls: string[] = [];
    applyFloatingWindowTitle({ setTitle: (t: string) => void calls.push(t) }, 'pet', 'win32');
    applyFloatingWindowTitle({ setTitle: (t: string) => void calls.push(t) }, 'pet', 'darwin');
    expect(calls).toEqual([]);
  });

  it('窗口名必须与主窗标题（赛博老虎机/CyberSlots）可区分，且两浮窗互不相同', () => {
    const titles = Object.values(FLOATING_WINDOW_TITLES);
    expect(new Set(titles).size).toBe(titles.length);
    for (const t of titles) {
      expect(t).not.toBe('CyberSlots');
      expect(t).toContain('CyberSlots');
    }
  });
});

describe('浮窗不占任务栏的窗口选项（平台分流）', () => {
  it('linux：skipTaskbar 无效，必须带 type=toolbar（WM 据此置 SKIP_TASKBAR/SKIP_PAGER）', () => {
    expect(nonTaskbarWindowOptions('linux')).toEqual({ skipTaskbar: true, type: 'toolbar' });
  });

  it('win32：skipTaskbar 的 DeleteTab 对 hide/show 循环不持久，必须带 type=toolbar（WS_EX_TOOLWINDOW）', () => {
    expect(nonTaskbarWindowOptions('win32')).toEqual({ skipTaskbar: true, type: 'toolbar' });
  });

  it('darwin：skipTaskbar 是空实现；逐窗排除走 hiddenInMissionControl（Dock 本就按 App 单图标）', () => {
    expect(nonTaskbarWindowOptions('darwin')).toEqual({ skipTaskbar: true, hiddenInMissionControl: true });
  });
});

/** 三类非任务栏浮窗的创建点（各自只有一处 `new BrowserWindow`，重建/预热都汇流到 create()）。 */
const NON_TASKBAR_WINDOW_FILES = [
  'src/main/pet/PetWindow.ts',
  'src/main/pet/PetBubbleWindow.ts',
  'src/main/notify/NotifyPopupWindow.ts',
] as const;

/** 剥行注释与块注释：注释里提到 `skipTaskbar`（如「Linux 下是 no-op」）不得触发误报。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('三类浮窗的接线（静态源守卫）', () => {
  for (const rel of NON_TASKBAR_WINDOW_FILES) {
    it(`${rel} 必须经 ...nonTaskbarWindowOptions() 且不得残留裸 skipTaskbar`, () => {
      const src = stripComments(readFileSync(resolve(__dirname, '../..', rel), 'utf8'));
      expect(src).toContain('...nonTaskbarWindowOptions()');
      expect(src).not.toMatch(/\bskipTaskbar\s*:/);
    });
  }

  /** 透明浮窗（萌宠/气泡）必须带专属窗口名；通知浮窗是不透明窗（自带底色），不需要。 */
  const FLOATING_TITLE_WIRING = [
    ['src/main/pet/PetWindow.ts', "'pet'"],
    ['src/main/pet/PetBubbleWindow.ts', "'bubble'"],
  ] as const;

  for (const [rel, kind] of FLOATING_TITLE_WIRING) {
    it(`${rel} 必须 applyFloatingWindowTitle(win, ${kind})`, () => {
      const src = stripComments(readFileSync(resolve(__dirname, '../..', rel), 'utf8'));
      expect(src).toMatch(new RegExp(`applyFloatingWindowTitle\\(\\s*this\\.win\\s*,\\s*${kind}\\s*\\)`));
    });
  }
});
