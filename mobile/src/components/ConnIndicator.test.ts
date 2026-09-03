import { describe, expect, it } from 'vitest';
import { connDotView } from './ConnIndicator';
import { getRelayCandidates } from './ServerSelectSheet';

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

describe('getRelayCandidates 候选服务器列表提取与去重', () => {
  it('当 relayCandidates 未传或为空时，仅返回当前的有效 relayUrl', () => {
    expect(getRelayCandidates('wss://relay.example.com/ws')).toEqual(['wss://relay.example.com/ws']);
    expect(getRelayCandidates('wss://relay.example.com/ws', [])).toEqual(['wss://relay.example.com/ws']);
    expect(getRelayCandidates('', [])).toEqual([]);
  });

  it('去重并过滤空白项，且当有多个不同地址时返回准确的候选列表', () => {
    const candidates = getRelayCandidates('wss://192.168.1.100:9190', [
      'wss://relay-hk.example.com/ws',
      'wss://192.168.1.100:9190',
      '   ',
      'wss://relay-hk.example.com/ws',
    ]);
    expect(candidates).toEqual([
      'wss://192.168.1.100:9190',
      'wss://relay-hk.example.com/ws',
    ]);
    expect(candidates.length).toBe(2);
  });

  it('当候选列表中只有当前地址时，候选数量为 1，不可触发多服务器切换', () => {
    const candidates = getRelayCandidates('wss://192.168.1.100:9190', [
      'wss://192.168.1.100:9190',
    ]);
    expect(candidates.length).toBe(1);
    expect(candidates.length > 1).toBe(false);
  });
});
