import { useEffect, useRef, useState } from 'react';

export interface VersionInfo {
  buildAt: string;
  hasUpdate: boolean;
  checking: boolean;
  checkNow: () => Promise<boolean>;
  applyUpdate: () => void;
  dismissUpdate: () => void;
}

let globalHasUpdate = false;
let globalDismissed = false;
let globalChecking = false;
let lastCheckTime = 0;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * 安全应用更新：
 * 1. 主动收起当前获得焦点的输入法（blur），规避 Chromium/WebKit 在键盘弹起态 reload 造成的视口冻结与错位；
 * 2. 预留 80ms 布局平复过渡期后执行页面重载。
 */
export function applyUpdate(): void {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  setTimeout(() => {
    window.location.reload();
  }, 80);
}

export function dismissUpdate(): void {
  globalDismissed = true;
  notifyListeners();
}

export async function checkUpdateNow(): Promise<boolean> {
  if (globalChecking) return false;
  globalChecking = true;
  notifyListeners();
  try {
    const res = await fetch(`./version.json?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: { Pragma: 'no-cache', 'Cache-Control': 'no-cache' },
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { buildAt?: string };
    if (data?.buildAt && data.buildAt !== __BUILD_AT__) {
      globalHasUpdate = true;
      globalDismissed = false;
      notifyListeners();
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    globalChecking = false;
    lastCheckTime = Date.now();
    notifyListeners();
  }
}

/**
 * PWA 自动更新感知 hook：
 * 1. 冷启动 / 切回前台（visibilitychange）/ 周期轮询时静默拉取 ./version.json?_t=...
 * 2. 检测到远端版本与当前运行时的 __BUILD_AT__ 不一致时，仅标记 hasUpdate 供非侵入式 UI 引导用户更新，
 *    严禁无条件暴力调用 window.location.reload() 强刷正在使用的页面；
 * 3. 提供 applyUpdate（平滑失焦重载）、dismissUpdate 与 checkNow 主动检测入口。
 */
export function useAutoUpdate(): VersionInfo {
  const [, setTick] = useState(0);

  useEffect(() => {
    const onChange = (): void => setTick((t) => t + 1);
    listeners.add(onChange);

    // 挂载 1 秒后做一次静默检测
    const timer = setTimeout(() => {
      void checkUpdateNow();
    }, 1000);

    // 切回前台且距上次检测超过 30 秒时复测
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheckTime > 30_000) {
        void checkUpdateNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    // 每 10 分钟定时静默检测一次
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkUpdateNow();
      }
    }, 10 * 60 * 1000);

    return () => {
      listeners.delete(onChange);
      clearTimeout(timer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return {
    buildAt: __BUILD_AT__,
    hasUpdate: globalHasUpdate && !globalDismissed,
    checking: globalChecking,
    checkNow: checkUpdateNow,
    applyUpdate,
    dismissUpdate,
  };
}
