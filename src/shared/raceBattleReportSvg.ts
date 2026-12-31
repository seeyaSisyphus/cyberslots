/**
 * raceBattleReportSvg — 典藏赛事海报风赛马战报纯矢量渲染引擎（零 DOM / React / 位图依赖）。
 *
 * 设计语言（融合杂志封面级极简骨架 + 全量真实战况信息 + 全员 Agent 图标）：
 *  - 竖版 ~4:5 社交分享海报画幅（760px 宽），居中宽距 `CYBERSLOTS` 典藏报头；
 *  - 彻底零「框套框」：整张画布仅靠留白、字号反差与极细水平/竖直分割线组织秩序；
 *  - 胜出主角区右侧呈现雕塑感香槟金现代流线奖杯 + 克制悬浮金粉（纯矢量，零文字/无 F1/P1 字样）；
 *  - 全员 Agent 名称前一律附共享 `renderEngineGlyphSvg` 矢量图标（胜出/挑战者/融合占比/交锋/初审/裁判/执行/逐路审计）；
 *  - 完整真实数据：优势标（快/省 %）、挑战者用时与费用差值、方案融合占比条、交锋与审计拦截高光、修复回环圆点与 `+N` 溢出、开放式 4 项 KPI 与高对比浅底可扫二维码。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  type BattleAuditVoteView,
  type BattleRepairLoopView,
  type BattleReportStyleId,
  type BattleReportThemeId,
  type BattleSupportRoleItem,
  type RaceBattleReportModel,
} from './raceBattleReport';
import { renderBroadcastBattleReportSvg } from './raceBattleReportBroadcastSvg';
import {
  BATTLE_REPORT_THEMES,
  renderBrandMarkSvg,
  renderEngineGlyphSvg,
  renderMiniIconSvg,
  renderQrMatrixSvg,
  renderSculptedTrophySvg,
  type BattleQrMatrix,
  type BattleReportThemePalette,
} from './raceBattleReportTheme';
import type { ProvenanceSourceKind } from './raceBattleReportParsers';
import {
  SVG_FONT_MONO,
  SVG_FONT_SANS,
  escapeXmlSafe,
  estimateSvgTextWidth,
  fitSvgLine,
  wrapSvgText,
  type SvgTextMeasureFn,
} from './svgTextLayout';

export interface RenderBattleReportSvgOptions {
  /** 海报版式：默认 `'broadcast'`（竞速转播风），可选 `'editorial'`（典藏奖杯杂志风）。 */
  style?: BattleReportStyleId;
  theme: BattleReportThemeId;
  measure?: SvgTextMeasureFn;
  qrMatrix?: BattleQrMatrix;
  /** 可选 SVG defs 前缀（防同页内联多张战报 SVG 时 gradient/filter id 碰撞）。 */
  idPrefix?: string;
}

export interface RenderedBattleReportSvg {
  svg: string;
  width: number;
  height: number;
}

const CANVAS_W = 760;
const OUTER_PAD = 24;
const CARD_X = OUTER_PAD;
const CARD_W = CANVAS_W - OUTER_PAD * 2; // 712
const INNER_PAD_X = 36;
const CONTENT_X = CARD_X + INNER_PAD_X; // 60
const CONTENT_W = CARD_W - INNER_PAD_X * 2; // 640

function sanitizeIdPrefix(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return clean ? `cs-${clean}` : 'cs-br';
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

function pillSvg(opts: {
  x: number;
  y: number;
  text: string;
  fg: string;
  bg: string;
  border?: string;
  fontSize?: number;
  fontWeight?: number;
  height?: number;
  padX?: number;
  mono?: boolean;
  iconSvg?: string;
  iconGap?: number;
  iconSize?: number;
  measureFn?: SvgTextMeasureFn;
}): { svg: string; width: number } {
  const fontSize = opts.fontSize ?? 11;
  const fontWeight = opts.fontWeight ?? 600;
  const height = opts.height ?? 22;
  const padX = opts.padX ?? 9;
  const mono = opts.mono ?? false;
  const iconSize = opts.iconSvg ? (opts.iconSize ?? 11) : 0;
  const iconGap = opts.iconSvg ? (opts.iconGap ?? 5) : 0;
  const textW = measure(opts.text, fontSize, fontWeight, mono, opts.measureFn);
  const width = Math.ceil(padX * 2 + iconSize + iconGap + textW);
  const rx = Math.round(height / 2);
  const strokeAttr = opts.border ? ` stroke="${opts.border}" stroke-width="1"` : '';
  const textX = opts.x + padX + iconSize + iconGap;
  const textY = opts.y + height / 2 + fontSize * 0.35;
  const fontAttr = mono ? SVG_FONT_MONO : SVG_FONT_SANS;

  const svg = [
    `<rect x="${opts.x}" y="${opts.y}" width="${width}" height="${height}" rx="${rx}" fill="${opts.bg}"${strokeAttr}/>`,
    opts.iconSvg ?? '',
    `<text x="${textX}" y="${textY.toFixed(1)}" font-family="${fontAttr}" font-size="${fontSize}" font-weight="${fontWeight}" fill="${opts.fg}">${escapeXmlSafe(opts.text)}</text>`,
  ].join('');
  return { svg, width };
}

function renderStatusMark(
  status: BattleAuditVoteView['status'] | undefined,
  cx: number,
  cy: number,
  theme: BattleReportThemePalette,
): string {
  if (status === 'pass') {
    return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.2" fill="${theme.tones.ok.fg}"/>`;
  }
  if (status === 'fault') {
    return renderMiniIconSvg('warn', Number((cx - 5.5).toFixed(1)), Number((cy - 5.5).toFixed(1)), 11, theme.tones.warn.fg);
  }
  if (status === 'fail') {
    return renderMiniIconSvg('fail', Number((cx - 5).toFixed(1)), Number((cy - 5).toFixed(1)), 10, theme.tones.err.fg);
  }
  return '';
}

function renderRepairLoopCompact(
  loop: BattleRepairLoopView,
  x: number,
  y: number,
  w: number,
  theme: BattleReportThemePalette,
  measureFn?: SvgTextMeasureFn,
): { svg: string; height: number } {
  const tone = theme.tones[loop.tone];
  const parts: string[] = [];
  const safeRounds = Number.isFinite(loop.rounds) ? Math.max(0, Math.round(loop.rounds)) : 0;
  const safeMaxRounds = Number.isFinite(loop.maxRounds) ? Math.max(0, Math.round(loop.maxRounds)) : 0;
  const totalSlots = Math.max(safeRounds, loop.kind === 'undelivered' ? safeMaxRounds : 0);
  const showOverflowSuffix = totalSlots > 6;
  const dotCount = showOverflowSuffix ? 5 : Math.min(6, totalSlots);

  const iconKind =
    loop.kind === 'fixed_pass' || loop.kind === 'in_progress'
      ? 'loop'
      : loop.kind === 'clean_pass'
        ? 'check'
        : loop.kind === 'undelivered'
          ? 'fail'
          : 'warn';
  const labelFit = fitSvgLine(loop.label, Math.max(40, w - 18), 11.5, {
    fontWeight: 600,
    measure: measureFn,
  });
  parts.push(renderMiniIconSvg(iconKind, x, y + 1, 13, tone.fg));
  parts.push(
    `<text x="${x + 18}" y="${y + 11.5}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${tone.fg}">${escapeXmlSafe(labelFit)}</text>`,
  );

  const showDots = totalSlots > 1 || loop.kind === 'undelivered';
  if (showDots && dotCount > 0) {
    const dotStartX = x + 21.2;
    const dotY = y + 25;
    for (let i = 0; i < dotCount; i++) {
      const filled = i < safeRounds;
      parts.push(
        filled
          ? `<circle cx="${(dotStartX + i * 12).toFixed(1)}" cy="${dotY}" r="3.0" fill="${tone.fg}"/>`
          : `<circle cx="${(dotStartX + i * 12).toFixed(1)}" cy="${dotY}" r="2.5" fill="none" stroke="${tone.fg}" stroke-width="1.2" opacity="0.8"/>`,
      );
    }
    if (showOverflowSuffix) {
      parts.push(
        `<text x="${(dotStartX + dotCount * 12).toFixed(1)}" y="${dotY + 3.4}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" fill="${theme.inkSoft}">+${totalSlots - dotCount}</text>`,
      );
    }
    return { svg: parts.join(''), height: 34 };
  }
  return { svg: parts.join(''), height: 18 };
}

function provenanceSegmentColor(
  source: ProvenanceSourceKind,
  theme: BattleReportThemePalette,
): string {
  if (theme.isDark) {
    switch (source) {
      case 'racerA':
        return '#E1825E';
      case 'racerB':
        return '#D8B36A';
      case 'racerC':
        return '#58B5D9';
      case 'consensus':
        return '#6C7385';
      case 'judge':
        return '#9C82C9';
      case 'user':
        return '#6CD08E';
      default:
        return '#7D8088';
    }
  }
  if (theme.id === 'pure-studio') {
    switch (source) {
      case 'racerA':
        return '#C4552D';
      case 'racerB':
        return '#0066CC';
      case 'racerC':
        return '#1E8A74';
      case 'consensus':
        return '#8E929B';
      case 'judge':
        return '#6E56CF';
      case 'user':
        return '#166A3E';
      default:
        return '#787880';
    }
  }
  switch (source) {
    case 'racerA':
      return '#B9502C';
    case 'racerB':
      return '#9A6F22';
    case 'racerC':
      return '#2C6F8E';
    case 'consensus':
      return '#9A968E';
    case 'judge':
      return '#6B558F';
    case 'user':
      return '#1A6B40';
    default:
      return '#837F78';
  }
}

function renderCrewColumnRows(
  model: RaceBattleReportModel,
  x: number,
  y: number,
  w: number,
  theme: BattleReportThemePalette,
  nextUid: () => string,
  defs: string[],
  m?: SvgTextMeasureFn,
): { svg: string; height: number } {
  const parts: string[] = [];
  const labelColW = model.lang === 'en' ? 74 : 52;
  const contentX = x + labelColW;
  const contentW = Math.max(80, w - labelColW);
  let cy = y;

  const preJudge = model.supportRoles.find((s) => s.roleKey === 'preJudge');
  const judge = model.supportRoles.find((s) => s.roleKey === 'judge');
  const builder = model.supportRoles.find((s) => s.roleKey === 'builder');
  const auditors = model.supportRoles.filter((s) => s.roleKey === 'auditor');
  const S = BATTLE_REPORT_STRINGS[model.lang];

  const drawSingleRole = (label: string, role: BattleSupportRoleItem): void => {
    parts.push(
      `<text x="${x}" y="${cy + 11.5}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(label)}</text>`,
    );
    const g = renderEngineGlyphSvg(role.engine, contentX, cy + 1, 13, theme, nextUid());
    if (g.defs) defs.push(g.defs);
    parts.push(g.body);
    const nameFit = fitSvgLine(role.modelName, contentW - 18, 12, { fontWeight: 600, measure: m });
    parts.push(
      `<text x="${contentX + 18}" y="${cy + 11.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(nameFit)}</text>`,
    );
    cy += 23;
  };

  if (preJudge) drawSingleRole(preJudge.roleLabel, preJudge);
  if (judge) drawSingleRole(judge.roleLabel, judge);
  if (builder) drawSingleRole(builder.roleLabel, builder);

  if (model.audit.votes.length > 0 || auditors.length > 0) {
    const items =
      model.audit.votes.length > 0
        ? model.audit.votes.map((v) => ({
            engine: v.engine,
            name: v.modelName,
            sub: v.label,
            status: v.status as BattleAuditVoteView['status'] | undefined,
          }))
        : auditors.map((a) => ({
            engine: a.engine,
            name: a.modelName,
            sub: a.detail ?? a.engineName,
            status: undefined as BattleAuditVoteView['status'] | undefined,
          }));
    const uniqueNames = new Set(items.map((it) => it.name.toLowerCase()));
    const showSub = items.length > 1 && uniqueNames.size < items.length;
    parts.push(
      `<text x="${x}" y="${cy + 11.5}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.roleAuditor)}</text>`,
    );
    items.forEach((item) => {
      const g = renderEngineGlyphSvg(item.engine, contentX, cy + 1, 13, theme, nextUid());
      if (g.defs) defs.push(g.defs);
      parts.push(g.body);
      const reserve = item.status ? 20 : 0;
      const nameFit = fitSvgLine(item.name, contentW - 18 - reserve, 12, { fontWeight: 600, measure: m });
      const nw = measure(nameFit, 12, 600, false, m);
      parts.push(
        `<text x="${contentX + 18}" y="${cy + 11.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(nameFit)}</text>`,
      );
      if (item.status) {
        const markX = Math.min(contentX + contentW - 6, contentX + 18 + nw + 9);
        parts.push(renderStatusMark(item.status, markX, cy + 7.5, theme));
      }
      if (showSub && item.sub) {
        parts.push(
          `<text x="${contentX + 18}" y="${cy + 24}" font-family="${SVG_FONT_SANS}" font-size="10" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(item.sub, contentW - 18, 10, { measure: m }))}</text>`,
        );
        cy += 31;
      } else {
        cy += 21;
      }
    });
    cy += 3;
  }

  if (model.audit.loop) {
    parts.push(
      `<text x="${x}" y="${cy + 11.5}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.repairColLabel)}</text>`,
    );
    const loopRes = renderRepairLoopCompact(model.audit.loop, contentX, cy, contentW, theme, m);
    parts.push(loopRes.svg);
    cy += loopRes.height;
  }

  return { svg: parts.join(''), height: Math.max(0, cy - y) };
}

/** 生成赛马结果战报的完整自包含纯矢量 SVG（支持 `broadcast` 竞速转播风 与 `editorial` 典藏奖杯风双版式）。 */
export function renderRaceBattleReportSvg(
  model: RaceBattleReportModel,
  options: RenderBattleReportSvgOptions,
): RenderedBattleReportSvg {
  if ((options.style ?? 'broadcast') === 'broadcast') {
    return renderBroadcastBattleReportSvg(model, options);
  }
  const theme = Object.prototype.hasOwnProperty.call(BATTLE_REPORT_THEMES, options.theme)
    ? BATTLE_REPORT_THEMES[options.theme]
    : BATTLE_REPORT_THEMES['editorial-light'];
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const m = options.measure;
  const prefix = sanitizeIdPrefix(options.idPrefix ?? model.raceId);

  const defs: string[] = [];
  const body: string[] = [];
  let uidSeq = 0;
  const nextUid = (): string => `${prefix}-u${++uidSeq}`;

  // Subtle metallic display masthead gradient (dark mode champagne sheen)
  const mastGradId = nextUid();
  if (theme.isDark) {
    defs.push(
      `<linearGradient id="${mastGradId}" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="#FFF4D8"/>` +
        `<stop offset="55%" stop-color="#E2C383"/>` +
        `<stop offset="100%" stop-color="#B8924C"/>` +
        `</linearGradient>`,
    );
  }

  let y = OUTER_PAD + 34;

  // ==================== Zone 1: Monumental Centered Poster Masthead ====================
  const mastFill = theme.isDark ? `url(#${mastGradId})` : theme.ink;
  body.push(
    `<text x="${CANVAS_W / 2}" y="${y + 28}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="34" font-weight="700" letter-spacing="8" fill="${mastFill}">CYBERSLOTS</text>`,
  );
  y += 40;
  const subText = model.dateLabel ? `${model.modeLabel}  ·  ${model.dateLabel}` : model.modeLabel;
  body.push(
    `<text x="${CANVAS_W / 2}" y="${y + 11}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" letter-spacing="1.4" fill="${theme.inkMuted}">${escapeXmlSafe(subText)}</text>`,
  );
  y += 22;

  const vTone = theme.tones[model.verdict.tone];
  const vW = Math.ceil(22 + 12 + 6 + measure(model.verdict.label, 10.5, 600, false, m));
  const vx = Math.round((CANVAS_W - vW) / 2);
  const vIcon = renderMiniIconSvg(model.verdict.icon, vx + 10, y + 5.5, 12, vTone.fg);
  const vPill = pillSvg({
    x: vx,
    y,
    text: model.verdict.label,
    fg: vTone.fg,
    bg: vTone.bg,
    border: vTone.border,
    fontSize: 10.5,
    fontWeight: 600,
    height: 23,
    padX: 10,
    iconSvg: vIcon,
    iconSize: 12,
    iconGap: 6,
    measureFn: m,
  });
  body.push(vPill.svg);
  y += 40;

  body.push(
    `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );
  y += 18;

  // ==================== Zone 2: Task Headline ====================
  body.push(
    `<text x="${CONTENT_X}" y="${y + 10}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" letter-spacing="1.2" fill="${theme.inkMuted}">${escapeXmlSafe(S.posterEyebrowTask)}</text>`,
  );
  y += 18;

  const titleWrap = wrapSvgText(model.title, CONTENT_W, 19.5, {
    maxLines: 2,
    fontWeight: 700,
    measure: m,
  });
  titleWrap.lines.forEach((line, idx) => {
    body.push(
      `<text x="${CONTENT_X}" y="${y + 18 + idx * 27}" font-family="${SVG_FONT_SANS}" font-size="19.5" font-weight="700" letter-spacing="-0.3" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
    );
  });
  y += titleWrap.lines.length * 27;

  if (model.racers.length > 0 && !model.winner && model.adoptSummary) {
    y += 7;
    body.push(
      `<text x="${CONTENT_X}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(model.adoptSummary, CONTENT_W, 12, { measure: m }))}</text>`,
    );
    y += 16;
  }

  if (model.note) {
    y += 9;
    const noteWrap = wrapSvgText(model.note, CONTENT_W - 14, 12, { maxLines: 2, measure: m });
    const noteH = noteWrap.lines.length * 18;
    body.push(
      `<rect x="${CONTENT_X}" y="${y + 2}" width="2" height="${Math.max(10, noteH - 3)}" rx="1" fill="${theme.accentBorder}"/>`,
    );
    noteWrap.lines.forEach((line, idx) => {
      body.push(
        `<text x="${CONTENT_X + 11}" y="${y + 13.5 + idx * 18}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
      );
    });
    y += noteH;
  }

  y += 18;
  body.push(
    `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );

  // ==================== Zone 3: Winner Spotlight + Sculptural Trophy (Zero Box-in-Box) ====================
  const hasBuilder = model.supportRoles.some((s) => s.roleKey === 'builder');
  const auditors = model.supportRoles.filter((s) => s.roleKey === 'auditor');
  const isHeroCrew = model.racers.length === 0;
  const winner = model.winner;

  if (winner) {
    const modelWrap = wrapSvgText(winner.modelName, 420, 29, {
      maxLines: 2,
      fontWeight: 700,
      measure: m,
    });
    const extraModelLineH = modelWrap.lines.length > 1 ? 32 : 0;
    const thesisWrap = model.adoptSummary
      ? wrapSvgText(model.adoptSummary, 426, 12, { maxLines: 2, measure: m })
      : { lines: [] as string[], truncated: false };
    const zoneH = Math.max(196, 152 + extraModelLineH + thesisWrap.lines.length * 17);

    // Subtle vertical ceramic sheen across open winner zone (keeps p1-sheen-* signature, zero heavy box!)
    const sheenId = `p1-sheen-${nextUid()}`;
    const sheenClip = nextUid();
    const sheenTop = theme.isDark ? '#241F16' : theme.podiumP1Bg;
    defs.push(
      `<linearGradient id="${sheenId}" x1="0" y1="0" x2="1" y2="0.8">` +
        `<stop offset="0%" stop-color="${sheenTop}" stop-opacity="0"/>` +
        `<stop offset="68%" stop-color="${sheenTop}" stop-opacity="${theme.isDark ? '0.68' : '0.88'}"/>` +
        `<stop offset="100%" stop-color="${sheenTop}" stop-opacity="${theme.isDark ? '0.92' : '0.96'}"/>` +
        `</linearGradient>`,
      `<clipPath id="${sheenClip}"><rect x="${CARD_X + 1}" y="${y}" width="${CARD_W - 2}" height="${zoneH}"/></clipPath>`,
    );
    body.push(`<g clip-path="url(#${sheenClip})">`);
    body.push(`<rect x="${CARD_X + 1}" y="${y}" width="${CARD_W - 2}" height="${zoneH}" fill="url(#${sheenId})"/>`);
    // 仅在真正交付/人工放行/进行中时献上雕塑金奖杯与香槟金粉（未交付/中止局绝不铺张庆祝）
    if (model.outcome !== 'undelivered' && model.outcome !== 'aborted') {
      body.push(
        renderSculptedTrophySvg(
          CONTENT_X + CONTENT_W - 190,
          y + Math.round((zoneH - 168) / 2),
          186,
          172,
          theme,
          nextUid,
          defs,
        ),
      );
    }
    body.push('</g>');

    const wy = y + 22;
    const tone = theme.tones.accent;
    const starSvg = renderMiniIconSvg('star', CONTENT_X + 8, wy + 5.5, 11, tone.fg);
    const p1Pill = pillSvg({
      x: CONTENT_X,
      y: wy,
      text: winner.statusTag,
      fg: tone.fg,
      bg: theme.accentSoft,
      border: theme.accentBorder,
      fontSize: 10.5,
      fontWeight: 700,
      height: 22,
      padX: 8,
      iconSvg: starSvg,
      iconSize: 11,
      iconGap: 5,
      measureFn: m,
    });
    body.push(p1Pill.svg);

    // Agent Icon + Agent Name + Effort/Disambiguator
    const agentY = wy + 46;
    const wg = renderEngineGlyphSvg(winner.engine, CONTENT_X, agentY - 15, 19, theme, nextUid());
    if (wg.defs) defs.push(wg.defs);
    body.push(wg.body);
    const metaRight = winner.disambiguator ?? winner.effort;
    const agentLabel = metaRight ? `${winner.engineName}  ·  ${metaRight}` : winner.engineName;
    body.push(
      `<text x="${CONTENT_X + 26}" y="${agentY}" font-family="${SVG_FONT_SANS}" font-size="13" font-weight="600" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(agentLabel, 390, 13, { fontWeight: 600, measure: m }))}</text>`,
    );

    // Hero Model Name
    const modelStartY = agentY + 34;
    modelWrap.lines.forEach((line, idx) => {
      body.push(
        `<text x="${CONTENT_X}" y="${modelStartY + idx * 32}" font-family="${SVG_FONT_SANS}" font-size="29" font-weight="700" letter-spacing="-0.7" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
      );
    });

    // Inline bold winner telemetry with thin vertical separators
    const statY = modelStartY + (modelWrap.lines.length - 1) * 32 + 27;
    const statItems = [
      winner.durationText,
      winner.tokensText ? `${winner.tokensText} tok` : undefined,
      winner.costText,
    ].filter((s): s is string => Boolean(s));
    let sx = CONTENT_X;
    statItems.forEach((st, idx) => {
      if (idx > 0) {
        body.push(
          `<line x1="${sx - 10}" y1="${statY - 11}" x2="${sx - 10}" y2="${statY + 2}" stroke="${theme.border}" stroke-width="1"/>`,
        );
      }
      body.push(
        `<text x="${sx}" y="${statY}" font-family="${SVG_FONT_MONO}" font-size="13" font-weight="600" fill="${idx === statItems.length - 1 && winner.costText ? theme.accent : theme.ink}">${escapeXmlSafe(st)}</text>`,
      );
      sx += measure(st, 13, 600, true, m) + 20;
    });

    // Winning Blueprint Thesis
    if (thesisWrap.lines.length > 0) {
      thesisWrap.lines.forEach((line, idx) => {
        body.push(
          `<text x="${CONTENT_X}" y="${statY + 22 + idx * 17}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
        );
      });
    }

    y += zoneH;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  } else if (model.racers.length > 0) {
    // 无胜出选手（未交付 / 中止 / 原方案）：等宽开放式列（无重框，保留 Agent 图标与虚线淘汰标识）
    const cols = model.racers.length;
    const gap = 22;
    const colW = (CONTENT_W - gap * (cols - 1)) / cols;
    const rowH = 118;
    const topY = y + 20;

    model.racers.forEach((racer, idx) => {
      const rx = CONTENT_X + idx * (colW + gap);
      if (idx > 0) {
        const divX = rx - gap / 2;
        body.push(
          `<line x1="${divX}" y1="${topY}" x2="${divX}" y2="${topY + rowH - 18}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
        );
      }
      if (racer.eliminated) {
        body.push(
          `<line x1="${rx}" y1="${topY + 2}" x2="${rx}" y2="${topY + rowH - 20}" stroke="${theme.border}" stroke-width="1.5" stroke-dasharray="4 3"/>`,
        );
      }
      const padL = racer.eliminated ? 12 : 0;
      body.push(
        `<text x="${rx + padL}" y="${topY + 11}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${racer.eliminated ? theme.tones.err.fg : theme.inkMuted}">${escapeXmlSafe(racer.statusTag)}</text>`,
      );
      const metaRight = racer.disambiguator ?? racer.effort;
      if (metaRight) {
        body.push(
          `<text x="${rx + colW}" y="${topY + 11}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(metaRight)}</text>`,
        );
      }
      const g = renderEngineGlyphSvg(racer.engine, rx + padL, topY + 24, 15, theme, nextUid());
      if (g.defs) defs.push(g.defs);
      body.push(g.body);
      body.push(
        `<text x="${rx + padL + 21}" y="${topY + 36}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(racer.engineName, colW - padL - 22, 11.5, { fontWeight: 500, measure: m }))}</text>`,
      );
      const mw = wrapSvgText(racer.modelName, colW - padL, 14.5, { maxLines: 2, fontWeight: 700, measure: m });
      mw.lines.forEach((line, li) => {
        body.push(
          `<text x="${rx + padL}" y="${topY + 58 + li * 18}" font-family="${SVG_FONT_SANS}" font-size="14.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
        );
      });
      const stats = [racer.durationText, racer.costText ?? racer.tokensText].filter(Boolean).join(' · ') || '—';
      body.push(
        `<text x="${rx + padL}" y="${topY + rowH - 20}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(stats, colW - padL, 11, { mono: true, measure: m }))}</text>`,
      );
    });
    y += rowH + 22;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  } else if (isHeroCrew && (hasBuilder || auditors.length > 0 || model.audit.loop)) {
    // build_audit / audit_repair：无领奖台，极简三栏开放式排版（零重框，Builder 显示 effort）
    const cols: Array<'builder' | 'audit' | 'loop'> = [];
    if (hasBuilder) cols.push('builder');
    if (auditors.length > 0 || model.audit.votes.length > 0) cols.push('audit');
    if (model.audit.loop) cols.push('loop');

    const gap = 28;
    const cw = (CONTENT_W - gap * (cols.length - 1)) / cols.length;
    const rowCount = Math.max(1, model.audit.votes.length || auditors.length);
    const blockH = Math.max(106, 56 + rowCount * 32);
    const topY = y + 22;

    cols.forEach((col, idx) => {
      const cx = CONTENT_X + idx * (cw + gap);
      if (idx > 0) {
        const divX = cx - gap / 2;
        body.push(
          `<line x1="${divX}" y1="${topY}" x2="${divX}" y2="${topY + blockH - 16}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
        );
      }
      if (col === 'builder') {
        const b = model.supportRoles.find((s) => s.roleKey === 'builder')!;
        body.push(
          `<text x="${cx}" y="${topY + 11}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(b.roleLabel)}</text>`,
        );
        if (b.effort) {
          body.push(
            `<text x="${cx + cw}" y="${topY + 11}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(b.effort)}</text>`,
          );
        }
        const g = renderEngineGlyphSvg(b.engine, cx, topY + 26, 17, theme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        body.push(
          `<text x="${cx + 24}" y="${topY + 39.5}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(b.engineName, cw - 26, 12, { fontWeight: 500, measure: m }))}</text>`,
        );
        body.push(
          `<text x="${cx}" y="${topY + 67}" font-family="${SVG_FONT_SANS}" font-size="17" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(b.modelName, cw, 17, { fontWeight: 700, measure: m }))}</text>`,
        );
      } else if (col === 'audit') {
        body.push(
          `<text x="${cx}" y="${topY + 11}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.roleAuditor)}</text>`,
        );
        const items =
          model.audit.votes.length > 0
            ? model.audit.votes.map((v) => ({
                engine: v.engine,
                name: v.modelName,
                sub: v.label,
                status: v.status as BattleAuditVoteView['status'] | undefined,
              }))
            : auditors.map((a) => ({
                engine: a.engine,
                name: a.modelName,
                sub: a.detail ?? a.engineName,
                status: undefined as BattleAuditVoteView['status'] | undefined,
              }));
        items.forEach((item, ai) => {
          const ry = topY + 26 + ai * 32;
          const g = renderEngineGlyphSvg(item.engine, cx, ry, 14, theme, nextUid());
          if (g.defs) defs.push(g.defs);
          body.push(g.body);
          const reserve = item.status ? 18 : 0;
          body.push(
            `<text x="${cx + 20}" y="${ry + 11}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(item.name, cw - 20 - reserve, 12, { fontWeight: 600, measure: m }))}</text>`,
          );
          if (item.sub) {
            body.push(
              `<text x="${cx + 20}" y="${ry + 23.5}" font-family="${SVG_FONT_SANS}" font-size="10" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(item.sub, cw - 20 - reserve, 10, { measure: m }))}</text>`,
            );
          }
          if (item.status) {
            body.push(renderStatusMark(item.status, cx + cw - 6, ry + 7, theme));
          }
        });
      } else if (model.audit.loop) {
        body.push(
          `<text x="${cx}" y="${topY + 11}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.repairColLabel)}</text>`,
        );
        const loopRes = renderRepairLoopCompact(model.audit.loop, cx, topY + 28, cw, theme, m);
        body.push(loopRes.svg);
      }
    });
    y += blockH + 22;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  }

  // ==================== Zone 4: Design Fusion Bar (真实溯源占比，带 Agent 图标) ====================
  const prov = model.markdownDetails.provenance;
  if (prov && prov.segments.length > 0 && model.racers.length > 0) {
    y += 18;
    body.push(
      `<text x="${CONTENT_X}" y="${y + 10}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" letter-spacing="1.2" fill="${theme.inkMuted}">${escapeXmlSafe(S.posterEyebrowFusion)}</text>`,
    );
    y += 18;

    const barH = 9;
    const barClip = nextUid();
    defs.push(
      `<clipPath id="${barClip}"><rect x="${CONTENT_X}" y="${y}" width="${CONTENT_W}" height="${barH}" rx="4.5"/></clipPath>`,
    );
    body.push(`<g clip-path="url(#${barClip})">`);
    let bx = CONTENT_X;
    prov.segments.forEach((seg, idx) => {
      const sw =
        idx === prov.segments.length - 1
          ? CONTENT_X + CONTENT_W - bx
          : Math.max(4, Math.round((seg.pct / 100) * CONTENT_W) - 2);
      body.push(
        `<rect x="${bx}" y="${y}" width="${sw}" height="${barH}" fill="${provenanceSegmentColor(seg.source, theme)}"/>`,
      );
      bx += sw + 2;
    });
    body.push('</g>');
    y += barH + 10;

    // Flexible legend flow directly below bar with real Agent icons for racers
    let lx = CONTENT_X;
    let ly = y;
    const maxSegs = prov.segments.slice(0, 5);
    maxSegs.forEach((seg) => {
      const racer =
        seg.source === 'racerA' || seg.source === 'racerB' || seg.source === 'racerC'
          ? model.racers.find((r) => r.role === seg.source)
          : undefined;
      const lbl =
        racer?.modelName ??
        (seg.source === 'consensus'
          ? S.posterConsensus
          : model.markdownDetails.provenanceLabels[seg.source]);
      const segColor = provenanceSegmentColor(seg.source, theme);
      const iconW = racer ? 25 : 10;
      const textStr = lbl;
      const pctStr = `${seg.pct}%`;
      const pctGap = 6;
      const tw = measure(textStr, 11, 500, false, m);
      const pw = measure(pctStr, 11, 700, true, m);
      const itemW = iconW + tw + pctGap + pw + 20;
      if (lx > CONTENT_X && lx + itemW > CONTENT_X + CONTENT_W) {
        lx = CONTENT_X;
        ly += 19;
      }
      if (racer) {
        body.push(`<circle cx="${lx + 3}" cy="${ly + 6.5}" r="2.6" fill="${segColor}"/>`);
        const g = renderEngineGlyphSvg(racer.engine, lx + 9, ly, 12, theme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        body.push(
          `<text x="${lx + 25}" y="${ly + 10.5}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(textStr)}</text>`,
        );
        body.push(
          `<text x="${(lx + 25 + tw + pctGap).toFixed(1)}" y="${ly + 10.5}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(pctStr)}</text>`,
        );
        lx += 25 + tw + pctGap + pw + 20;
      } else {
        body.push(`<circle cx="${lx + 3}" cy="${ly + 6.5}" r="2.8" fill="${segColor}"/>`);
        body.push(
          `<text x="${lx + 10}" y="${ly + 10.5}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(textStr)}</text>`,
        );
        body.push(
          `<text x="${(lx + 10 + tw + pctGap).toFixed(1)}" y="${ly + 10.5}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(pctStr)}</text>`,
        );
        lx += 10 + tw + pctGap + pw + 20;
      }
    });
    y = ly + 26;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  }

  // ==================== Zone 5: Challengers Classification (零套娃框 + 全员 Agent 图标) ====================
  const challengers = winner ? model.racers.filter((r) => !r.isWinner) : [];
  if (challengers.length > 0) {
    y += 18;
    body.push(
      `<text x="${CONTENT_X}" y="${y + 10}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" letter-spacing="1.2" fill="${theme.inkMuted}">${escapeXmlSafe(S.posterEyebrowChallengers)}</text>`,
    );
    y += 18;

    let activeRank = 2;
    challengers.forEach((ch, idx) => {
      const rowY = y;
      const rankText = ch.eliminated ? 'OUT' : String(activeRank++).padStart(2, '0');
      const rankColor = ch.eliminated ? theme.tones.err.fg : theme.inkMuted;
      body.push(
        `<text x="${CONTENT_X}" y="${rowY + 18}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="700" fill="${rankColor}">${rankText}</text>`,
      );
      const cg = renderEngineGlyphSvg(ch.engine, CONTENT_X + 34, rowY + 6, 15, theme, nextUid());
      if (cg.defs) defs.push(cg.defs);
      body.push(cg.body);

      const durPart = ch.durationText
        ? `${ch.durationText}${ch.deltaDurationText ? ` (${ch.deltaDurationText})` : ''}`
        : undefined;
      const costPart = ch.costText
        ? `${ch.costText}${ch.deltaCostText ? ` (${ch.deltaCostText})` : ''}`
        : ch.tokensText;
      const rightText = [durPart, costPart].filter(Boolean).join('  ·  ') || '—';
      const rightW = measure(rightText, 11, 500, true, m);
      const leftAvailW = Math.max(120, CONTENT_W - 56 - rightW - 14);

      const nameFit = fitSvgLine(ch.modelName, Math.min(leftAvailW, 240), 13, {
        fontWeight: 600,
        measure: m,
      });
      const nw = measure(nameFit, 13, 600, false, m);
      body.push(
        `<text x="${CONTENT_X + 55}" y="${rowY + 18.5}" font-family="${SVG_FONT_SANS}" font-size="13" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(nameFit)}</text>`,
      );
      const metaPieces = [ch.engineName, ch.eliminated ? S.tagEliminated : (ch.disambiguator ?? ch.effort)].filter(
        Boolean,
      );
      const metaBudget = leftAvailW - nw - 10;
      if (metaBudget >= 48 && metaPieces.length > 0) {
        body.push(
          `<text x="${CONTENT_X + 55 + nw + 9}" y="${rowY + 18}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(metaPieces.join(' · '), metaBudget, 11, { measure: m }))}</text>`,
        );
      }

      body.push(
        `<text x="${CONTENT_X + CONTENT_W}" y="${rowY + 18}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(rightText)}</text>`,
      );

      y += 28;
      if (idx < challengers.length - 1) {
        const dash = ch.eliminated ? ' stroke-dasharray="4 3"' : '';
        body.push(
          `<line x1="${CONTENT_X + 34}" y1="${y + 2}" x2="${CONTENT_X + CONTENT_W}" y2="${y + 2}" stroke="${theme.borderSoft}" stroke-width="1"${dash}/>`,
        );
        y += 8;
      } else if (ch.eliminated) {
        body.push(
          `<line x1="${CONTENT_X + 34}" y1="${y + 2}" x2="${CONTENT_X + CONTENT_W}" y2="${y + 2}" stroke="${theme.border}" stroke-width="1" stroke-dasharray="4 3"/>`,
        );
        y += 4;
      }
    });

    y += 14;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  }

  // ==================== Zone 6: Dual Editorial Columns (Highlights | Delivery Crew) ====================
  const topClash = model.markdownDetails.rebuttals[0];
  const hasAuditSummary =
    model.audit.ran &&
    (model.audit.topIssues.length > 0 || model.audit.issuesHiddenByPrivacy || model.audit.passed);
  const showHighlights = !isHeroCrew && (Boolean(topClash) || hasAuditSummary);
  const hasCrew = model.supportRoles.length > 0 || Boolean(model.audit.loop);

  if (showHighlights && hasCrew) {
    y += 18;
    const colGap = 24;
    const leftRatio = model.lang === 'en' ? 0.52 : 0.55;
    const leftW = Math.round(CONTENT_W * leftRatio) - Math.round(colGap / 2);
    const rightX = CONTENT_X + leftW + colGap;
    const rightW = CONTENT_X + CONTENT_W - rightX;
    const divX = CONTENT_X + leftW + Math.round(colGap / 2);

    // Left column: Battle Highlights
    let ly = y;
    body.push(
      `<text x="${CONTENT_X}" y="${ly + 10}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" letter-spacing="1.2" fill="${theme.inkMuted}">${escapeXmlSafe(S.posterEyebrowHighlights)}</text>`,
    );
    ly += 20;

    if (topClash) {
      const warnTone = theme.tones.warn;
      const tag = pillSvg({
        x: CONTENT_X,
        y: ly,
        text: S.posterLabelClash,
        fg: warnTone.fg,
        bg: warnTone.bg,
        border: warnTone.border,
        fontSize: 9.5,
        fontWeight: 700,
        height: 17,
        padX: 6,
        measureFn: m,
      });
      body.push(tag.svg);

      let ax = CONTENT_X + tag.width + 7;
      if (topClash.actorEngine) {
        const ag = renderEngineGlyphSvg(topClash.actorEngine, ax, ly + 2.5, 12, theme, nextUid());
        if (ag.defs) defs.push(ag.defs);
        body.push(ag.body);
        ax += 15;
      }
      const actorShort = topClash.actorModelName ?? topClash.actorLabel;
      const targetShort = topClash.targetModelName ?? topClash.targetLabel;
      const maxActorW = Math.max(48, Math.floor((CONTENT_X + leftW - ax) * (targetShort ? 0.5 : 0.95)));
      const aFit = fitSvgLine(actorShort, maxActorW, 10.5, { fontWeight: 600, measure: m });
      body.push(
        `<text x="${ax}" y="${ly + 12}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(aFit)}</text>`,
      );
      ax += measure(aFit, 10.5, 600, false, m) + 4;
      if (targetShort && ax + 46 < CONTENT_X + leftW) {
        body.push(renderMiniIconSvg('arrow', ax, ly + 4, 9, theme.inkMuted));
        ax += 12;
        if (topClash.targetEngine) {
          const tg = renderEngineGlyphSvg(topClash.targetEngine, ax, ly + 2.5, 12, theme, nextUid());
          if (tg.defs) defs.push(tg.defs);
          body.push(tg.body);
          ax += 15;
        }
        const tFit = fitSvgLine(targetShort, Math.max(36, CONTENT_X + leftW - ax), 10.5, {
          fontWeight: 500,
          measure: m,
        });
        body.push(
          `<text x="${ax}" y="${ly + 12}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(tFit)}</text>`,
        );
      }
      ly += 22;

      const clashWrap = wrapSvgText(topClash.text, leftW, 11.5, { maxLines: 2, measure: m });
      clashWrap.lines.forEach((line, idx) => {
        body.push(
          `<text x="${CONTENT_X}" y="${ly + 11 + idx * 17}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
        );
      });
      ly += clashWrap.lines.length * 17 + 12;
    }

    if (hasAuditSummary) {
      const okTone = model.audit.passed ? theme.tones.ok : theme.tones.err;
      if (model.audit.issuesHiddenByPrivacy) {
        const countLabel = model.audit.totalCaughtIssuesTruncated
          ? `${model.audit.totalCaughtIssues}+`
          : String(model.audit.totalCaughtIssues);
        const tag = pillSvg({
          x: CONTENT_X,
          y: ly,
          text: S.posterLabelAuditCatch(countLabel),
          fg: okTone.fg,
          bg: okTone.bg,
          border: okTone.border,
          fontSize: 9.5,
          fontWeight: 700,
          height: 17,
          padX: 6,
          measureFn: m,
        });
        body.push(tag.svg);
        ly += 22;
        const privWrap = wrapSvgText(S.auditPrivacyMasked(countLabel), leftW, 11.5, {
          maxLines: 2,
          measure: m,
        });
        privWrap.lines.forEach((line, idx) => {
          body.push(
            `<text x="${CONTENT_X}" y="${ly + 11 + idx * 16}" font-family="${SVG_FONT_SANS}" font-size="11.5" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
          );
        });
        ly += privWrap.lines.length * 16 + 4;
      } else if (model.audit.topIssues.length > 0) {
        const countLabel = model.audit.totalCaughtIssuesTruncated
          ? `${model.audit.totalCaughtIssues}+`
          : String(model.audit.totalCaughtIssues || model.audit.topIssues.length);
        const tag = pillSvg({
          x: CONTENT_X,
          y: ly,
          text: S.posterLabelAuditCatch(countLabel),
          fg: okTone.fg,
          bg: okTone.bg,
          border: okTone.border,
          fontSize: 9.5,
          fontWeight: 700,
          height: 17,
          padX: 6,
          measureFn: m,
        });
        body.push(tag.svg);
        if (model.audit.passed) {
          body.push(
            `<text x="${CONTENT_X + tag.width + 8}" y="${ly + 12}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.tones.ok.fg}">${escapeXmlSafe(S.posterAuditFixedSub(model.audit.repairRounds))}</text>`,
          );
        }
        ly += 22;
        model.audit.topIssues.slice(0, 2).forEach((issue) => {
          body.push(
            `<text x="${CONTENT_X}" y="${ly + 11}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(`· ${issue}`, leftW, 11.5, { measure: m }))}</text>`,
          );
          ly += 17;
        });
      } else if (model.audit.passed) {
        body.push(renderMiniIconSvg('check', CONTENT_X, ly + 1, 13, theme.tones.ok.fg));
        body.push(
          `<text x="${CONTENT_X + 18}" y="${ly + 11.5}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.tones.ok.fg}">${escapeXmlSafe(fitSvgLine(S.posterCleanPassNote, leftW - 20, 11.5, { measure: m }))}</text>`,
        );
        ly += 20;
      }
    }

    // Right column: Delivery Crew with EVERY Agent icon
    body.push(
      `<text x="${rightX}" y="${y + 10}" font-family="${SVG_FONT_MONO}" font-size="9.5" font-weight="600" letter-spacing="1.2" fill="${theme.inkMuted}">${escapeXmlSafe(S.posterEyebrowCrew)}</text>`,
    );
    const crewRes = renderCrewColumnRows(model, rightX, y + 20, rightW, theme, nextUid, defs, m);
    body.push(crewRes.svg);

    const secH = Math.max(ly - y, 20 + crewRes.height);
    body.push(
      `<line x1="${divX}" y1="${y}" x2="${divX}" y2="${y + secH - 4}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
    y += secH + 14;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  } else if (!isHeroCrew && hasCrew) {
    // plan_only 或早停局：安静单行呈现（带 Agent 图标，无空列）
    y += 16;
    const inlineRoles = model.supportRoles;
    const fixedOverhead = inlineRoles.reduce(
      (sum, role, idx) =>
        sum + measure(role.roleLabel, 11, 500, false, m) + 27 + (idx > 0 ? 30 : 0),
      0,
    );
    const perBudget =
      inlineRoles.length > 1
        ? Math.floor((CONTENT_W - fixedOverhead) / inlineRoles.length)
        : CONTENT_W - fixedOverhead;
    let rx = CONTENT_X;
    inlineRoles.forEach((role, idx) => {
      if (idx > 0) {
        body.push(
          `<line x1="${rx}" y1="${y - 2}" x2="${rx}" y2="${y + 13}" stroke="${theme.border}" stroke-width="1"/>`,
        );
        rx += 14;
      }
      const lblW = measure(role.roleLabel, 11, 500, false, m);
      body.push(
        `<text x="${rx}" y="${y + 10}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(role.roleLabel)}</text>`,
      );
      rx += lblW + 8;
      const g = renderEngineGlyphSvg(role.engine, rx, y - 1, 14, theme, nextUid());
      if (g.defs) defs.push(g.defs);
      body.push(g.body);
      rx += 19;
      const nameFit = fitSvgLine(role.displayIdentity, Math.max(70, Math.min(perBudget, CONTENT_X + CONTENT_W - rx)), 11.5, {
        fontWeight: 500,
        measure: m,
      });
      body.push(
        `<text x="${rx}" y="${y + 10}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(nameFit)}</text>`,
      );
      rx += measure(nameFit, 11.5, 500, false, m) + 16;
    });
    y += 28;
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
  }

  // ==================== Zone 7: Monumental KPI Strip + Light-Quiet-Zone QR Colophon ====================
  const hasQr = Boolean(options.qrMatrix && options.qrMatrix.size > 0);
  const qrSize = hasQr ? 64 : 0;
  const kpiAreaW = hasQr ? CONTENT_W - qrSize - 18 : CONTENT_W;
  y += 20;

  const kpis: Array<{
    label: string;
    value: string;
    unit?: string;
    sub?: string;
    subMono?: boolean;
    accent?: boolean;
  }> = [
    {
      label: S.kpiDuration,
      value: model.telemetry.totalDurationText,
      sub: S.kpiDurationSub,
    },
    {
      label: S.kpiTokens,
      value: model.telemetry.totalTokensText,
      sub: model.telemetry.tokenBreakdownText !== '—' ? model.telemetry.tokenBreakdownText : undefined,
      subMono: true,
    },
  ];
  if (!model.telemetry.costHidden) {
    kpis.push({
      label: S.kpiCost,
      value: model.telemetry.totalCostText,
      sub: model.telemetry.secondaryCostText,
      subMono: Boolean(model.telemetry.secondaryCostText?.startsWith('≈')),
      accent: true,
    });
  }
  if (model.telemetry.filesChangedCount && model.telemetry.filesChangedCount > 0) {
    kpis.push({
      label: S.kpiFilesChanged,
      value:
        model.lang === 'zh'
          ? String(model.telemetry.filesChangedCount)
          : S.kpiFilesChangedValue(model.telemetry.filesChangedCount),
      unit: model.lang === 'zh' ? '个' : undefined,
      sub: S.kpiFilesChangedSub,
    });
  }

  // 4 列 + 二维码时给 Token 列留出更宽槽位，避免「↑/↓ · 缓存率 NN%」副行被截断
  const colWidths =
    kpis.length === 4
      ? [0.22, 0.31, 0.27, 0.20].map((r) => kpiAreaW * r)
      : kpis.map(() => kpiAreaW / kpis.length);
  let curKx = CONTENT_X;
  kpis.forEach((kpi, idx) => {
    const colW = colWidths[idx]!;
    const kx = Math.round(curKx);
    curKx += colW;
    body.push(
      `<text x="${kx}" y="${y + 10}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(kpi.label)}</text>`,
    );
    const unitReserve = kpi.unit ? 22 : 0;
    const fittedVal = fitSvgLine(kpi.value, Math.round(colW) - 10 - unitReserve, 22, {
      fontWeight: 700,
      mono: true,
      measure: m,
    });
    const unitSvg = kpi.unit
      ? `<tspan dx="4" font-family="${SVG_FONT_SANS}" font-size="13" font-weight="500" letter-spacing="0" fill="${theme.inkSoft}">${escapeXmlSafe(kpi.unit)}</tspan>`
      : '';
    body.push(
      `<text x="${kx}" y="${y + 39}" font-family="${SVG_FONT_MONO}" font-size="22" font-weight="700" letter-spacing="-0.4" fill="${kpi.accent ? theme.accent : theme.ink}">${escapeXmlSafe(fittedVal)}${unitSvg}</text>`,
    );
    if (kpi.sub) {
      const subFontSize = kpi.subMono ? 8.8 : 10;
      body.push(
        `<text x="${kx}" y="${y + 56}" font-family="${kpi.subMono ? SVG_FONT_MONO : SVG_FONT_SANS}" font-size="${subFontSize}" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(kpi.sub, Math.round(colW) - 4, subFontSize, { mono: kpi.subMono, measure: m }))}</text>`,
      );
    }
  });

  if (hasQr && options.qrMatrix) {
    body.push(
      renderQrMatrixSvg(
        options.qrMatrix,
        CONTENT_X + CONTENT_W - qrSize,
        y - 2,
        qrSize,
        theme.qrFg,
        theme.qrBg,
        theme.qrBorder,
      ),
    );
  }

  y += 74;
  body.push(
    `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );

  // Quiet colophon signature line
  const footMidY = y + 26;
  body.push(renderBrandMarkSvg(CONTENT_X, footMidY - 9, 18, theme.inkMuted));
  const brandX = CONTENT_X + 24;
  const brandW = measure('CyberSlots', 11.5, 600, false, m);
  body.push(
    `<text x="${brandX}" y="${footMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${theme.inkSoft}">CyberSlots</text>`,
  );
  const repoW = measure(CYBERSLOTS_REPO_LABEL, 10.5, 400, true, m);
  const tagX = brandX + brandW + 7;
  const tagBudget = CONTENT_X + CONTENT_W - repoW - tagX - 14;
  if (tagBudget >= 60) {
    body.push(
      `<text x="${tagX.toFixed(1)}" y="${footMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(`· ${S.footerTagline}`, tagBudget, 10.5, { measure: m }))}</text>`,
    );
  }
  body.push(
    `<text x="${CONTENT_X + CONTENT_W}" y="${footMidY + 4}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="400" fill="${theme.inkMuted}">${CYBERSLOTS_REPO_LABEL}</text>`,
  );

  const cardBottom = y + 52;
  const cardH = cardBottom - OUTER_PAD;
  const totalH = cardBottom + OUTER_PAD;

  const shadowId = `${prefix}-card-shadow`;
  const preambleDefs = [
    `<filter id="${shadowId}" x="-6%" y="-6%" width="112%" height="114%">` +
      `<feDropShadow dx="0" dy="8" stdDeviation="16" flood-color="${theme.cardShadow}"/>` +
      `</filter>`,
    ...defs,
  ].join('');

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${totalH}" viewBox="0 0 ${CANVAS_W} ${totalH}">`,
    `<defs>${preambleDefs}</defs>`,
    `<rect width="${CANVAS_W}" height="${totalH}" fill="${theme.outerBg}"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="22" fill="${theme.cardBg}" stroke="${theme.cardBorder}" stroke-width="1" filter="url(#${shadowId})"/>`,
    body.join(''),
    `</svg>`,
  ].join('');

  return { svg, width: CANVAS_W, height: totalH };
}

/** 供测试校验的共享字体常量再导出。 */
export { SVG_FONT_MONO, SVG_FONT_SANS };
