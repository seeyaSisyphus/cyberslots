/**
 * webContextMenu 单测：内置浏览器页面右键菜单的分流真源（契约 415）。
 *
 * 钉死的不是「菜单长得像 Chrome」这个感觉，而是可判红的分流规则：
 *  1. 五种上下文形态（链接 / 媒体 / 可编辑 / 选中 / 页面兜底）各自的确切条目序列；
 *  2. enabled 映射（editFlags、canGoBack/Forward、http 白名单）逐项对应；
 *  3. 组间单分隔符、inspect 恒定垫底、导航组只在纯页面兜底出现；
 *  4. 文案 zh/en 成对完备，关键措辞与渲染层工具栏同源（后退/前进/重新加载）。
 */

import { describe, expect, it } from 'vitest';

import {
  buildWebContextMenuEntries,
  type WebContextMenuEntry,
  type WebContextMenuInput,
  type WebContextMenuItem,
} from './webContextMenu';

function input(over: Partial<WebContextMenuInput> = {}): WebContextMenuInput {
  return {
    linkURL: '',
    mediaType: null,
    srcURL: '',
    isEditable: false,
    hasSelection: false,
    editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: true },
    canGoBack: false,
    canGoForward: false,
    ...over,
  };
}

/** 条目压扁为动作序列（分隔符 = '|'），便于整形态精确断言。 */
function actions(entries: WebContextMenuEntry[]): string[] {
  return entries.map((e) => (e === 'separator' ? '|' : e.action));
}

function item(entries: WebContextMenuEntry[], action: string): WebContextMenuItem {
  const hit = entries.find((e): e is WebContextMenuItem => e !== 'separator' && e.action === action);
  if (!hit) throw new Error(`missing item: ${action}`);
  return hit;
}

describe('页面兜底形态（什么都没命中）', () => {
  it('纯页面 = 导航组 + 检查，导航可用性按 canGoBack/Forward 映射', () => {
    const entries = buildWebContextMenuEntries(input({ canGoBack: true, canGoForward: false }));
    expect(actions(entries)).toEqual(['back', 'forward', 'reload', '|', 'inspect']);
    expect(item(entries, 'back').enabled).toBe(true);
    expect(item(entries, 'forward').enabled).toBe(false);
    expect(item(entries, 'reload').enabled).toBe(true);
  });

  it('措辞与渲染层工具栏同源：后退/前进/重新加载/检查', () => {
    const entries = buildWebContextMenuEntries(input());
    expect(item(entries, 'back').zh).toBe('后退');
    expect(item(entries, 'forward').zh).toBe('前进');
    expect(item(entries, 'reload').zh).toBe('重新加载');
    expect(item(entries, 'reload').en).toBe('Reload');
    expect(item(entries, 'inspect').zh).toBe('检查');
    expect(item(entries, 'inspect').en).toBe('Inspect');
  });
});

describe('链接形态', () => {
  it('http(s) 链接：新页签/系统浏览器/复制地址全可用，不出导航组', () => {
    const entries = buildWebContextMenuEntries(input({ linkURL: 'https://example.com/a' }));
    expect(actions(entries)).toEqual(['openLinkInTab', 'openLinkExternal', 'copyLink', '|', 'inspect']);
    expect(item(entries, 'openLinkInTab').enabled).toBe(true);
    expect(item(entries, 'openLinkExternal').enabled).toBe(true);
    expect(item(entries, 'copyLink').enabled).toBe(true);
  });

  it('非 http(s) 链接（mailto:）：打开两项禁用，复制地址仍可用', () => {
    const entries = buildWebContextMenuEntries(input({ linkURL: 'mailto:a@b.c' }));
    expect(item(entries, 'openLinkInTab').enabled).toBe(false);
    expect(item(entries, 'openLinkExternal').enabled).toBe(false);
    expect(item(entries, 'copyLink').enabled).toBe(true);
  });
});

describe('媒体形态', () => {
  it('图片：打开/复制图/另存/复制地址，名词用「图片」', () => {
    const entries = buildWebContextMenuEntries(input({ mediaType: 'image', srcURL: 'https://example.com/x.png' }));
    expect(actions(entries)).toEqual(['openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
    expect(item(entries, 'openMediaInTab').zh).toBe('在新页签打开图片');
    expect(item(entries, 'saveMedia').zh).toBe('图片另存为…');
    expect(item(entries, 'saveMedia').en).toBe('Save Image As…');
    expect(item(entries, 'copyMediaAddress').zh).toBe('复制图片地址');
  });

  it('视频/音频无「复制图片」，名词随类型切换', () => {
    const video = buildWebContextMenuEntries(input({ mediaType: 'video', srcURL: 'https://example.com/v.mp4' }));
    expect(actions(video)).toEqual(['openMediaInTab', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
    expect(item(video, 'saveMedia').zh).toBe('视频另存为…');
    const audio = buildWebContextMenuEntries(input({ mediaType: 'audio', srcURL: 'https://example.com/a.mp3' }));
    expect(item(audio, 'saveMedia').zh).toBe('音频另存为…');
    expect(item(audio, 'copyMediaAddress').en).toBe('Copy Audio Address');
  });

  it('blob: 图片不出「新页签打开」（脱离源文档打不开），另存/复制保留', () => {
    const entries = buildWebContextMenuEntries(input({ mediaType: 'image', srcURL: 'blob:https://example.com/uuid' }));
    expect(actions(entries)).toEqual(['copyImage', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
  });
});

describe('图链接并存', () => {
  it('链接组 + 媒体组依次出场，组间恰好一条分隔符', () => {
    const entries = buildWebContextMenuEntries(input({
      linkURL: 'https://example.com/a',
      mediaType: 'image',
      srcURL: 'https://example.com/x.png',
    }));
    expect(actions(entries)).toEqual([
      'openLinkInTab', 'openLinkExternal', 'copyLink', '|',
      'openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|',
      'inspect',
    ]);
  });
});

describe('可编辑形态', () => {
  it('撤销/重做 | 剪切/复制/粘贴 | 全选，enabled 逐项映射 editFlags', () => {
    const entries = buildWebContextMenuEntries(input({
      isEditable: true,
      editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: false, canPaste: true, canSelectAll: true },
    }));
    expect(actions(entries)).toEqual(['undo', 'redo', '|', 'cut', 'copy', 'paste', '|', 'selectAll', '|', 'inspect']);
    expect(item(entries, 'undo').enabled).toBe(true);
    expect(item(entries, 'redo').enabled).toBe(false);
    expect(item(entries, 'cut').enabled).toBe(true);
    expect(item(entries, 'copy').enabled).toBe(false);
    expect(item(entries, 'paste').enabled).toBe(true);
    expect(item(entries, 'selectAll').enabled).toBe(true);
  });

  it('可编辑 + 选中不重复出选中组（复制由编辑组覆盖）', () => {
    const entries = buildWebContextMenuEntries(input({ isEditable: true, hasSelection: true }));
    expect(actions(entries).filter((a) => a === 'copy')).toHaveLength(1);
    expect(actions(entries)).not.toContain('back');
  });
});

describe('选中文本形态', () => {
  it('非可编辑有选中 = 复制 + 全选 + 检查', () => {
    const entries = buildWebContextMenuEntries(input({ hasSelection: true }));
    expect(actions(entries)).toEqual(['copy', 'selectAll', '|', 'inspect']);
    expect(item(entries, 'copy').enabled).toBe(true);
  });
});

describe('文案完备性', () => {
  it('所有形态的每个条目 zh/en 均非空', () => {
    const forms: WebContextMenuInput[] = [
      input(),
      input({ linkURL: 'https://example.com' }),
      input({ mediaType: 'image', srcURL: 'https://example.com/x.png' }),
      input({ mediaType: 'video', srcURL: 'https://example.com/v.mp4' }),
      input({ mediaType: 'audio', srcURL: 'https://example.com/a.mp3' }),
      input({ isEditable: true }),
      input({ hasSelection: true }),
    ];
    for (const form of forms) {
      for (const e of buildWebContextMenuEntries(form)) {
        if (e === 'separator') continue;
        expect(e.zh.length, `${e.action}.zh`).toBeGreaterThan(0);
        expect(e.en.length, `${e.action}.en`).toBeGreaterThan(0);
      }
    }
  });
});
