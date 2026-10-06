/**
 * ListAgents 花名册解析器（`parseAgentRoster`）回归。
 *
 * 背景（2026-10-03 实测）：claude 的 `ListAgents` 结果是**纯文本花名册**、不是 JSON，
 * 旧口径（`parseResultJson` 要求以 `{`/`[` 开头）必然解析失败 → 花名册信息整块被丢弃，
 * 用户只看到「Listed agents」一行。本用例钉住新解析器的结构，并覆盖畸形输入不丢内容。
 *
 * 真实语料取自本机会话落盘 `%APPDATA%/CyberSlots/messages/<id>.json`。
 */
import { describe, expect, it } from 'vitest';

import { parseAgentRoster } from './turnFold';

const REAL =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it ' +
  '(it is not listed below; a message to it would be a message to yourself).\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

describe('parseAgentRoster：ListAgents 纯文本花名册', () => {
  it('★ 真实样本：header + 子代理(名=角色/id=引擎id) + 对等会话(名/ref/状态/年龄)', () => {
    const r = parseAgentRoster(REAL)!;
    expect(r.sessionName).toBe('cyberslots-f9');
    expect(r.sessionRef).toBe('42ba04');

    expect(r.subagents).toHaveLength(1);
    // 主名 = 角色（racer-opus），ref = 引擎 id —— 与卡体列展示口径一致
    expect(r.subagents[0]).toEqual({ kind: 'subagent', name: 'racer-opus', ref: 'a6315e02e249b1966', state: 'running', age: '6m' });

    expect(r.peers).toHaveLength(3);
    expect(r.peers[0]).toEqual({ kind: 'peer', name: 'cyberslots-ab', ref: 'c863fd', mode: 'interactive', state: 'busy', age: '7m' });
    expect(r.peers[1]).toEqual({ kind: 'peer', name: 'cyberslots-c2', ref: '4606e7', mode: 'interactive', state: 'idle', age: '3m' });
    expect(r.rawLines).toEqual([]);
    expect(r.extras).toEqual([]);
  });

  it('空 / 无小节 / undefined → 返回 undefined（调用方回退 ToolLine）', () => {
    expect(parseAgentRoster(undefined)).toBeUndefined();
    expect(parseAgentRoster('')).toBeUndefined();
    expect(parseAgentRoster('   \n  ')).toBeUndefined();
    // 有内容但没有任何可识别小节头 → 也算解析不出（不编造空花名册）
    expect(parseAgentRoster('just some prose\nno sections here')).toBeUndefined();
    // JSON 数组（旧测试形态）不是花名册 → undefined
    expect(parseAgentRoster('[{"name":"a","ref":"aa0001"}]')).toBeUndefined();
  });

  it('无 header 行也能解析（容错）：sessionName 缺省，成员照常', () => {
    const r = parseAgentRoster('Subagents (0):\n\nPeer sessions (1):\n  solo [aa11bb]  ·  interactive  ·  idle  ·  started 1m ago')!;
    expect(r.sessionName).toBeUndefined();
    expect(r.subagents).toEqual([]);
    expect(r.peers[0]!.name).toBe('solo');
    expect(r.peers[0]!.ref).toBe('aa11bb');
  });

  it('未知小节 → extras（引擎将来加 section 不被静默吞）', () => {
    const r = parseAgentRoster('Subagents (0):\n\nOrchestrators (2):\n  lead-1\n  lead-2')!;
    expect(r.extras).toHaveLength(1);
    expect(r.extras[0]!.title).toBe('Orchestrators');
    expect(r.extras[0]!.lines).toEqual(['lead-1', 'lead-2']);
  });

  it('段数不足 / 畸形行 → rawLines（不丢内容），不误当成员', () => {
    const r = parseAgentRoster('Subagents (1):\n  a6315e02e249b1966  ·  racer-opus  ·  running\n  garbage line without separators')!;
    expect(r.subagents).toEqual([]);
    expect(r.rawLines).toEqual(['a6315e02e249b1966  ·  racer-opus  ·  running', 'garbage line without separators']);
  });

  it('peer 缺 [ref] 时 ref 为 undefined、name 原样保留', () => {
    const r = parseAgentRoster('Peer sessions (1):\n  unnamed-peer  ·  interactive  ·  busy  ·  started 4m ago')!;
    expect(r.peers[0]!.name).toBe('unnamed-peer');
    expect(r.peers[0]!.ref).toBeUndefined();
  });
});
