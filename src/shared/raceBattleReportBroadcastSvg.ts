/**
 * raceBattleReportBroadcastSvg — 「竞速转播风」旗舰赛马战报纯矢量渲染引擎（默认版式，零 DOM / CDN / 位图依赖）。
 *
 * 视觉体系（全量版单一旗舰形态，无精简分叉）：
 *  - 660px 紧致比例：微信群 / 朋友圈 / X 缩略图清晰可读，长模型名完整不截断；
 *  - 材质细节：28px 极淡工程网格 + 四角 `+` 准星 + 轻度 SVG `feTurbulence` 噪点颗粒 + 斜切红色闪电品牌徽标；
 *  - 单一胜出焦点皮肤：由完备 `Record<EngineId, WinnerSkinTokens>` 映射驱动（极光蓝 / 熔岩橙 / 翡翠绿等），
 *    仅胜出模型名、图标框、顶条右段与 `#1` 冲线赛道独享品牌高光色；无胜出（`undelivered` / `aborted`）退回冷静石板灰；
 *  - 整合去重：Hero 卡呈现冷静单色 3 列指标（蓝图占比 | 规划耗时 | 规划成本），
 *    内置 3 赛道「赛马冲线对比」按耗时比例拉开长度并带虚线终点线，`#1` 行不重复耗时与成本，淘汰条压成低饱和灰底 + 红色小断口；
 *  - 完整信息：保留交叉反驳名场面、独立审计拦截（严守隐私开关）、编号交付流水线（全员共享矢量 Agent 图标）、总账单与可扫二维码。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  type BattleAuditVoteView,
  type BattleRacerItem,
  type BattleReportThemeId,
  type BattleSupportRoleItem,
  type RaceBattleReportModel,
} from './raceBattleReport';
import {
  BATTLE_REPORT_THEMES,
  renderEngineGlyphSvg,
  renderMiniIconSvg,
  renderQrMatrixSvg,
  renderTintedEngineGlyphSvg,
  type BattleQrMatrix,
  type BattleReportThemePalette,
} from './raceBattleReportTheme';
import { coerceEngineId, type EngineId } from './types';
import {
  SVG_FONT_MONO,
  SVG_FONT_SANS,
  escapeXmlSafe,
  estimateSvgTextWidth,
  fitSvgLine,
  wrapSvgText,
  type SvgTextMeasureFn,
} from './svgTextLayout';

export interface RenderBroadcastSvgOptions {
  theme: BattleReportThemeId;
  measure?: SvgTextMeasureFn;
  qrMatrix?: BattleQrMatrix;
  idPrefix?: string;
}

export interface RenderedBroadcastSvg {
  svg: string;
  width: number;
  height: number;
}

interface WinnerSkinTokens {
  primary: string;
  secondary: string;
  heroText: string;
  glow: string;
  ambient: string;
  soft: string;
  border: string;
}

interface BroadcastSurfacePalette {
  isDark: boolean;
  outerBg: string;
  cardBg: string;
  heroTop: string;
  heroBot: string;
  surface: string;
  trackBg: string;
  borderOuter: string;
  borderInner: string;
  grid: string;
  tick: string;
  textMain: string;
  textSub: string;
  textDim: string;
  barMuted: string;
  barOut: string;
  finishDash: string;
  chipBg: string;
  chipBorder: string;
  red: string;
  redSoft: string;
  redBorder: string;
  emerald: string;
  emeraldSoft: string;
  emeraldBorder: string;
  amber: string;
  amberSoft: string;
  amberBorder: string;
  grainOp: number;
  spotRed: string;
  qrFg: string;
  qrBg: string;
  qrBorder: string;
}

const SURFACE_PALETTES: Readonly<Record<BattleReportThemeId, BroadcastSurfacePalette>> = {
  'onyx-gold': {
    isDark: true,
    outerBg: '#030406',
    cardBg: '#07080C',
    heroTop: '#12151E',
    heroBot: '#0A0C11',
    surface: '#0F1219',
    trackBg: 'rgba(255,255,255,0.06)',
    borderOuter: 'rgba(255,255,255,0.13)',
    borderInner: 'rgba(255,255,255,0.075)',
    grid: 'rgba(255,255,255,0.026)',
    tick: 'rgba(255,255,255,0.22)',
    textMain: '#F4F6FA',
    textSub: '#9AA4B8',
    textDim: '#6E788E',
    barMuted: 'rgba(255,255,255,0.26)',
    barOut: 'rgba(255,255,255,0.13)',
    finishDash: 'rgba(255,255,255,0.34)',
    chipBg: 'rgba(255,255,255,0.05)',
    chipBorder: 'rgba(255,255,255,0.09)',
    red: '#FF2A44',
    redSoft: 'rgba(255,42,68,0.14)',
    redBorder: 'rgba(255,42,68,0.36)',
    emerald: '#34D399',
    emeraldSoft: 'rgba(16,185,129,0.12)',
    emeraldBorder: 'rgba(52,211,153,0.34)',
    amber: '#FBBF24',
    amberSoft: 'rgba(245,158,11,0.12)',
    amberBorder: 'rgba(245,158,11,0.34)',
    grainOp: 0.036,
    spotRed: 'rgba(255,34,61,0.13)',
    qrFg: '#161618',
    qrBg: '#E8E8EC',
    qrBorder: '#3A3A40',
  },
  'editorial-light': {
    isDark: false,
    outerBg: '#EAE8E1',
    cardBg: '#FCFCFA',
    heroTop: '#FFFFFF',
    heroBot: '#F7F5EF',
    surface: '#F4F2EC',
    trackBg: 'rgba(28,25,23,0.07)',
    borderOuter: 'rgba(28,25,23,0.13)',
    borderInner: 'rgba(28,25,23,0.08)',
    grid: 'rgba(28,25,23,0.028)',
    tick: 'rgba(28,25,23,0.22)',
    textMain: '#111214',
    textSub: '#4B4E56',
    textDim: '#6B6F79',
    barMuted: 'rgba(28,25,23,0.26)',
    barOut: 'rgba(28,25,23,0.13)',
    finishDash: 'rgba(28,25,23,0.28)',
    chipBg: 'rgba(28,25,23,0.045)',
    chipBorder: 'rgba(28,25,23,0.09)',
    red: '#DC2626',
    redSoft: 'rgba(220,38,38,0.08)',
    redBorder: 'rgba(220,38,38,0.26)',
    emerald: '#059669',
    emeraldSoft: 'rgba(5,150,105,0.09)',
    emeraldBorder: 'rgba(5,150,105,0.28)',
    amber: '#B45309',
    amberSoft: 'rgba(180,83,9,0.09)',
    amberBorder: 'rgba(180,83,9,0.26)',
    grainOp: 0.022,
    spotRed: 'rgba(220,38,38,0.05)',
    qrFg: '#1D1D1F',
    qrBg: '#FFFFFF',
    qrBorder: '#DDDAD2',
  },
  'pure-studio': {
    isDark: false,
    outerBg: '#E8ECF2',
    cardBg: '#FAFBFD',
    heroTop: '#FFFFFF',
    heroBot: '#F5F7FC',
    surface: '#F2F4F8',
    trackBg: 'rgba(15,23,42,0.07)',
    borderOuter: 'rgba(15,23,42,0.12)',
    borderInner: 'rgba(15,23,42,0.08)',
    grid: 'rgba(15,23,42,0.032)',
    tick: 'rgba(15,23,42,0.24)',
    textMain: '#0B0E14',
    textSub: '#475569',
    textDim: '#64748B',
    barMuted: 'rgba(15,23,42,0.26)',
    barOut: 'rgba(15,23,42,0.13)',
    finishDash: 'rgba(15,23,42,0.28)',
    chipBg: 'rgba(15,23,42,0.04)',
    chipBorder: 'rgba(15,23,42,0.09)',
    red: '#DC2626',
    redSoft: 'rgba(220,38,38,0.08)',
    redBorder: 'rgba(220,38,38,0.26)',
    emerald: '#059669',
    emeraldSoft: 'rgba(5,150,105,0.09)',
    emeraldBorder: 'rgba(5,150,105,0.28)',
    amber: '#B45309',
    amberSoft: 'rgba(180,83,9,0.09)',
    amberBorder: 'rgba(180,83,9,0.26)',
    grainOp: 0.020,
    spotRed: 'rgba(220,38,38,0.05)',
    qrFg: '#1D1D1F',
    qrBg: '#FFFFFF',
    qrBorder: '#D5DAE3',
  },
};

const DARK_SKINS: Readonly<Record<EngineId, WinnerSkinTokens>> = {
  antigravity: { primary: '#5B7CFA', secondary: '#38BDF8', heroText: '#7DD3FC', glow: 'rgba(56,189,248,0.34)', ambient: 'rgba(91,124,250,0.22)', soft: 'rgba(91,124,250,0.14)', border: 'rgba(91,124,250,0.40)' },
  claude:      { primary: '#E8764C', secondary: '#FBBF24', heroText: '#FDBA74', glow: 'rgba(232,118,76,0.36)', ambient: 'rgba(232,118,76,0.22)', soft: 'rgba(232,118,76,0.14)', border: 'rgba(232,118,76,0.42)' },
  codex:       { primary: '#10B981', secondary: '#34D399', heroText: '#6EE7B7', glow: 'rgba(16,185,129,0.32)', ambient: 'rgba(16,185,129,0.20)', soft: 'rgba(16,185,129,0.14)', border: 'rgba(16,185,129,0.40)' },
  kimi:        { primary: '#0EA5E9', secondary: '#22D3EE', heroText: '#67E8F9', glow: 'rgba(34,211,238,0.30)', ambient: 'rgba(14,165,233,0.20)', soft: 'rgba(14,165,233,0.14)', border: 'rgba(14,165,233,0.38)' },
  dsh:         { primary: '#6366F1', secondary: '#38BDF8', heroText: '#A5B4FC', glow: 'rgba(99,102,241,0.34)', ambient: 'rgba(99,102,241,0.21)', soft: 'rgba(99,102,241,0.15)', border: 'rgba(99,102,241,0.40)' },
  omp:         { primary: '#EC4899', secondary: '#A855F7', heroText: '#F472B6', glow: 'rgba(236,72,153,0.32)', ambient: 'rgba(168,85,247,0.20)', soft: 'rgba(236,72,153,0.14)', border: 'rgba(236,72,153,0.40)' },
  opencode:    { primary: '#64748B', secondary: '#94A3B8', heroText: '#E2E8F0', glow: 'rgba(148,163,184,0.22)', ambient: 'rgba(148,163,184,0.14)', soft: 'rgba(148,163,184,0.12)', border: 'rgba(148,163,184,0.34)' },
  pi:          { primary: '#F09082', secondary: '#F1BE58', heroText: '#FCD34D', glow: 'rgba(241,190,88,0.30)', ambient: 'rgba(240,144,130,0.19)', soft: 'rgba(241,190,88,0.13)', border: 'rgba(241,190,88,0.38)' },
  acp:         { primary: '#38BDF8', secondary: '#818CF8', heroText: '#BAE6FD', glow: 'rgba(56,189,248,0.28)', ambient: 'rgba(129,140,248,0.18)', soft: 'rgba(56,189,248,0.13)', border: 'rgba(56,189,248,0.36)' },
};

const LIGHT_SKINS: Readonly<Record<EngineId, WinnerSkinTokens>> = {
  antigravity: { primary: '#2563EB', secondary: '#0EA5E9', heroText: '#1D4ED8', glow: 'rgba(37,99,235,0.12)', ambient: 'rgba(59,130,246,0.09)', soft: 'rgba(37,99,235,0.08)', border: 'rgba(37,99,235,0.28)' },
  claude:      { primary: '#EA580C', secondary: '#F59E0B', heroText: '#C2410C', glow: 'rgba(194,65,12,0.12)', ambient: 'rgba(234,88,12,0.09)', soft: 'rgba(234,88,12,0.08)', border: 'rgba(234,88,12,0.28)' },
  codex:       { primary: '#059669', secondary: '#10B981', heroText: '#047857', glow: 'rgba(5,150,105,0.12)', ambient: 'rgba(16,185,129,0.09)', soft: 'rgba(5,150,105,0.08)', border: 'rgba(5,150,105,0.28)' },
  kimi:        { primary: '#0284C7', secondary: '#0EA5E9', heroText: '#0369A1', glow: 'rgba(2,132,199,0.12)', ambient: 'rgba(14,165,233,0.09)', soft: 'rgba(2,132,199,0.08)', border: 'rgba(2,132,199,0.28)' },
  dsh:         { primary: '#4F46E5', secondary: '#0EA5E9', heroText: '#4338CA', glow: 'rgba(79,70,229,0.12)', ambient: 'rgba(79,70,229,0.09)', soft: 'rgba(79,70,229,0.08)', border: 'rgba(79,70,229,0.28)' },
  omp:         { primary: '#DB2777', secondary: '#9333EA', heroText: '#BE185D', glow: 'rgba(219,39,119,0.12)', ambient: 'rgba(147,51,234,0.08)', soft: 'rgba(219,39,119,0.08)', border: 'rgba(219,39,119,0.28)' },
  opencode:    { primary: '#334155', secondary: '#64748B', heroText: '#0F172A', glow: 'rgba(15,23,42,0.08)', ambient: 'rgba(51,65,85,0.07)', soft: 'rgba(51,65,85,0.07)', border: 'rgba(51,65,85,0.24)' },
  pi:          { primary: '#D97706', secondary: '#EA580C', heroText: '#B45309', glow: 'rgba(217,119,6,0.12)', ambient: 'rgba(234,88,12,0.08)', soft: 'rgba(217,119,6,0.08)', border: 'rgba(217,119,6,0.28)' },
  acp:         { primary: '#2563EB', secondary: '#4F46E5', heroText: '#1D4ED8', glow: 'rgba(37,99,235,0.11)', ambient: 'rgba(79,70,229,0.08)', soft: 'rgba(37,99,235,0.08)', border: 'rgba(37,99,235,0.26)' },
};

const NEUTRAL_DARK_SKIN: WinnerSkinTokens = {
  primary: '#64748B',
  secondary: '#94A3B8',
  heroText: '#CBD5E1',
  glow: 'rgba(148,163,184,0)',
  ambient: 'rgba(148,163,184,0.06)',
  soft: 'rgba(148,163,184,0.10)',
  border: 'rgba(148,163,184,0.28)',
};

const NEUTRAL_LIGHT_SKIN: WinnerSkinTokens = {
  primary: '#475569',
  secondary: '#64748B',
  heroText: '#334155',
  glow: 'rgba(71,85,105,0)',
  ambient: 'rgba(71,85,105,0.05)',
  soft: 'rgba(71,85,105,0.06)',
  border: 'rgba(71,85,105,0.22)',
};

const CANVAS_W = 660;
const OUTER_PAD = 18;
const CARD_X = OUTER_PAD;
const CARD_W = CANVAS_W - OUTER_PAD * 2; // 624
const PAD_X = 26;
const CX = CARD_X + PAD_X; // 44
const CW = CARD_W - PAD_X * 2; // 572

function sanitizeIdPrefix(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return clean ? `csb-${clean}` : 'csb-br';
}

function measure(
  text: string,
  size: number,
  weight: number,
  mono: boolean,
  fn?: SvgTextMeasureFn,
): number {
  if (!text) return 0;
  return fn ? fn(text, size, weight, mono) : estimateSvgTextWidth(text, size, weight, mono);
}

function chamferPath(x: number, y: number, w: number, h: number, cut = 12, bothCorners = true): string {
  if (!bothCorners) {
    return `M${x} ${y} L${x + w - cut} ${y} L${x + w} ${y + cut} L${x + w} ${y + h} L${x} ${y + h} Z`;
  }
  return `M${x} ${y} L${x + w - cut} ${y} L${x + w} ${y + cut} L${x + w} ${y + h} L${x + cut} ${y + h} L${x} ${y + h - cut} Z`;
}

function renderCrossedSwordsSvg(x: number, y: number, size: number, color: string): string {
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M2.5 13.5L12.5 3.5M10.5 3H13V5.5M4.5 9.5L6.5 11.5M13.5 13.5L3.5 3.5M5.5 3H3V5.5M11.5 9.5L9.5 11.5" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function renderBroadcastStatusGlyph(
  status: BattleAuditVoteView['status'] | undefined,
  cx: number,
  cy: number,
  P: BroadcastSurfacePalette,
): string {
  if (status === 'pass') return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.0" fill="${P.emerald}"/>`;
  if (status === 'fault') {
    return renderMiniIconSvg('warn', Number((cx - 5.5).toFixed(1)), Number((cy - 5.5).toFixed(1)), 11, P.amber);
  }
  if (status === 'fail') {
    return renderMiniIconSvg('fail', Number((cx - 5).toFixed(1)), Number((cy - 5).toFixed(1)), 10, P.red);
  }
  return '';
}

function resolveWinnerSkin(
  winner: BattleRacerItem | undefined,
  outcome: RaceBattleReportModel['outcome'],
  isDark: boolean,
): WinnerSkinTokens {
  if (!winner || outcome === 'undelivered' || outcome === 'aborted') {
    return isDark ? NEUTRAL_DARK_SKIN : NEUTRAL_LIGHT_SKIN;
  }
  const coerced = coerceEngineId(winner.engine);
  const table = isDark ? DARK_SKINS : LIGHT_SKINS;
  return Object.prototype.hasOwnProperty.call(table, coerced)
    ? table[coerced]
    : table.acp;
}

/** 计算赛马冲线对比条的视觉比例（胜出者恒 100% 撞线，淘汰者压在 0.38–0.58，避免误导胜负关系）。 */
function computeLaneProgress(
  racer: BattleRacerItem,
  winner: BattleRacerItem | undefined,
  peerIndex: number,
  minActiveMs: number,
): number {
  if (racer.isWinner && winner) return 1.0;
  const dur = typeof racer.durationMs === 'number' && Number.isFinite(racer.durationMs) && racer.durationMs > 0
    ? racer.durationMs
    : 0;
  if (racer.eliminated) {
    if (dur > 0 && minActiveMs > 0) {
      return Math.min(0.58, Math.max(0.36, 0.42 + (minActiveMs / dur) * 0.14));
    }
    return 0.48;
  }
  if (winner) {
    const winDur =
      typeof winner.durationMs === 'number' && Number.isFinite(winner.durationMs) && winner.durationMs > 0
        ? winner.durationMs
        : 0;
    if (dur > 0 && winDur > 0 && dur > winDur) {
      return Math.min(0.90, Math.max(0.46, winDur / dur));
    }
    // 耗时短但未被选为主方案时仍停在终点线内侧，保证视觉重心与裁决一致
    return Math.max(0.60, Math.min(0.84, 0.80 - peerIndex * 0.10));
  }
  // 无胜出（未交付/中止）：按相对耗时展示，全部停在终点线前
  if (dur > 0 && minActiveMs > 0) {
    return Math.min(0.92, Math.max(0.48, minActiveMs / dur));
  }
  return Math.max(0.52, 0.78 - peerIndex * 0.09);
}

/** 渲染「竞速转播风」旗舰全量版战报 SVG。 */
export function renderBroadcastBattleReportSvg(
  model: RaceBattleReportModel,
  options: RenderBroadcastSvgOptions,
): RenderedBroadcastSvg {
  const safeThemeId: BattleReportThemeId = Object.prototype.hasOwnProperty.call(
    SURFACE_PALETTES,
    options.theme,
  )
    ? options.theme
    : 'onyx-gold';
  const P = SURFACE_PALETTES[safeThemeId];
  const glyphTheme: BattleReportThemePalette = BATTLE_REPORT_THEMES[safeThemeId];
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const m = options.measure;
  const prefix = sanitizeIdPrefix(options.idPrefix ?? model.raceId);

  const winner = model.winner;
  const celebrateWinner = Boolean(winner && model.outcome !== 'undelivered' && model.outcome !== 'aborted');
  const sk = resolveWinnerSkin(winner, model.outcome, P.isDark);

  const defs: string[] = [];
  const body: string[] = [];
  let uidSeq = 0;
  const nextUid = (): string => `${prefix}-u${++uidSeq}`;

  // Atmospheric SVG definitions: engineering grid, film grain, cohesive top stripe, winner spotlight & subtle glow
  const gridId = nextUid();
  const grainId = nextUid();
  const topGradId = nextUid();
  const skinBarId = nextUid();
  const heroFillId = nextUid();
  const spotSkinId = nextUid();
  const spotRedId = nextUid();
  const glowId = nextUid();

  defs.push(
    `<pattern id="${gridId}" width="28" height="28" patternUnits="userSpaceOnUse"><path d="M 28 0 L 0 0 0 28" fill="none" stroke="${P.grid}" stroke-width="1"/></pattern>`,
    `<filter id="${grainId}"><feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter>`,
    `<linearGradient id="${topGradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${sk.primary}"/><stop offset="100%" stop-color="${sk.secondary}"/></linearGradient>`,
    `<linearGradient id="${skinBarId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${sk.primary}"/><stop offset="100%" stop-color="${sk.secondary}"/></linearGradient>`,
    `<linearGradient id="${heroFillId}" x1="0" y1="0" x2="0.6" y2="1"><stop offset="0%" stop-color="${P.heroTop}" stop-opacity="${P.isDark ? '0.95' : '1'}"/><stop offset="100%" stop-color="${P.heroBot}" stop-opacity="${P.isDark ? '0.98' : '1'}"/></linearGradient>`,
    `<radialGradient id="${spotSkinId}" cx="24%" cy="22%" r="48%"><stop offset="0%" stop-color="${sk.ambient}"/><stop offset="100%" stop-color="${sk.ambient.replace(/[\d.]+\)$/, '0)')}"/></radialGradient>`,
    `<radialGradient id="${spotRedId}" cx="92%" cy="6%" r="40%"><stop offset="0%" stop-color="${P.spotRed}"/><stop offset="100%" stop-color="rgba(255,34,61,0)"/></radialGradient>`,
  );
  if (P.isDark && celebrateWinner) {
    defs.push(
      `<filter id="${glowId}" x="-20%" y="-40%" width="140%" height="180%">` +
        `<feGaussianBlur stdDeviation="7" result="b"/>` +
        `<feComponentTransfer in="b" result="b2"><feFuncA type="linear" slope="0.38"/></feComponentTransfer>` +
        `<feMerge><feMergeNode in="b2"/><feMergeNode in="SourceGraphic"/></feMerge>` +
        `</filter>`,
    );
  }

  let y = OUTER_PAD + 3 + 22;

  // ==================== 1. Masthead with Brand Lightning Mark ====================
  body.push(`<path d="M${CX} ${y + 1} L${CX + 32} ${y + 1} L${CX + 27.5} ${y + 33} L${CX} ${y + 33} Z" fill="${P.red}"/>`);
  body.push(`<svg x="${CX + 7}" y="${y + 9}" width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M13.5 2L4 13.5H11.5L10.5 22L20 10.5H12.5L13.5 2Z" fill="#FFFFFF"/></svg>`);

  const brandX = CX + 42;
  const brandLabel = 'CYBERSLOTS';
  body.push(
    `<text x="${brandX}" y="${y + 16}" font-family="${SVG_FONT_SANS}" font-size="16" font-weight="900" font-style="italic" letter-spacing="1.2" fill="${P.textMain}">${brandLabel}</text>`,
  );
  // 额外补偿 letter-spacing="1.2" 扩展宽，防止日期紧贴字母 S
  const brandDateX = brandX + measure(brandLabel, 16, 900, false, m) + 26;

  const caughtTotal = model.audit.totalCaughtIssues || model.audit.topIssues.length;
  const headerBadgeLabel =
    model.outcome === 'delivered' &&
    model.audit.ran &&
    model.audit.passed &&
    !model.audit.issuesHiddenByPrivacy &&
    caughtTotal > 0
      ? S.broadcastVerdictDeliveredCaught(model.audit.totalCaughtIssuesTruncated ? `${caughtTotal}+` : caughtTotal)
      : model.verdict.label;
  const verdictTone =
    model.verdict.tone === 'ok'
      ? { fg: P.emerald, bg: P.emeraldSoft, border: P.emeraldBorder }
      : model.verdict.tone === 'err'
        ? { fg: P.red, bg: P.redSoft, border: P.redBorder }
        : model.verdict.tone === 'warn'
          ? { fg: P.amber, bg: P.amberSoft, border: P.amberBorder }
          : { fg: P.textSub, bg: P.chipBg, border: P.chipBorder };

  const badgeW = Math.ceil(measure(headerBadgeLabel, 10.5, 700, false, m) + 28);
  const badgeX = CX + CW - badgeW;
  body.push(`<rect x="${badgeX}" y="${y + 5}" width="${badgeW}" height="24" rx="5" fill="${verdictTone.bg}" stroke="${verdictTone.border}" stroke-width="1"/>`);
  body.push(`<circle cx="${badgeX + 10}" cy="${y + 17}" r="2.8" fill="${verdictTone.fg}"/>`);
  body.push(
    `<text x="${badgeX + 18}" y="${y + 20.5}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${verdictTone.fg}">${escapeXmlSafe(headerBadgeLabel)}</text>`,
  );

  if (model.dateLabel && brandDateX + measure(model.dateLabel, 10.5, 500, true, m) < badgeX - 10) {
    body.push(
      `<text x="${brandDateX}" y="${y + 15.5}" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="500" fill="${P.textDim}">${escapeXmlSafe(model.dateLabel)}</text>`,
    );
  }

  const participantCount = new Set(
    [
      ...model.racers.map((r) => `${r.engine}:${r.modelName}`),
      ...model.supportRoles.map((s) => `${s.engine}:${s.modelName}`),
    ],
  ).size;
  const subMeta = [
    model.modeLabel,
    participantCount > 1 ? S.broadcastModelRaceMeta(participantCount) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  body.push(
    `<text x="${brandX}" y="${y + 30}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${P.textDim}">${escapeXmlSafe(fitSvgLine(subMeta, Math.max(80, badgeX - brandX - 12), 11, { fontWeight: 500, measure: m }))}</text>`,
  );

  y += 46;
  body.push(`<line x1="${CX}" y1="${y}" x2="${CX + CW}" y2="${y}" stroke="${P.borderInner}" stroke-width="1"/>`);
  y += 15;

  // ==================== 2. Clean Monochrome Task Line ====================
  const taskPrefixW = measure(S.broadcastTaskPrefix, 11, 700, false, m);
  body.push(
    `<text x="${CX}" y="${y + 13.5}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="700" fill="${P.textDim}">${escapeXmlSafe(S.broadcastTaskPrefix)}</text>`,
  );
  const titleX = CX + taskPrefixW + 12;
  const titleWrap = wrapSvgText(model.title, Math.max(120, CX + CW - titleX), 14.5, {
    maxLines: 2,
    fontWeight: 700,
    measure: m,
  });
  titleWrap.lines.forEach((line, idx) => {
    body.push(
      `<text x="${titleX}" y="${y + 14 + idx * 20}" font-family="${SVG_FONT_SANS}" font-size="14.5" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(line)}</text>`,
    );
  });
  y += titleWrap.lines.length * 20;

  if (model.note) {
    y += 7;
    const noteWrap = wrapSvgText(model.note, CW - 14, 11.5, { maxLines: 2, measure: m });
    const noteH = noteWrap.lines.length * 16;
    body.push(`<rect x="${CX}" y="${y + 2}" width="2" height="${Math.max(10, noteH - 2)}" fill="${P.borderOuter}"/>`);
    noteWrap.lines.forEach((line, idx) => {
      body.push(
        `<text x="${CX + 11}" y="${y + 12.5 + idx * 16}" font-family="${SVG_FONT_SANS}" font-size="11.5" fill="${P.textSub}">${escapeXmlSafe(line)}</text>`,
      );
    });
    y += noteH;
  }

  y += 14;

  // ==================== 3. Hero Stage + Integrated Proportional Finish Track ====================
  const prov = model.markdownDetails.provenance;
  const winnerSeg = winner && prov?.segments.find((s) => s.source === winner.role);
  const isHeroCrew = model.racers.length === 0;
  const hasBuilder = model.supportRoles.some((s) => s.roleKey === 'builder');
  const auditors = model.supportRoles.filter((s) => s.roleKey === 'auditor');

  if (model.racers.length > 0) {
    const hPad = 24;
    const innerW = CW - hPad * 2;
    const ordered = [...model.racers].sort((a, b) => {
      if (a.isWinner !== b.isWinner) return a.isWinner ? -1 : 1;
      if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
      return 0;
    });

    const winnerKpis: Array<{ val: string; lbl: string }> = [];
    if (winner) {
      if (winnerSeg) {
        winnerKpis.push({ val: `${winnerSeg.pct}%`, lbl: S.broadcastBlueprintShare(winnerSeg.pct).replace(/\s*\d+%$/, '') });
      }
      if (winner.durationText) {
        winnerKpis.push({ val: winner.durationText, lbl: S.broadcastPlanDuration });
      }
      if (winner.costText) {
        winnerKpis.push({ val: winner.costText, lbl: S.broadcastPlanCost });
      }
    }

    const summaryLines =
      winner && model.adoptSummary
        ? wrapSvgText(model.adoptSummary, innerW - 14, 12, { maxLines: 2, measure: m }).lines
        : [];
    const modelWrap = winner
      ? wrapSvgText(winner.modelName.toUpperCase(), innerW - 62, winner.modelName.length > 22 ? 24 : 30, {
          maxLines: 2,
          fontWeight: 900,
          measure: m,
        })
      : { lines: [] as string[], truncated: false };
    const modelFontSize = winner && winner.modelName.length > 22 ? 24 : 30;
    const extraModelH = modelWrap.lines.length > 1 ? modelFontSize + 2 : 0;

    let winnerBlockH = 0;
    if (winner) {
      winnerBlockH =
        30 + // meta pill row
        Math.max(50, 44 + extraModelH) + // glowing icon box + model name
        16 +
        (winnerKpis.length > 0 ? 64 : 0) +
        (summaryLines.length > 0 ? summaryLines.length * 17 + 16 : 0) +
        18; // divider before finish tracks
    }

    const hasFusionLine = Boolean(prov && prov.segments.length > 0);
    const tracksH = 22 + ordered.length * 40 + (hasFusionLine ? 22 : 0);
    const heroH = hPad + winnerBlockH + tracksH + hPad - 6;
    const heroPath = chamferPath(CX, y, CW, heroH, 14, true);

    body.push(`<path d="${heroPath}" fill="url(#${heroFillId})" stroke="${P.borderOuter}" stroke-width="1"/>`);
    if (P.isDark) {
      body.push(`<line x1="${CX + 1}" y1="${y + 1}" x2="${CX + CW - 14}" y2="${y + 1}" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>`);
    }

    let hy = y + hPad;
    if (winner) {
      // Quiet neutral meta row
      const badgeTxt = winner.statusTag;
      const bw = Math.ceil(measure(badgeTxt, 10.5, 700, false, m) + 16);
      body.push(`<rect x="${CX + hPad}" y="${hy}" width="${bw}" height="21" rx="4" fill="${sk.soft}" stroke="${sk.border}" stroke-width="1"/>`);
      body.push(
        `<text x="${(CX + hPad + bw / 2).toFixed(1)}" y="${hy + 14.5}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${sk.heroText}">${escapeXmlSafe(badgeTxt)}</text>`,
      );
      const effortPart = winner.disambiguator ?? winner.effort;
      const metaStr = [winner.engineName, effortPart].filter(Boolean).join('  ·  ');
      body.push(
        `<text x="${CX + hPad + bw + 10}" y="${hy + 14.5}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${P.textSub}">${escapeXmlSafe(metaStr)}</text>`,
      );
      hy += 30;

      // UNDISPUTED FOCAL POINT: Glowing Engine Logo Box + Sole-Colored Winner Model Name
      body.push(`<rect x="${CX + hPad}" y="${hy}" width="46" height="46" rx="11" fill="${sk.soft}" stroke="${sk.border}" stroke-width="1.2"/>`);
      body.push(renderTintedEngineGlyphSvg(winner.engine, CX + hPad + 11, hy + 11, 24, sk.heroText));
      const filterAttr = P.isDark && celebrateWinner ? ` filter="url(#${glowId})"` : '';
      const firstLineY = modelWrap.lines.length > 1 ? hy + 20 : hy + 32;
      modelWrap.lines.forEach((line, idx) => {
        body.push(
          `<text x="${CX + hPad + 60}" y="${firstLineY + idx * (modelFontSize + 2)}" font-family="${SVG_FONT_SANS}" font-size="${modelFontSize}" font-weight="900" font-style="italic" letter-spacing="-0.4" fill="${sk.heroText}"${filterAttr}>${escapeXmlSafe(line)}</text>`,
        );
      });
      hy += Math.max(50, 44 + extraModelH) + 16;

      // Calm Monochrome KPI Strip (ZERO neon yellow competition)
      if (winnerKpis.length > 0) {
        body.push(`<line x1="${CX + hPad}" y1="${hy}" x2="${CX + hPad + innerW}" y2="${hy}" stroke="${P.borderInner}" stroke-width="1"/>`);
        const kw = innerW / winnerKpis.length;
        winnerKpis.forEach((kpi, idx) => {
          const kx = CX + hPad + idx * kw;
          if (idx > 0) {
            body.push(`<line x1="${kx}" y1="${hy + 12}" x2="${kx}" y2="${hy + 48}" stroke="${P.borderInner}" stroke-width="1"/>`);
          }
          const tx = idx === 0 ? kx : kx + 18;
          body.push(
            `<text x="${tx}" y="${hy + 33}" font-family="${SVG_FONT_MONO}" font-size="23" font-weight="800" font-style="italic" fill="${P.textMain}">${escapeXmlSafe(kpi.val)}</text>`,
          );
          body.push(
            `<text x="${tx}" y="${hy + 49}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${P.textDim}">${escapeXmlSafe(kpi.lbl)}</text>`,
          );
        });
        hy += 64;
      }

      if (summaryLines.length > 0) {
        const sH = summaryLines.length * 17;
        body.push(`<rect x="${CX + hPad}" y="${hy + 2}" width="2" height="${Math.max(10, sH - 3)}" fill="${P.borderOuter}"/>`);
        summaryLines.forEach((line, idx) => {
          body.push(
            `<text x="${CX + hPad + 12}" y="${hy + 12.5 + idx * 17}" font-family="${SVG_FONT_SANS}" font-size="12" fill="${P.textSub}">${escapeXmlSafe(line)}</text>`,
          );
        });
        hy += sH + 16;
      }

      body.push(`<line x1="${CX + hPad}" y1="${hy}" x2="${CX + hPad + innerW}" y2="${hy}" stroke="${P.borderInner}" stroke-width="1"/>`);
      hy += 14;
    }

    // ---- Integrated Race Finish Progress Chart (Deduplicated #1 + Dashed Finish Line) ----
    body.push(
      `<text x="${CX + hPad}" y="${hy + 10}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="700" fill="${P.textSub}">${escapeXmlSafe(S.broadcastTrackTitle)}</text>`,
    );
    body.push(
      `<text x="${CX + hPad + innerW}" y="${hy + 10}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.textDim}">${escapeXmlSafe(winner ? S.broadcastTrackCols : S.broadcastTrackColsNoWin)}</text>`,
    );
    hy += 22;

    const activeDurs = ordered
      .filter((r) => !r.eliminated && typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0)
      .map((r) => r.durationMs!);
    const minActiveMs = activeDurs.length > 0 ? Math.min(...activeDurs) : 0;

    const iconBox = 28;
    const barX = CX + hPad + iconBox + 11;
    const barW = innerW - iconBox - 11;
    const finishX = barX + barW - 1;

    let activeRank = winner ? 2 : 1;
    let peerIdx = 0;

    ordered.forEach((racer) => {
      const isWin = Boolean(racer.isWinner && winner);
      const isOut = racer.eliminated;
      const rankTxt = isWin ? '#1' : isOut ? S.broadcastOutRank : `#${activeRank++}`;
      const provSeg = prov?.segments.find((s) => s.source === racer.role);

      // Left Agent Logo Chip
      body.push(`<rect x="${CX + hPad}" y="${hy + 4}" width="${iconBox}" height="${iconBox}" rx="6" fill="${isWin ? sk.soft : P.chipBg}" stroke="${isWin ? sk.border : P.chipBorder}" stroke-width="1"/>`);
      if (isWin) {
        body.push(renderTintedEngineGlyphSvg(racer.engine, CX + hPad + 6.5, hy + 10.5, 15, sk.heroText));
      } else {
        const rg = renderEngineGlyphSvg(racer.engine, CX + hPad + 6.5, hy + 10.5, 15, glyphTheme, nextUid());
        if (rg.defs) defs.push(rg.defs);
        body.push(rg.body);
      }

      const chipText = isWin
        ? S.broadcastStatusMain
        : isOut
          ? S.broadcastStatusOut
          : provSeg
            ? S.broadcastStatusFusion(provSeg.pct)
            : racer.statusTag;
      const chipW = Math.max(52, Math.ceil(measure(chipText, 10, 700, false, m) + 12));
      const chipX = CX + hPad + innerW - chipW;
      const cFg = isWin ? sk.heroText : isOut ? '#FFFFFF' : P.textSub;
      const cBg = isWin ? sk.soft : isOut ? P.red : P.chipBg;
      const cBd = isWin ? sk.border : isOut ? P.red : P.chipBorder;
      body.push(`<rect x="${chipX}" y="${hy}" width="${chipW}" height="17" rx="3.5" fill="${cBg}" stroke="${cBd}" stroke-width="1"/>`);
      body.push(
        `<text x="${(chipX + chipW / 2).toFixed(1)}" y="${hy + 12}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="10" font-weight="700" fill="${cFg}">${escapeXmlSafe(chipText)}</text>`,
      );

      // Deduplicated stat text: #1 shows blueprint share (NOT duplicate duration/cost!), peers show delta/time · cost
      const statParts = isWin
        ? (provSeg ? [S.broadcastMainBlueprint(provSeg.pct)] : [])
        : [
            winner ? (racer.deltaDurationText ?? racer.durationText) : racer.durationText,
            racer.costText,
          ].filter((s): s is string => Boolean(s));
      const statStr = statParts.join(' · ');
      const statW = statStr ? measure(statStr, 10.5, 500, true, m) : 0;
      if (statStr) {
        body.push(
          `<text x="${chipX - 8}" y="${hy + 12.5}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10.5" fill="${isWin ? P.textSub : P.textDim}">${escapeXmlSafe(statStr)}</text>`,
        );
      }

      const nameMax = Math.max(100, chipX - 8 - statW - (statStr ? 10 : 4) - barX);
      const strike = isOut ? ` text-decoration="line-through"` : '';
      const nameTxt = fitSvgLine(`${rankTxt}  ${racer.modelName}`, nameMax, 11.5, {
        fontWeight: isWin ? 700 : 600,
        mono: true,
        measure: m,
      });
      body.push(
        `<text x="${barX}" y="${hy + 12.5}" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="${isWin ? 700 : 600}"${strike} fill="${isWin ? P.textMain : isOut ? P.textDim : P.textSub}">${escapeXmlSafe(nameTxt)}</text>`,
      );

      // Proportional finish track bar + dashed finish line
      const pctBar = computeLaneProgress(racer, winner, isWin || isOut ? 0 : peerIdx++, minActiveMs);
      const trackY = hy + 23;
      const trackH = 8;
      body.push(`<rect x="${barX}" y="${trackY}" width="${barW}" height="${trackH}" rx="1.5" fill="${P.trackBg}"/>`);
      const fillW = Math.max(12, Math.round(barW * pctBar));
      if (isWin && celebrateWinner) {
        body.push(`<rect x="${barX}" y="${trackY}" width="${fillW}" height="${trackH}" rx="1.5" fill="url(#${skinBarId})"/>`);
      } else if (isOut) {
        body.push(`<rect x="${barX}" y="${trackY}" width="${fillW}" height="${trackH}" rx="1.5" fill="${P.barOut}"/>`);
        body.push(`<rect x="${barX + fillW - 3}" y="${trackY - 1}" width="3" height="${trackH + 2}" rx="0.5" fill="${P.red}"/>`);
      } else {
        body.push(`<rect x="${barX}" y="${trackY}" width="${fillW}" height="${trackH}" rx="1.5" fill="${P.barMuted}"/>`);
      }
      body.push(`<line x1="${finishX}" y1="${trackY - 1}" x2="${finishX}" y2="${trackY + trackH + 1}" stroke="${P.finishDash}" stroke-width="1.5" stroke-dasharray="2.5 2.5"/>`);

      hy += 40;
    });

    // Concise inline fusion legend line
    if (hasFusionLine && prov) {
      hy += 4;
      let fx = CX + hPad;
      body.push(
        `<text x="${fx}" y="${hy + 10}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${P.textDim}">${escapeXmlSafe(S.broadcastFusionInline)}</text>`,
      );
      fx += measure(S.broadcastFusionInline, 10.5, 600, false, m) + 12;
      prov.segments.slice(0, 4).forEach((seg, idx) => {
        const racer =
          seg.source === 'racerA' || seg.source === 'racerB' || seg.source === 'racerC'
            ? model.racers.find((r) => r.role === seg.source)
            : undefined;
        const lbl =
          racer?.modelName ??
          (seg.source === 'consensus'
            ? S.posterConsensus
            : model.markdownDetails.provenanceLabels[seg.source]);
        const isWinSeg = Boolean(winner && seg.source === winner.role && celebrateWinner);
        const shortLbl = fitSvgLine(lbl, 160, 10.5, { fontWeight: isWinSeg ? 700 : 500, mono: true, measure: m });
        const itemTxt = `${seg.pct}% ${shortLbl}`;
        const itemW = measure(itemTxt, 10.5, isWinSeg ? 700 : 500, true, m);
        if (fx + (idx > 0 ? 12 : 0) + 10 + itemW > CX + hPad + innerW) return;
        if (idx > 0) {
          body.push(`<text x="${fx}" y="${hy + 10}" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.textDim}">·</text>`);
          fx += 12;
        }
        const dotCol = isWinSeg ? sk.secondary : idx === 1 ? P.textSub : P.textDim;
        body.push(`<circle cx="${fx + 3}" cy="${hy + 6.5}" r="2.6" fill="${dotCol}"/>`);
        fx += 10;
        body.push(
          `<text x="${fx}" y="${hy + 10}" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="${isWinSeg ? 700 : 500}" fill="${isWinSeg ? P.textMain : P.textSub}">${escapeXmlSafe(itemTxt)}</text>`,
        );
        fx += itemW + 10;
      });
    }

    y += heroH + 14;
  } else if (isHeroCrew && (hasBuilder || auditors.length > 0 || model.audit.loop)) {
    // build_audit / audit_repair：切角三栏主角卡（沿用 0.28 / 0.35 / 0.37 防截断比例）
    const cols: Array<'builder' | 'audit' | 'loop'> = [];
    if (hasBuilder) cols.push('builder');
    if (auditors.length > 0 || model.audit.votes.length > 0) cols.push('audit');
    if (model.audit.loop) cols.push('loop');

    const rowCount = Math.max(1, model.audit.votes.length || auditors.length);
    const heroH = Math.max(114, 62 + rowCount * 32);
    const heroPath = chamferPath(CX, y, CW, heroH, 14, true);
    body.push(`<path d="${heroPath}" fill="url(#${heroFillId})" stroke="${P.borderOuter}" stroke-width="1"/>`);

    const usableW = CW - 40;
    const weightMap = { builder: 0.28, audit: 0.35, loop: 0.37 } as const;
    const totalWeight = cols.reduce((acc, c) => acc + weightMap[c], 0);
    const colWidths = cols.map((c) => (usableW * weightMap[c]) / totalWeight);
    let curColX = CX + 20;
    cols.forEach((col, idx) => {
      const cw = colWidths[idx]!;
      const colX = curColX;
      curColX += cw;
      if (idx > 0) {
        body.push(`<line x1="${colX - 10}" y1="${y + 18}" x2="${colX - 10}" y2="${y + heroH - 18}" stroke="${P.borderInner}" stroke-width="1"/>`);
      }
      if (col === 'builder') {
        const b = model.supportRoles.find((s) => s.roleKey === 'builder')!;
        body.push(
          `<text x="${colX}" y="${y + 28}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${P.textDim}">${escapeXmlSafe(b.roleLabel)}</text>`,
        );
        if (b.effort) {
          body.push(
            `<text x="${colX + cw - 18}" y="${y + 28}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="600" fill="${P.textDim}">${escapeXmlSafe(b.effort)}</text>`,
          );
        }
        const g = renderEngineGlyphSvg(b.engine, colX, y + 40, 17, glyphTheme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        body.push(
          `<text x="${colX + 24}" y="${y + 53}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="600" fill="${P.textSub}">${escapeXmlSafe(b.engineName)}</text>`,
        );
        body.push(
          `<text x="${colX}" y="${y + 82}" font-family="${SVG_FONT_SANS}" font-size="15.5" font-weight="900" font-style="italic" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(b.modelName, cw - 18, 15.5, { fontWeight: 900, measure: m }))}</text>`,
        );
      } else if (col === 'audit') {
        body.push(
          `<text x="${colX}" y="${y + 28}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${P.textDim}">${escapeXmlSafe(S.roleAuditor)}</text>`,
        );
        const items =
          model.audit.votes.length > 0
            ? model.audit.votes.map((v) => ({ engine: v.engine, name: v.modelName, sub: v.label, status: v.status as BattleAuditVoteView['status'] | undefined }))
            : auditors.map((a) => ({ engine: a.engine, name: a.modelName, sub: a.detail ?? a.engineName, status: undefined as BattleAuditVoteView['status'] | undefined }));
        items.forEach((item, ai) => {
          const ry = y + 40 + ai * 32;
          const g = renderEngineGlyphSvg(item.engine, colX, ry, 14, glyphTheme, nextUid());
          if (g.defs) defs.push(g.defs);
          body.push(g.body);
          body.push(
            `<text x="${colX + 20}" y="${ry + 11}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(item.name, cw - 42, 12, { fontWeight: 700, measure: m }))}</text>`,
          );
          if (item.sub) {
            body.push(
              `<text x="${colX + 20}" y="${ry + 23}" font-family="${SVG_FONT_SANS}" font-size="10" fill="${P.textDim}">${escapeXmlSafe(fitSvgLine(item.sub, cw - 42, 10, { measure: m }))}</text>`,
            );
          }
          if (item.status) {
            body.push(renderBroadcastStatusGlyph(item.status, colX + cw - 18, ry + 7, P));
          }
        });
      } else if (model.audit.loop) {
        body.push(
          `<text x="${colX}" y="${y + 28}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${P.textDim}">${escapeXmlSafe(S.repairColLabel)}</text>`,
        );
        const loop = model.audit.loop;
        const lColor =
          loop.tone === 'ok' ? P.emerald : loop.tone === 'err' ? P.red : loop.tone === 'warn' ? P.amber : P.textSub;
        const iconKind =
          loop.kind === 'fixed_pass' || loop.kind === 'in_progress' ? 'loop' : loop.kind === 'clean_pass' ? 'check' : loop.kind === 'undelivered' ? 'fail' : 'warn';
        body.push(renderMiniIconSvg(iconKind, colX, y + 46, 14, lColor));
        body.push(
          `<text x="${colX + 20}" y="${y + 57.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="800" fill="${lColor}">${escapeXmlSafe(fitSvgLine(loop.label, cw - 20, 12, { fontWeight: 800, measure: m }))}</text>`,
        );
        const safeR = Math.max(0, Math.round(loop.rounds));
        const totalSlots = Math.max(safeR, loop.kind === 'undelivered' ? Math.max(0, Math.round(loop.maxRounds)) : 0);
        const showPlus = totalSlots > 6;
        const dots = showPlus ? 5 : Math.min(6, totalSlots);
        if (totalSlots > 1 || loop.kind === 'undelivered') {
          for (let i = 0; i < dots; i++) {
            body.push(
              i < safeR
                ? `<circle cx="${colX + 23 + i * 12}" cy="${y + 76}" r="3.2" fill="${lColor}"/>`
                : `<circle cx="${colX + 23 + i * 12}" cy="${y + 76}" r="2.7" fill="none" stroke="${lColor}" stroke-width="1.2"/>`,
            );
          }
          if (showPlus) {
            body.push(`<text x="${colX + 23 + dots * 12}" y="${y + 79.5}" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="700" fill="${P.textSub}">+${totalSlots - dots}</text>`);
          }
        }
      }
    });
    y += heroH + 14;
  }

  // ==================== 4. Full-Width Stacked Highlights: Clash & Audit ====================
  const topClash = model.markdownDetails.rebuttals[0];
  const hasAuditBlock = !isHeroCrew && model.audit.ran;

  if (!isHeroCrew && topClash) {
    const clashWrap = wrapSvgText(topClash.text, CW - 32, 12.5, { maxLines: 2, measure: m });
    const clashH = 74 + clashWrap.lines.length * 18;
    body.push(`<path d="${chamferPath(CX, y, CW, clashH, 10, false)}" fill="${P.surface}" stroke="${P.borderInner}" stroke-width="1"/>`);
    body.push(`<rect x="${CX}" y="${y}" width="2.5" height="${clashH}" fill="${P.red}"/>`);
    body.push(renderCrossedSwordsSvg(CX + 16, y + 13, 13, P.red));
    body.push(
      `<text x="${CX + 34}" y="${y + 23.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="800" fill="${P.red}">${escapeXmlSafe(S.broadcastClashTitle)}</text>`,
    );

    const barY = y + 36;
    body.push(`<rect x="${CX + 16}" y="${barY}" width="${CW - 32}" height="26" rx="4" fill="${P.trackBg}" stroke="${P.borderInner}" stroke-width="1"/>`);
    let mx = CX + 24;
    if (topClash.actorEngine) {
      const ag = renderEngineGlyphSvg(topClash.actorEngine, mx, barY + 6, 14, glyphTheme, nextUid());
      if (ag.defs) defs.push(ag.defs);
      body.push(ag.body);
      mx += 20;
    }
    const hasTarget = Boolean(topClash.targetModelName || topClash.targetLabel);
    const actorMaxW = hasTarget ? 210 : CW - 80;
    const aName = fitSvgLine(topClash.actorModelName ?? topClash.actorLabel, actorMaxW, 11, { fontWeight: 700, mono: true, measure: m });
    body.push(`<text x="${mx}" y="${barY + 17}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(aName)}</text>`);
    mx += measure(aName, 11, 700, true, m) + 8;

    const verbW = Math.ceil(measure(S.broadcastClashVerb, 9.5, 800, false, m) + 12);
    body.push(`<rect x="${mx}" y="${barY + 5.5}" width="${verbW}" height="15" rx="2.5" fill="${P.red}"/>`);
    body.push(`<text x="${(mx + verbW / 2).toFixed(1)}" y="${barY + 16}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="9.5" font-weight="800" fill="#FFFFFF">${escapeXmlSafe(S.broadcastClashVerb)}</text>`);
    mx += verbW + 8;

    if (hasTarget) {
      if (topClash.targetEngine) {
        const tg = renderEngineGlyphSvg(topClash.targetEngine, mx, barY + 6, 14, glyphTheme, nextUid());
        if (tg.defs) defs.push(tg.defs);
        body.push(tg.body);
        mx += 20;
      }
      const tName = fitSvgLine(topClash.targetModelName ?? topClash.targetLabel!, Math.max(40, CX + CW - 24 - mx), 11, { fontWeight: 600, mono: true, measure: m });
      body.push(`<text x="${mx}" y="${barY + 17}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="600" fill="${P.textSub}">${escapeXmlSafe(tName)}</text>`);
    }

    clashWrap.lines.forEach((line, idx) => {
      body.push(
        `<text x="${CX + 16}" y="${y + 82 + idx * 18}" font-family="${SVG_FONT_SANS}" font-size="12.5" fill="${P.textMain}">${escapeXmlSafe(line)}</text>`,
      );
    });
    y += clashH + 12;
  }

  if (hasAuditBlock) {
    const issues = model.audit.issuesHiddenByPrivacy ? [] : model.audit.topIssues.slice(0, 2);
    const aH = issues.length > 0 ? 44 + issues.length * 32 : 76;
    const aAccent = model.audit.passed ? P.emerald : P.red;
    body.push(`<path d="${chamferPath(CX, y, CW, aH, 10, false)}" fill="${P.surface}" stroke="${P.borderInner}" stroke-width="1"/>`);
    body.push(`<rect x="${CX}" y="${y}" width="2.5" height="${aH}" fill="${aAccent}"/>`);
    body.push(renderMiniIconSvg('shield', CX + 16, y + 13, 13, aAccent));

    const countNum = model.audit.totalCaughtIssues || model.audit.topIssues.length;
    const countLbl = model.audit.totalCaughtIssuesTruncated ? `${countNum}+` : String(countNum);
    const headText = countNum > 0 ? S.broadcastAuditTitle(countLbl) : S.broadcastAuditClean;
    body.push(
      `<text x="${CX + 34}" y="${y + 23.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="800" fill="${aAccent}">${escapeXmlSafe(headText)}</text>`,
    );
    const rightText = model.audit.passed
      ? S.broadcastLoopPass(model.audit.repairRounds)
      : (model.audit.loop?.label ?? '');
    if (rightText) {
      const headW = measure(headText, 12, 800, false, m);
      body.push(
        `<text x="${CX + CW - 16}" y="${y + 23}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="700" fill="${aAccent}">${escapeXmlSafe(fitSvgLine(rightText, Math.max(40, CW - 66 - headW), 10.5, { fontWeight: 700, measure: m }))}</text>`,
      );
    }

    if (model.audit.issuesHiddenByPrivacy) {
      body.push(
        `<text x="${CX + 16}" y="${y + 54}" font-family="${SVG_FONT_SANS}" font-size="12" fill="${P.textSub}">${escapeXmlSafe(fitSvgLine(S.auditPrivacyMasked(countLbl), CW - 32, 12, { measure: m }))}</text>`,
      );
    } else if (issues.length > 0) {
      issues.forEach((issue, idx) => {
        const ry = y + 36 + idx * 31;
        body.push(`<rect x="${CX + 16}" y="${ry}" width="${CW - 32}" height="25" rx="4" fill="${P.trackBg}" stroke="${P.borderInner}" stroke-width="1"/>`);
        body.push(`<text x="${CX + 26}" y="${ry + 16.5}" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="700" fill="${P.textDim}">${String(idx + 1).padStart(2, '0')}</text>`);
        body.push(
          `<text x="${CX + 50}" y="${ry + 16.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(issue, CW - 76, 12, { fontWeight: 500, measure: m }))}</text>`,
        );
      });
    } else {
      body.push(renderMiniIconSvg('check', CX + 16, y + 44, 14, P.emerald));
      body.push(
        `<text x="${CX + 35}" y="${y + 55}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${P.textSub}">${escapeXmlSafe(fitSvgLine(S.posterCleanPassNote, CW - 52, 12, { fontWeight: 500, measure: m }))}</text>`,
      );
    }
    y += aH + 14;
  }

  // ==================== 5. Full Delivery Pipeline & Compact Ledger (ALWAYS FULL) ====================
  if (!isHeroCrew && model.supportRoles.length > 0) {
    body.push(`<line x1="${CX}" y1="${y}" x2="${CX + CW}" y2="${y}" stroke="${P.borderInner}" stroke-width="1"/>`);
    y += 14;

    const preJudge = model.supportRoles.find((s) => s.roleKey === 'preJudge');
    const judge = model.supportRoles.find((s) => s.roleKey === 'judge');
    const builder = model.supportRoles.find((s) => s.roleKey === 'builder');
    const audRoles = model.supportRoles.filter((s) => s.roleKey === 'auditor');

    const tiles: Array<{ num: string; title: string; role?: BattleSupportRoleItem; audItems?: typeof audRoles; passBadge?: boolean }> = [];
    let tIdx = 1;
    const fmtNum = (): string => String(tIdx++).padStart(2, '0');
    if (preJudge) tiles.push({ num: fmtNum(), title: S.broadcastRolePreJudge, role: preJudge });
    if (judge) tiles.push({ num: fmtNum(), title: S.broadcastRoleJudge, role: judge });
    if (builder) tiles.push({ num: fmtNum(), title: S.broadcastRoleBuilder, role: builder });
    if (audRoles.length > 0 || model.audit.votes.length > 0) {
      tiles.push({
        num: fmtNum(),
        title: S.broadcastRoleAuditor(Math.max(audRoles.length, model.audit.votes.length)),
        audItems: audRoles,
        passBadge: model.audit.passed,
      });
    }

    body.push(
      `<text x="${CX}" y="${y + 10}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="700" fill="${P.textSub}">${escapeXmlSafe(S.broadcastPipelineTitle)}</text>`,
    );
    const totalPipeModels =
      (preJudge ? 1 : 0) + (judge ? 1 : 0) + (builder ? 1 : 0) + Math.max(audRoles.length, model.audit.votes.length);
    body.push(
      `<text x="${CX + CW}" y="${y + 10}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10" fill="${P.textDim}">${escapeXmlSafe(S.broadcastPipelineRoles(totalPipeModels))}</text>`,
    );
    y += 18;

    const tileGap = 8;
    const tileW = (CW - tileGap * (tiles.length - 1)) / tiles.length;
    const tileH = 50;
    tiles.forEach((tile, i) => {
      const tx = CX + i * (tileW + tileGap);
      body.push(`<path d="${chamferPath(tx, y, tileW, tileH, 8, false)}" fill="${P.surface}" stroke="${P.borderInner}" stroke-width="1"/>`);
      body.push(`<text x="${tx + 10}" y="${y + 16}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="700" fill="${P.textDim}">${tile.num}</text>`);
      body.push(`<text x="${tx + 26}" y="${y + 16}" font-family="${SVG_FONT_SANS}" font-size="9.5" font-weight="600" fill="${P.textDim}">${escapeXmlSafe(tile.title)}</text>`);
      if (tile.passBadge) {
        body.push(renderMiniIconSvg('check', tx + tileW - 20, y + 7, 11, P.emerald));
      }

      if (tile.role) {
        const tg = renderEngineGlyphSvg(tile.role.engine, tx + 10, y + 26, 13, glyphTheme, nextUid());
        if (tg.defs) defs.push(tg.defs);
        body.push(tg.body);
        body.push(
          `<text x="${tx + 27}" y="${y + 37}" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(tile.role.modelName, tileW - 35, 10, { fontWeight: 700, mono: true, measure: m }))}</text>`,
        );
      } else if (tile.audItems) {
        const items =
          model.audit.votes.length > 0
            ? model.audit.votes.map((v) => ({ engine: v.engine, name: v.modelName, status: v.status as BattleAuditVoteView['status'] | undefined }))
            : tile.audItems.map((a) => ({ engine: a.engine, name: a.modelName, status: undefined as BattleAuditVoteView['status'] | undefined }));
        if (items.length === 1) {
          const it = items[0]!;
          const ag = renderEngineGlyphSvg(it.engine, tx + 10, y + 26, 13, glyphTheme, nextUid());
          if (ag.defs) defs.push(ag.defs);
          body.push(ag.body);
          body.push(
            `<text x="${tx + 27}" y="${y + 37}" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(it.name, tileW - 45, 10, { fontWeight: 700, mono: true, measure: m }))}</text>`,
          );
          if (it.status) body.push(renderBroadcastStatusGlyph(it.status, tx + tileW - 12, y + 33, P));
        } else {
          let ax = tx + 10;
          items.slice(0, 3).forEach((it) => {
            const ag = renderEngineGlyphSvg(it.engine, ax, y + 26, 12, glyphTheme, nextUid());
            if (ag.defs) defs.push(ag.defs);
            body.push(ag.body);
            ax += 14;
          });
          const joined = items.map((it) => it.name.split('-')[0]!).join(' + ');
          body.push(
            `<text x="${ax + 2}" y="${y + 36.5}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(fitSvgLine(joined, Math.max(30, tx + tileW - ax - 10), 9.5, { fontWeight: 700, mono: true, measure: m }))}</text>`,
          );
        }
      }
    });
    y += tileH + 12;
  }

  // Compact single-line telemetry ledger above footer
  const durLblW = measure(S.broadcastTotalTime, 10.5, 500, false, m);
  body.push(`<text x="${CX}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="10.5" fill="${P.textDim}">${escapeXmlSafe(S.broadcastTotalTime)}</text>`);
  const durTxt = model.telemetry.totalDurationText;
  const durW = measure(durTxt, 11.5, 700, true, m);
  body.push(`<text x="${CX + durLblW + 5}" y="${y + 12}" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="700" fill="${P.textMain}">${escapeXmlSafe(durTxt)}</text>`);

  const tokStr = `${model.telemetry.totalTokensText} tokens${model.telemetry.cacheHitPct ? ` (${S.cacheCompact(model.telemetry.cacheHitPct)})` : ''}`;
  const rightLedgerParts: string[] = [];
  if (!model.telemetry.costHidden) {
    const sec = model.telemetry.secondaryCostText ? ` (${model.telemetry.secondaryCostText.replace(/^≈\s*/, '')})` : '';
    rightLedgerParts.push(`${model.telemetry.totalCostText}${sec}`);
  }
  if (model.telemetry.filesChangedCount && model.telemetry.filesChangedCount > 0) {
    rightLedgerParts.push(S.broadcastFilesUnit(model.telemetry.filesChangedCount));
  }
  const rightLedger = rightLedgerParts.join(' · ');
  const rightLedgerW = rightLedger ? measure(rightLedger, 11, 700, true, m) : 0;
  const tokX = CX + durLblW + 5 + durW + 16;
  const tokMaxW = Math.max(60, CX + CW - rightLedgerW - (rightLedger ? 16 : 0) - tokX);
  body.push(
    `<text x="${tokX}" y="${y + 12}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="600" fill="${P.textSub}">${escapeXmlSafe(fitSvgLine(tokStr, tokMaxW, 11, { fontWeight: 600, mono: true, measure: m }))}</text>`,
  );
  if (rightLedger) {
    body.push(
      `<text x="${CX + CW}" y="${y + 12}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="700" fill="${P.textSub}">${escapeXmlSafe(rightLedger)}</text>`,
    );
  }
  y += 28;

  // ==================== 6. Restrained Footer + High-Contrast QR ====================
  body.push(`<line x1="${CX}" y1="${y}" x2="${CX + CW}" y2="${y}" stroke="${P.borderInner}" stroke-width="1"/>`);
  y += 16;

  const hasQr = Boolean(options.qrMatrix && options.qrMatrix.size > 0);
  const qrSize = hasQr ? 56 : 0;
  const infoW = hasQr ? CW - qrSize - 18 : CW;

  body.push(
    `<text x="${CX}" y="${y + 22}" font-family="${SVG_FONT_MONO}" font-size="12" font-weight="700" fill="${P.textMain}">${CYBERSLOTS_REPO_LABEL}</text>`,
  );
  body.push(
    `<text x="${CX}" y="${y + 40}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${P.textDim}">${escapeXmlSafe(fitSvgLine(S.broadcastTagline, infoW, 10.5, { fontWeight: 500, measure: m }))}</text>`,
  );

  if (hasQr && options.qrMatrix) {
    body.push(
      renderQrMatrixSvg(
        options.qrMatrix,
        CX + CW - qrSize,
        y,
        qrSize,
        P.qrFg,
        P.qrBg,
        P.qrBorder,
      ),
    );
  }

  const cardBottom = y + (hasQr ? qrSize : 52) + 22;
  const cardH = cardBottom - OUTER_PAD;
  const totalH = cardBottom + OUTER_PAD;

  const cardClip = nextUid();
  defs.push(`<clipPath id="${cardClip}"><rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="4"/></clipPath>`);

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${totalH}" viewBox="0 0 ${CANVAS_W} ${totalH}">`,
    `<defs>${defs.join('')}</defs>`,
    `<rect width="${CANVAS_W}" height="${totalH}" fill="${P.outerBg}"/>`,
    `<g clip-path="url(#${cardClip})">`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" fill="${P.cardBg}"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" fill="url(#${gridId})"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" fill="url(#${spotSkinId})"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" fill="url(#${spotRedId})"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" filter="url(#${grainId})" opacity="${P.grainOp}"/>`,
    // 3px cohesive top bar (CyberSlots red 24% -> winner skin gradient 76%)
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${Math.round(CARD_W * 0.24)}" height="3" fill="${P.red}"/>`,
    `<rect x="${CARD_X + Math.round(CARD_W * 0.24)}" y="${OUTER_PAD}" width="${CARD_W - Math.round(CARD_W * 0.24)}" height="3" fill="url(#${topGradId})"/>`,
    `</g>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="4" fill="none" stroke="${P.borderOuter}" stroke-width="1"/>`,
    // Corner crosshair + registration ticks
    `<text x="${CARD_X + 8}" y="${OUTER_PAD + 16}" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.tick}">+</text>`,
    `<text x="${CARD_X + CARD_W - 14}" y="${OUTER_PAD + 16}" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.tick}">+</text>`,
    `<text x="${CARD_X + 8}" y="${cardBottom - 8}" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.tick}">+</text>`,
    `<text x="${CARD_X + CARD_W - 14}" y="${cardBottom - 8}" font-family="${SVG_FONT_MONO}" font-size="10" fill="${P.tick}">+</text>`,
    body.join(''),
    `</svg>`,
  ].join('');

  return { svg, width: CANVAS_W, height: totalH };
}
