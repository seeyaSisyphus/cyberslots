import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readClaudeAliasModelMap, resolveClaudeActualModelId, resolveClaudeCustomModelId } from './resolveClaude';

// resolveClaude 读 ~/.claude/settings.json：单测必须注入临时 HOME，
// 不能依赖开发机上的真实配置（会随用户映射漂移）。
// Node 的 os.homedir() 在 Windows/Linux 上分别优先读 USERPROFILE/HOME。
const home = mkdtempSync(join(tmpdir(), 'cs-claude-home-'));
const prevUserProfile = process.env.USERPROFILE;
const prevHome = process.env.HOME;
const prevModel = process.env.ANTHROPIC_MODEL;
const prevDefaultModel = process.env.ANTHROPIC_DEFAULT_MODEL;

beforeAll(() => {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      env: {
        // ANTHROPIC_MODEL 刻意不写进文件 —— 留给「优先级」用例走进程 env 注入
        //（settings env 压过进程 env，文件里有就测不到回退链）。
        ANTHROPIC_DEFAULT_MODEL: 'qwen3-max',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
        ANTHROPIC_CUSTOM_MODEL_OPTION: 'glm-5.3',
      },
    }),
  );
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  // 隔离开发机真实进程环境（settings 文件缺 ANTHROPIC_MODEL 后会读进程 env）。
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.ANTHROPIC_DEFAULT_MODEL;
});

afterAll(() => {
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevModel === undefined) delete process.env.ANTHROPIC_MODEL;
  else process.env.ANTHROPIC_MODEL = prevModel;
  if (prevDefaultModel === undefined) delete process.env.ANTHROPIC_DEFAULT_MODEL;
  else process.env.ANTHROPIC_DEFAULT_MODEL = prevDefaultModel;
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

  it('default 走 ANTHROPIC_DEFAULT_MODEL（无 ANTHROPIC_MODEL 时，2.1.236+）', () => {
    expect(resolveClaudeActualModelId('default')).toBe('qwen3-max');
  });

  it('ANTHROPIC_MODEL 优先于 ANTHROPIC_DEFAULT_MODEL', () => {
    // 进程 env 注入（settings 文件无此键，进程 env 生效）。
    process.env.ANTHROPIC_MODEL = 'kimi-k3-256k';
    try {
      expect(resolveClaudeActualModelId('default')).toBe('kimi-k3-256k');
    } finally {
      delete process.env.ANTHROPIC_MODEL;
    }
  });

  it('custom 走 ANTHROPIC_CUSTOM_MODEL_OPTION', () => {
    const custom = resolveClaudeActualModelId('custom');
    const opt = resolveClaudeCustomModelId();
    expect(custom).toBe(opt ?? 'custom');
    expect(custom).toBe('glm-5.3');
  });
});

describe('readClaudeAliasModelMap', () => {
  it('整表：别名 → 实际 id + 展示名（无 _NAME 时展示名回退实际 id）', () => {
    const map = readClaudeAliasModelMap();
    expect(map.sonnet).toEqual({ actualId: 'deepseek-v4-pro', label: 'deepseek-v4-pro' });
    expect(map.haiku).toEqual({ actualId: 'deepseek-v4-flash', label: 'deepseek-v4-flash' });
    // 未映射的别名：actualId = 别名自身，无展示名。
    expect(map.opus).toEqual({ actualId: 'opus' });
    expect(map.custom).toEqual({ actualId: 'glm-5.3', label: 'glm-5.3' });
    expect(map.default).toEqual({ actualId: 'qwen3-max', label: 'qwen3-max' });
  });

  it('与 resolveClaudeActualModelId 同源同值', () => {
    const map = readClaudeAliasModelMap();
    for (const alias of ['default', 'sonnet', 'opus', 'haiku', 'fable', 'custom']) {
      expect(resolveClaudeActualModelId(alias)).toBe(map[alias]?.actualId ?? alias);
    }
  });
});
