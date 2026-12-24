/**
 * CLI 安装形态（升级定位用，不参与 spawn）。
 *
 * 升级链路必须先回答「本程序实际在用的那一份装在哪」，再决定谁来执行升级：
 *   · `npm`          —— npm 包布局（入口在某个 `node_modules/<pkg>` 下）。是否真的在
 *                       `npm prefix -g` 根里由 `engineCliUpdate` 的锚定再判；
 *   · `npm-external` —— 锚定到非 npm 全局根（pnpm / nvm 等），只展示不代管；
 *   · `native`       —— 原生二进制（omp 安装器、claude `claude install` 等），升级
 *                       交给厂商自带更新器；
 *   · `path`         —— 只能经 PATH 解析到的裸命令名，锚不到具体安装；同样交给
 *                       厂商更新器（它自己知道该更新哪一份）；
 *   · `bundled`      —— 由宿主桌面客户端内置管理的 sidecar CLI（如 OpenCode Desktop
 *                       的 `opencode-cli`），本程序只读复用，绝不代为升级或提示更新。
 *
 * 为什么要有这个文件：升级编排（`engineCliUpdate`）不能按引擎名写 `if` ——
 * 各 resolver 统一产出形态，编排层按形态分流，新增引擎只填声明表。
 */

export type CliInstallType = 'npm' | 'npm-external' | 'native' | 'path' | 'bundled';

/**
 * 从解析出的入口路径推断安装形态（纯字符串判断，不读盘）。
 * 裸命令名（不含路径分隔符）一定是 PATH 形态；`node_modules` 布局归 npm 包。
 */
export function classifyEntry(entry: string | undefined): CliInstallType {
  const p = entry?.trim();
  if (!p) return 'path';
  if (!/[\\/]/.test(p)) return 'path';
  return /[\\/]node_modules[\\/]/i.test(p) ? 'npm' : 'native';
}

/**
 * 兼容旧 omp 形态值（`native-exe` / `npm-bun` / `path-shell`）与未知值。
 * 旧值只可能出现在历史快照/测试夹具里，归一到统一形态后编排层只认五种。
 */
export function normalizeInstallType(value: string | undefined): CliInstallType | undefined {
  switch (value) {
    case 'native-exe':
      return 'native';
    case 'npm-bun':
      return 'npm';
    case 'path-shell':
      return 'path';
    case 'npm':
    case 'npm-external':
    case 'native':
    case 'path':
    case 'bundled':
      return value;
    default:
      return undefined;
  }
}
