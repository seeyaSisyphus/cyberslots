/**
 * externalCapture 纯函数单测（来源 2 无 CDP 降级形态主进程半边）：
 * 窗口源过滤（排除自身 HWND/无标题）、原生句柄 → 源 id 换算、
 * 全分辨率缩略图请求尺寸（物理像素 = DIP × scaleFactor，多屏取最大边）。
 * electron / fsService / logger 全部 mock，不触发真实枚举与落盘。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  desktopCapturer: { getSources: vi.fn() },
  ipcMain: { handle: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn() },
  screen: { getAllDisplays: () => [] },
}));

vi.mock('../fs/fsService', () => ({ saveTempAttachment: vi.fn() }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { fullResThumbSize, handleToId, isAnnotatableWindow, mergeWindowLists } from './externalCapture';

describe('isAnnotatableWindow', () => {
  it('排除自身窗口（源 id 命中 HWND 集合）', () => {
    const own = new Set(['101', '202']);
    expect(isAnnotatableWindow({ id: '101', name: 'CyberSlots' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '303', name: 'Chrome' }, own)).toBe(true);
  });

  it('排除无标题/纯空白标题窗口', () => {
    const own = new Set<string>();
    expect(isAnnotatableWindow({ id: '1', name: '' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '2', name: '   ' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '3', name: ' Chrome ' }, own)).toBe(true);
  });
});

describe('handleToId', () => {
  it('8 字节句柄按 64 位无符号读取', () => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(0x1A0B3Cn);
    expect(handleToId(buf)).toBe(String(0x1A0B3C));
  });

  it('4 字节句柄按 32 位无符号读取（32 位兜底）', () => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(0xFEED, 0);
    expect(handleToId(buf)).toBe(String(0xFEED));
  });
});

describe('fullResThumbSize', () => {
  it('物理像素 = DIP × scaleFactor，多显示器取最大边', () => {
    const size = fullResThumbSize([
      { width: 1920, height: 1080, scaleFactor: 1 },
      { width: 2560, height: 1440, scaleFactor: 1.5 },
    ]);
    expect(size).toEqual({ width: 3840, height: 2160 });
  });

  it('无显示器信息时给 1080p 兜底', () => {
    expect(fullResThumbSize([])).toEqual({ width: 1920, height: 1080 });
  });
});

describe('mergeWindowLists', () => {
  const dcSrc = (id: string, empty = false) => ({
    id,
    thumbnail: {
      isEmpty: () => empty,
      toDataURL: () => `data:image/png;base64,${id}`,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
  });

  it('PS 枚举为权威（含 desktopCapturer 漏掉的窗口），缩略图按 HWND 对齐贴上', () => {
    const rows = mergeWindowLists(
      [
        { hwnd: '1001', title: '赛博老虎机外部页 - Google Chrome', proc: 'chrome', minimized: false },
        { hwnd: '2002', title: 'TODO.txt - 记事本', proc: 'notepad', minimized: true },
      ],
      [dcSrc('2002')], // chrome 故意不在 dc 源里（P14 实测场景）
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: '1001', name: '赛博老虎机外部页 - Google Chrome', app: 'chrome' });
    expect(rows[1]).toMatchObject({ id: '2002', name: 'TODO.txt - 记事本', app: 'notepad', minimized: true, thumbDataUrl: 'data:image/png;base64,2002' });
  });

  it('空缩略图源不贴 thumbDataUrl；proc 空时 app 缺省', () => {
    const rows = mergeWindowLists([{ hwnd: '3', title: 'X', proc: '', minimized: false }], [dcSrc('3', true)]);
    expect(rows[0]).toEqual({ id: '3', name: 'X' });
  });

  it('desktopCapturer 独有源不进列表（PS 枚举是超集；防自身窗口经 dc 漏回）', () => {
    const rows = mergeWindowLists([], [dcSrc('999')]);
    expect(rows).toEqual([]);
  });
});
