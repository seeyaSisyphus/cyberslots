/**
 * claudeHome — Claude Code 配置目录（`CLAUDE_CONFIG_DIR` 优先，缺省 `~/.claude`）
 * 与全局状态文件（`.claude.json`）的**单一实现**（零 electron/业务依赖，codec 与配置层共用）。
 *
 * 与上游 Claude Code 源码 `src/utils/envUtils.ts` (`getClaudeConfigHomeDir`) 一致：
 *  - 未设 `CLAUDE_CONFIG_DIR` 时：配置目录 `~/.claude`，状态文件 `~/.claude.json`（兼容旧 `~/.claude/.config.json`）；
 *  - 已设 `CLAUDE_CONFIG_DIR` 时：配置目录与状态文件均落在 `$CLAUDE_CONFIG_DIR` 内。
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function claudeConfigDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim();
  return override || join(homedir(), '.claude');
}

export function claudeStateFile(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim();
  const dir = override || join(homedir(), '.claude');
  const legacy = join(dir, '.config.json');
  if (existsSync(legacy)) return legacy;
  return override ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}
