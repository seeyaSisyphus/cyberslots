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

import type { EngineEvent } from '@shared/types';
import type { SpawnSpec } from '../cliSpawnSpec';
import { claudeSpawnEnv, claudeSpawnEnvWithBuiltinSwitches } from './resolveClaude';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

const SPEC: SpawnSpec = { command: 'node', args: [], label: 'claude（探针）' };
const SWITCH = 'claude:Explore';
const ENV = 'CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP';

function make(initial?: string[]): FakeClaudeSession {
  return createFakeClaudeSession({ builtinAgentSwitches: initial });
}

describe('ClaudeAdapter 引擎内置代理开关（进程级 env）', () => {
  it('零配置（无角色 + 无开关）→ 首条 prompt 不白换一次进程', async () => {
    const s = make();
    await s.start();
    const t = s.adapter.prompt('hello');
    await Promise.resolve();
    s.pushSync({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await t;
    expect(s.spawnCalls).toHaveLength(1);
    await s.dispose();
  });

  it('spawn env 合并：开启才写受控变量；关闭 / 未登记键一个都不碰', () => {
    const base = claudeSpawnEnv(SPEC);
    expect(claudeSpawnEnvWithBuiltinSwitches(SPEC, [SWITCH])[ENV]).toBe('1');
    // Plan 没有 escapeEnv、codex:explorer 不是本引擎登记项 —— 都不能凭空产出变量。
    for (const off of [undefined, [] as string[], ['claude:Plan'], ['codex:explorer']]) {
      expect(claudeSpawnEnvWithBuiltinSwitches(SPEC, off)[ENV]).toBe(base[ENV]);
    }
  });

  it('开关变更只记账 + 广播待生效；换进程发生在下一条消息边界且带上新 env', async () => {
    const s = make([]);
    await s.start();
    expect(s.spawnCalls[0]!.env[ENV]).toBeUndefined();
    s.adapter.setBuiltinAgentSwitches([SWITCH]);
    expect(s.events.some((e: EngineEvent) => e.type === 'subagents.update' && e.applied === false)).toBe(true);
    // 下一条 prompt 回合边界才真正重 spawn，且新进程 env 含 CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP=1。
    expect(s.spawnCalls).toHaveLength(1);
    const t = s.adapter.prompt('next');
    await Promise.resolve();
    s.pushSync({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await t;
    expect(s.spawnCalls).toHaveLength(2);
    expect(s.spawnCalls[1]!.env[ENV]).toBe('1');
    await s.dispose();
  });

  it('幂等：同一组开关重复下发不产生新的 pending 帧', async () => {
    const s = make([SWITCH]);
    await s.start();
    const count = (): number => s.events.filter((e) => e.type === 'subagents.update').length;
    const before = count();
    s.adapter.setBuiltinAgentSwitches([SWITCH]);
    s.adapter.setBuiltinAgentSwitches([SWITCH]);
    expect(count()).toBe(before);
    await s.dispose();
  });

  it('构造期就带开关的会话：spawn 即生效且下一条 prompt 无需重起进程', async () => {
    const s = make([SWITCH]);
    await s.start();
    expect(s.spawnCalls[0]!.env[ENV]).toBe('1');
    const t = s.adapter.prompt('hi');
    await Promise.resolve();
    s.pushSync({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await t;
    expect(s.spawnCalls).toHaveLength(1);
    await s.dispose();
  });
});
