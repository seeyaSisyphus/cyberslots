import { describe, expect, it } from 'vitest';
import { connDotView } from './ConnIndicator';

describe('ConnIndicator 连接与延迟指示器状态及颜色判定', () => {
  it('已连接 ready 状态下：无延迟或 <=1500ms 显示绿色 var(--ok)', () => {
    expect(connDotView('ready', null)).toEqual({ glyph: '●', color: 'var(--ok)', labelKey: 'connConnected' });
    expect(connDotView('ready', undefined)).toEqual({ glyph: '●', color: 'var(--ok)', labelKey: 'connConnected' });
    expect(connDotView('ready', 50)).toEqual({ glyph: '●', color: 'var(--ok)', labelKey: 'connConnected' });
    expect(connDotView('ready', 1500)).toEqual({ glyph: '●', color: 'var(--ok)', labelKey: 'connConnected' });
  });

  it('已连接 ready 状态下：延迟高于 1500ms 到 3000ms 之间显示黄色 var(--warn)', () => {
    expect(connDotView('ready', 1501)).toEqual({ glyph: '●', color: 'var(--warn)', labelKey: 'connConnected' });
    expect(connDotView('ready', 2000)).toEqual({ glyph: '●', color: 'var(--warn)', labelKey: 'connConnected' });
    expect(connDotView('ready', 3000)).toEqual({ glyph: '●', color: 'var(--warn)', labelKey: 'connConnected' });
  });

  it('已连接 ready 状态下：延迟高于 3000ms 显示红色 var(--err)', () => {
    expect(connDotView('ready', 3001)).toEqual({ glyph: '●', color: 'var(--err)', labelKey: 'connConnected' });
    expect(connDotView('ready', 4500)).toEqual({ glyph: '●', color: 'var(--err)', labelKey: 'connConnected' });
  });

  it('非 ready 状态下返回对应的状态指示', () => {
    expect(connDotView('reconnecting')).toEqual({ glyph: '◌', color: 'var(--warn)', labelKey: 'connReconnecting', breathing: true });
    expect(connDotView('disconnected')).toEqual({ glyph: '○', color: 'var(--err)', labelKey: 'connDisconnected' });
    expect(connDotView('connecting')).toEqual({ glyph: '◌', color: 'var(--ink-faint)', labelKey: 'connConnecting' });
  });
});
