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

/** 主题 → Chrome 顶部 UI / 状态栏底色（与 applyThemeToDOM 的根背景同源，深浅切换零断层）。 */
export function statusBarColorFor(effective: EffectiveTheme): string {
  return effective === 'light' ? '#ffffff' : '#1b1814';
}

/** 未进边到边（状态栏不透明）时的兜底取色。
 *
 *  必须与 manifest 的 `theme_color`（WebAPK 安装期烘焙色）**保持同色**：Chromium 现网缺陷
 *  （issue 554055703）下系统状态栏底色锁死在烘焙色、只有图标明暗跟着 meta 走，一旦两者不一致
 *  就会出现「同色图标压同色底」不可读。故这里的常量 = manifest theme_color = 启动屏底色
 *  （#1b1814），三者同源。 */
export const FIXED_STATUS_BAR_COLOR = '#1b1814';

/** 是否运行在「已添加到主屏幕」的独立窗口（Android WebAPK standalone / iOS standalone）。 */
export function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) {
      return true;
    }
    return (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  } catch {
    return false;
  }
}

/** 读取顶部安全区内边距（px）。> 0 说明页面已绘制到系统状态栏之下（Android 15 边到边
 *  WebAPK / iOS 刘海），此时状态栏透明、肉眼所见即页面自身底色，meta 应跟随主题色；
 *  = 0 说明状态栏仍是不透明系统栏（会被 Chromium 锁死在安装期烘焙色），只能走纯白兜底。 */
export function statusBarOverlayInset(): number {
  if (typeof document === 'undefined' || !document.body) return 0;
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText =
    'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;' +
    'padding-top:env(safe-area-inset-top,0px)';
  document.body.appendChild(probe);
  const inset = Number.parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return inset;
}

/** 状态栏实际写入的 theme-color：独立窗口且状态栏未覆盖页面（未进边到边）时走纯白兜底，
 *  其余情况忠实跟随主题色（浏览器标签页、以及已进边到边的透明状态栏）。 */
export function resolveStatusBarColor(color: string, standalone: boolean, overlaid: boolean): string {
  return standalone && !overlaid ? FIXED_STATUS_BAR_COLOR : color;
}

/** 更新全部 theme-color meta（Android Chromium 顶部 UI / 状态栏取色）。
 *  - 浏览器标签页模式：Chrome 顶部 UI 忠实跟随 meta 实时变色，按传入主题色取色
 *    （浅色 #ffffff / 深色 #1b1814），与页顶底色无缝衔接；
 *  - 独立窗口（WebAPK standalone）且状态栏不透明：降级为固定纯白，规避 Chromium
 *    锁色缺陷（issue 554055703）下深色 meta 令亮色图标压固定底色不可读；
 *  - 独立窗口但已进边到边（页面绘制到状态栏之下）：状态栏透明，跟随主题色，
 *    此时其底色即页面自身底色，不会出现锁死色断层。 */
export function setStatusBarThemeColor(color: string): void {
  if (typeof document === 'undefined') return;
  const applied = resolveStatusBarColor(color, isStandaloneDisplay(), statusBarOverlayInset() > 0);
  const metaList = document.querySelectorAll('meta[name="theme-color"]');
  if (metaList.length === 0) {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', applied);
    document.head.appendChild(meta);
  } else {
    metaList.forEach((meta) => {
      meta.setAttribute('content', applied);
    });
  }
}

export function applyThemeToDOM(effective: EffectiveTheme): void {
  if (typeof document === 'undefined') return;
  const themeColor = statusBarColorFor(effective);
  document.documentElement.setAttribute('data-mode', effective);
  document.documentElement.style.backgroundColor = themeColor;
  if (document.body) {
    document.body.setAttribute('data-mode', effective);
    document.body.style.backgroundColor = themeColor;
  }

  // 顶部 UI / 状态栏取色跟随主题（独立窗口内由 setStatusBarThemeColor 降级为纯白兜底）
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
