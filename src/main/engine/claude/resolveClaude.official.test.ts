/**
 * Claude Code 官方订阅兼容性专项回归：
 *  - `CLAUDE_CONFIG_DIR` 覆盖（`claudeConfigDir` / `claudeStateFile` / `readClaudeSettingsEnv` 缓存键隔离）；
 *  - `claude auth status` 官方 `"authMethod": "claude.ai"` / `"oauth_token"` → `oauth`，
 *    `"api_key"` / `"api_key_helper"` / `"third_party"` → `apikey`；
 *  - `claudeOfficialModelFamily` 与 `isOfficialClaudeModelId`（直连 / Bedrock / Vertex / 窗口后缀 / 第三方隔离）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnProbeStub = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => spawnProbeStub.fn(...args),
}));

import { claudeConfigDir, claudeStateFile } from './claudeHome';
import {
  claudeOfficialModelFamily,
  isOfficialClaudeModelId,
  readClaudeSettingsEnv,
  readClaudeSnapshotAsync,
  resetClaudeProbeCache,
} from './resolveClaude';

let prevConfigDir: string | undefined;
let prevApiKey: string | undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  prevApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.ANTHROPIC_API_KEY;
  resetClaudeProbeCache();
  spawnProbeStub.fn.mockReset();
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = prevApiKey;
  resetClaudeProbeCache();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('claudeHome & readClaudeSettingsEnv — CLAUDE_CONFIG_DIR 尊重', () => {
  it('未设 CLAUDE_CONFIG_DIR 时指向 ~/.claude 与 ~/.claude.json，设置后落入目标目录且兼容 .config.json', () => {
    expect(claudeConfigDir()).toBe(join(homedir(), '.claude'));

    const custom = makeTempDir('cs-claude-cfg-');
    process.env.CLAUDE_CONFIG_DIR = `  ${custom}  `;
    expect(claudeConfigDir()).toBe(custom);
    expect(claudeStateFile()).toBe(join(custom, '.claude.json'));

    writeFileSync(join(custom, '.config.json'), '{}', 'utf8');
    expect(claudeStateFile()).toBe(join(custom, '.config.json'));
  });

  it('切换 CLAUDE_CONFIG_DIR 时 readClaudeSettingsEnv 按路径区分缓存，不串读旧目录', () => {
    const dirA = makeTempDir('cs-claude-a-');
    const dirB = makeTempDir('cs-claude-b-');
    writeFileSync(join(dirA, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'model-a' } }), 'utf8');
    writeFileSync(join(dirB, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'model-b' } }), 'utf8');

    process.env.CLAUDE_CONFIG_DIR = dirA;
    expect(readClaudeSettingsEnv().ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('model-a');

    process.env.CLAUDE_CONFIG_DIR = dirB;
    expect(readClaudeSettingsEnv().ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('model-b');

    // 删除 settings.json 后立即清空缓存，不返回陈旧 env
    rmSync(join(dirB, 'settings.json'));
    expect(readClaudeSettingsEnv()).toEqual({});
  });
});

describe('readClaudeSnapshotAsync — 官方 authMethod 识别', () => {
  const fakeCliPath = process.execPath; // 已存在的可执行文件路径，满足 explicitPath 检查

  it.each([
    ['claude.ai', 'oauth'],
    ['claudeai', 'oauth'],
    ['oauth_token', 'oauth'],
    ['api_key', 'apikey'],
    ['api_key_helper', 'apikey'],
    ['third_party', 'apikey'],
  ] as const)('claude auth status 返回 authMethod=%s → 归一化为 %s', async (rawMethod, expected) => {
    resetClaudeProbeCache();
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--version')) {
        return { status: 0, stdout: '2.1.331 (Claude Code)\n', stderr: '', timedOut: false };
      }
      return {
        status: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: rawMethod }),
        stderr: '',
        timedOut: false,
      };
    });

    const snap = await readClaudeSnapshotAsync(fakeCliPath);
    expect(snap.installed).toBe(true);
    expect(snap.loggedIn).toBe(true);
    expect(snap.authMethod).toBe(expected);
  });

  it('claude auth status 返回 loggedIn=false 或否定纯文本（即便退出码 0）不得误判为已登录', async () => {
    for (const stdout of [
      JSON.stringify({ loggedIn: false, authMethod: 'none' }),
      'Not logged in',
      'User is not authenticated',
      'Logged in: false',
      'Authenticated: no',
      'Authenticated = 0',
    ]) {
      resetClaudeProbeCache();
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        if (spec.args.includes('--version')) {
          return { status: 0, stdout: '2.1.331 (Claude Code)\n', stderr: '', timedOut: false };
        }
        return { status: 0, stdout, stderr: '', timedOut: false };
      });
      const snap = await readClaudeSnapshotAsync(fakeCliPath);
      expect(snap.installed).toBe(true);
      expect(snap.loggedIn).toBe(false);
      expect(snap.authMethod).toBe('none');
    }
  });

  it('claude auth status 输出夹带前置 { 日志、尾随更新提示行或纯文本 {org} 时不抛错且正确判登录态', async () => {
    for (const stdout of [
      `${JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })}\nUpdate available: 2.2.0`,
      `[info] loaded {profile}\n${JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })}`,
      'Logged in as user {org}',
    ]) {
      resetClaudeProbeCache();
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        if (spec.args.includes('--version')) {
          return { status: 0, stdout: '2.1.331 (Claude Code)\n', stderr: '', timedOut: false };
        }
        return { status: 0, stdout, stderr: '', timedOut: false };
      });
      const snap = await readClaudeSnapshotAsync(fakeCliPath);
      expect(snap.installed).toBe(true);
      expect(snap.loggedIn).toBe(true);
      expect(snap.authMethod).toBe('oauth');
    }
  });

  it('超大异常输出（大量未闭合 { 或海量前置噪声 + 尾部 JSON）有界快速完成、不卡主进程且不抛错', async () => {
    // 1) 128 KB 连续未闭合 `{` 末尾跟 `}` → 有界退出，判未登录
    resetClaudeProbeCache();
    const hostile = `${'{'.repeat(128 * 1024)}}`;
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--version')) {
        return { status: 0, stdout: '2.1.331 (Claude Code)\n', stderr: '', timedOut: false };
      }
      return { status: 0, stdout: hostile, stderr: '', timedOut: false };
    });
    const t0 = Date.now();
    const hostileSnap = await readClaudeSnapshotAsync(fakeCliPath);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(hostileSnap.loggedIn).toBe(false);
    expect(hostileSnap.authMethod).toBe('none');

    // 2) 大量前置未闭合 `{` 噪声 + 尾部合法 JSON → 右向左扫描一步命中
    resetClaudeProbeCache();
    const noisyWithTail = `${'{'.repeat(128 * 1024)}\n${JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })}`;
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--version')) {
        return { status: 0, stdout: '2.1.331 (Claude Code)\n', stderr: '', timedOut: false };
      }
      return { status: 0, stdout: noisyWithTail, stderr: '', timedOut: false };
    });
    const okSnap = await readClaudeSnapshotAsync(fakeCliPath);
    expect(okSnap.loggedIn).toBe(true);
    expect(okSnap.authMethod).toBe('oauth');
  });
});

describe('claudeOfficialModelFamily & isOfficialClaudeModelId', () => {
  it('覆盖直连 / 3.x / 4.x / Bedrock / Vertex / 窗口后缀与第三方非官方模型', () => {
    expect(claudeOfficialModelFamily('claude-sonnet-4-6')).toBe('sonnet');
    expect(claudeOfficialModelFamily('claude-3-7-sonnet-20250219')).toBe('sonnet');
    expect(claudeOfficialModelFamily('claude-haiku-4-5-20251001[1M]')).toBe('haiku');
    expect(claudeOfficialModelFamily('anthropic.claude-opus-4-6-v1:0')).toBe('opus');
    expect(claudeOfficialModelFamily('claude-sonnet-4@20250514')).toBe('sonnet');
    expect(claudeOfficialModelFamily('claude-fable-1')).toBe('fable');
    // 裸别名与第三方模型不匹配官方完整家族
    expect(claudeOfficialModelFamily('sonnet')).toBeUndefined();
    expect(claudeOfficialModelFamily('deepseek-v4-pro')).toBeUndefined();

    expect(isOfficialClaudeModelId('claude-opus-4-6')).toBe(true);
    expect(isOfficialClaudeModelId('anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe(true);
    expect(isOfficialClaudeModelId('gpt-4o')).toBe(false);
    expect(isOfficialClaudeModelId('deepseek-v4')).toBe(false);
  });
});
