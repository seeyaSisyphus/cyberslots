/**
 * 系统 Chrome/Edge 解析 —— 受管浏览器只驱动作系统中已装的 Chrome/Edge
 * （playwright-core 不下载浏览器）；日常浏览器宿主还需要配套的默认 profile
 * 目录（登录态所在）。本文件是「可执行文件 + profile 目录」配对清单的单一
 * 真源：受管模式取 exe，日常模式取整对。
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface BrowserSpec {
  label: string;
  exe: string;
  /** 浏览器默认 profile 根目录（日常模式复用登录态）；自定义 exe 未知时为空。 */
  profileDir: string;
  /** 浏览器族（Chrome 数据导入 / profile 选择用；custom 无 profile 不参与）。 */
  kind: 'chrome' | 'edge' | 'chromium' | 'custom';
}

/** 各平台常见安装位置 → (exe, 默认 profile 根)。解析顺序：显式
 *  CS_CHROME_PATH → Chrome → Edge。 */
function browserSpecs(): BrowserSpec[] {
  const specs: BrowserSpec[] = [];
  const env = process.env.CS_CHROME_PATH;
  if (env) specs.push({ label: 'custom', exe: env, profileDir: '', kind: 'custom' });

  const home = process.env.USERPROFILE || process.env.HOME || '';
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');

  if (process.platform === 'win32') {
    const chromeRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA];
    for (const root of chromeRoots) {
      if (!root) continue;
      specs.push({
        label: 'Chrome',
        exe: join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        profileDir: join(localAppData, 'Google', 'Chrome', 'User Data'),
        kind: 'chrome',
      });
    }
    // Edge 兜底（Chromium 内核，CDP 兼容；仍属「系统已装浏览器」）。
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]) {
      if (!root) continue;
      specs.push({
        label: 'Edge',
        exe: join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        profileDir: join(localAppData, 'Microsoft', 'Edge', 'User Data'),
        kind: 'edge',
      });
    }
  } else if (process.platform === 'darwin') {
    specs.push(
      {
        label: 'Chrome',
        exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        profileDir: join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
        kind: 'chrome',
      },
      {
        label: 'Edge',
        exe: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        profileDir: join(home, 'Library', 'Application Support', 'Microsoft Edge'),
        kind: 'edge',
      },
    );
  } else {
    specs.push(
      { label: 'Chrome', exe: '/usr/bin/google-chrome', profileDir: join(home, '.config', 'google-chrome'), kind: 'chrome' },
      { label: 'Chrome', exe: '/usr/bin/google-chrome-stable', profileDir: join(home, '.config', 'google-chrome'), kind: 'chrome' },
      { label: 'Chromium', exe: '/usr/bin/chromium', profileDir: join(home, '.config', 'chromium'), kind: 'chromium' },
      { label: 'Chromium', exe: '/usr/bin/chromium-browser', profileDir: join(home, '.config', 'chromium'), kind: 'chromium' },
    );
  }
  return specs;
}

function candidates(): string[] {
  return browserSpecs().map((s) => s.exe);
}

/** 解析系统 Chrome/Edge 可执行文件路径；找不到抛错引导配置 CS_CHROME_PATH。 */
export function resolveChromePath(): string {
  for (const p of candidates()) {
    if (existsSync(p)) return p;
  }
  throw new Error(
    '未找到系统 Chrome/Edge。请安装 Chrome，或设置环境变量 CS_CHROME_PATH 指向浏览器可执行文件后重启应用。',
  );
}

/** 日常浏览器可用的 (exe, 真实 profile) 候选（仅装了的 + profile 目录可定位的；
 *  自定义 CS_CHROME_PATH 无法推断 profile，不参与日常模式）。 */
export function everydayBrowserTargets(): BrowserSpec[] {
  return browserSpecs().filter((s) => s.profileDir && existsSync(s.exe) && existsSync(s.profileDir));
}

/** Chrome 数据导入可用的 profile 根目录候选（按 profileDir 去重；只含 chrome/edge）。
 *  Chromium 的 profile 与 Chrome 同构，但需求口径是「Chrome 导入」，暂不列出。 */
export function browserProfileRoots(): BrowserSpec[] {
  const seen = new Set<string>();
  const out: BrowserSpec[] = [];
  for (const s of browserSpecs()) {
    if (!s.profileDir || !existsSync(s.profileDir)) continue;
    if (s.kind !== 'chrome' && s.kind !== 'edge') continue;
    const key = s.profileDir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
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
