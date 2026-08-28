/**
 * haptics — 手机端统一触觉反馈引擎。
 *
 * 规范：
 * 1. 5 级基础冲击：tick (8ms) / light (15ms) / medium (28ms) / heavy (45ms) / rigid (45ms)
 * 2. 3 类通知模式：success ([12, 50, 22]) / warning ([25, 60, 25]) / error ([35, 45, 35, 45, 35])
 * 3. 刻度/滚动高频节流（40ms 最小间隔，防马达积压）
 * 4. 本地开关持久化（默认开启，可在设置页随时关闭）
 */

export type HapticImpactStyle = 'tick' | 'light' | 'medium' | 'heavy' | 'rigid';
export type HapticNotificationType = 'success' | 'warning' | 'error';

const STORAGE_KEY = 'cs_mobile_haptics';

const IMPACT_PATTERNS: Record<HapticImpactStyle, number | number[]> = {
  tick: 8,
  light: 15,
  medium: 28,
  heavy: 45,
  rigid: 45,
};

const NOTIFICATION_PATTERNS: Record<HapticNotificationType, number[]> = {
  success: [12, 50, 22],
  warning: [25, 60, 25],
  error: [35, 45, 35, 45, 35],
};

function readStoredSetting(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return true;
    return raw === 'true' || raw === '1';
  } catch {
    return true;
  }
}

function writeStoredSetting(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    /* ignore */
  }
}

export class HapticsManager {
  private enabled: boolean = readStoredSetting();
  private lastSelectionTime: number = 0;
  private readonly SELECTION_THROTTLE_MS = 40;
  private listeners = new Set<(enabled: boolean) => void>();

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    writeStoredSetting(enabled);
    this.listeners.forEach((fn) => {
      try {
        fn(enabled);
      } catch {
        /* ignore */
      }
    });
  }

  public subscribe(fn: (enabled: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private vibrate(pattern: number | number[]): boolean {
    if (!this.enabled) return false;
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
      return false;
    }
    try {
      return navigator.vibrate(pattern);
    } catch {
      return false;
    }
  }

  /** 冲击型触感（按键、开关、卡片拿起、边界撞击） */
  public impact(style: HapticImpactStyle = 'light'): boolean {
    const pattern = IMPACT_PATTERNS[style] ?? IMPACT_PATTERNS.light;
    return this.vibrate(pattern);
  }

  /** 结果通知型触感（操作成功、警告二次确认、失败拦截） */
  public notification(type: HapticNotificationType): boolean {
    const pattern = NOTIFICATION_PATTERNS[type] ?? NOTIFICATION_PATTERNS.success;
    return this.vibrate(pattern);
  }

  /** 刻度与选择器专用触感（带 40ms 高频防积压节流） */
  public selection(): boolean {
    if (!this.enabled) return false;
    const now = Date.now();
    if (now - this.lastSelectionTime < this.SELECTION_THROTTLE_MS) {
      return false;
    }
    this.lastSelectionTime = now;
    return this.vibrate(IMPACT_PATTERNS.tick);
  }
}

export const haptics = new HapticsManager();
