/**
 * Motion tokens — the renderer-side mirror of the CSS `--motion-*`
 * variables defined in styles/index.css. The CSS file is the single source
 * of truth; hooks resolve their unload timers from the live computed value
 * so a token/theme override keeps JS timers and CSS animations in lockstep.
 */

export const MOTION_MENU = 'menu' as const;
export const MOTION_OVERLAY = 'overlay' as const;
export const MOTION_MODAL = 'modal' as const;
export const MOTION_PANE = 'pane' as const;
export const MOTION_HEIGHT = 'height' as const;
export const MOTION_HEIGHT_MAX = 'height-max' as const;

export type MotionToken =
  | typeof MOTION_MENU
  | typeof MOTION_OVERLAY
  | typeof MOTION_MODAL
  | typeof MOTION_PANE
  | typeof MOTION_HEIGHT
  | typeof MOTION_HEIGHT_MAX;
export type MotionDuration = number | MotionToken;

const TOKEN_VARS: Record<MotionToken, string> = {
  [MOTION_MENU]: '--motion-menu',
  [MOTION_OVERLAY]: '--motion-overlay',
  [MOTION_MODAL]: '--motion-modal',
  [MOTION_PANE]: '--motion-pane',
  [MOTION_HEIGHT]: '--motion-height',
  [MOTION_HEIGHT_MAX]: '--motion-height-max',
};

function readCssMs(token: MotionToken): number | null {
  if (typeof document === 'undefined') return null;
  const value = getComputedStyle(document.documentElement).getPropertyValue(TOKEN_VARS[token]).trim();
  if (!value) return null;
  const ms = parseFloat(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Resolve a duration spec to milliseconds; token misses fall back silently. */
export function resolveMotionMs(duration: MotionDuration, fallback: number): number {
  if (typeof duration === 'number') return duration;
  return readCssMs(duration) ?? fallback;
}
