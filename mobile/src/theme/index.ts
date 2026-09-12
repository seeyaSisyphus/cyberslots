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
  return 'light'; // default theme
}

interface ThemeState {
  themeMode: MobileThemeMode;
  effectiveTheme: EffectiveTheme;
  setThemeMode: (mode: MobileThemeMode) => void;
  syncFromDesktop: (desktopTheme?: 'light' | 'dark' | 'system') => void;
}

const initialTheme = getInitialTheme();
const initialEffective = initialTheme === 'system' ? getSystemTheme() : (initialTheme as EffectiveTheme);

export const FIXED_STATUS_BAR_COLOR = '#ffffff';

/** 更新全部 theme-color meta（Android Chromium PWA 状态栏 / 浏览器 UI 取色）。
 *  固定设为纯白（#ffffff）：规避最新版 Chrome PWA 状态栏锁死固定色/不跟随动态变色的 bug，
 *  满足浅色主题沉浸式纯白体验。 */
export function setStatusBarThemeColor(_color?: string): void {
  if (typeof document === 'undefined') return;
  const color = FIXED_STATUS_BAR_COLOR;
  const metaList = document.querySelectorAll('meta[name="theme-color"]');
  if (metaList.length === 0) {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', color);
    document.head.appendChild(meta);
  } else {
    metaList.forEach((meta) => {
      meta.setAttribute('content', color);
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

  // 固定使用白色状态栏，规避 Chrome 最新版 PWA 状态栏不跟随变色 bug
  setStatusBarThemeColor(FIXED_STATUS_BAR_COLOR);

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
