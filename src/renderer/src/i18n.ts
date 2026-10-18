/**
 * i18n — lightweight two-locale dictionary. Components call `useT()`
 * and look up flat keys; the active language lives in settings and
 * switches instantly (no reload).
 *
 * The dictionary is split into per-domain modules (`./domains/*`) and
 * merged here. Cross-domain duplicate keys throw at module load so silent
 * overrides cannot happen. Re-split layout: `node scripts/split-i18n.mjs`.
 */

import type { RaceAdoptStrategy, RaceRole, RaceStage } from '@shared/race';
import { builtinRoleInheritAlias } from '@shared/subagentPresets';
import type { EngineId } from '@shared/types';
import { useChatStore } from './store/chatStore';

import { zh as zhComposer, en as enComposer } from './i18n/domains/composer';
import { zh as zhEngine, en as enEngine } from './i18n/domains/engine';
import { zh as zhFiles, en as enFiles } from './i18n/domains/files';
import { zh as zhMisc, en as enMisc } from './i18n/domains/misc';
import { zh as zhMission, en as enMission } from './i18n/domains/mission';
import { zh as zhOnboarding, en as enOnboarding } from './i18n/domains/onboarding';
import { zh as zhPanels, en as enPanels } from './i18n/domains/panels';
import { zh as zhRace, en as enRace } from './i18n/domains/race';
import { zh as zhScheduled, en as enScheduled } from './i18n/domains/scheduled';
import { zh as zhSettings, en as enSettings } from './i18n/domains/settings';
import { zh as zhShell, en as enShell } from './i18n/domains/shell';
import { zh as zhTranscript, en as enTranscript } from './i18n/domains/transcript';
import { zh as zhUsage, en as enUsage } from './i18n/domains/usage';
import { zh as zhWorkspace, en as enWorkspace } from './i18n/domains/workspace';

const zh = {
  ...zhComposer,
  ...zhEngine,
  ...zhFiles,
  ...zhMisc,
  ...zhMission,
  ...zhOnboarding,
  ...zhPanels,
  ...zhRace,
  ...zhScheduled,
  ...zhSettings,
  ...zhShell,
  ...zhTranscript,
  ...zhUsage,
  ...zhWorkspace,
};

const en: Record<MsgKey, string> = {
  ...enComposer,
  ...enEngine,
  ...enFiles,
  ...enMisc,
  ...enMission,
  ...enOnboarding,
  ...enPanels,
  ...enRace,
  ...enScheduled,
  ...enSettings,
  ...enShell,
  ...enTranscript,
  ...enUsage,
  ...enWorkspace,
};

export type MsgKey = keyof typeof zh;

const DICTS = { zh, en } as const;
type Lang = keyof typeof DICTS;

export type TParams = Record<string, string | number>;

/** Fill `{name}` placeholders; unknown placeholders are left literal. */
function interpolate(str: string, params?: TParams): string {
  if (!params) return str;
  return str.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
}

function lookup(lang: Lang, key: MsgKey, params?: TParams): string {
  return interpolate(DICTS[lang][key] ?? zh[key], params);
}

export function useT(): (key: MsgKey, params?: TParams) => string {
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  return (key, params) => lookup(lang, key, params);
}

/** 当前语言（`@shared/dshPresets` 这类「共享字典 + 语言入参」的展示函数需要）。 */
export function useLang(): Lang {
  return useChatStore((s) => s.settings?.language ?? 'zh');
}

/**
 * Non-hook translate for use outside React (stores, event-time system
 * announcements). Reads the current language synchronously from settings;
 * generated text is NOT retro-translated when the language later changes.
 */
export function translate(key: MsgKey, params?: TParams): string {
  const lang = (useChatStore.getState().settings?.language ?? 'zh') as Lang;
  return lookup(lang, key, params);
}

const ZH_DOMAINS = [zhComposer, zhEngine, zhFiles, zhMisc, zhMission, zhOnboarding, zhPanels, zhRace, zhScheduled, zhSettings, zhShell, zhTranscript, zhUsage, zhWorkspace] as const;
const zhKeys = new Set(Object.keys(zh));
for (const domain of ZH_DOMAINS) {
  for (const key of Object.keys(domain)) {
    if (!zhKeys.has(key)) throw new Error(`i18n duplicate key across domains: ${key}`);
    zhKeys.delete(key);
  }
}
if (zhKeys.size !== 0) throw new Error(`i18n barrel missing keys: ${[...zhKeys].join(', ')}`);

// —— Race enum → dictionary key maps (shared race.ts stays dependency-free,
//    so the enum→label mapping lives here on the renderer side). ——
const RACE_STAGE_KEYS: Record<RaceStage, MsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};
export const raceStageKey = (stage: RaceStage, hasRacerC?: boolean): MsgKey => {
  if (stage === 'planning' && hasRacerC) return 'raceStagePlanningThree';
  return RACE_STAGE_KEYS[stage];
};

const RACE_ROLE_KEYS: Record<RaceRole, MsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};
export const raceRoleKey = (role: RaceRole): MsgKey => RACE_ROLE_KEYS[role];

/** 角色徽标短名键（头像位/成员 chip）。**一律走这里，严禁 `t(raceRoleKey(r)).slice(-1)`** ——
 *  中文全名取末字会得到「者」（执行者）/「计」（审计）这类无意义残字
 *  （2026-09-30 用户报障「『者』是啥，显示不全啊」）。 */
const RACE_ROLE_SHORT_KEYS: Record<RaceRole, MsgKey> = {
  racerA: 'raceRoleShortRacerA',
  racerB: 'raceRoleShortRacerB',
  racerC: 'raceRoleShortRacerC',
  judge: 'raceRoleShortJudge',
  builder: 'raceRoleShortBuilder',
  auditor: 'raceRoleShortAuditor',
  preJudge: 'raceRoleShortPreJudge',
};
export const raceRoleShortKey = (role: RaceRole): MsgKey => RACE_ROLE_SHORT_KEYS[role];

/** agy 额度时间窗名：主进程以「5小时/7天」作为稳定数据标识（chatStore
 *  阈值比较依赖），展示层经此映射本地化；未知窗口名原样透传。 */
export function agyWindowLabel(t: (k: MsgKey, p?: TParams) => string, group: string): string {
  if (group === '5小时') return t('quota5h');
  if (group === '7天') return t('quota7d');
  return group;
}

/** 子代理「不覆盖」档的展示名。omp 的 scout/sonic 落 `@smol`、reviewer 落
 *  `@slow`（源自引擎启动时的默认模型），并不跟随当前主模型 —— 必须如实点出，
 *  否则用户会以为留空即跟随主模型（2026-09-16 用户实拍反馈）。 */
export function subagentInheritLabel(
  t: (k: MsgKey, p?: TParams) => string,
  engine: EngineId | undefined,
  slug: string,
): string {
  const role = builtinRoleInheritAlias(engine, slug);
  return role ? t('subagentInheritUsesRole', { role }) : t('subagentFollowMain');
}

const RACE_ADOPT_KEYS: Record<RaceAdoptStrategy, MsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
};

/** Translated adoption-strategy label; tolerates legacy aOverB/bOverA and unknown values. */
export function adoptStrategyLabel(t: (k: MsgKey, p?: TParams) => string, strategy: string): string {
  if (strategy === 'aOverB') return t('raceAdoptPreferA');
  if (strategy === 'bOverA') return t('raceAdoptPreferB');
  const key = RACE_ADOPT_KEYS[strategy as RaceAdoptStrategy];
  return key ? t(key) : strategy;
}

const ENGINE_HINT_KEYS: Record<EngineId, MsgKey> = {
  codex: 'engineHintCodex',
  opencode: 'engineHintOpencode',
  kimi: 'engineHintKimi',
  omp: 'engineHintOmp',
  antigravity: 'engineHintAntigravity',
  claude: 'engineHintClaude',
  dsh: 'engineHintDsh',
  'omp-rpc': 'engineHintOmpRpc',
};
export const engineHintKey = (engine: EngineId): MsgKey => ENGINE_HINT_KEYS[engine];

/** 引擎悬浮 tooltip 前缀：新建会话胶囊的悬浮提示去掉「主引擎/第N引擎」序号，
 *  设置页引擎总览仍保留完整文案（engineHint* 原文不变）。 */
const ENGINE_HINT_ORDINAL_RE =
  /^(?:主引擎|第[一二三四五六七八九十]引擎|Primary|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth)\s*·\s*/;

export function engineHintTooltip(
  t: (k: MsgKey, p?: TParams) => string,
  engine: EngineId,
): string {
  return t(engineHintKey(engine)).replace(ENGINE_HINT_ORDINAL_RE, '');
}

const ENGINE_PSEUDO_WS_KEYS: Partial<Record<EngineId, MsgKey>> = {
  opencode: 'enginePseudoWsOpencode',
  kimi: 'enginePseudoWsKimi',
  antigravity: 'enginePseudoWsAntigravity',
  dsh: 'enginePseudoWsDsh',
  // **omp-rpc 刻意不在列**（与 omp 同表态）：它是 `omp --mode rpc-ui` 同一二进制，
  // `--add-dir`（可重复）给出原生多根工作区，与旧 omp 一致 —— 真多根引擎不显示
  // 「非原生工作区」琥珀警示（{@link PseudoWorkspaceBadge} 对缺省项返回 null）。
};
export const enginePseudoWsKey = (engine: EngineId): MsgKey | undefined => ENGINE_PSEUDO_WS_KEYS[engine];



