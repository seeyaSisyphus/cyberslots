/**
 * 单选手补跑链失败 ≠ 整场失败（2026-10-04 用户报障回归）。
 *
 * 现场：三规划中选手 C 引擎持续 Internal error → 用户点 C 的泳道重试 →
 * 补跑链再失败，`safe()` 通用分支摘掉了 `chainActive` 并落 `interrupted/error`
 * （此时 A/B 回合仍在跑、主阶段链活着）→ 剔除 C 后「赛马失败」横幅不消；
 * 点「继续」因 chainActive 已被误摘，resume 重跑 runPlanning 对在跑的 A/B
 * 双发 prompt，撞自动发送门再报错。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceRoleConfigs } from '@shared/race';
import { RaceOrchestrator, type RaceSessionHost } from './RaceOrchestrator';
import { RaceNotDeliveredError } from './raceChainError';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'a' },
  racerB: { engine: 'codex', modelId: 'b' },
  racerC: { engine: 'omp', modelId: 'c' },
  judge: { engine: 'codex', modelId: 'j' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

/** C 的会话每次 prompt 都失败；A/B 的回合发出后一直在跑（永不收尾）。 */
function makeHost(notDeliveredA = false, failA = false) {
  let seq = 0;
  const modelOf = new Map<string, string>();
  const prompts: string[] = [];
  const calls: Array<{ sessionId: string; text: string; attachments?: string[] }> = [];
  const turnEnded = new Map<string, (stopReason: string) => void>();
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      seq += 1;
      const id = `s${seq}`;
      modelOf.set(id, spec.modelId ?? '');
      return id;
    },
    prompt: async (sessionId, text, _effort, attachments) => {
      prompts.push(sessionId);
      calls.push({ sessionId, text, attachments });
      if ((notDeliveredA || failA) && modelOf.get(sessionId) === 'a' && calls.filter((c) => c.sessionId === sessionId).length === 1) {
        if (notDeliveredA) throw new RaceNotDeliveredError('not delivered');
        throw new Error('Internal error');
      }
      if (modelOf.get(sessionId) === 'c') throw new Error('Internal error');
    },
    cancelTurn: () => undefined,
    transcript: () => 'plan body',
    changesDigest: async () => '',
    onTurnEnded: (sessionId, cb) => {
      turnEnded.set(sessionId, cb);
      return () => turnEnded.delete(sessionId);
    },
    emit: () => undefined,
    persist: () => undefined,
  };
  return { host, prompts, calls, turnEnded };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('retryRacer — 主阶段链活着时补跑失败只属该选手', () => {
  it('★ 不落整场错误；剔除后 resume 不对在跑选手双发；主链收尾照常推进', async () => {
    vi.useFakeTimers();
    const { host, prompts, turnEnded } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: 't', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    // 主链：C 首发 + 续跑重试全部失败（退避 1.5s/3s），A/B 一直在跑。
    await vi.advanceTimersByTimeAsync(10_000);
    const idA = g.sessions.racerA!;
    const idB = g.sessions.racerB!;
    expect(g.error).toBeUndefined();

    orch.retryRacer(g.id, 'racerC');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(g.sessions.racerC).toBeDefined();
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();

    orch.eliminateRacer(g.id, 'racerC');
    orch.resume(g.id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(prompts.filter((id) => id === idA)).toHaveLength(1);
    expect(prompts.filter((id) => id === idB)).toHaveLength(1);
    expect(g.error).toBeUndefined();

    // A/B 交卷 → 主链（而不是任何旁路）推进到交叉反驳。
    turnEnded.get(idA)!('end_turn');
    turnEnded.get(idB)!('end_turn');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(g.stage).toBe('rebuttal');
  });

  it('确定未送达后的自动重试重发原任务与附件，不只发继续', async () => {
    vi.useFakeTimers();
    const { host, calls, turnEnded } = makeHost(true);
    const orch = new RaceOrchestrator(host);
    orch.create({ prompt: 'task-with-image', cwd: 'D:/repo', roles: ROLES, attachments: ['shot.png'], preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(2_000);
    const first = calls.find((c) => c.sessionId === 's1');
    const second = calls.filter((c) => c.sessionId === 's1')[1];
    expect(second).toBeDefined();
    expect(second!.text).toBe(first!.text);
    expect(second!.text).toContain('task-with-image');
    expect(second!.attachments).toEqual(['shot.png']);
    turnEnded.get('s1')?.('end_turn');
  });

  it('普通引擎错误只发续跑指令，不重发原任务附件', async () => {
    vi.useFakeTimers();
    const { host, calls, turnEnded } = makeHost(false, true);
    const orch = new RaceOrchestrator(host);
    orch.create({ prompt: 'task-with-image', cwd: 'D:/repo', roles: ROLES, attachments: ['shot.png'], preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(2_000);
    const [first, second] = calls.filter((c) => c.sessionId === 's1');
    expect(second).toBeDefined();
    expect(second!.text).not.toBe(first!.text);
    expect(second!.text).toContain('继续并交卷');
    expect(second!.attachments).toBeUndefined();
    turnEnded.get('s1')?.('end_turn');
  });

  it('退避期停止角色会立即取消重试，不再重发任务', async () => {
    vi.useFakeTimers();
    const { host, calls } = makeHost(false, true);
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: 'task', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(100);
    expect(orch.stopRole(g.id, 'racerA')).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((c) => c.sessionId === 's1')).toHaveLength(1);
  });

  it('退避期整场中止会立即取消后续 prompt', async () => {
    vi.useFakeTimers();
    const { host, calls } = makeHost(false, true);
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: 'task', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(100);
    orch.cancel(g.id);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((c) => c.sessionId === 's1')).toHaveLength(1);
    expect(g.stage).toBe('done');
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
  });

  it('主链已死（错误横幅态）时补跑失败照旧落整场错误', async () => {
    vi.useFakeTimers();
    const { host, turnEnded } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: 't', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(10_000);
    turnEnded.get(g.sessions.racerA!)!('end_turn');
    turnEnded.get(g.sessions.racerB!)!('end_turn');
    await vi.advanceTimersByTimeAsync(1_000);
    // A/B 齐、C 缺 → 主链抛错收场。
    expect(g.stage).toBe('planning');
    expect(g.error).toBeDefined();

    orch.retryRacer(g.id, 'racerC');
    expect(g.error).toBeUndefined(); // 重试即消横幅
    await vi.advanceTimersByTimeAsync(10_000);
    expect(g.error).toBeDefined();
    expect(g.interrupted).toBe(true);
  });
});

describe('eliminateRacer — 链活着时清掉旧错误横幅', () => {
  it('剔除后残留的 error/interrupted 被清除，主链照常推进', async () => {
    vi.useFakeTimers();
    const { host, turnEnded } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = orch.create({ prompt: 't', cwd: 'D:/repo', roles: ROLES, preJudgeMode: 'off' });
    await vi.advanceTimersByTimeAsync(10_000); // A/B 在跑（链活着），C 已失败
    // 旧账：此前某条旁路落下的整场错误。
    g.error = 'Internal error';
    g.interrupted = true;

    orch.eliminateRacer(g.id, 'racerC');
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBe(false);

    turnEnded.get(g.sessions.racerA!)!('end_turn');
    turnEnded.get(g.sessions.racerB!)!('end_turn');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(g.stage).toBe('rebuttal');
  });
});
