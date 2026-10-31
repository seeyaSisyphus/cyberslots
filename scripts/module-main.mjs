/**
 * module-main — 「本模块是否被当成脚本直接执行」的单一判定（跨平台入口共用）。
 *
 * 为什么必须单列（2026-10-30 实测）：入口脚本原先写
 *   `resolve(process.argv[1]) === fileURLToPath(import.meta.url)`
 * 这在**符号链接 / Windows junction** 启动时恒为 false —— Node 加载入口模块会先按真实路径
 * 解析（`import.meta.url` 是 realpath），而 `argv[1]` 保留用户给的链接路径。于是
 * `node <链接目录>/dev.mjs` 会「成功退出（exit 0）但什么也不做」：npm script 绿的、dev 起不来、
 * 测试 runner 一个用例都不跑。静默 no-op 比报错难查得多，所以两侧都要 `realpathSync` 后再比，
 * 让链接路径与真实路径都能认出「这是在直接执行我」。
 *
 * 纪律：
 *   · 被 `import` 时**永远**返回 false（import 进来的模块不是入口），入口只在 isDirectExecution 为真时跑；
 *   · realpath 失败（文件已删 / 权限 / argv[1] 是 `-e` 之类的伪路径）才回落 lexical resolve 比较，
 *     该回落只用于「同一条字符串路径」这种显然情形，不猜。
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 当前模块是否被直接执行。
 * @param {string | URL} moduleUrl `import.meta.url`
 * @param {string | undefined} argv1 入口参数（默认 `process.argv[1]`）
 * @returns {boolean}
 */
export function isDirectExecution(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = resolve(fileURLToPath(moduleUrl));
  const invokedPath = resolve(argv1);
  try {
    return realpathSync(selfPath) === realpathSync(invokedPath);
  } catch {
    // 任一侧 realpath 失败：只认字面同一路径（不把「读不到」猜成「就是它」）。
    return selfPath === invokedPath;
  }
}
