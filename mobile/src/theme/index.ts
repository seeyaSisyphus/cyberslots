import { create } from 'zustand';

export type MobileThemeMode = 'light' | 'dark' | 'system';
export type EffectiveTheme = 'light' | 'dark';

const STORAGE_KEY = 'cs_mobile_theme';

function getSystemTheme(): EffectiveTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getInitialTheme(): MobileThemeMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // localStorage disabled/unavailable
  }
  return 'dark'; // default theme
}

interface ThemeState {
  themeMode: MobileThemeMode;
  effectiveTheme: EffectiveTheme;
  setThemeMode: (mode: MobileThemeMode) => void;
  syncFromDesktop: (desktopTheme?: 'light' | 'dark' | 'system') => void;
}

const initialTheme = getInitialTheme();
const initialEffective = initialTheme === 'system' ? getSystemTheme() : (initialTheme as EffectiveTheme);

/** 安装时烘焙的状态栏底色。当前 Chrome WebAPK 处于 edge-to-edge 过渡态：状态栏背景
 *  锁死为 manifest theme_color（已烘白），仅图标对比度跟随运行时 meta——已安装 PWA 下
 *  meta 恒写烘焙色，保住深色图标在白条上可读；浏览器标签页染色链路正常，保持动态。
 *  TODO: Chrome WebAppShortEdgesCutoutMode 全量（约 M154+，状态栏透明 + 页面延伸至
 *  状态栏后面）后移除此锁定恢复全量动态，并同步补 safe-area-inset-top 顶部留白。 */
const BAKED_STATUS_BAR_COLOR = '#ffffff';

function isInstalledPwa(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(display-mode: standalone)').matches;
}

/** 更新全部 theme-color meta（Android Chromium PWA 状态栏 / 浏览器 UI 取色）。
 *  冷启动默认值 = --bg（首页/会话页顶部底色）；设置/配对页顶部是 --bg-canvas，
 *  由 App 按路由再调本函数对齐，否则状态栏与页顶交界处会出现一条分隔线。 */
export function setStatusBarThemeColor(color: string): void {
  if (typeof document === 'undefined') return;
  const effective = isInstalledPwa() ? BAKED_STATUS_BAR_COLOR : color;
  const metaList = document.querySelectorAll('meta[name="theme-color"]');
  if (metaList.length === 0) {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', effective);
    document.head.appendChild(meta);
  } else {
    metaList.forEach((meta) => {
      meta.setAttribute('content', effective);
    });
  }
}

export function applyThemeToDOM(effective: EffectiveTheme): void {
  if (typeof document === 'undefined') return;
  const themeColor = effective === 'light' ? '#ffffff' : '#1b1814';
  document.documentElement.setAttribute('data-mode', effective);
  document.documentElement.style.backgroundColor = themeColor;
  if (document.body) {
    document.body.setAttribute('data-mode', effective);
    document.body.style.backgroundColor = themeColor;
  }

  // Update all theme-color meta tags for browser & Android Chromium PWA status bars
  setStatusBarThemeColor(themeColor);

  // Update Apple status bar style
  const appleStatus = effective === 'light' ? 'default' : 'black-translucent';
  let metaApple = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (!metaApple) {
    metaApple = document.createElement('meta');
    metaApple.setAttribute('name', 'apple-mobile-web-app-status-bar-style');
    document.head.appendChild(metaApple);
  }
  metaApple.setAttribute('content', appleStatus);
}

// Immediately apply theme on script load
if (typeof window !== 'undefined') {
  applyThemeToDOM(initialEffective);
}

export const useThemeStore = create<ThemeState>((set) => ({
  themeMode: initialTheme,
  effectiveTheme: initialEffective,
  setThemeMode: (mode: MobileThemeMode) => {
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // ignore
    }
    const effective = mode === 'system' ? getSystemTheme() : mode;
    applyThemeToDOM(effective);
    set({ themeMode: mode, effectiveTheme: effective });
  },
  syncFromDesktop: (desktopTheme?: 'light' | 'dark' | 'system') => {
    try {
      const hasLocal = localStorage.getItem(STORAGE_KEY);
      if (!hasLocal && desktopTheme) {
        const effective = desktopTheme === 'system' ? getSystemTheme() : desktopTheme;
        applyThemeToDOM(effective);
        set({ themeMode: desktopTheme, effectiveTheme: effective });
      }
    } catch {
      // ignore
    }
  },
}));

// Global media query listener for system theme changes
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const handleSystemChange = (): void => {
    const { themeMode } = useThemeStore.getState();
    if (themeMode === 'system') {
      const effective = getSystemTheme();
      applyThemeToDOM(effective);
      useThemeStore.setState({ effectiveTheme: effective });
    }
  };
  if (mql.addEventListener) {
    mql.addEventListener('change', handleSystemChange);
  } else if ('addListener' in mql) {
    (mql as { addListener: (cb: () => void) => void }).addListener(handleSystemChange);
  }
}
