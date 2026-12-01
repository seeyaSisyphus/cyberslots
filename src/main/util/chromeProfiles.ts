/**
 * 系统 Chrome/Edge profile 目录 —— 「可执行文件 + profile 目录」配对清单的
 * 唯一真源（契约 202：下沉自 `src/main/browser/chromePaths.ts`）。
 *
 * 为什么在 util：受管浏览器（Agent 工具层 `src/main/browser`）与 Chrome 数据导入
 * （用户面板 `src/main/webbrowser`）都要这份清单；留在 browser/ 会让用户面板在
 * 运行时反向依赖 Agent 工具层（check-deps D8）。本文件只依赖 node:fs / node:path。
 */

import { existsSync } from 'node:fs';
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
export function browserSpecs(): BrowserSpec[] {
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
    const appRoots = home ? ['/Applications', join(home, 'Applications')] : ['/Applications'];
    const darwinBrowsers: Array<{
      label: string;
      app: string;
      bin: string;
      profile: string[];
      kind: BrowserSpec['kind'];
    }> = [
      { label: 'Chrome', app: 'Google Chrome.app', bin: 'Google Chrome', profile: ['Google', 'Chrome'], kind: 'chrome' },
      {
        label: 'Chrome Beta',
        app: 'Google Chrome Beta.app',
        bin: 'Google Chrome Beta',
        profile: ['Google', 'Chrome Beta'],
        kind: 'chrome',
      },
      {
        label: 'Chrome Canary',
        app: 'Google Chrome Canary.app',
        bin: 'Google Chrome Canary',
        profile: ['Google', 'Chrome Canary'],
        kind: 'chrome',
      },
      { label: 'Chromium', app: 'Chromium.app', bin: 'Chromium', profile: ['Chromium'], kind: 'chromium' },
      {
        label: 'Brave',
        app: 'Brave Browser.app',
        bin: 'Brave Browser',
        profile: ['BraveSoftware', 'Brave-Browser'],
        kind: 'chromium',
      },
      { label: 'Edge', app: 'Microsoft Edge.app', bin: 'Microsoft Edge', profile: ['Microsoft Edge'], kind: 'edge' },
    ];
    for (const browser of darwinBrowsers) {
      const profileDir = join(home, 'Library', 'Application Support', ...browser.profile);
      for (const root of appRoots) {
        specs.push({
          label: browser.label,
          exe: join(root, browser.app, 'Contents', 'MacOS', browser.bin),
          profileDir,
          kind: browser.kind,
        });
      }
    }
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
