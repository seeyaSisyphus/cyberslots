import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  claudeSubagentModelOverridesAll,
  claudeSupportsForwardSubagentText,
  claudeSupportsGoalCommand,
  readClaudeAliasModelMap,
  readClaudeSnapshot,
  resetClaudeProbeCache,
  resolveClaudeActualModelId,
  resolveClaudeCli,
  resolveClaudeCustomModelId,
} from './resolveClaude';

// resolveClaude 读 ~/.claude/settings.json：单测必须注入临时 HOME，
// 不能依赖开发机上的真实配置（会随用户映射漂移）。
// Node 的 os.homedir() 在 Windows/Linux 上分别优先读 USERPROFILE/HOME。
const home = mkdtempSync(join(tmpdir(), 'cs-claude-home-'));
const prevUserProfile = process.env.USERPROFILE;
const prevHome = process.env.HOME;
const prevModel = process.env.ANTHROPIC_MODEL;
const prevDefaultModel = process.env.ANTHROPIC_DEFAULT_MODEL;
/** 开发机进程环境里的全部 ANTHROPIC_* 键（原值快照，afterAll 复原）。
 *
 *  为什么必须整族隔离：`readClaudeEnv` 返回的是 `{...process.env, ...settingsEnv}`
 *  —— 临时 HOME 只能挡住 settings.json 那一半，进程 env 里的键仍会被 `pickEnv`
 *  读到。开发壳（如第三方网关/CLI 包装）常注入 `ANTHROPIC_DEFAULT_*_MODEL(_NAME)`，
 *  于是「无 _NAME 时展示名回退实际 id」这类断言会被本机映射污染（实测 label 被
 *  读成开发壳里的 `wb:deepseek-flash`）。快照 + 全删，让本用例只认自己写的文件。 */
const prevAnthropicEnv = new Map(
  Object.keys(process.env)
    .filter((k) => k.toUpperCase().startsWith('ANTHROPIC_'))
    .map((k) => [k, process.env[k]]),
);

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
  // 隔离开发机真实进程环境（settings 文件缺 ANTHROPIC_MODEL 后会读进程 env）：
  // 整族清空，不只清本文件显式用到的那两个键 —— 别名映射表会读 SONNET/OPUS/
  // HAIKU/FABLE/CUSTOM 的 MODEL 与 MODEL_NAME 共十余个键，漏一个就漏一条污染源。
  for (const k of prevAnthropicEnv.keys()) delete process.env[k];
});

afterAll(() => {
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  // 复原整族原值（含用例运行期未新增的键；用例内临时注入的键由该用例自行清理）。
  for (const k of Object.keys(process.env)) {
    if (k.toUpperCase().startsWith('ANTHROPIC_') && !prevAnthropicEnv.has(k)) delete process.env[k];
  }
  for (const [k, v] of prevAnthropicEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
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

describe('resolveClaudeCli — 安装形态（升级定位用）', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-claude-install-'));

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('npm 包布局（node_modules/.../cli.js）→ installType npm', () => {
    const entry = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '// stub');
    const spec = resolveClaudeCli([], entry);
    expect(spec.installType).toBe('npm');
    expect(spec.command).toBe(process.execPath);
  });

  it('npm 2.x 包布局（node_modules/.../bin/claude.exe）→ installType npm', () => {
    // 2.x 的 bin 文件名在所有平台都是 claude.exe（POSIX 下是 ELF）。
    const exe = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, '');
    const spec = resolveClaudeCli([], exe);
    expect(spec.installType).toBe('npm');
    expect(spec.command).toBe(exe);
  });

  it('原生 exe 路径（不在 node_modules 下）→ installType native', () => {
    const exe = join(root, 'Programs', 'claude', 'claude.exe');
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, '');
    const spec = resolveClaudeCli([], exe);
    expect(spec.installType).toBe('native');
    expect(spec.command).toBe(exe);
  });

  it('裸命令名（PATH 形态）→ installType path', () => {
    const spec = resolveClaudeCli([], 'cc-not-a-real-file');
    expect(spec.installType).toBe('path');
    expect(spec.shell).toBe(true);
  });

  it('版本探针保留预发布尾巴且版本门正确解析三段数字', () => {
    const writeStubCli = (dir: string, versionOutput: string): string => {
      const cli = join(root, dir, 'cli.js');
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(
        cli,
        `if (process.argv.includes('--version')) { process.stdout.write(${JSON.stringify(versionOutput + '\n')}); process.exit(0); }\n` +
          `if (process.argv.includes('auth')) { process.stdout.write('{"loggedIn":false}\\n'); process.exit(0); }\n`,
      );
      return cli;
    };

    resetClaudeProbeCache();
    const rc220 = writeStubCli('v220rc', '2.1.220-rc.1 (Claude Code)');
    expect(readClaudeSnapshot(rc220).version).toBe('2.1.220-rc.1');
    expect(claudeSupportsGoalCommand(rc220)).toBe(true);
    expect(claudeSupportsForwardSubagentText(rc220)).toBe(true);
    expect(claudeSubagentModelOverridesAll(rc220)).toBe(true);

    resetClaudeProbeCache();
    const rc197 = writeStubCli('v197rc', '2.1.197-rc.1 (Claude Code)');
    expect(claudeSupportsForwardSubagentText(rc197)).toBe(false);

    resetClaudeProbeCache();
    const rc251 = writeStubCli('v251rc', '2.1.251-beta.2+build.9 (Claude Code)');
    expect(readClaudeSnapshot(rc251).version).toBe('2.1.251-beta.2+build.9');
    expect(claudeSubagentModelOverridesAll(rc251)).toBe(false);

    // 结尾边界防前缀截断：四段版本完整保留（不误截成三段认证版本），粘连字符拒识。
    resetClaudeProbeCache();
    const quad = writeStubCli('v220quad', '2.1.220.1 (Claude Code)');
    expect(readClaudeSnapshot(quad).version).toBe('2.1.220.1');

    resetClaudeProbeCache();
    const badSuffix = writeStubCli('v220bad', '2.1.220a (Claude Code)');
    expect(readClaudeSnapshot(badSuffix).version).toBeUndefined();
    resetClaudeProbeCache();
  });
});
