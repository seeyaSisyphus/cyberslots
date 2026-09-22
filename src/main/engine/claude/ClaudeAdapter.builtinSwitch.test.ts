/**
 * ClaudeAdapter 引擎内置代理开关（进程级 env）单测：
 *  ① spawn env 合并契约：开启 → 写入台账登记的受控变量；关闭 / 未登记键 →
 *     **一个变量都不碰**（用户在进程 env / ~/.claude/settings.json 里的同名值保持原样）；
 *  ② 开关变更只记账 + 广播待生效：换进程指纹（agentsKey = 角色表 ⊕ env）随之变化，
 *     真正的重 spawn 发生在下一条 prompt 的回合边界（restartForPendingAgents）；
 *  ③ 幂等：同一组开关重复下发不再产生新的 pending（防每次设置页重渲染都白挂一次重启）；
 *  ④ 构造期就带开关的会话：applied 指纹已含 env（spawn 即生效，无需换进程）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import type { SpawnSpec } from '../kimi/resolveKimi';
import { ClaudeAdapter } from './ClaudeAdapter';
import { claudeSpawnEnv, claudeSpawnEnvWithBuiltinSwitches } from './resolveClaude';

const SPEC: SpawnSpec = { command: 'node', args: [], label: 'claude（探针）' };
const SWITCH = 'claude:Explore';
const ENV = 'CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP';

type Internals = {
  syncAgentsInit(): void;
  setBuiltinAgentSwitches(v: string[] | undefined): void;
  agentsKey(defs: ResolvedSubagentDef[]): string;
  pendingAgentsKey?: string;
  appliedAgentsKey?: string;
};

function make(initial?: string[]): { adapter: ClaudeAdapter; events: EngineEvent[]; priv: Internals } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', builtinAgentSwitches: initial }, (e) => events.push(e));
  // 假 child：只要存在即视为「已 spawn」，syncAgentsInit 会据此推进 applied 指纹。
  (adapter as unknown as { child: { stdin: { write(s: string): boolean } } }).child = { stdin: { write: () => true } };
  return { adapter, events, priv: adapter as unknown as Internals };
}

describe('ClaudeAdapter 引擎内置代理开关（进程级 env）', () => {
  it('零配置（无角色 + 无开关）→ 指纹仍是空串：首条 prompt 不白换一次进程', () => {
    const { adapter, priv } = make();
    expect(priv.agentsKey([])).toBe('');
    void adapter.dispose();
  });

  it('spawn env 合并：开启才写受控变量；关闭 / 未登记键一个都不碰', () => {
    const base = claudeSpawnEnv(SPEC);
    expect(claudeSpawnEnvWithBuiltinSwitches(SPEC, [SWITCH])[ENV]).toBe('1');
    // Plan 没有 escapeEnv、codex:explorer 不是本引擎登记项 —— 都不能凭空产出变量。
    for (const off of [undefined, [] as string[], ['claude:Plan'], ['codex:explorer']]) {
      expect(claudeSpawnEnvWithBuiltinSwitches(SPEC, off)[ENV]).toBe(base[ENV]);
    }
  });

  it('开关变更只记账 + 广播待生效；换进程指纹随之变化（下一条消息才换进程）', () => {
    const { adapter, events, priv } = make([]);
    priv.syncAgentsInit(); // 按当前 env 视为已 spawn
    const appliedBefore = priv.appliedAgentsKey;
    priv.setBuiltinAgentSwitches([SWITCH]);
    expect(priv.pendingAgentsKey).not.toBe(appliedBefore);
    expect(priv.pendingAgentsKey).toBe(priv.agentsKey([]));
    expect(priv.agentsKey([])).toContain(ENV + '=1');
    expect(events.some((e) => e.type === 'subagents.update' && e.applied === false)).toBe(true);
    void adapter.dispose();
  });

  it('幂等：同一组开关重复下发不产生新的 pending 帧', () => {
    const { adapter, events, priv } = make([SWITCH]);
    priv.syncAgentsInit();
    const count = (): number => events.filter((e) => e.type === 'subagents.update').length;
    const before = count();
    priv.setBuiltinAgentSwitches([SWITCH]);
    priv.setBuiltinAgentSwitches([SWITCH]);
    expect(count()).toBe(before);
    void adapter.dispose();
  });

  it('构造期就带开关的会话：applied 指纹已含 env（spawn 即生效，无需换进程）', () => {
    const { adapter, priv } = make([SWITCH]);
    priv.syncAgentsInit();
    expect(priv.appliedAgentsKey).toBe(priv.agentsKey([]));
    expect(priv.appliedAgentsKey).toContain(ENV + '=1');
    void adapter.dispose();
  });
});
