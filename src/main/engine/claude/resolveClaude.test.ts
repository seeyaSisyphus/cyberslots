import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveClaudeActualModelId, resolveClaudeCustomModelId } from './resolveClaude';

// resolveClaude 读 ~/.claude/settings.json：单测必须注入临时 HOME，
// 不能依赖开发机上的真实配置（会随用户映射漂移）。
// Node 的 os.homedir() 在 Windows/Linux 上分别优先读 USERPROFILE/HOME。
const home = mkdtempSync(join(tmpdir(), 'cs-claude-home-'));
const prevUserProfile = process.env.USERPROFILE;
const prevHome = process.env.HOME;

beforeAll(() => {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_MODEL: 'kimi-k3-256k',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
        ANTHROPIC_CUSTOM_MODEL_OPTION: 'glm-5.3',
      },
    }),
  );
  process.env.USERPROFILE = home;
  process.env.HOME = home;
});

afterAll(() => {
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe('resolveClaudeActualModelId', () => {
  it('非别名（裸模型 ID）原样返回', () => {
    expect(resolveClaudeActualModelId('deepseek-v4-pro')).toBe('deepseek-v4-pro');
    expect(resolveClaudeActualModelId('')).toBe('');
  });

  it('别名槽位解析为实际模型名（读 ~/.claude/settings.json env 段）', () => {
    const sonnet = resolveClaudeActualModelId('sonnet');
    const haiku = resolveClaudeActualModelId('haiku');
    expect(sonnet).toBe('deepseek-v4-pro');
    expect(haiku).toBe('deepseek-v4-flash');
  });

  it('default 走 ANTHROPIC_MODEL', () => {
    expect(resolveClaudeActualModelId('default')).toBe('kimi-k3-256k');
  });

  it('custom 走 ANTHROPIC_CUSTOM_MODEL_OPTION', () => {
    const custom = resolveClaudeActualModelId('custom');
    const opt = resolveClaudeCustomModelId();
    expect(custom).toBe(opt ?? 'custom');
    expect(custom).toBe('glm-5.3');
  });
});
