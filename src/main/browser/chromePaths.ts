/**
 * 系统 Chrome/Edge 解析 —— 受管浏览器只驱动作系统中已装的 Chrome/Edge
 * （playwright-core 不下载浏览器）；日常浏览器宿主还需要配套的默认 profile
 * 目录（登录态所在）。「可执行文件 + profile 目录」配对清单的唯一真源已下沉
 * `src/main/util/chromeProfiles.ts`（check-deps D8：用户面板不得运行时依赖本
 * 目录）；本文件只保留 exe 解析与日常目标筛选，并 re-export 既有 API 保证
 * `EverydayBrowserHost` 等消费点不变。
 */

import { existsSync, statSync } from 'node:fs';

import { L } from '../i18n';
import { browserProfileRoots, browserSpecs, type BrowserSpec } from '../util/chromeProfiles';

export { browserProfileRoots };
export type { BrowserSpec };

function candidates(): string[] {
  return browserSpecs().map((s) => s.exe);
}

/** 宿主未安装可用 Chrome/Edge 时抛出的可识别错误（预期环境缺失，无需记 error 级故障）。 */
export class BrowserExecutableNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserExecutableNotFoundError';
  }
}

export function isBrowserExecutableNotFoundError(err: unknown): err is BrowserExecutableNotFoundError {
  return (
    err instanceof BrowserExecutableNotFoundError ||
    (err instanceof Error && err.name === 'BrowserExecutableNotFoundError')
  );
}

/** 解析系统 Chrome/Edge 可执行文件路径；找不到抛错引导配置 CS_CHROME_PATH。 */
export function resolveChromePath(): string {
  for (const p of candidates()) {
    if (existsSync(p)) return p;
  }
  throw new BrowserExecutableNotFoundError(
    L(
      '未找到系统 Chrome/Edge。请安装 Chrome，或设置环境变量 CS_CHROME_PATH 指向浏览器可执行文件后重启应用。',
      'System Chrome/Edge not found. Install Chrome or set CS_CHROME_PATH to the browser executable and restart the app.',
    ),
  );
}

/** 日常浏览器可用的 (exe, 真实 profile) 候选（仅装了的 + profile 目录可定位的；
 *  自定义 CS_CHROME_PATH 无法推断 profile，不参与日常模式）。 */
export function everydayBrowserTargets(): BrowserSpec[] {
  return browserSpecs().filter((s) => s.profileDir && existsSync(s.exe) && existsSync(s.profileDir));
}

/** profile 根目录最近修改时间（挑选「最可能是日常浏览器」的双装启发式；
 *  目录不存在返回 -1）。 */
export function profileMtimeMs(profileDir: string): number {
  try {
    return statSync(profileDir).mtimeMs;
  } catch {
    return -1;
  }
}
