/**
 * @vitest-environment node
 *
 * 页面 raw → `WebRecordingStep` 的唯一转换点测试。
 *
 * 这里锁的是**产物不变式**，不是字段清单：
 *  1. URL 一律脱敏（含 OAuth `code`）—— 步骤对象会随消息落盘再进引擎上下文；
 *  2. 空串/类型不符一律落 undefined（产物里不留 `role: ""` 这种噪声）；
 *  3. 非正尺寸 box 丢弃（0×0 的裁图只会产出纯白 PNG）；
 *  4. 框架源码路径归一到工程相对路径（绝对路径不进产物）。
 */

import { describe, expect, it } from 'vitest';

import { buildRecordingStep, normalizeSourcePath, type RecordStepContext } from './recordStep';

const ctx = (over: Partial<RecordStepContext> = {}): RecordStepContext => ({
  id: 'rec-1',
  title: 'Enlight',
  fallbackUrl: 'https://e.example/subsystem/x',
  root: '/repo/app',
  ownership: 'external',
  createdAt: 1000,
  ...over,
});

describe('buildRecordingStep', () => {
  it('映射语义字段，并丢弃空串/类型不符的字段', () => {
    const s = buildRecordingStep({
      action: 'click',
      selector: '#a',
      role: 'button',
      accessibleName: '发布',
      elementText: '',
      testId: 'publish',
      ariaSnapshot: 'button "发布"',
      context: 'dialog "确认发布"',
      optionsSeen: ['a', 1, 'b'],
      optionsTotal: 3,
      value: '',
      box: { x: 1, y: 2, width: 10, height: 20 },
    }, ctx());
    expect(s).toMatchObject({
      action: 'click', selector: '#a', role: 'button', accessibleName: '发布',
      testId: 'publish', ariaSnapshot: 'button "发布"', context: 'dialog "确认发布"',
      optionsSeen: ['a', 'b'], optionsTotal: 3, url: 'https://e.example/subsystem/x',
      title: 'Enlight', ownership: 'external', createdAt: 1000,
    });
    expect(s.elementText).toBeUndefined();
  });

  it('URL **必打码**：OAuth code 与 session_state 都不进产物', () => {
    const s = buildRecordingStep({ action: 'navigate' }, ctx({
      fallbackUrl: 'https://e.example/cb?session_state=33fcb107&code=ca801f3f&q=1',
    }));
    expect(s.url).not.toContain('33fcb107');
    expect(s.url).not.toContain('ca801f3f');
    expect(s.url).toContain('code=***');
    expect(s.url).toContain('q=1');
  });

  it('页面侧上报的 navigate 目标 URL 同样过脱敏（不是只处理兜底）', () => {
    const s = buildRecordingStep({ action: 'navigate', url: 'https://t.example/p?token=abc' }, ctx());
    expect(s.url).toBe('https://t.example/p?token=***');
  });

  it('非正尺寸 box 丢弃（0×0 裁图 = 纯白 PNG）', () => {
    expect(buildRecordingStep({ action: 'click', box: { x: 0, y: 0, width: 0, height: 0 } }, ctx()).box).toBeUndefined();
    expect(buildRecordingStep({ action: 'click', box: { x: 0, y: 0, width: -3, height: 5 } }, ctx()).box).toBeUndefined();
  });

  it('框架源码绝对路径归一到工程相对路径', () => {
    const s = buildRecordingStep({ action: 'click', componentSource: '/repo/app/src/views/FilterBar.vue:23:5' }, ctx());
    expect(s.componentSource).toBe('src/views/FilterBar.vue:23:5');
  });
});

describe('normalizeSourcePath', () => {
  it('协议前缀 / 盘符前导斜杠 / webpack 残留前缀都被剥掉', () => {
    expect(normalizeSourcePath('webpack-internal:///./src/a.tsx:1:2', '/repo/app')).toBe('src/a.tsx:1:2');
    expect(normalizeSourcePath('file:///D:/repo/app/src/b.vue:3', 'D:\\repo\\app')).toBe('src/b.vue:3');
    expect(normalizeSourcePath('', '/repo')).toBe('');
  });
});
