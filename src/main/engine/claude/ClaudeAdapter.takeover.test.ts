/**
 * ClaudeAdapter 引擎内置代理「同名接管」单测。
 *
 * 真机依据（2026-09-22 探针，claude 2.1.274）：CLI 的 agent 注册表按名覆盖，且内置
 * 解析分支只对 `source==='built-in'` 生效 —— 同名注册 `Explore` 后内置的 opus cap
 * 不再参与，实际跑我们给的 model。代价（丢引擎只读护栏与 CLAUDE.md 隔离）由设置页
 * 逐条明示，这里只钉协议侧行为：
 *  ① 接管开启：用**原生名** Explore 注册来源角色（explorer）的定义与模型，且来源 slug
 *     **不再单独注册**（防 Explore/explorer 两套并存让模型随机二选一）；
 *  ② 接管关闭：一切照旧（explorer 原样注册，零回归）；
 *  ③ 来源角色缺失：不接管（不发原生名定义），也不报错；
 *  ④ 接管参与换进程指纹：开启/关闭都会让 pending 与 applied 不一致（下一条 prompt 换进程）；
 *  ⑤ 零配置指纹仍是空串（不给零配置会话白换一次进程）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;

type Priv = {
  syncAgentsInit(): void;
  setBuiltinAgentTakeovers(v: string[] | undefined): void;
  agentsKey(defs: ResolvedSubagentDef[]): string;
  pendingAgentsKey?: string;
  appliedAgentsKey?: string;
};

const EXPLORER: ResolvedSubagentDef = {
  slug: 'explorer',
  description: '只读探索',
  prompt: '你是探索者',
  tools: ['Read', 'Grep'],
  model: 'haiku',
};
const REVIEWER: ResolvedSubagentDef = { slug: 'reviewer', description: '审查', prompt: '你是审查者', model: 'opus' };
const TAKEOVER = 'claude:Explore';

function make(defs: ResolvedSubagentDef[], takeovers?: string[]) {
  const events: EngineEvent[] = [];
  const written: Json[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', subagentRoles: defs, builtinAgentTakeovers: takeovers }, (e) => events.push(e));
  (adapter as unknown as { child: { stdin: { write(s: string): boolean } } }).child = {
    stdin: { write: (s) => { written.push(JSON.parse(s) as Json); return true; } },
  };
  return { adapter, events, written, priv: adapter as unknown as Priv };
}

/** 取 initialize 帧里的 agents 表。 */
const agentsOf = (written: Json[]): Record<string, unknown> => {
  const frame = written.find((w) => w.type === 'control_request');
  const request = frame?.request as Json | undefined;
  return (request?.agents ?? {}) as Record<string, unknown>;
};

describe('ClaudeAdapter 引擎内置代理同名接管', () => {
  it('接管开启 → 原生名 Explore 携带��源角色的定义与模型；来源 slug 不再单独注册', () => {
    const { adapter, written, priv } = make([EXPLORER, REVIEWER], [TAKEOVER]);
    priv.syncAgentsInit();
    const agents = agentsOf(written);
    expect(agents.Explore).toMatchObject({ description: '只读探索', prompt: '你是探索者', model: 'haiku', tools: ['Read', 'Grep'] });
    expect(agents.explorer).toBeUndefined();
    expect(agents.reviewer).toMatchObject({ model: 'opus' });
    void adapter.dispose();
  });

  it('接管关闭 → 零回归（explorer 原样注册，不发原生名）', () => {
    const { adapter, written, priv } = make([EXPLORER]);
    priv.syncAgentsInit();
    const agents = agentsOf(written);
    expect(agents.explorer).toMatchObject({ model: 'haiku' });
    expect(agents.Explore).toBeUndefined();
    void adapter.dispose();
  });

  it('来源角色缺失 → 不接管（不发原生名定义），其余角色照常下发', () => {
    const { adapter, written, priv } = make([REVIEWER], [TAKEOVER]);
    priv.syncAgentsInit();
    const agents = agentsOf(written);
    expect(agents.Explore).toBeUndefined();
    expect(agents.reviewer).toBeDefined();
    void adapter.dispose();
  });

  it('接管参与换进程指纹：开启/关闭都让 pending 与 applied 不一致', () => {
    const { adapter, priv } = make([EXPLORER]);
    priv.syncAgentsInit();
    const applied = priv.appliedAgentsKey;
    priv.setBuiltinAgentTakeovers([TAKEOVER]);
    expect(priv.pendingAgentsKey).not.toBe(applied);
    expect(priv.agentsKey([EXPLORER])).toContain('takeover:Explore');
    void adapter.dispose();
  });

  it('零配置（无角色 + 无接管）→ 指纹仍是空串', () => {
    const { adapter, priv } = make([]);
    expect(priv.agentsKey([])).toBe('');
    void adapter.dispose();
  });
});
