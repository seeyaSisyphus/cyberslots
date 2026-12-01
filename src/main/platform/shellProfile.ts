/**
 * shellProfile — 交互式 shell 的启动策略（file + args 分离，绝不拼成字符串）。
 *
 * 终端面板的真实 PTY 逻辑留在 `terminal/TerminalService.ts`；这里只回答
 * 「该启动哪个可执行文件、带哪些参数」：
 *  - Windows：`powershell.exe`，固定 `-NoLogo -NoProfile`（不读用户 profile，
 *    避免自定义启动脚本拖慢/污染面板终端）；
 *  - POSIX：合法的 `$SHELL`（存在性探针）优先，否则 macOS 回退 `/bin/zsh`、其余 POSIX 回退 `/bin/bash`。
 *
 * 平台与文件探针可注入，测试无需改 `process.platform` 或真的安装 zsh。
 */

import { existsSync } from 'node:fs';

export interface ShellProfilePorts {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  fileExists: (path: string) => boolean;
}

export interface ShellLaunch {
  command: string;
  /** 一元素一 argv slot；调用方直接传给 `pty.spawn(command, args)`。 */
  args: string[];
}

const WIN_POWERSHELL_ARGS = ['-NoLogo', '-NoProfile'] as const;

function defaultPorts(): ShellProfilePorts {
  return { platform: process.platform, env: process.env, fileExists: existsSync };
}

/** 解析当前（或注入的）平台应启动的交互式 shell。 */
export function resolveShellProfile(overrides: Partial<ShellProfilePorts> = {}): ShellLaunch {
  const ports: ShellProfilePorts = { ...defaultPorts(), ...overrides };

  if (ports.platform === 'win32') {
    return { command: 'powershell.exe', args: [...WIN_POWERSHELL_ARGS] };
  }

  const shell = ports.env.SHELL;
  if (shell && ports.fileExists(shell)) {
    return { command: shell, args: [] };
  }
  const fallback =
    ports.platform === 'darwin' && ports.fileExists('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
  return {
    command: fallback,
    args: [],
  };
}
