/**
 * claudeSkillProposalProbe spawn 路径：用假 child 锁死探针参数/env/结果解析，
 * 不跑真实 CLI（真实链路由设置页「检测支持」手动触发）。
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  kill: vi.fn(),
  awaitExit: vi.fn(async () => undefined),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: mocks.kill, awaitEngineTreeExit: mocks.awaitExit }));
vi.mock('./resolveClaude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./resolveClaude')>();
  return {
    ...actual,
    resolveClaudeCli: (args: string[]) => ({ command: 'claude', args, label: 'fake' }),
    claudeSpawnEnv: () => ({ PATH: '/usr/bin', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1' }),
    readClaudeSettingsEnv: () => ({}),
  };
});

import { probeClaudeSkillProposals } from './claudeSkillProposalProbe';

const savedEnv = { ...process.env };

beforeEach(() => {
  delete process.env.CLAUDE_CODE_SKILL_PROPOSALS;
  delete process.env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE;
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

function fakeChild(): EventEmitter & {
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  exitCode: number | null;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as never as ReturnType<typeof fakeChild>;
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: () => void };
  stdout.setEncoding = () => {};
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: () => void };
  stderr.setEncoding = () => {};
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1234;
  child.exitCode = null;
  child.killed = false;
  child.kill = vi.fn();
  return child;
}

describe('probeClaudeSkillProposals spawn', () => {
  it('隔离 flags + 强制 env；init 含 propose_skills → supported=true', async () => {
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    queueMicrotask(() => {
      child.stdout.emit(
        'data',
        JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'propose_skills'] }) + '\n',
      );
    });

    const result = await probeClaudeSkillProposals('/fake/claude', true, 'some-model');
    expect(result).toEqual({ supported: true, envState: 'unset' });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [command, args, opts] = mocks.spawn.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(command).toBe('claude');
    expect(args).toEqual(
      expect.arrayContaining([
        '--no-session-persistence',
        '--strict-mcp-config',
        '--setting-sources',
        'user',
        '--settings',
        '--model',
        'some-model',
      ]),
    );
    const env = opts.env as NodeJS.ProcessEnv;
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('local');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(String(opts.cwd)).toContain('cs-claude-skill-probe-');
  });

  it('init 明确不含 propose_skills → supported=false', async () => {
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'] }) + '\n');
    });

    const result = await probeClaudeSkillProposals('/fake/claude-2', true, 'some-model');
    expect(result).toEqual({ supported: false, envState: 'unset' });
  });
});
