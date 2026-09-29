/**
 * codexHome — codex 的 home 目录（`CODEX_HOME` 优先，缺省 `~/.codex`）**单一实现**。
 *
 * 为什么单独成文件：这个表达式原先只在 `src/main/config/engineConfigs.ts` 里
 * 定义（`codexHomeDir`），但 codec 层（`engine/codec/codexCodec.ts`）也要用它
 * ——而去 import `engineConfigs` 会把 electron / 子进程探测整条链拖进一个本该
 * **纯函数**的 codec 模块（其单测不 mock electron）。故把它下沉到这里：零依赖，
 * 配置层与 codec 层共用同一份，`engineConfigs` 原样转出以保持既有导入面。
 *
 * 与 codex 自身口径一致：本程序**不覆盖** CODEX_HOME（见 `resolveCodex.ts` 的
 * spawn env 注释），用户在环境里设了就跟随用户。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export function codexHomeDir(): string {
  return process.env.CODEX_HOME ?? join(homedir(), '.codex');
}
