/**
 * npmExecutable — npm 启动形态的纯策略（宿主平台 → 可执行文件 / shim 后缀 / argv）。
 *
 * 为什么单独成叶子：`engine/npmGlobal.ts` 处理的是**路径文本解析**（可能读的是
 * 另一平台的会话样本），而这里回答的是「在当前宿主上实际怎么启动 npm」——
 * 两者口径不同，不能混在一条 `process.platform` 判断里（契约 202/408）。
 *
 * 命令一律 file + args[]，绝不拼 shell 字符串：
 *  - 有 npm 自身 CLI（`<npm>/bin/npm-cli.js`）时走 `node <cli> <args...>`；
 *  - 非常规分发找不到 CLI 时才退回 `npm`（POSIX）/ `npm.cmd` + `shell:true`
 *    （Windows 上 Node 20.12+ 不能直接 spawn `.cmd`）。该兜底只用于内部常量参数，
 *    安装路径仍优先 npm-cli.js，避免含空格 prefix 被 cmd.exe 拆分（契约 408）。
 */

export type NpmPlatform = NodeJS.Platform;

export interface NpmCommand {
  command: string;
  args: string[];
  /** 仅 Windows 的 `.cmd` 兜底需要；node + npm-cli.js 形态恒为 undefined。 */
  shell?: boolean;
}

export interface NpmCommandOptions {
  platform?: NpmPlatform;
  /** npm 参数（不含 node/npm-cli.js 前缀）。 */
  args: readonly string[];
  /** 已定位的 `<npm 包>/bin/npm-cli.js`；存在即走 node 脚本形态。 */
  npmCliJs?: string;
  /** 执行 npm-cli.js 的 node；缺省为平台默认 `node`/`node.exe`。 */
  nodePath?: string;
}

/** 平台默认 npm 可执行名（仅无 npm-cli.js 时使用）。 */
export function npmBinaryName(platform: NpmPlatform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/** 宿主平台实际要尝试的 npm shim 后缀（Windows 含无后缀扩展名）。 */
export function npmShimSuffixes(platform: NpmPlatform = process.platform): string[] {
  return platform === 'win32' ? ['.cmd', '.ps1', '.bat', ''] : [''];
}

/** 组装一次 npm 调用：优先 node + npm-cli.js（无 shell），否则平台 shim。 */
export function resolveNpmCommand(options: NpmCommandOptions): NpmCommand {
  const platform = options.platform ?? process.platform;
  const args = [...options.args];

  if (options.npmCliJs) {
    return {
      command: options.nodePath ?? (platform === 'win32' ? 'node.exe' : 'node'),
      args: [options.npmCliJs, ...args],
    };
  }

  return platform === 'win32'
    ? { command: npmBinaryName(platform), args, shell: true }
    : { command: npmBinaryName(platform), args };
}
