import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CodexConfigSnapshot } from '@shared/types';
import { setMainLang } from '../i18n';
import { tomlScalar } from '../extension/mcpProjection';
import { codexDeveloperInstructionsArgs, mcpInjectedToolHint } from './mcpToolHints';

function snapWith(home: string): CodexConfigSnapshot {
  return { home, configPath: join(home, 'config.toml'), exists: true, authMode: 'none', providers: [], catalogRef: undefined };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'mcp-tool-hints-'));
}

describe('mcpToolHints 文案组装', () => {
  afterEach(() => setMainLang('zh'));

  it('英文界面走英文文案', () => {
    setMainLang('en');
    expect(mcpInjectedToolHint({ browser: true, computer: false })).toContain('[Tool notice]');
  });

  it('注入提示按实际注入列出 MCP server', () => {
    const both = mcpInjectedToolHint({ browser: true, computer: true });
    expect(both).toContain('【工具提示】');
    expect(both).toContain('browser use（cyberslots-browser）');
    expect(both).toContain('computer use（cyberslots-computer）');
    // 反探测锚点：给出可直接试调的工具名 + 点名 list_mcp_resources 不可作判定
    expect(both).toContain('mcp__cyberslots-computer__screenshot');
    expect(both).toContain('mcp__cyberslots-browser__navigate_page');
    expect(both).toContain('list_mcp_resources');
    const browserOnly = mcpInjectedToolHint({ browser: true, computer: false });
    expect(browserOnly).toContain('cyberslots-browser');
    expect(browserOnly).not.toContain('cyberslots-computer');
    const computerOnly = mcpInjectedToolHint({ browser: false, computer: true });
    expect(computerOnly).not.toContain('cyberslots-browser');
    expect(computerOnly).toContain('cyberslots-computer');
    // 视觉子系统已移除：任何组合都不得再出现 cyberslots-vision / view_image
    // （把 vision 文案加回 → 本断言必须红）。
    for (const hint of [both, browserOnly, computerOnly]) {
      expect(hint).not.toContain('cyberslots-vision');
      expect(hint).not.toContain('view_image');
    }
  });

  it('两者均未注入返回空串（调用方跳过追加）', () => {
    expect(mcpInjectedToolHint({ browser: false, computer: false })).toBe('');
  });

  it('仅注入 agents 或与 browser/computer 合并时包含 cyberslots-agents 提示', () => {
    const agentsOnly = mcpInjectedToolHint({ browser: false, computer: false, agents: true });
    expect(agentsOnly).toContain('cyberslots-agents');
    expect(agentsOnly).toContain('mcp__cyberslots-agents__agent_spawn');
    expect(agentsOnly).toContain('agent_resume');
    expect(agentsOnly).toContain('agent_retask');
    expect(agentsOnly).toContain('resumable=true');
    expect(agentsOnly).toContain('timeout_sec <= 120');
    expect(agentsOnly).toContain('省略 model 与 effort');
    expect(agentsOnly).toContain('-highspeed');
    expect(agentsOnly).toContain('原生子代理');
    expect(agentsOnly).toContain('未明确要求使用 xagent');
    expect(agentsOnly).toContain('timedOut=true');
    expect(agentsOnly).toContain('liveProgress');
    expect(agentsOnly).toContain('steer');
    expect(agentsOnly).not.toContain('cyberslots-browser');

    setMainLang('en');
    const merged = mcpInjectedToolHint({ browser: true, computer: false, agents: true });
    expect(merged).toContain('[Tool notice]');
    expect(merged).toContain('[Cross-engine subagent notice]');
    expect(merged).toContain('cyberslots-agents');
    expect(merged).toContain('OMIT both "model" and "effort"');
    expect(merged).toContain('-highspeed');
    expect(merged).toContain("current engine's OWN native subagent");
    expect(merged).toContain('timedOut=true');
    expect(merged).toContain('liveProgress');
    expect(merged).toContain('steer/interrupt');
    expect(merged).toContain('reserve agent_send strictly for genuine updated or additional instructions');
    expect(merged).not.toContain('for stalled tasks');
  });
});

describe('codexDeveloperInstructionsArgs（-c developer_instructions= 注入）', () => {
  afterEach(() => {
    for (const d of afterEachDirs) rmSync(d, { recursive: true, force: true });
    afterEachDirs.length = 0;
  });
  const afterEachDirs: string[] = [];
  const tmpDir = (): string => {
    const d = tmp();
    afterEachDirs.push(d);
    return d;
  };
  const HINT = '【工具提示】本会话已注入 computer use MCP 工具';

  it('hint 为空 → []（无注入不产生覆盖参数）', () => {
    expect(codexDeveloperInstructionsArgs(snapWith(tmpDir()), '')).toEqual([]);
  });

  it('无 config.toml → 仅注入 hint（用户未配置 developer_instructions）', () => {
    const args = codexDeveloperInstructionsArgs(snapWith(tmpDir()), HINT);
    expect(args).toEqual(['-c', `developer_instructions=${tomlScalar(HINT)}`]);
  });

  it('用户已配置 developer_instructions → 前缀合并，不丢用户内容', () => {
    const home = tmpDir();
    writeFileSync(join(home, 'config.toml'), 'developer_instructions = "你是我的专属助手"\nmodel = "kimi/k3"\n', 'utf8');
    const args = codexDeveloperInstructionsArgs(snapWith(home), HINT);
    expect(args).toEqual(['-c', `developer_instructions=${tomlScalar(`你是我的专属助手\n\n${HINT}`)}`]);
  });

  it('用户 developer_instructions 为空串 → 仅注入 hint（空值不参与合并）', () => {
    const home = tmpDir();
    writeFileSync(join(home, 'config.toml'), 'developer_instructions = ""\n', 'utf8');
    const args = codexDeveloperInstructionsArgs(snapWith(home), HINT);
    expect(args).toEqual(['-c', `developer_instructions=${tomlScalar(HINT)}`]);
  });

  it('config.toml 非法 TOML → 降级仅注入 hint，不抛错不阻塞', () => {
    const home = tmpDir();
    writeFileSync(join(home, 'config.toml'), 'developer_instructions = "未闭合\n[broken', 'utf8');
    const args = codexDeveloperInstructionsArgs(snapWith(home), HINT);
    expect(args).toEqual(['-c', `developer_instructions=${tomlScalar(HINT)}`]);
  });
});
