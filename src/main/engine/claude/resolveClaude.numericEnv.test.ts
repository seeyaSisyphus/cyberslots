import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeSpawnEnv, readClaudeAliasModelMap } from './resolveClaude';
import { EngineStartError } from '../engineError';

const home = mkdtempSync(join(tmpdir(), 'cs-claude-numeric-'));
const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;

beforeAll(() => {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_SKILL_PROPOSALS: 1, ANTHROPIC_MODEL: 123 } }),
  );
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterAll(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  rmSync(home, { recursive: true, force: true });
});

describe('Claude settings env 类型守卫', () => {
  it('数字 CLAUDE_CODE_SKILL_PROPOSALS 不再抛裸 TypeError，而是带证据的 EngineStartError', () => {
    let caught: unknown;
    try {
      claudeSpawnEnv({ command: 'claude', args: [], label: 'claude', shell: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EngineStartError);
    const err = caught as EngineStartError;
    expect(err.message).toContain('env.CLAUDE_CODE_SKILL_PROPOSALS');
    expect(err.detail.cause).toBe('app');
    expect(err.detail.impact).toBe('blocking');
    expect(err.detail.phase).toBe('config');
    expect(err.detail.configStage).toBe('shape');
    expect(err.detail.evidence).toMatchObject({
      sourceId: 'claude.settings',
      keyPath: 'env.CLAUDE_CODE_SKILL_PROPOSALS',
      actualType: 'number',
    });
  });

  it('数字 ANTHROPIC_MODEL 在别名映射里按字符串处理，不再 .trim() 崩溃', () => {
    expect(() => readClaudeAliasModelMap()).not.toThrow();
    expect(readClaudeAliasModelMap().default).toMatchObject({ actualId: '123' });
  });
});
