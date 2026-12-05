/**
 * snapshotWire 纯函数叶子（从 BrowserService 搬出的减法模块，契约 448/452）：
 * 搬迁不得改变行为 —— 逐项锁住默认值、递归折算与边界夹取。
 *
 * 变异点（改坏即红）：`clampWaitMs` 少传上限 → 长超时不被夹；`collectDomInfo`
 * 不继承 loaderId → 子节点 loaderId 丢；`loaderSignature` 不排序 → 顺序不稳定。
 */

import { describe, expect, it } from 'vitest';

import {
  axValueText,
  clampChars,
  clampInt,
  clampWaitMs,
  collectDomInfo,
  collectFrameLoaders,
  hostOf,
  isBlankPage,
  loaderSignature,
  numArg,
  type DomInfoEntry,
  type DomNodeWire,
} from './snapshotWire';

describe('snapshotWire · AX/DOM 线型折算', () => {
  it('axValueText：undefined/null → 空串，其余 String 化', () => {
    expect(axValueText(undefined)).toBe('');
    expect(axValueText({ value: null })).toBe('');
    expect(axValueText({ value: 'x' })).toBe('x');
    expect(axValueText({ value: 12 })).toBe('12');
  });

  it('collectFrameLoaders/loaderSignature：递归收集并按 frameId 稳定排序', () => {
    const loaders = collectFrameLoaders({
      frame: { id: 'F2', loaderId: 'L2' },
      childFrames: [
        { frame: { id: 'F1', loaderId: 'L1' } },
        { frame: { id: 'F3', loaderId: 'L3' } },
      ],
    });
    expect([...loaders.entries()]).toEqual([
      ['F2', 'L2'],
      ['F1', 'L1'],
      ['F3', 'L3'],
    ]);
    expect(loaderSignature(loaders)).toBe('F1:L1|F2:L2|F3:L3');
  });

  it('collectDomInfo：文档节点 frameId 折算 loaderId、子节点继承、password 与标签特征标记', () => {
    const out = new Map<number, DomInfoEntry>();
    const root: DomNodeWire = {
      nodeName: '#document',
      backendNodeId: 1,
      frameId: 'F1',
      children: [
        {
          nodeName: 'INPUT',
          backendNodeId: 2,
          attributes: ['type', 'PASSWORD'],
        },
        {
          nodeName: 'DIV',
          backendNodeId: 3,
          shadowRoots: [{ nodeName: 'SPAN', backendNodeId: 4 }],
        },
      ],
    };
    collectDomInfo(root, 'FALLBACK', new Map([['F1', 'L1']]), out);
    expect(out.get(1)).toEqual({ loaderId: 'L1', frameId: 'F1', password: false });
    expect(out.get(2)).toEqual({
      loaderId: 'L1',
      frameId: 'F1',
      password: true,
      tagName: 'input',
      inputType: 'password',
    });
    expect(out.get(3)).toEqual({ loaderId: 'L1', frameId: 'F1', password: false, tagName: 'div' });
    expect(out.get(4)).toEqual({ loaderId: 'L1', frameId: 'F1', password: false, tagName: 'span' });
  });

  it('isBlankPage：空白页/newtab 命中，普通 URL 不命中', () => {
    const page = (url: string) => ({ url: () => url }) as never;
    expect(isBlankPage(page(''))).toBe(true);
    expect(isBlankPage(page('about:blank'))).toBe(true);
    expect(isBlankPage(page('chrome://newtab/'))).toBe(true);
    expect(isBlankPage(page('edge://newtab'))).toBe(true);
    expect(isBlankPage(page('https://a.example/'))).toBe(false);
  });
});

describe('snapshotWire · 入参夹取', () => {
  it('numArg：非有限数回落默认值', () => {
    expect(numArg(3, 0)).toBe(3);
    expect(numArg(Number.NaN, 7)).toBe(7);
    expect(numArg('3', 7)).toBe(7);
  });

  it('clampInt/clampChars/clampWaitMs：夹在 [下限, max]，非法值回落', () => {
    expect(clampInt(0, 100, 10)).toBe(1);
    expect(clampInt(500, 100, 10)).toBe(100);
    expect(clampInt(Number.NaN, 100, 10)).toBe(10);
    expect(clampChars(0, 900)).toBe(500);
    expect(clampChars(9999, 900)).toBe(900);
    expect(clampWaitMs(1, 30_000)).toBe(500);
    expect(clampWaitMs(99_999, 30_000)).toBe(30_000);
    expect(clampWaitMs('x', 30_000)).toBe(10_000);
  });

  it('hostOf：非法 URL → 空串，合法 URL → 小写 host', () => {
    expect(hostOf('not a url')).toBe('');
    expect(hostOf('https://A.Example/path')).toBe('a.example');
  });
});
