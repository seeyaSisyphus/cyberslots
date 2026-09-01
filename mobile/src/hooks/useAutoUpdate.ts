import { useEffect, useRef, useState } from 'react';

export interface VersionInfo {
  buildAt: string;
  hasUpdate: boolean;
  checking: boolean;
  checkNow: () => Promise<boolean>;
}

/**
 * PWA 自动更新感知 hook：
 * 1. 冷启动 / 切回前台（visibilitychange）/ 周期轮询时拉取 ./version.json?_t=...
 * 2. 检测到远端版本与当前运行时的 __BUILD_AT__ 不一致时，自动软重载页面以激活最新构建；
 * 3. 亦提供 checkNow 手动检测入口（用于设置页等处点击立即校验与更新）。
 */
export function useAutoUpdate(): VersionInfo {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const lastCheckTimeRef = useRef(0);

  const checkNow = async (): Promise<boolean> => {
    if (checkingRef.current) return false;
    checkingRef.current = true;
    setChecking(true);
    try {
      const res = await fetch(`./version.json?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: { Pragma: 'no-cache', 'Cache-Control': 'no-cache' },
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { buildAt?: string };
      if (data?.buildAt && data.buildAt !== __BUILD_AT__) {
        setHasUpdate(true);
        // 若检测到更新，重载页面以加载最新版本
        window.location.reload();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      checkingRef.current = false;
      setChecking(false);
      lastCheckTimeRef.current = Date.now();
    }
  };

  useEffect(() => {
    // 挂载 1 秒后做一次静默检测
    const timer = setTimeout(() => {
      void checkNow();
    }, 1000);

    // 切回前台且距上次检测超过 30 秒时复测
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheckTimeRef.current > 30_000) {
        void checkNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    // 每 10 分钟定时静默检测一次
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkNow();
      }
    }, 10 * 60 * 1000);

    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return {
    buildAt: __BUILD_AT__,
    hasUpdate,
    checking,
    checkNow,
  };
}
