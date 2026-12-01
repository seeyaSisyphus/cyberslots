// @vitest-environment jsdom
/**
 * rightDockLayoutStore 契约单测：
 *  1. 各会话宽度按 sessionId 隔离并在 cs.rightPanelWidths.v1 持久化；
 *  2. 读取时消毒：忽略非法 JSON、非对象、非正数、非有限数（1e999→Infinity）与原型污染键，并钳制到 [200, 1140]；
 *  3. setSessionWidth / clearSessionWidth 拒绝空串与原型污染键；
 *  4. 拖拽期间 persist:false 只改内存不写盘；松手 persist:true 即便同值也落盘；
 *  5. clearSessionWidth / forgetRightDockSessionWidth / reconcileRightDockSessionWidths / copyRightDockSessionWidth；
 *  6. localStorage 读取失败保护（不覆盖既有存储且恢复后合并）与写入异常限流告警降级；
 *  7. 模拟重启后从 localStorage 完整恢复。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rlog } from '../log/logger';
import {
  RIGHT_PANEL_WIDTHS_KEY,
  copyRightDockSessionWidth,
  forgetRightDockSessionWidth,
  parseRightDockSessionWidths,
  reconcileRightDockSessionWidths,
  reloadRightDockSessionWidthsFromStorage,
  useRightDockLayoutStore,
} from './rightDockLayoutStore';

describe('rightDockLayoutStore：按对话隔离与持久化', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(RIGHT_PANEL_WIDTHS_KEY);
    reloadRightDockSessionWidthsFromStorage();
    useRightDockLayoutStore.setState({ sessionWidths: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parseRightDockSessionWidths 过滤非法输入并钳制区间 [200, 1140]', () => {
    expect(parseRightDockSessionWidths(null)).toEqual({});
    expect(parseRightDockSessionWidths('{bad-json')).toEqual({});
    expect(parseRightDockSessionWidths('null')).toEqual({});
    expect(parseRightDockSessionWidths('1')).toEqual({});
    expect(parseRightDockSessionWidths('"x"')).toEqual({});
    expect(parseRightDockSessionWidths('[100, 200]')).toEqual({});

    const raw = JSON.stringify({
      s1: 980.4,
      s2: 50,
      s3: 2500,
      badNeg: -100,
      badZero: 0,
      badStr: '800',
      '': 700,
      constructor: 777,
      prototype: 777,
    });
    const parsed = parseRightDockSessionWidths(`{"__proto__":777,"badInf":1e999,${raw.slice(1)}`);
    expect(parsed).toEqual({
      s1: 980,
      s2: 200,
      s3: 1140,
    });
    expect(Object.keys(parsed)).toEqual(['s1', 's2', 's3']);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsed, 'prototype')).toBe(false);
  });

  it('setSessionWidth 与 clearSessionWidth 拒绝空串与原型污染键', () => {
    const { setSessionWidth, clearSessionWidth } = useRightDockLayoutStore.getState();
    for (const badKey of ['', '__proto__', 'constructor', 'prototype']) {
      setSessionWidth(badKey, 900);
      expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
      expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();
      clearSessionWidth(badKey);
      expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    }
  });

  it('不同会话独立存储与读取，互不覆盖', () => {
    const { setSessionWidth } = useRightDockLayoutStore.getState();
    setSessionWidth('s-edit', 1040);
    setSessionWidth('s-chat', 560);

    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({
      's-edit': 1040,
      's-chat': 560,
    });
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({
      's-edit': 1040,
      's-chat': 560,
    });

    // 模拟重启：清空内存再从 localStorage 重新加载
    useRightDockLayoutStore.setState({ sessionWidths: {} });
    reloadRightDockSessionWidthsFromStorage();
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({
      's-edit': 1040,
      's-chat': 560,
    });
  });

  it('persist:false 只改内存；松手 persist:true 同值也落盘', () => {
    const { setSessionWidth } = useRightDockLayoutStore.getState();
    setSessionWidth('s1', 910, { persist: false });
    expect(useRightDockLayoutStore.getState().sessionWidths.s1).toBe(910);
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();

    setSessionWidth('s1', 910);
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({ s1: 910 });
  });

  it('clearSessionWidth 与 forgetRightDockSessionWidth 只清目标会话并在清空后移除存储键', () => {
    const { setSessionWidth, clearSessionWidth } = useRightDockLayoutStore.getState();
    setSessionWidth('s1', 920);
    setSessionWidth('s2', 640);

    clearSessionWidth('s1');
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s2: 640 });
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({ s2: 640 });

    forgetRightDockSessionWidth('s2');
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();

    // 不存在的会话应为静默 no-op
    clearSessionWidth('missing');
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();
  });

  it('copyRightDockSessionWidth 复制源会话覆盖且对缺失源或禁用键静默跳过', () => {
    const { setSessionWidth } = useRightDockLayoutStore.getState();
    setSessionWidth('s1', 960);

    copyRightDockSessionWidth('s1', 's2');
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s1: 960, s2: 960 });

    // 修改 s2 不影响 s1
    setSessionWidth('s2', 700);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s1: 960, s2: 700 });

    // 源会话无覆盖 / 同 id / 非法目标 id 不产生多余条目
    copyRightDockSessionWidth('missing', 's3');
    copyRightDockSessionWidth('s1', 's1');
    copyRightDockSessionWidth('s1', '__proto__');
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s1: 960, s2: 700 });
  });

  it('reconcileRightDockSessionWidths 裁剪孤儿键并在全部一致时不触发多余写入', () => {
    const { setSessionWidth } = useRightDockLayoutStore.getState();
    setSessionWidth('s1', 900);
    setSessionWidth('orphan-1', 640);
    setSessionWidth('orphan-2', 720);

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    reconcileRightDockSessionWidths(['s1', 'orphan-1', 'orphan-2']);
    expect(setItemSpy).not.toHaveBeenCalled();

    reconcileRightDockSessionWidths(new Set(['s1']));
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s1: 900 });
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({ s1: 900 });

    reconcileRightDockSessionWidths([]);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    expect(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY)).toBeNull();
  });

  it('初始读取失败时不覆盖磁盘既有数据，恢复可读后合并既有条目与本次改动', () => {
    const warnSpy = vi.spyOn(rlog, 'warn').mockImplementation(() => undefined);
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    reloadRightDockSessionWidthsFromStorage();
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // 期间读取仍失败：只更新内存，绝不覆写磁盘
    useRightDockLayoutStore.getState().setSessionWidth('sNew', 940);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ sNew: 940 });
    expect(setItemSpy).not.toHaveBeenCalled();

    // 恢复可读后：合并磁盘原有的 sOld 与本次写入的 sNew
    getItemSpy.mockRestore();
    localStorage.setItem(RIGHT_PANEL_WIDTHS_KEY, JSON.stringify({ sOld: 1080 }));
    setItemSpy.mockClear();

    useRightDockLayoutStore.getState().setSessionWidth('sNew', 960);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ sOld: 1080, sNew: 960 });
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({
      sOld: 1080,
      sNew: 960,
    });
  });

  it('写入配额或存储异常时静默降级并限流告警，恢复后可继续落盘', () => {
    const warnSpy = vi.spyOn(rlog, 'warn').mockImplementation(() => undefined);
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });

    useRightDockLayoutStore.getState().setSessionWidth('s1', 900);
    useRightDockLayoutStore.getState().setSessionWidth('s2', 640);
    expect(useRightDockLayoutStore.getState().sessionWidths).toEqual({ s1: 900, s2: 640 });
    // 连续写入失败只打一次限流警告
    expect(warnSpy).toHaveBeenCalledTimes(1);

    setItemSpy.mockRestore();
    useRightDockLayoutStore.getState().setSessionWidth('s1', 910);
    expect(JSON.parse(localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY) ?? '{}')).toEqual({
      s1: 910,
      s2: 640,
    });
  });
});
