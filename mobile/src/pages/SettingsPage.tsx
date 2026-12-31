/** SettingsPage — 查看 + 修改桌面公开设置（像素级对齐桌面设置页的分段控件/开关/卡片行）。 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, RotateCw } from 'lucide-react';
import { useAutoUpdate } from '../hooks/useAutoUpdate';
import { useScrollRestore } from '../hooks/useScrollRestore';

import { formatBuildTime } from '@shared/dates';
import {
  BUILTIN_SUBAGENT_ROLES,
  builtinAgentSwitchKey,
  builtinRoleInheritAlias,
  engineBuiltinAgents,
  mergedSubagentRoles,
  restoreClaudeSubagentPresets,
} from '@shared/subagentPresets';
import { isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { resolveEngineTargetDefaults } from '@shared/engineTargetDefaults';
import { canonicalizeEngineModelId, canonicalizeEngineModelIds, resolveWireModelGroup } from '@shared/engineModelCatalog';
// 移动端 EngineId 是 string 别名（跨进程协议值不做收窄），@shared 的判定按引擎
// union 收窄 → 调用处显式断言；未知引擎由各函数自身兜底。
import { engineDisplayLabel, filterKnownEngineIds, type EngineId as SharedEngineId } from '@shared/types';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
// 模型选择器条目的单一真源（短名 / provider 分组 / 隐藏过滤 / 当前值兜底）：与对话内
// 模型列表、赛马、定时任务同一份实现（契约 202/455），本页不再自写 `modelOptionOf`。
import { hiddenModelSlugs, hiddenModelsSignature, MODEL_VISIBILITY_SPEC_LIST, mergeWireVisibilityModels, modelOptionsFromWire, modelVisibilitySpec, restoreHiddenVisibilityRows, type ModelOption, type WireModelOption, type WireVisibilityRow } from '@shared/modelCatalog';
import {
  DEFAULT_DEVICE_MONITOR_CONFIG,
  DEVICE_DURATION_MAX_SEC,
  DEVICE_DURATION_MIN_SEC,
  DEVICE_THRESHOLD_MAX_PERCENT,
  DEVICE_THRESHOLD_MIN_PERCENT,
} from '@shared/deviceMetrics';

import { BrandSpinner } from '../components/BrandSpinner';
import { AntigravityAccounts } from '../components/settings/AntigravityAccounts';
import { AntigravityWarmup } from '../components/settings/AntigravityWarmup';
import { XAgentSettings } from '../components/settings/XAgentSettings';
import { SessionLinkSettings } from '../components/settings/SessionLinkSettings';
import { DEFAULT_XAGENT_SETTINGS, sanitizeXAgentSettings } from '@shared/xagent';
import {
  antigravityAccountPoolSupported,
  antigravityMultiAccountSupported,
  type AntigravityAccountPoolSnapshot,
} from '@shared/antigravity';
import { mergeAntigravityWarmupPatch } from '@shared/antigravityWarmup';
import {
  antigravityPoolCatalogSignature,
  readAntigravityPoolCache,
  subscribeAntigravityPoolCache,
} from '@shared/antigravityPoolCache';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EngineIcon } from '../components/EngineIcon';
import { PushDeviceManager } from '../components/PushDeviceManager';
import { InstallCard } from '../components/InstallCard';
import { PushSettings } from '../components/PushSettings';
import { RaceSettingsPanel } from '../components/RaceSettingsPanel';
import { MobileSelect } from '../components/SelectSheet';
import { ModelVisibilitySheet } from '../components/ModelVisibilitySheet';
import { Segmented } from '../components/Segmented';
import { SettingAccordionScope, SettingGroup, SettingRow, Toggle } from '../components/SettingRow';
import { EngineBuiltinAgentsBlock } from '../components/EngineBuiltinAgentsBlock';
import { SubagentApplyStatusLine } from '../components/SubagentApplyStatusLine';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { useThemeStore, type MobileThemeMode } from '../theme';
import { useT, useLocale, type MobileLocale, type MobileMsgKey } from '../i18n';
import { dshPresetDisplay, dshPresetLabel, filterDshPresetsForContext } from '@shared/dshPresets';
// 黑名单增量的合并真源：与主进程 `sanitizeRemotePublicPatch` 用的是**同一份**实现 ——
// 本地乐观投影与服务端必须同口径，否则界面当场与权威值分叉。
import { mergeComposerLayout, type ComposerLayout } from '@shared/composerLayout';
import { setAllVerbose, verboseMasterState } from '@shared/transcriptFold';
import { hiddenModelsDeltaWrite, normalizeBuildChannel, resolveHiddenModelsDeltaPatch, type BuildChannel } from '@shared/remote';
// 手机端自身构建元数据（版本号 / 构建时间 / 构建来源）：设置页「设备」卡片数据源，
// 构建期由 mobile/vite.config.ts 注入。
import { MOBILE_BUILD_INFO } from '../buildInfo';
import type { EngineId, EngineInfo, PublicSettings, PublicSettingsPatch, PublicSTTSettings, RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { useHaptic, haptics } from '../hooks/useHaptic';
import { copyText } from '../services/clipboard';
import { ComposerLayoutSettings } from '../components/settings/ComposerLayoutSettings';
import { PromptsSettings } from '../components/settings/PromptsSettings';
import { readMobileComposerLayout } from './session/useSessionComposerLayout';

function encodeBase64Url(json: string): string {
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}


/** 引擎显示名 —— 直接用 `@shared/types` 的单一真源 `engineDisplayLabel`：
 *  别名安全（宿主仍旧版时 `omp-rpc` 也显示为「Oh My Pi」），未知 id 原样返回。 */

type Category = 'general' | 'appearance' | 'permissions' | 'engines' | 'race' | 'notifications' | 'tools' | 'info';

/** 「设备与主机信息」卡片的行标识（刷新按钮按 id 挂载，不靠 label 文本比对）。 */
type InfoRowId =
  | 'mobileVersion'
  | 'mobileBuildTime'
  | 'hostName'
  | 'desktopVersion'
  | 'desktopBuildTime'
  | 'protocolVersion'
  | 'relayUrl'
  | 'deviceName'
  | 'deviceId';

interface InfoRow {
  id: InfoRowId;
  label: string;
  value: string;
  /** 构建来源徽标文案（本地构建 / Release）；无来源时为空串，不渲染徽标。 */
  channel?: string;
}

/** 引擎目录 RPC 显式超时：桌面侧要探 opencode/dsh 目录并 spawn `omp models --json`，
 *  实测 4–46s，吃默认 20s 会被砍掉（同 RPC 的 CronSheet/RaceFireSheet 都写了 30s）。 */
const CATALOG_TIMEOUT_MS = 60_000;

interface CategoryItem {
  id: Category;
  key: MobileMsgKey;
}

/**
 * 浏览状态 soft keep-alive（模块级）：本页挂在 `App.tsx` 的 `<div key={route.page}>`
 * 下，路由离开时**整组件卸载**（与桌面端常驻 App 树不同），useState 全丢 —— 故
 * 「上次停在哪个分类、滚到哪」必须存在组件外，返回设置页才能回到离开前的位置。
 * 与首页 `HomePage.homeSavedScroll` 同款做法（同样的重挂载场景）。
 */
let savedCategory: Category = 'general';
/** 各分类各自的滚动位置 —— 切分类再切回来也不丢（按分类分桶）。 */
const savedScrollByCategory = new Map<Category, number>();

/** 测试用：清空模块级浏览状态（对齐 `clearCreateCacheForTest` 口径）。
 *  刻意提供 —— 首页那个 `homeSavedScroll` 没有 reset 导出，已让同进程内的
 *  多个测试文件互相污染；本处不留同样的坑。 */
export function resetSettingsBrowseStateForTest(): void {
  savedCategory = 'general';
  savedScrollByCategory.clear();
}

const CATEGORIES: CategoryItem[] = [
  { id: 'general', key: 'catGeneral' },
  { id: 'appearance', key: 'catAppearance' },
  { id: 'permissions', key: 'catPermissions' },
  { id: 'engines', key: 'catEngines' },
  { id: 'race', key: 'settingsRace' },
  { id: 'notifications', key: 'catNotifications' },
  { id: 'tools', key: 'catTools' },
  { id: 'info', key: 'catDevice' },
];

/** 收敛浏览状态到合法页签：`Category` 联合若新增了成员却漏写进 `CATEGORIES`（漂移），
 *  回贴时落到无效值会整页空白无高亮；统一收敛回通用页兜底。 */
function resolveSavedCategory(id: Category): Category {
  return CATEGORIES.some((c) => c.id === id) ? id : 'general';
}

export function applyPublicSettingsPatch(prev: PublicSettings, patch: PublicSettingsPatch): PublicSettings {
  // 与服务端共用权威 delta resolver：命令字段先合并并剥离，绝不污染本地 settings。
  const resolvedPatch = resolveHiddenModelsDeltaPatch(prev, patch);
  const { race: racePatch, xagent: xagentPatch, sessionLink: sessionLinkPatch, composerLayout: composerLayoutPatch, ...plain } = resolvedPatch;
  // engineDefaults 本地乐观投影：**刻意与服务端 sanitize 口径相反** —— 这里必须保留显式空串
  // （'' = 清空信号，JSON 会丢 undefined，用 undefined 表达清空会被服务端当作「未提供」保留旧值）；
  // 而 @shared/engineDefaults 的 mergeEngineDefaultsPatch 是服务端 sanitize（空串 = 删除字段回落引擎默认）。
  // 二者语义不同（复用准入两问第一问不成立），故不合并，勿改成共享实现（详见 AGENTS.md 复用契约）。
  const engineDefaults = { ...(prev.engineDefaults ?? {}) };
  if (patch.engineDefaults) {
    for (const [engine, entry] of Object.entries(patch.engineDefaults)) {
      if (!entry) continue;
      engineDefaults[engine as EngineId] = { ...engineDefaults[engine as EngineId], ...entry };
    }
  }
  // subagentRoles 与 engineDefaults 同理：**按引擎合并，绝不整表替换** ——
  // 手机端只提交被改引擎那一条，整表 spread 会把另外几个引擎刚调好的角色覆盖掉
  //（跨端设置增量合并契约）。
  const subagentRoles = { ...(prev.subagentRoles ?? {}) };
  if (patch.subagentRoles) {
    for (const [engine, roles] of Object.entries(patch.subagentRoles)) {
      if (!roles) continue;
      subagentRoles[engine as EngineId] = roles;
    }
  }
  // builtinAgentSwitches（引擎内置代理的进程级 env 开关）与上面两者相反：**整体覆盖是
  // 刻意语义** —— 勾选集即全集，取消勾选必须从集合里移除；桌面 sanitize 只收台账登记键、
  // 空集收敛回 undefined，故这里不合并，交给顶层 spread 原样投影。
  //
  // composerLayout 是「设备 × 引擎 × 动作」稀疏档案：必须用共享 merge 做增量，
  // 顶层 spread 会把另外几台设备/引擎刚调好的位置整段覆盖。
  const composerLayout: ComposerLayout | undefined =
    composerLayoutPatch !== undefined
      ? mergeComposerLayout(readMobileComposerLayout(prev), composerLayoutPatch)
      : readMobileComposerLayout(prev);
  const stt: PublicSTTSettings | undefined = patch.stt
    ? {
        enabled: patch.stt.enabled ?? prev.stt?.enabled ?? false,
        provider: patch.stt.provider ?? prev.stt?.provider ?? 'tencent-asr',
        languageCodes: patch.stt.languageCodes ?? prev.stt?.languageCodes ?? [],
        customVocabulary: patch.stt.customVocabulary ?? prev.stt?.customVocabulary ?? [],
        ...(patch.stt.vertex || prev.stt?.vertex
          ? {
              vertex: {
                projectId: patch.stt.vertex?.projectId ?? prev.stt?.vertex?.projectId ?? '',
                location: patch.stt.vertex?.location ?? prev.stt?.vertex?.location ?? 'global',
                clientEmail: patch.stt.vertex?.clientEmail ?? prev.stt?.vertex?.clientEmail ?? '',
                // 私钥不下发：只回传「是否已配置」布尔，与腾讯云 hasSecretKey 同口径
                hasPrivateKey: patch.stt.vertex?.privateKey ? true : (prev.stt?.vertex?.hasPrivateKey ?? false),
              },
            }
          : {}),
        ...(patch.stt.tencentAsr || prev.stt?.tencentAsr
          ? {
              tencentAsr: {
                secretId: patch.stt.tencentAsr?.secretId ?? prev.stt?.tencentAsr?.secretId ?? '',
                hasSecretKey: patch.stt.tencentAsr?.secretKey ? true : (prev.stt?.tencentAsr?.hasSecretKey ?? false),
                appId: patch.stt.tencentAsr?.appId ?? prev.stt?.tencentAsr?.appId ?? '',
                engineModelType: patch.stt.tencentAsr?.engineModelType ?? prev.stt?.tencentAsr?.engineModelType ?? '16k_zh_large',
                hotwordId: patch.stt.tencentAsr?.hotwordId ?? prev.stt?.tencentAsr?.hotwordId,
              },
            }
          : {}),
      }
    : prev.stt;
  const race: PublicSettings['race'] = prev.race && racePatch
    ? {
        ...prev.race,
        enableRacerC: racePatch.enableRacerC ?? prev.race.enableRacerC,
        defaultPreJudgeMode: racePatch.defaultPreJudgeMode ?? prev.race.defaultPreJudgeMode,
        defaultDesignateStrategy:
          racePatch.defaultDesignateStrategy === null
            ? undefined
            : (racePatch.defaultDesignateStrategy ?? prev.race.defaultDesignateStrategy),
        roles: { ...prev.race.roles },
      }
    : prev.race;
  if (race && racePatch?.roles) {
    for (const [role, entry] of Object.entries(racePatch.roles)) {
      if (!entry) continue;
      const key = role as keyof typeof race.roles;
      const current = race.roles[key] ?? { engine: 'codex' as const, modelId: '', effort: '' };
      const merged = { ...current, ...entry };
      const preset = sanitizeRaceRoleAgentPreset(role, merged.engine, merged.agentPreset);
      if (preset) merged.agentPreset = preset;
      else delete merged.agentPreset;
      race.roles[key] = merged;
    }
  }
  return {
    ...prev,
    ...plain,
    notifications: patch.notifications ? { ...prev.notifications, ...patch.notifications } : prev.notifications,
    // errorRetry 是嵌套对象且 patch 允许部分字段 → 显式深合并（否则回落到部分形态）。
    errorRetry: patch.errorRetry
      ? {
          enabled: patch.errorRetry.enabled ?? prev.errorRetry?.enabled ?? false,
          maxAttempts: patch.errorRetry.maxAttempts ?? prev.errorRetry?.maxAttempts ?? 3,
          ...((patch.errorRetry.rateLimitPolicy ?? prev.errorRetry?.rateLimitPolicy) !== undefined
            ? { rateLimitPolicy: patch.errorRetry.rateLimitPolicy ?? prev.errorRetry?.rateLimitPolicy }
            : {}),
        }
      : prev.errorRetry,
    deviceMonitor: patch.deviceMonitor
      ? {
          thresholdPercent:
            patch.deviceMonitor.thresholdPercent ??
            prev.deviceMonitor?.thresholdPercent ??
            DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
          minDurationSec:
            patch.deviceMonitor.minDurationSec ??
            prev.deviceMonitor?.minDurationSec ??
            DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
        }
      : prev.deviceMonitor,
    browserUse: patch.browserUse ? { ...prev.browserUse, ...patch.browserUse } : prev.browserUse,
    antigravityWarmup: patch.antigravityWarmup
      ? mergeAntigravityWarmupPatch(prev.antigravityWarmup, patch.antigravityWarmup)
      : prev.antigravityWarmup,
    xagent: xagentPatch
      ? sanitizeXAgentSettings({ ...(prev.xagent ?? DEFAULT_XAGENT_SETTINGS), ...xagentPatch })
      : prev.xagent,
    sessionLink: sessionLinkPatch
      ? { ...(prev.sessionLink ?? {}), ...sessionLinkPatch } as PublicSettings['sessionLink']
      : prev.sessionLink,
    stt,
    race,
    engineDefaults,
    subagentRoles,
    ...(composerLayout !== undefined ? { composerLayout } : {}),
  };
}

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5 first:mt-1">
      <div className="mb-2 px-1 text-[12px] font-semibold text-ink-soft">
        {title}
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

/** 子代理角色（引擎级作用域）：只提供模型覆盖，其余字段原样回传不丢。
 *  与桌面同源 —— 内置角色清单与「不覆盖」真值语义都来自 @shared，不另立一份。 */
function SubagentRolesSection({
  engine,
  models,
  visibilityRows,
  modelsAvailable,
  commit,
  modelLabels,
}: {
  engine: EngineId;
  models: readonly WireModelOption[];
  visibilityRows?: readonly WireVisibilityRow[];
  modelsAvailable: boolean;
  commit: (patch: PublicSettingsPatch) => void;
  modelLabels?: Record<string, string>;
}): JSX.Element | null {
  const t = useT();
  const [locale] = useLocale();
  const settings = useRemoteStore((s) => s.settings);
  const [restoring, setRestoring] = useState(false);
  const restoringRef = useRef(false);
  const canRestoreDefaults = !!subagentCapability(engine)?.hasDefaultPresets;
  const rows = useMemo(
    () => mergedSubagentRoles(engine, settings?.subagentRoles?.[engine]),
    [engine, settings?.subagentRoles],
  );
  if (rows.length === 0 && !canRestoreDefaults) return null;
  const restorePresets = async (): Promise<void> => {
    if (!canRestoreDefaults || restoringRef.current) return;
    const current = useRemoteStore.getState();
    if (!current.settings || current.settings.subagentRoles?.claude?.length) return;
    restoringRef.current = true;
    setRestoring(true);
    try {
      // 不走乐观 commit：只有服务端确认后的 settings 才展示角色；失败沿用 store 的提示与对账。
      await current.updateSettings({ subagentRoles: { claude: restoreClaudeSubagentPresets([], locale) } });
    } finally {
      restoringRef.current = false;
      setRestoring(false);
    }
  };
  /** 该角色是否是某条已启用接管的来源（是则它不再单独注册，卡面改用原生名）——与桌面
   *  SettingsSubagents.takeoverNativeFor 同款判定，不另立一份。 */
  const takeoverNativeFor = (roleSlug: string): string | undefined =>
    engineBuiltinAgents(engine).find(
      (a) => a.takeover?.appRoleSlug === roleSlug && (settings?.builtinAgentTakeovers ?? []).includes(builtinAgentSwitchKey(engine, a.id)),
    )?.id;
  const scope = subagentCapability(engine)?.scope;
  /** 候选 = 主模型目录 ∩ 角色模型合法槽位：claude 的 'default'（跟随登录）只是
   *  主模型选择器槽位，写进 AgentDefinition 会被引擎拒绝 —— 判定单一真源在
   *  @shared/subagentCapabilities，与桌面 Composer / SettingsSubagents 同口径。
   *  条目派生（短名 + provider 组头）走共享 `modelOptionsFromWire`，哨兵 `inherit`
   *  恒在首位（`withCurrent` 位置规则）。 */
  const subagentModelEntries: WireModelOption[] = models.filter((m) =>
    isValidSubagentModel(engine as SharedEngineId, m.value),
  );
  const inheritLabelFor = (slug: string): string => {
    const alias = builtinRoleInheritAlias(engine, slug);
    return alias ? t('subagentInheritUsesRole', { role: alias }) : t('subagentFollowMain');
  };
  /** 当前角色模型即使被隐藏也保留：目录已被服务端按展示黑名单过滤，缺了它选择器
   *  只剩「引擎默认」，用户既看不到原模型也无法改回（与模型选择器同口径）。 */
  const optionsFor = (slug: string, current: string): ModelOption[] =>
    modelOptionsFromWire(
      [{ value: 'inherit', label: inheritLabelFor(slug) }, ...subagentModelEntries],
      {
        current,
        hidden: hiddenModelSlugs(settings, engine),
        sentinelValue: 'inherit',
        visibilityRows,
        resolveGroup: (value) => resolveWireModelGroup(engine, value),
      },
    );
  /** 只有**内置** slug 才允许在「不覆盖」时被折掉（存储只留真覆盖，其余由
   *  mergedSubagentRoles 用内置默认补回）；自定义角色任何情况都不折。 */
  const builtinSlugs = new Set((BUILTIN_SUBAGENT_ROLES[engine as SharedEngineId] ?? []).map((r) => r.slug));
  /** 只改被点角色的 model，**以已存表为基准**（不是 mergedSubagentRoles 的合并行）：
   *  命中已存角色 → 只换 model，prompt/tools 等字段原样保留；未命中（内置角色首次
   *  覆盖）→ 落下那一行（{...row, model}）。拿合并行当基准再按 inherit 过滤，会把
   *  claude 的自定义角色（默认 inherit 的预设）整条删掉，连 prompt/tools 一起永久丢失。 */
  const setModel = (slug: string, model: string): void => {
    const stored = settings?.subagentRoles?.[engine] ?? [];
    const next = (
      stored.some((r) => r.slug === slug)
        ? stored.map((r) => (r.slug === slug ? { ...r, model } : r))
        : [...stored, ...rows.filter((r) => r.slug === slug).map((r) => ({ ...r, model }))]
    ).filter((r) => !(r.model === 'inherit' && builtinSlugs.has(r.slug)));
    commit({ subagentRoles: { [engine]: next } as PublicSettingsPatch['subagentRoles'] });
  };
  return (
    <Section title={t('subagentSection')}>
      {scope === 'global' && (
        <p className="mb-1 px-1 text-[11.5px] leading-relaxed text-ink-faint">{t('subagentScopeEngineHint')}</p>
      )}
      {/* 引擎内置代理：模型策略只读台账（claude 才有），块内唯一可改项是引擎侧 env 开关；
         写入复用本页设置保存通道（与角色模型覆盖同一条 commit → settings.update）。 */}
      <EngineBuiltinAgentsBlock engine={engine} commit={commit} modelLabels={modelLabels} />
      {rows.length === 0 && (
        <SettingGroup>
          <div className="space-y-3 px-4 py-3">
            <p className="text-[12px] leading-relaxed text-ink-faint">{t('subagentEmpty')}</p>
            <button
              type="button"
              disabled={restoring}
              onClick={() => void restorePresets()}
              className="flex items-center gap-2 rounded-xl bg-bg-active px-3 py-2 text-[12px] font-medium text-ink transition active:scale-[0.98] disabled:opacity-50"
            >
              {restoring && <BrandSpinner size={14} />}
              {t('subagentRestorePresets')}
            </button>
          </div>
        </SettingGroup>
      )}
      <SettingGroup>
        {rows.map((r) => (
          <SettingRow
            key={r.slug}
            label={r.displayName}
            subtitle={(() => {
              const native = takeoverNativeFor(r.slug);
              return (
                <>
                  {r.slug}
                  {native && (
                    <span className="ml-1.5 inline-block rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                      {t('subagentRoleTakenOver', { agent: native })}
                    </span>
                  )}
                </>
              );
            })()}
          >
            <MobileSelect
              title={r.displayName}
              value={r.model}
              disabled={!modelsAvailable || restoring}
              options={optionsFor(r.slug, r.model)}
              onChange={(model) => setModel(r.slug, model)}
              placeholder={inheritLabelFor(r.slug)}
              className="max-w-[190px]"
              listStyle="model"
            />
          </SettingRow>
        ))}
      </SettingGroup>
      {/* 生效进度：codex 改动要等本引擎的对话收尾才挂起换配置（claude 热下发、
          opencode/kimi 等共享 server 换代，都在主进程算好后推过来）。 */}
      <SubagentApplyStatusLine engine={engine} />
    </Section>
  );
}

function KimiSubagentSection({
  models,
  visibilityRows,
}: {
  models: readonly WireModelOption[];
  visibilityRows?: readonly WireVisibilityRow[];
}): JSX.Element {
  const t = useT();
  const cfg = useRemoteStore((s) => s.settings?.kimiSubagentModel);
  const settings = useRemoteStore((s) => s.settings);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const model = cfg?.model ?? 'inherit';
  // 候选项与写入入口**同源同口径**（@shared/subagentCapabilities）：kimi 的值是用户自定义
  // 别名，语法与逐角色引擎的模型 id 不同（实测含空格/斜杠的 `GLM 5.3`、`wb/deepseek-flash`）。
  // 两端各写一份正则的后果就是「下拉给得出、主进程存不下」→ RPC -32602 →「设置保存失败」。
  //
  // 条目派生走共享 `modelOptionsFromWire`（短名 + provider 组头 + 当前值兜底）：
  // 此前这里直接把 wire 条目塞进 options，同一份 kimi 目录在「引擎默认 / 子代理角色」
  // 两个入口有组头、在本入口却是平铺长名（2026-10-28 用户实测「没应用统一组件」）。
  // 哨兵 `inherit` 恒在首位；当前已存别名即使不在目录里，也由 `withCurrent` 补在其后。
  const options = modelOptionsFromWire(
    [
      { value: 'inherit', label: t('subagentFollowMain') },
      ...models.filter((m) => m.value !== 'inherit' && isValidSubagentModel('kimi', m.value)),
    ],
    {
      current: model,
      hidden: hiddenModelSlugs(settings, 'kimi'),
      sentinelValue: 'inherit',
      ...(visibilityRows ? { visibilityRows } : {}),
      resolveGroup: (value) => resolveWireModelGroup('kimi', value),
    },
  );
  const save = async (patch: Partial<NonNullable<PublicSettings['kimiSubagentModel']>>): Promise<void> => {
    const current = useRemoteStore.getState();
    const latest = current.settings?.kimiSubagentModel;
    if (!latest || savingRef.current) return;
    const next = { ...latest, ...patch };
    if (next.model === 'inherit') next.force = false;
    savingRef.current = true;
    setSaving(true);
    try {
      await current.updateSettings({ kimiSubagentModel: next });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return (
    <Section title={t('kimiSubagentTitle')}>
      {!cfg && <p className="px-1 text-[11.5px] text-warn">{t('kimiSubagentUpgrade')}</p>}
      <SettingGroup>
        <SettingRow label={t('subagentModels')} hint={t('kimiSubagentHint')}>
          <MobileSelect title={t('subagentModels')} value={model} options={options} disabled={!cfg || saving}
            onChange={(value) => void save({ model: value })} className="max-w-[190px]" listStyle="model" />
        </SettingRow>
        <SettingRow label={t('kimiSubagentForce')}>
          <Toggle checked={model !== 'inherit' && cfg?.force === true} disabled={!cfg || saving || model === 'inherit'}
            onChange={(force) => void save({ force })} />
        </SettingRow>
      </SettingGroup>
      {saving && <BrandSpinner size={14} />}
      {/* 生效进度：还在跑的 kimi 会话挡着 KAP server 换代；外部实例接管则明确说未应用。 */}
      <SubagentApplyStatusLine engine="kimi" />
    </Section>
  );
}

/** 「详细过程（CLI 风格）」· 手机端独立开关（总开关 + 逐引擎；整行可点）。
 *
 *  字段 `mobileVerboseTranscript` 由桌面投影**恒下发**：`undefined` = 桌面版本旧、
 *  不支持该功能（整卡不渲染，见调用点）；`{}` = 支持且当前全关。
 *  折叠判据真源在 `@shared/transcriptFold`（与桌面同一份）。 */
function VerboseTranscriptSection({
  map,
  engines,
  commit,
}: {
  map: Partial<Record<string, boolean>>;
  engines: SharedEngineId[];
  commit: (patch: PublicSettingsPatch) => void;
}): JSX.Element {
  const t = useT();
  const master = verboseMasterState(map, engines);
  const applyAll = (on: boolean): void => {
    commit({ mobileVerboseTranscript: setAllVerbose(engines, on) });
  };
  const applyEngine = (engine: SharedEngineId, on: boolean): void => {
    commit({ mobileVerboseTranscript: { ...map, [engine]: on } });
  };
  /** 整行可点（触屏热区）：内层控件热区自行 stopPropagation，避免一次点击拨两次。 */
  const hitArea = (activate: () => void, key: string, row: ReactNode): JSX.Element => (
    <div
      key={key}
      role="button"
      tabIndex={0}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        activate();
      }}
      className="transition active:bg-bg-hover/60"
    >
      {row}
    </div>
  );
  const control = (engine: SharedEngineId | undefined, checked: boolean, onChange: (v: boolean) => void, aria: string): JSX.Element => (
    <span
      className="flex items-center gap-2"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {engine && <EngineIcon engine={engine} size={14} />}
      <Toggle checked={checked} onChange={onChange} ariaLabel={aria} />
    </span>
  );

  return (
    <Section title={t('verboseTranscriptTitle')}>
      <p className="mb-2 px-1 text-[11.5px] leading-5 text-ink-faint">{t('verboseTranscriptHint')}</p>
      <SettingGroup>
        {hitArea(
          () => applyAll(!master.all),
          '__all__',
          <SettingRow
            label={t('verboseTranscriptAllEngines')}
            subtitle={t('verboseTranscriptMasterCount', { on: master.on, total: master.total })}
          >
            {control(undefined, master.all, applyAll, t('verboseTranscriptAllEngines'))}
          </SettingRow>,
        )}
        {engines.map((engine) =>
          hitArea(
            () => applyEngine(engine, map[engine] !== true),
            engine,
            <SettingRow label={engineDisplayLabel(engine)}>
              {control(engine, map[engine] === true, (on) => applyEngine(engine, on), engineDisplayLabel(engine))}
            </SettingRow>,
          ),
        )}
      </SettingGroup>
    </Section>
  );
}

function NumberField({
  value,
  onCommit,
  min,
  max,
  decimals = 0,
}: {
  value: number;
  onCommit: (next: number) => void;
  min: number;
  max: number;
  /** 小数位（汇率等；默认 0 = 整数）。 */
  decimals?: number;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const raw = draft.trim();
    const n = Number(raw);
    const factor = 10 ** decimals;
    const next =
      raw !== '' && Number.isFinite(n)
        ? Math.max(min, Math.min(max, Math.round(n * factor) / factor))
        : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      value={draft}
      inputMode={decimals > 0 ? 'decimal' : 'numeric'}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
      className="w-20 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-right font-mono text-[12.5px] text-ink outline-none transition focus:ring-1 focus:ring-accent"
    />
  );
}

export default function SettingsPage({ focusEngine }: { focusEngine?: string } = {}): JSX.Element {
  const t = useT();
  const [currentLocale, setLocale] = useLocale();
  const themeMode = useThemeStore((s) => s.themeMode);
  const setThemeMode = useThemeStore((s) => s.setThemeMode);

  const { enabled: hapticEnabled, setEnabled: setHapticEnabled, selection: hapticSelection } = useHaptic();
  const deviceName = useRemoteStore((s) => s.deviceName);
  const deviceId = useRemoteStore((s) => s.deviceId);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const relayCandidates = useRemoteStore((s) => s.relayCandidates);
  const switchRelay = useRemoteStore((s) => s.switchRelay);
  const hostId = useRemoteStore((s) => s.hostId);
  const hostInfo = useRemoteStore((s) => s.hostInfo);
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  const showToast = useRemoteStore((s) => s.showToast);
  const unpair = useRemoteStore((s) => s.unpair);
  const updateSettings = useRemoteStore((s) => s.updateSettings);
  const [copying, setCopying] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const { checking, checkNow } = useAutoUpdate();
  const [pushRefreshKey, setPushRefreshKey] = useState(0);
  // 初值吃模块级记忆：返回设置页回到离开前停留的分类（soft keep-alive，见模块顶部注释）。
  // 深链（如会话内「去引擎设置修改」）在**初值**就落到引擎页 —— 若等 effect 再改，
  // 首帧会先画出旧分类页与旧滚动位置、下一帧才切走（可见地闪一下）。
  const [category, setCategory] = useState<Category>(focusEngine ? 'engines' : resolveSavedCategory(savedCategory));
  const [selectedEngine, setSelectedEngine] = useState<string>(focusEngine ?? filterKnownEngineIds(settings?.engineOrder ?? [])[0] ?? 'codex');
  // 引擎页两处列表（排序行 / 默认模型胶囊）同源收敛：旧宿主投影的已退役 id
  // 字形与展示名都已删除，留着就是「原始 id + 空白图标」的幽灵行（契约 447）。
  // 排序提交也以收敛后的顺序为基，重排一次即顺带把幽灵 id 清出设置。
  const engineOrder = useMemo(() => filterKnownEngineIds(settings?.engineOrder ?? []), [settings?.engineOrder]);
  // 滚动容器 ref + 跨重挂载回贴（契约 220：onScroll 记账 / layout 同拍写回 /
  // 异步内容长高持续重贴 / 值对账区分程序化回贴与用户滚动）。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /** 深链重置版本：同一分类内再次深链时也要重新回贴到顶部。 */
  const [scrollRestoreNonce, setScrollRestoreNonce] = useState(0);
  // 深链是「带着目的进来」→ 引擎页旧记忆位置作废、从头看（否则落在半截）。
  // 初值分支已在 useState 里落到 engines，这里处理**挂载后 prop 变化**（同一实例内
  // 再次深链），并显式失效该分类记忆；回贴由 useScrollRestore 统一兑现。
  useEffect(() => {
    if (!focusEngine) return;
    savedScrollByCategory.delete('engines');
    setSelectedEngine(focusEngine);
    setCategory('engines');
    setScrollRestoreNonce((n) => n + 1);
  }, [focusEngine]);
  // 分类变化即记账（含用户点分类、深链改分类）；重挂载时初值来自 savedCategory，故此处
  // 只在真实切换时写，首帧渲染不会把初值又写一遍（写了也是同值，无副作用）。
  useEffect(() => {
    savedCategory = category;
  }, [category]);
  const handleScroll = useScrollRestore(
    scrollerRef,
    focusEngine && scrollRestoreNonce === 0 ? 0 : (savedScrollByCategory.get(category) ?? 0),
    (top) => savedScrollByCategory.set(category, top),
    [category, scrollRestoreNonce],
  );
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [raceEngines, setRaceEngines] = useState<EngineInfo[]>([]);
  // 「下一次目录请求是否由重试触发」的一次性意图（ref）+ 非空计数（驱动 effect）：
  // 不能用 `retry > 0` 恒真 —— 置位后无复位路径，用户点过一次重试后本页每次进入
  // 「引擎」分类都会绕开桌面聚合缓存，反而让某引擎挂掉的机器反复重付段预算。
  const catalogRefreshRef = useRef(false);
  const [catalogRetry, setCatalogRetry] = useState(0);
  const hiddenModelsSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (!settings) return;
    const signature = hiddenModelsSignature(settings);
    if (hiddenModelsSigRef.current === null) {
      hiddenModelsSigRef.current = signature;
      return;
    }
    if (hiddenModelsSigRef.current === signature) return;
    hiddenModelsSigRef.current = signature;
    if (category === 'engines' || category === 'race') setCatalogRetry((n) => n + 1);
  }, [settings, category]);
  /** 模型展示管理抽屉（由引擎 manifest 声明能力）。 */
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const [antigravityPool, setAntigravityPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() =>
    readAntigravityPoolCache(client.call),
  );
  const catalogLoadedRef = useRef(false);
  useEffect(() => {
    if (category !== 'engines' && category !== 'race') return;
    const cached = readAntigravityPoolCache(client.call);
    if (cached) setAntigravityPool(cached);
    return subscribeAntigravityPoolCache(client.call, setAntigravityPool);
  }, [category]);
  const agyPoolCatalogSig = antigravityPoolCatalogSignature(antigravityPool);
  const agyPoolInvalidationRev = antigravityPool?.invalidatedCatalogScopes ? (antigravityPool.revision ?? -1) : 0;
  const prevAgyPoolCatalogSig = useRef(agyPoolCatalogSig);
  const prevAgyPoolInvalidationRev = useRef(agyPoolInvalidationRev);
  useEffect(() => {
    if (!agyPoolCatalogSig) return;
    if (!prevAgyPoolCatalogSig.current) {
      prevAgyPoolCatalogSig.current = agyPoolCatalogSig;
      if (agyPoolInvalidationRev !== 0) prevAgyPoolInvalidationRev.current = agyPoolInvalidationRev;
      // 若在 race 页签或非 Antigravity 引擎页签已先拉完 catalog 后才首次收到账号池变更推送，
      // 或首次推送本身携带主进程权威作废标记（此时首拉可能已在途拿到旧数据），不得吞掉这次变更
      if (!catalogLoadedRef.current && agyPoolInvalidationRev === 0) return;
      setCatalogRetry((n) => n + 1);
      return;
    }
    const sigChanged = prevAgyPoolCatalogSig.current !== agyPoolCatalogSig;
    const invTriggered = agyPoolInvalidationRev !== 0 && prevAgyPoolInvalidationRev.current !== agyPoolInvalidationRev;
    if (!sigChanged && !invTriggered) return;
    prevAgyPoolCatalogSig.current = agyPoolCatalogSig;
    if (agyPoolInvalidationRev !== 0) prevAgyPoolInvalidationRev.current = agyPoolInvalidationRev;
    // 桌面主进程已同步作废 engineCatalogCache：此处走常规拉取（不传 refresh:true 避免全引擎重探风暴）
    setCatalogRetry((n) => n + 1);
  }, [agyPoolCatalogSig, agyPoolInvalidationRev]);
  const prevConnStateRef = useRef(connState);
  useEffect(() => {
    const prev = prevConnStateRef.current;
    prevConnStateRef.current = connState;
    if (prev !== 'ready' && connState === 'ready' && (category === 'engines' || category === 'race')) {
      setCatalogRetry((n) => n + 1);
    }
  }, [connState, category]);
  const commit = (patch: PublicSettingsPatch): void => {
    const hiddenModelsWrite = MODEL_VISIBILITY_SPEC_LIST.some((spec) => patch[spec.deltaField] !== undefined);
    const nextSettings = settings ? applyPublicSettingsPatch(settings, patch) : undefined;
    if (nextSettings) {
      if (hiddenModelsWrite) hiddenModelsSigRef.current = hiddenModelsSignature(nextSettings);
      useRemoteStore.setState({ settings: nextSettings });
    }
    if (hiddenModelsWrite) {
      void Promise.resolve(updateSettings(patch))
        .then(() => setCatalogRetry((n) => n + 1))
        .catch(() => undefined);
      return;
    }
    void updateSettings(patch);
  };

  const channelLabel = (channel: BuildChannel | null): string =>
    channel === 'release' ? t('buildChannelRelease') : channel === 'local' ? t('buildChannelLocal') : '';
  const versionLabel = (version: string | undefined): string =>
    version ? (version.startsWith('v') ? version : `v${version}`) : '';
  const rows: InfoRow[] = [
    {
      id: 'mobileVersion',
      label: t('mobileVersion'),
      value: versionLabel(MOBILE_BUILD_INFO.version),
      channel: channelLabel(MOBILE_BUILD_INFO.channel),
    },
    { id: 'mobileBuildTime', label: t('mobileBuildTime'), value: formatBuildTime(MOBILE_BUILD_INFO.buildAt) },
    { id: 'hostName', label: t('hostName'), value: hostInfo?.hostName ?? '' },
    {
      id: 'desktopVersion',
      label: t('desktopVersion'),
      value: versionLabel(hostInfo?.appVersion),
      channel: channelLabel(normalizeBuildChannel(hostInfo?.channel)),
    },
    // 旧桌面不下发构建时间 → 整行不渲染（留一行空白会让人以为「桌面没构建过」）。
    ...(hostInfo?.buildAt
      ? [{ id: 'desktopBuildTime' as const, label: t('desktopBuildTime'), value: formatBuildTime(hostInfo.buildAt) }]
      : []),
    { id: 'protocolVersion', label: t('protocolVersion'), value: String(settings ? 1 : '') },
    { id: 'relayUrl', label: t('relayUrlText'), value: relayUrl },
    { id: 'deviceName', label: t('deviceNameText'), value: deviceName },
    { id: 'deviceId', label: t('deviceIdText'), value: deviceId || '' },
  ];

  const copyTransferCode = async (): Promise<void> => {
    if (connState !== 'ready' || !client.isConnected()) {
      showToast(t('connDisconnected'));
      return;
    }
    setCopying(true);
    try {
      const r = await client.call<{ ticket: string; expiresAt: number }>('device.createTransfer', {}, 20_000);
      const code = `cyberslots-transfer:v1:${encodeBase64Url(JSON.stringify({ v: 1, relay: relayUrl, ...(relayCandidates.length ? { relays: relayCandidates } : {}), hostId, ticket: r.ticket, expiresAt: r.expiresAt }))}`;
      if (!(await copyText(code))) throw new Error('clipboard unavailable');
      showToast(t('copied'));
    } catch {
      showToast(t('failed'));
    } finally {
      setCopying(false);
    }
  };

  useEffect(() => {
    if (category !== 'engines' && category !== 'race') return;
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(false);
    // 一次响应已含全部引擎 + 档位，切换引擎 chip 不必重拉（目录探测是秒级重操作）。
    // 重试带 refresh 绕开桌面聚合缓存：段级失败（如某引擎启动失败）时若仍走缓存，
    // 60s 内重试永远得到同一份缺段目录。**首次不带** —— 首次也带就等于永不命中该缓存。
    const wantRefresh = catalogRefreshRef.current;
    catalogRefreshRef.current = false;
    const catalogRequest = client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', wantRefresh ? { refresh: true } : {}, CATALOG_TIMEOUT_MS)
      .then((c) => {
        if (!cancelled) {
          catalogLoadedRef.current = true;
          setCatalog(c);
        }
      });
    const enginesRequest = category === 'race'
      ? client.call<EngineInfo[]>('engine.listAvailable', wantRefresh ? { force: true } : {}, 30_000).then((list) => {
          if (!cancelled) setRaceEngines(Array.isArray(list) ? list : []);
        })
      : Promise.resolve();
    void Promise.all([catalogRequest, enginesRequest])
      .catch(() => {
        // 静默降级会让模型下拉只剩「跟随引擎默认」、思考深度整行禁用，
        //  用户只会看到「改了没反应」→ 失败必须可见且可重试。
        if (!cancelled) setCatalogError(true);
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [category, catalogRetry]);

  if (!settings) {
    return (
      <div className="mx-auto flex h-full w-full max-w-md flex-col items-center justify-center gap-2 px-5 text-ink-faint">
        <BrandSpinner size={32} color="var(--brand-star)" />
        <span className="text-[13px]">{t('syncingSettings')}</span>
      </div>
    );
  }

  const moveEngine = (index: number, dir: -1 | 1): void => {
    const order = [...engineOrder];
    const to = index + dir;
    if (to < 0 || to >= order.length) return;
    const [item] = order.splice(index, 1);
    if (!item) return;
    order.splice(to, 0, item);
    commit({ engineOrder: order });
  };

  // ── 模型展示管理（manifest 声明的全引擎）──
  // `rows` 取**未过滤**的 `visibility.rows`（管理面），不是 `models`（选择面，已滤掉
  // 黑名单）—— 用 `models` 渲染管理列表会让刚隐藏的模型当场消失、用户再也点不回来。
  // 黑名单本体恒下发数组；`undefined` = 电脑端版本较旧没有该功能 → 只读态。
  const visibilitySpec = modelVisibilitySpec(selectedEngine);
  const visibilityEngine = visibilitySpec ? selectedEngine : null;
  const visibilityRows = catalog?.[selectedEngine]?.visibility?.rows ?? [];
  const engineDef = settings.engineDefaults?.[selectedEngine] ?? {};
  const engineModels = catalog?.[selectedEngine]?.models ?? [];
  const wireModels = mergeWireVisibilityModels(engineModels, visibilityRows);
  const canonicalModelIds = [...new Set([
    ...visibilityRows.map((row) => row.slug),
    ...engineModels.map((model) => model.value),
  ])];
  const selectedModelId = canonicalizeEngineModelId(selectedEngine, engineDef.modelId ?? '', canonicalModelIds);
  const rawDefaultModelId = catalog?.[selectedEngine]?.defaultModelId ?? '';
  const canonicalDefaultModelId = canonicalizeEngineModelId(selectedEngine, rawDefaultModelId, canonicalModelIds);
  const hasCatalogDefault = Boolean(canonicalDefaultModelId && wireModels.some((m) => m.value === canonicalDefaultModelId));
  const effectiveModelId = selectedModelId || (hasCatalogDefault ? canonicalDefaultModelId : '');
  // 未选具体模型（未覆盖 / 模型不在目录里）时用引擎级兜底档位；
  // 思考档统一经契约 734 单一真源 resolveEngineTargetDefaults 解析（陈旧档位自动钳位/回落，不冒充有效值）。
  const resolvedTarget = resolveEngineTargetDefaults({
    target: { modelId: selectedModelId || undefined, effort: engineDef.effort },
    ...(hasCatalogDefault ? { engineDefaults: { modelId: canonicalDefaultModelId }, catalogDefaultModelId: canonicalDefaultModelId } : {}),
    canonicalizeModelId: (id) => canonicalizeEngineModelId(selectedEngine, id, canonicalModelIds),
    effortsForModel: (id) => {
      const entry = wireModels.find((m) => m.value === id);
      if (entry) return entry.efforts ?? [];
      return catalog?.[selectedEngine]?.defaultEfforts ?? [];
    },
    catalogDefaultEffortForModel: (id) => {
      const entry = wireModels.find((m) => m.value === id);
      if (entry?.defaultEffort) return entry.defaultEffort;
      return !selectedModelId ? catalog?.[selectedEngine]?.defaultEffort : undefined;
    },
    catalogKnown: wireModels.length > 0,
    modelEffortsKnown: (id) => wireModels.some((m) => m.value === id),
    unknownEffortPolicy: 'fallback-when-supported',
  });
  const engineEfforts = resolvedTarget.efforts;
  const resolvedDefaultEffort = resolvedTarget.defaultEffort;
  const effectiveEffort = resolvedTarget.effectiveEffort ?? '';
  // 引擎级子代理配置面：能力表单一真源（per-role / unified / none）。
  // `none`（含 Pi）整块不渲染 —— 即使设置里残留了该引擎的角色行也不出入口。
  const subagentCap = subagentCapability(selectedEngine);
  const subagentLevel = subagentCap?.level;
  const subagentUsesStaticSlots = !!subagentCap?.usesStaticModelSlots;
  // dsh 模式清单（仅 dsh 有；全局默认剔除仅限 chat 会话的预设）。isDefault 项 = 本程序未配时实际生效的那个，
  // 故「跟随引擎默认」这一档要如实带上它的名字（用户要求看到实际值）。
  const enginePresets = filterDshPresetsForContext(catalog?.[selectedEngine]?.presets, false);
  const defaultPreset = enginePresets.find((p) => p.isDefault) ?? enginePresets[0];
  /** 黑名单字段缺失（旧桌面未投影）= 只读态：`hiddenModelSlugs` 对缺失字段返回空表，
   *  无法区分「没有该功能」与「一个都没隐藏」，故协议层的三态判定留在本处；
   *  引擎 → 字段的派生本身已收口到 `@shared/modelCatalog`（单一真源）。 */
  const hiddenFieldPresent = visibilitySpec ? settings[visibilitySpec.field] !== undefined : false;
  // `hiddenModelSlugs` 的入参是「黑名单字段面」（`AppSettings` 与手机 `PublicSettings`
  // 投影都结构满足），无需任何断言桥接。
  const visibilityHidden =
    visibilityEngine && hiddenFieldPresent
      ? [...hiddenModelSlugs(settings, visibilityEngine)]
      : undefined;
  const canonicalVisibilityHidden = visibilityHidden
    ? canonicalizeEngineModelIds(selectedEngine, visibilityHidden, canonicalModelIds)
    : undefined;
  const managementRows = restoreHiddenVisibilityRows(visibilityRows, canonicalVisibilityHidden);

  return (
    <div data-testid="mobile-settings-page" className="mx-auto flex h-full w-full max-w-md flex-col text-ink">
      {/* 顶部 Header：大标题行 + Tab 条（20px 高通透毛玻璃 + 零分割线，完全吸顶） */}
      <div
        className="shrink-0 select-none z-20"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <div className="flex items-center justify-between px-5 pt-3.5 pb-2">
          <h1 className="text-[19px] font-semibold tracking-tight text-ink">{t('settingsTitle')}</h1>
          <button
            type="button"
            onClick={() => (location.hash = '#home')}
            className="flex items-center gap-1 rounded-full px-3 py-1 text-[12.5px] font-medium text-ink-soft transition active:scale-95 active:bg-bg-hover"
            style={{ background: 'var(--bg-panel)' }}
          >
            {t('navBack')}
          </button>
        </div>

        <div className="no-scrollbar flex gap-1.5 overflow-x-auto px-5 pb-2.5 pt-0.5">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                hapticSelection();
                setCategory(c.id);
              }}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-[12.5px] transition active:scale-95 ${
                category === c.id
                  ? 'font-medium text-ink shadow-xs'
                  : 'font-normal text-ink-soft hover:bg-bg-hover'
              }`}
              style={{
                background: category === c.id ? 'var(--bg-active)' : 'var(--bg-panel)',
              }}
            >
              {t(c.key)}
            </button>
          ))}
        </div>
      </div>

      <div ref={scrollerRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-5 pb-16 pt-1">
        <SettingAccordionScope resetKey={category}>
        {category === 'general' && (
          <>
            <Section title={t('catGeneral')}>
              <SettingGroup>
                <SettingRow label={t('langLabel')}>
                  <Segmented
                    value={currentLocale}
                    options={[
                      { id: 'zh', label: t('langZh') },
                      { id: 'en', label: t('langEn') },
                    ]}
                    onChange={(val) => {
                      const nextLang = val as MobileLocale;
                      setLocale(nextLang);
                      commit({ mobileLanguage: nextLang });
                    }}
                  />
                </SettingRow>
                <SettingRow label={t('hapticFeedbackLabel')}>
                  <Toggle checked={hapticEnabled} onChange={setHapticEnabled} />
                </SettingRow>

                <SettingRow label={t('timeoutLabel')} hint={t('timeoutHint')}>
                  <NumberField
                    value={settings.engineTurnTimeoutMin}
                    min={0}
                    max={720}
                    onCommit={(engineTurnTimeoutMin) => commit({ engineTurnTimeoutMin })}
                  />
                </SettingRow>

                <SettingRow label={t('deviceAlertThreshold')} hint={t('deviceAlertHint')}>
                  <NumberField
                    value={settings.deviceMonitor?.thresholdPercent ?? DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent}
                    min={DEVICE_THRESHOLD_MIN_PERCENT}
                    max={DEVICE_THRESHOLD_MAX_PERCENT}
                    onCommit={(thresholdPercent) =>
                      commit({
                        deviceMonitor: {
                          ...settings.deviceMonitor,
                          thresholdPercent,
                        },
                      })
                    }
                  />
                </SettingRow>

                <SettingRow label={t('deviceAlertDuration')}>
                  <NumberField
                    value={settings.deviceMonitor?.minDurationSec ?? DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec}
                    min={DEVICE_DURATION_MIN_SEC}
                    max={DEVICE_DURATION_MAX_SEC}
                    onCommit={(minDurationSec) =>
                      commit({
                        deviceMonitor: {
                          ...settings.deviceMonitor,
                          minDurationSec,
                        },
                      })
                    }
                  />
                </SettingRow>

                <SettingRow label={t('errorRetryLabel')} hint={t('errorRetryHint')}>
                  <Toggle
                    checked={!!settings.errorRetry?.enabled}
                    onChange={(v) =>
                      commit({
                        errorRetry: { enabled: v, maxAttempts: settings.errorRetry?.maxAttempts ?? 3 },
                      })
                    }
                  />
                </SettingRow>
                {settings.errorRetry?.enabled && (
                  <>
                    <SettingRow label={t('errorRetryAttempts')}>
                      <NumberField
                        value={settings.errorRetry.maxAttempts}
                        min={1}
                        max={10}
                        onCommit={(maxAttempts) =>
                          commit({
                            errorRetry: {
                              enabled: true,
                              maxAttempts,
                              ...(settings.errorRetry?.rateLimitPolicy !== undefined
                                ? { rateLimitPolicy: settings.errorRetry.rateLimitPolicy }
                                : {}),
                            },
                          })
                        }
                      />
                    </SettingRow>
                    <SettingRow label={t('errorRetryRateLimitPolicy')} hint={t('errorRetryRateLimitPolicyHint')}>
                      <Segmented
                        value={settings.errorRetry.rateLimitPolicy ?? 'delay'}
                        options={[
                          { id: 'delay', label: t('errorRetryRateLimitDelay') },
                          { id: 'never', label: t('errorRetryRateLimitNever') },
                        ]}
                        onChange={(rateLimitPolicy) =>
                          commit({
                            errorRetry: {
                              enabled: true,
                              maxAttempts: settings.errorRetry?.maxAttempts ?? 3,
                              rateLimitPolicy: rateLimitPolicy as 'delay' | 'never',
                            },
                          })
                        }
                      />
                    </SettingRow>
                  </>
                )}
              </SettingGroup>
            </Section>

            {/* 安装到桌面：三态卡片（已安装 / 可一键安装 / 手动引导），见 install.ts */}
            <InstallCard />

            <Section title={t('pricingDisplay')}>
              <SettingGroup>
                <SettingRow label={t('pricingCurrency')}>
                  <Segmented
                    value={settings.displayCurrency ?? 'usd'}
                    options={[
                      { id: 'usd', label: t('currencyUsd') },
                      { id: 'cny', label: t('currencyCny') },
                    ]}
                    onChange={(v) => commit({ displayCurrency: v as 'usd' | 'cny' })}
                  />
                </SettingRow>
                {(settings.displayCurrency ?? 'usd') === 'cny' && (
                  <SettingRow label={t('pricingCnyRate')} hint={t('pricingCnyRateHint')}>
                    <NumberField
                      value={settings.cnyRate ?? 7.2}
                      min={1}
                      max={20}
                      decimals={2}
                      onCommit={(cnyRate) => commit({ cnyRate })}
                    />
                  </SettingRow>
                )}
              </SettingGroup>
            </Section>

            {/* HTML 实时预览与外部资源：与桌面同归「通用」页（桌面无独立「上下文」页签）。
                独立「HTML 预览」分组标题，不复用 catGeneral 以免同屏出现两枚「通用」。 */}
            <Section title={t('htmlPreviewSection')}>
              <SettingGroup>
                <SettingRow label={t('htmlPreviewEnabled')} hint={t('htmlPreviewEnabledHint')}>
                  <Toggle
                    checked={settings.htmlPreviewEnabled !== false}
                    onChange={(v) => commit({ htmlPreviewEnabled: v })}
                  />
                </SettingRow>
                <SettingRow label={t('htmlPreviewExternalResources')} hint={t('htmlPreviewExternalResourcesHint')}>
                  <Toggle
                    checked={settings.htmlPreviewExternalResources === true}
                    onChange={(v) => commit({ htmlPreviewExternalResources: v })}
                  />
                </SettingRow>
              </SettingGroup>
            </Section>
          </>
        )}

        {category === 'appearance' && (
          <>
            <Section title={t('catAppearance')}>
              <SettingGroup>
                <SettingRow label={t('themeLabel')}>
                  <Segmented
                    value={themeMode}
                    options={[
                      { id: 'light', label: t('themeLight') },
                      { id: 'dark', label: t('themeDark') },
                      { id: 'system', label: t('themeSystem') },
                    ]}
                    onChange={(val) => {
                      const nextTheme = val as MobileThemeMode;
                      setThemeMode(nextTheme);
                      commit({ mobileTheme: nextTheme });
                    }}
                  />
                </SettingRow>
                {/* 代码折叠行数：与桌面同归「外观」页（桌面无独立「上下文」页签）。 */}
                <SettingRow label={t('codeCollapseThreshold')} hint={t('codeCollapseThresholdHint')}>
                  <NumberField
                    value={settings.codeCollapseThreshold ?? 20}
                    min={0}
                    max={200}
                    onCommit={(codeCollapseThreshold) => commit({ codeCollapseThreshold })}
                  />
                </SettingRow>
              </SettingGroup>
            </Section>

            <ComposerLayoutSettings settings={settings} commit={commit} />

            {settings.mobileVerboseTranscript !== undefined && (
              <VerboseTranscriptSection
                map={settings.mobileVerboseTranscript}
                engines={engineOrder}
                commit={commit}
              />
            )}
          </>
        )}

        {category === 'permissions' && (
          <>
            <Section title={t('catPermissions')}>
              <SettingGroup>
                <SettingRow label={t('permDefaultPlan')}>
                  <Segmented
                    value={settings.defaultPlanMode ? 'plan' : 'agent'}
                    options={[
                      { id: 'agent', label: t('permModeAgent') },
                      { id: 'plan', label: t('permModePlan') },
                    ]}
                    onChange={(v) => commit({ defaultPlanMode: v === 'plan' })}
                  />
                </SettingRow>
                <SettingRow label={t('permDefaultMode')}>
                  <Segmented
                    value={settings.defaultPermissionMode}
                    options={[
                      { id: 'default', label: t('permAsk') },
                      { id: 'auto', label: t('permAuto') },
                      { id: 'yolo', label: 'YOLO' },
                    ]}
                    onChange={(defaultPermissionMode) => commit({ defaultPermissionMode: defaultPermissionMode as PublicSettings['defaultPermissionMode'] })}
                  />
                </SettingRow>
                <SettingRow label={t('workspaceAutoTrustLabel')} hint={t('workspaceAutoTrustHint')}>
                  <Toggle
                    checked={!!settings.workspaceAutoTrust}
                    onChange={(v) => commit({ workspaceAutoTrust: v })}
                  />
                </SettingRow>
              </SettingGroup>
            </Section>
          </>
        )}

        {category === 'engines' && (
          <>
            <Section title={t('engineOrder')}>
              <SettingGroup>
                {engineOrder.map((id, i) => (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2.5 px-4 py-3 transition hover:bg-bg-hover/30"
                  >
                    <span className="flex min-w-0 items-center gap-2.5 text-[13px] text-ink">
                      <EngineIcon engine={id} size={15} className="shrink-0" />
                      <span className="truncate font-medium">{engineDisplayLabel(id)}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveEngine(i, -1)}
                        disabled={i === 0}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft hover:bg-bg-hover/80 hover:text-ink disabled:opacity-25 active:scale-90"
                        aria-label={t('moveUp')}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveEngine(i, 1)}
                        disabled={i === engineOrder.length - 1}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft hover:bg-bg-hover/80 hover:text-ink disabled:opacity-25 active:scale-90"
                        aria-label={t('moveDown')}
                      >
                        <ArrowDown size={14} />
                      </button>
                    </span>
                  </div>
                ))}
              </SettingGroup>
            </Section>

            <Section title={t('engineDefaults')}>
              <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
                {engineOrder.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSelectedEngine(id)}
                    className={`shrink-0 rounded-full px-3.5 py-1.5 text-[12px] transition active:scale-95 ${
                      selectedEngine === id
                        ? 'font-medium text-ink shadow-xs'
                        : 'font-normal text-ink-soft hover:bg-bg-hover'
                    }`}
                    style={{
                      background: selectedEngine === id ? 'var(--bg-active)' : 'var(--bg-panel)',
                    }}
                  >
                    {engineDisplayLabel(id)}
                  </button>
                ))}
              </div>

              {catalogLoading && !catalog ? (
                <div className="flex items-center justify-center gap-2 rounded-2xl bg-bg-panel/75 px-4 py-6 text-[12.5px] text-ink-faint">
                  <BrandSpinner size={14} color="var(--accent)" />
                  <span>{t('loading')}</span>
                </div>
              ) : !catalog ? (
                <div className="flex items-center justify-between gap-3 rounded-2xl bg-bg-panel/75 px-4 py-3.5">
                  <span className="text-[12.5px] text-ink-faint">{t('engineCatalogFailed')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      catalogRefreshRef.current = true;
                      setCatalogRetry((n) => n + 1);
                    }}
                    className="shrink-0 rounded-lg px-2.5 py-1 text-[12px] font-medium text-accent transition active:scale-95"
                    style={{ background: 'var(--bg-active)' }}
                  >
                    {t('retry')}
                  </button>
                </div>
              ) : (
                <>
                  {(catalogError || !catalog?.[selectedEngine] || catalog?.[selectedEngine]?.modelsDegraded) && (
                    /* 两种情形共用同一通知位：
                       - catalogError：本次刷新失败，下面展示的是上次结果；
                       - 本引擎段缺失：桌面按「段不可得 → 不下发该键」的载荷契约投影，
                         说明这一段的目录这次没拿到（该引擎在途/被预算放弃）。
                       后者此前会表现为「模型下拉静默变空」，看似有效但错误 —— 必须可见。 */
                    <div
                      className="mb-1 flex items-center justify-between gap-3 rounded-xl px-3.5 py-2 text-[11.5px] text-ink-faint"
                      style={{ background: 'var(--bg-panel)' }}
                    >
                      <span>{t(catalogError ? 'engineCatalogStale' : 'engineCatalogFailed')}</span>
                      <button
                        type="button"
                        onClick={() => {
                          catalogRefreshRef.current = true;
                          setCatalogRetry((n) => n + 1);
                        }}
                        className="shrink-0 font-medium text-accent transition active:scale-95"
                      >
                        {t('retry')}
                      </button>
                    </div>
                  )}
                  <SettingGroup className="mt-1">
                    <SettingRow label={t('engineDefaultModel')}>
                      <MobileSelect
                        title={t('engineDefaultModel')}
                        value={effectiveModelId}
                        options={modelOptionsFromWire(
                          // 直接显示实际默认模型（无「跟随引擎默认」哨兵）；默认值不可解析时保留空值清除入口。
                          !hasCatalogDefault && Boolean(engineDef.modelId?.trim())
                            ? [{ value: '', label: '—' }, ...wireModels]
                            : wireModels,
                          {
                            current: effectiveModelId,
                            hidden: canonicalVisibilityHidden ?? [],
                            ...(!hasCatalogDefault && Boolean(engineDef.modelId?.trim()) ? { sentinelValue: '' } : {}),
                            visibilityRows: catalog?.[selectedEngine]?.visibility?.rows,
                            resolveGroup: (value) => resolveWireModelGroup(selectedEngine, value),
                          },
                        )}
                        onChange={(modelId) => {
                          const canonical = canonicalizeEngineModelId(selectedEngine, modelId, canonicalModelIds);
                          const normalized = hasCatalogDefault && canonical === canonicalDefaultModelId ? '' : modelId;
                          const storedModelId = engineDef.modelId?.trim() ?? '';
                          // 旧 variant 别名（如 `x-high`）已解析成同 canonical 时重选是空操作：
                          //   落盘会把它改写成 canonical 并清空用户显式配的 effort，等于静默丢配置。
                          if (
                            canonical === effectiveModelId &&
                            storedModelId !== canonical &&
                            canonicalizeEngineModelId(selectedEngine, storedModelId, canonicalModelIds) === canonical
                          ) {
                            return;
                          }
                          // 同值 guard 必须同时核对原始 engineDef.modelId：允许清掉「显式等于默认值」的冗余覆写。
                          if (canonical === effectiveModelId && normalized === storedModelId) return;
                          // 只提交被改引擎的条目（服务端按引擎合并），不把本地整表写回，
                          //  避免覆盖另一端刚改的其它引擎默认值。
                          // 选回引擎自身默认时写空串显式清空（写成 undefined 会在 JSON 序列化时
                          //  丢键，服务端按「未提供」保留旧值 → 界面回弹）。
                          commit({
                            engineDefaults: {
                              [selectedEngine]: {
                                modelId: normalized,
                                effort: '',
                              },
                            },
                          });
                        }}
                        placeholder="—"
                        className="max-w-[200px]"
                        listStyle="model"
                      />
                    </SettingRow>
                    <SettingRow label={t('engineDefaultEffort')}>
                      <MobileSelect
                        title={t('engineDefaultEffort')}
                        value={effectiveEffort}
                        disabled={!engineEfforts.length}
                        options={engineEfforts.map((ef) => ({
                          value: ef,
                          label: ef,
                        }))}
                        onChange={(effort) => {
                          const normalized = resolvedDefaultEffort && effort === resolvedDefaultEffort ? '' : effort;
                          if (effort === effectiveEffort && normalized === (engineDef.effort?.trim() ?? '')) return;
                          commit({
                            engineDefaults: {
                              [selectedEngine]: {
                                effort: normalized,
                              },
                            },
                          });
                        }}
                        placeholder="—"
                        className="max-w-[140px]"
                      />
                    </SettingRow>
                    {/* dsh 专属：默认模式（agent preset）。仅 dsh 渲染 —— 其余引擎无此概念。
                        未配置时直接选中实际生效的 isDefault 项，不再显示「跟随引擎默认」。 */}
                    {engineSupportsAgentPreset(selectedEngine) && enginePresets.length > 0 && (
                      <SettingRow
                        label={t('agentPreset')}
                        subtitle={(() => {
                          // 描述必须外显（手机端无 hover）：dsh 内置四档在 roster 里
                          // 没有 name/description，不显示这行用户只看到「PTC / 创造」。
                          const selectedVal =
                            engineDef.agentPreset && enginePresets.some((p) => p.id === engineDef.agentPreset)
                              ? engineDef.agentPreset
                              : (defaultPreset?.id ?? '');
                          const sel = enginePresets.find((p) => p.id === selectedVal);
                          return sel ? dshPresetDisplay(sel, currentLocale).description : undefined;
                        })()}
                      >
                        <MobileSelect
                          title={t('agentPreset')}
                          value={
                            engineDef.agentPreset && enginePresets.some((p) => p.id === engineDef.agentPreset)
                              ? engineDef.agentPreset
                              : (defaultPreset?.id ?? '')
                          }
                          options={enginePresets.map((p) => ({
                            value: p.id,
                            label: dshPresetLabel(p, currentLocale),
                          }))}
                          onChange={(agentPreset) => {
                            // 选回 roster 默认时写空串显式清空（与服务端
                            // mergeEngineDefaultsPatch 的「空串删除字段」语义一致，
                            // 不可写 undefined）。
                            commit({
                              engineDefaults: {
                                [selectedEngine]: {
                                  agentPreset: defaultPreset && agentPreset === defaultPreset.id ? '' : agentPreset,
                                },
                              },
                            });
                          }}
                          placeholder="—"
                          className="max-w-[200px]"
                        />
                      </SettingRow>
                    )}
                  </SettingGroup>
                </>
              )}
            </Section>
            {antigravityAccountPoolSupported(selectedEngine) && antigravityMultiAccountSupported(antigravityPool) && (
              <div className="mt-4">
                <SettingGroup>
                  <SettingRow label={t('antigravityAutoSwitch')} hint={t('antigravityAutoSwitchHint')}>
                    <Toggle checked={settings.antigravityAutoSwitch === true} onChange={(checked) => commit({ antigravityAutoSwitch: checked })} />
                  </SettingRow>
                </SettingGroup>
              </div>
            )}
            {antigravityAccountPoolSupported(selectedEngine) && (
              <>
                <AntigravityAccounts onPoolChange={setAntigravityPool} />
                <AntigravityWarmup pool={antigravityPool} models={wireModels} hiddenSlugs={canonicalVisibilityHidden ?? []} commit={commit} />
              </>
            )}

            {/* 模型展示管理：**独立 Section**，不塞进上面 engineDefaults 的
                SettingGroup —— 目录 RPC 失败时那一整块 SettingGroup 不渲染，入口会连着重试
                按钮一起消失（恰恰是最需要它的时候）。 */}
            {visibilityEngine && (
              <Section title={t('mvTitle')}>
                <SettingGroup>
                  {/* 整行可点（不是只有那个 chevron）：行文字才是用户眼里的目标，
                      只让小箭头响应会让「点标签没反应」。禁用态整行也不响应。 */}
                  <button
                    type="button"
                    disabled={visibilityHidden === undefined}
                    onClick={() => {
                      haptics.impact('light');
                      setVisibilityOpen(true);
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:bg-bg-hover/60 disabled:opacity-50"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-medium leading-snug text-ink">
                        {t('mvEntryLabel')}
                      </span>
                      <span className="mt-0.5 block text-[11.5px] leading-normal text-ink-faint">
                        {visibilityHidden === undefined
                          ? t('mvReadOnly')
                          : catalogLoading
                            ? t('loading')
                            : catalogError || !catalog?.[selectedEngine] || catalog?.[selectedEngine]?.modelsDegraded || !catalog?.[selectedEngine]?.visibility
                              ? t('engineCatalogFailed')
                              : t('mvShown', {
                                  a: managementRows.filter((r) => !(canonicalVisibilityHidden ?? []).includes(r.slug)).length,
                                  b: managementRows.length,
                                })}
                      </span>
                    </span>
                    <ChevronRight size={16} className="shrink-0 text-ink-faint" />
                  </button>
                </SettingGroup>
              </Section>
            )}

            {/* 子代理角色（引擎级作用域）：与桌面设置页同源同形 —— 只提供模型覆盖，
                其余字段（prompt/tools/description）原样回传不丢。入口显隐走
                `subagentCapability` 单一真源：unified（kimi）出统一模型卡，
                per-role 出角色列表，none（如 Pi）整块隐藏。 */}
            {subagentLevel === 'unified' && (
              <KimiSubagentSection
                models={wireModels}
                visibilityRows={catalog?.[selectedEngine]?.visibility?.rows}
              />
            )}
            {subagentLevel === 'per-role' && (subagentUsesStaticSlots || (!catalogLoading && catalog)) && (
              <SubagentRolesSection
                key={selectedEngine}
                engine={selectedEngine}
                models={wireModels}
                visibilityRows={catalog?.[selectedEngine]?.visibility?.rows}
                modelsAvailable={!subagentUsesStaticSlots || (!catalogLoading && !!catalog?.claude?.models.length)}
                // 别名 → 展示名（claude；两端同源）：内置代理文案用它显示真实模型名。
                modelLabels={catalog?.claude?.modelLabels}
                commit={commit}
              />
            )}
          </>
        )}

        {category === 'race' && (
          <RaceSettingsPanel
            race={settings.race}
            catalog={catalog}
            catalogLoading={catalogLoading}
            catalogError={catalogError}
            engines={raceEngines}
            onRetry={() => {
              catalogRefreshRef.current = true;
              setCatalogRetry((n) => n + 1);
            }}
            commit={commit}
          />
        )}

        {category === 'notifications' && (
          <>
            <Section title={t('catNotifications')}>
              <SettingGroup>
                <SettingRow label={t('notiTaskComplete')}>
                  <Toggle checked={settings.notifications.taskComplete} onChange={(v) => commit({ notifications: { ...settings.notifications, taskComplete: v } })} />
                </SettingRow>
                <SettingRow label={t('notiQuestion')}>
                  <Toggle checked={settings.notifications.question} onChange={(v) => commit({ notifications: { ...settings.notifications, question: v } })} />
                </SettingRow>
                <SettingRow label={t('notiError')}>
                  <Toggle checked={settings.notifications.error} onChange={(v) => commit({ notifications: { ...settings.notifications, error: v } })} />
                </SettingRow>
              </SettingGroup>
            </Section>
            <PushSettings key={pushRefreshKey} />
            <PushDeviceManager onChanged={() => setPushRefreshKey((k) => k + 1)} />
          </>
        )}

        {category === 'tools' && (
          <>
            <Section title={t('catTools')}>
              <SettingGroup>
                <SettingRow label={t('toolBrowser')}>
                  <Toggle checked={settings.browserUse.enabled} onChange={(v) => commit({ browserUse: { ...settings.browserUse, enabled: v } })} />
                </SettingRow>
                {settings.browserUse.enabled && (
                  <SettingRow label={t('toolBrowserMode')}>
                    <Segmented
                      value={settings.browserUse.mode}
                      options={[
                        { id: 'managed', label: t('toolBrowserManaged') },
                        { id: 'everyday', label: t('toolBrowserEveryday') },
                        { id: 'builtin', label: t('toolBrowserBuiltin') },
                      ]}
                      onChange={(mode) => commit({ browserUse: { ...settings.browserUse, mode: mode as PublicSettings['browserUse']['mode'] } })}
                    />
                  </SettingRow>
                )}
                <SettingRow label={t('toolComputer')}>
                  <Toggle checked={settings.computerUse} onChange={(v) => commit({ computerUse: v })} />
                </SettingRow>
                {settings.computerUse && (
                  <SettingRow label={t('toolComputerMode')}>
                    <Segmented
                      value={settings.computerUseMode}
                      options={[
                        { id: 'foreground', label: t('toolComputerForeground') },
                        { id: 'background', label: t('toolComputerBackground') },
                      ]}
                      onChange={(computerUseMode) => commit({ computerUseMode: computerUseMode as PublicSettings['computerUseMode'] })}
                    />
                  </SettingRow>
                )}
              </SettingGroup>
            </Section>

            <PromptsSettings onToast={showToast} />

            <XAgentSettings commit={commit} />

            <SessionLinkSettings commit={commit} />

            <Section title={t('sttTitle')}>
              <SettingGroup>
                <SettingRow label={t('sttTitle')}>
                  <Toggle
                    checked={!!settings.stt?.enabled}
                    onChange={(v) =>
                      commit({
                        stt: {
                          provider: settings.stt?.provider ?? 'tencent-asr',
                          enabled: v,
                        },
                      })
                    }
                  />
                </SettingRow>
                {settings.stt?.enabled && (
                  <>
                    {/* 识别服务选择：双 provider（腾讯云直连 / Vertex 零中转直连） */}
                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <span className="text-[12.5px] font-medium text-ink">{t('sttProviderLabel')}</span>
                      <MobileSelect
                        value={settings.stt.provider ?? 'tencent-asr'}
                        options={[
                          { value: 'tencent-asr', label: t('sttProviderTencent') },
                          { value: 'gemini-vertex', label: t('sttProviderVertex') },
                        ]}
                        onChange={(v) =>
                          commit({
                            stt: {
                              ...settings.stt,
                              provider: v as 'tencent-asr' | 'gemini-vertex',
                            },
                          })
                        }
                        className="w-48"
                      />
                    </div>

                    {/* Vertex 凭据只在桌面配置（认证与存储都在桌面，手机只消费签发的令牌）。
                        手机端仅展示配置状态，避免同一份凭据在两端各存一份、互相覆盖。 */}
                    {(settings.stt.provider ?? 'tencent-asr') === 'gemini-vertex' && (
                      <div className="px-4 py-3">
                        <div className="rounded-xl bg-bg-hover/60 px-3 py-2.5 text-[11.5px] leading-relaxed text-ink-soft">
                          {settings.stt.vertex?.hasPrivateKey
                            ? t('sttVertexConfiguredOnDesktop', {
                                project: settings.stt.vertex?.projectId ?? '',
                              })
                            : t('sttVertexNotConfigured')}                        </div>
                      </div>
                    )}

                    {(settings.stt.provider ?? 'tencent-asr') === 'tencent-asr' && (
                      <>
                        <div className="flex items-center justify-between gap-3 px-4 py-3">
                          <span className="text-[12.5px] font-medium text-ink">{t('sttTencentSecretId')}</span>
                          <input
                            type="text"
                            value={settings.stt.tencentAsr?.secretId ?? ''}
                            onChange={(e) =>
                              commit({
                                stt: {
                                  ...settings.stt,
                                  tencentAsr: {
                                    ...settings.stt?.tencentAsr,
                                    secretId: e.target.value.trim(),
                                  },
                                },
                              })
                            }
                            placeholder="AKID..."
                            className="w-48 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-[12px] font-mono text-ink outline-none transition focus:ring-1 focus:ring-accent"
                          />
                        </div>

                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <span className="text-[12.5px] font-medium text-ink">{t('sttTencentSecretKey')}</span>
                      <input
                        type="password"
                        onChange={(e) =>
                          commit({
                            stt: {
                              ...settings.stt,
                              tencentAsr: {
                                ...settings.stt?.tencentAsr,
                                secretKey: e.target.value.trim(),
                              },
                            },
                          })
                        }
                        placeholder={settings.stt.tencentAsr?.hasSecretKey ? t('secretConfigured') : '••••••••••••••••'}
                        className="w-48 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-[12px] font-mono text-ink outline-none transition focus:ring-1 focus:ring-accent"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <span className="text-[12.5px] font-medium text-ink">{t('sttTencentAppId')}</span>
                      <input
                        type="text"
                        value={settings.stt.tencentAsr?.appId ?? ''}
                        onChange={(e) =>
                          commit({
                            stt: {
                              ...settings.stt,
                              tencentAsr: {
                                ...settings.stt?.tencentAsr,
                                appId: e.target.value.trim(),
                              },
                            },
                          })
                        }
                        placeholder="1250000000"
                        className="w-48 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-[12px] text-ink outline-none transition focus:ring-1 focus:ring-accent"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <span className="text-[12.5px] font-medium text-ink">{t('sttTencentHotwordId')}</span>
                      <input
                        type="text"
                        value={settings.stt.tencentAsr?.hotwordId ?? ''}
                        onChange={(e) =>
                          commit({
                            stt: {
                              ...settings.stt,
                              tencentAsr: {
                                ...settings.stt?.tencentAsr,
                                hotwordId: e.target.value.trim() || undefined,
                              },
                            },
                          })
                        }
                        placeholder={t('optional')}
                        className="w-48 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-[12px] font-mono text-ink outline-none transition focus:ring-1 focus:ring-accent"
                      />
                    </div>
                      </>
                    )}
                  </>
                )}
              </SettingGroup>
            </Section>
          </>
        )}

        {category === 'info' && (
          <>
            <Section title={t('deviceInfo')}>
              <SettingGroup>
                {rows.map((row) => (
                  <div
                    key={row.id}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-[12.5px]"
                  >
                    <span className="shrink-0 text-ink-soft">{row.label}</span>
                    <div className="flex min-w-0 items-center justify-end gap-1.5">
                      <span className="truncate font-mono text-[11.5px] text-ink" title={row.value}>
                        {row.value}
                      </span>
                      {row.channel && (
                        <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-bg-active px-2 text-[10px] font-medium text-ink-soft">
                          {row.channel}
                        </span>
                      )}
                      {row.id === 'mobileBuildTime' && (
                        <button
                          type="button"
                          onClick={async () => {
                            showToast(t('loading'));
                            const updated = await checkNow();
                            if (updated) {
                              showToast(t('versionUpdateAvailable'));
                            } else {
                              showToast(t('alreadyLatest'));
                            }
                          }}
                          disabled={checking}
                          title={t('checkUpdate')}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition hover:text-ink active:scale-90"
                        >
                          {checking ? <BrandSpinner size={12} /> : <RotateCw size={12} />}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </SettingGroup>
            </Section>

            {relayCandidates.length > 0 && (
              <Section title={t('relaySwitchTitle')}>
                <SettingGroup>
                  {relayCandidates.map((url) => {
                    const active = url === relayUrl;
                    return (
                      <button
                        key={url}
                        type="button"
                        disabled={active}
                        onClick={() => {
                          haptics.impact('light');
                          switchRelay(url);
                          showToast(t('relaySwitchDone'));
                        }}
                        className="flex w-full items-center gap-2.5 px-4 py-3 text-left transition hover:bg-bg-hover/40 active:bg-bg-hover/70 disabled:cursor-default"
                      >
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-ok' : 'bg-ink-faint'}`} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{url}</span>
                        {active && (
                          <span className="shrink-0 rounded-full bg-bg-active px-2 py-0.5 text-[10px] font-medium leading-[14px] text-ink-soft">
                            {t('relayActiveBadge')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </SettingGroup>
              </Section>
            )}

              <Section title={t('fullLoadRttTitle')}>
                <SettingGroup>
                  <SettingRow label={t('fullLoadRttLabel')} hint={t('fullLoadRttHint')}>
                    <NumberField
                      value={settings.fullLoadRttMs ?? 200}
                      min={50}
                      max={2000}
                      onCommit={(next) => commit({ fullLoadRttMs: next })}
                    />
                  </SettingRow>
                </SettingGroup>
              </Section>


            <button
              type="button"
              onClick={() => void copyTransferCode()}
              disabled={copying || connState !== 'ready'}
              className="mt-3 w-full rounded-2xl py-3 text-[13.5px] font-medium text-white shadow-xs transition active:scale-[0.99]"
              style={{ background: 'var(--accent)', opacity: copying || connState !== 'ready' ? 0.5 : 1 }}
            >
              {copying ? t('loading') : t('copyTransfer')}
            </button>

            <button
              type="button"
              onClick={() => setConfirmUnpair(true)}
              className="mt-3 w-full rounded-2xl bg-bg-panel/75 py-3 text-[13.5px] font-medium text-err transition active:scale-[0.99] active:bg-err/10"
            >
              {t('unpairBtn')}
            </button>

            <div className="mt-6 pb-2 text-center text-[10.5px] text-ink-faint">
              CyberSlots Remote
            </div>
          </>
        )}
        </SettingAccordionScope>
      </div>

      {/* 模型展示管理抽屉（portal 顶层，manifest 声明的引擎可达） */}
      {visibilitySpec && visibilityEngine && (
        <ModelVisibilitySheet
          open={visibilityOpen}
          onClose={() => setVisibilityOpen(false)}
          engineLabel={engineDisplayLabel(visibilityEngine)}
          engineId={visibilityEngine}
          rows={managementRows}
          hiddenList={visibilityHidden}
          loading={catalogLoading && !catalog}
          catalogRows={visibilityRows}
          canonicalModelIds={canonicalModelIds}
          // 「段不可得」也算失败：桌面按载荷契约「段不可得 → 不下发该键」投影，此时
          // `catalog[engine]` 缺席**不等于**该引擎没有模型。若不并进来，抽屉会显示
          // 「该引擎目录里没有可管理的模型」且**不给重试** —— 一句假话，还和身后页面上
          // 的「目录加载失败 + 重试」互相矛盾（用户被困在抽屉里，只能关掉再去找页面按钮）。
          failed={(!catalogLoading && !catalog) || Boolean(
            catalog && (!catalog[selectedEngine] || (visibilitySpec && !catalog[selectedEngine]?.visibility)),
          )}
          stale={catalogError}
          hint={t('mvHint')}
          onPersist={(delta) =>
            // 只提交被改动的 slug（增量）；字段映射与服务端共用 manifest。
            commit(hiddenModelsDeltaWrite(visibilitySpec.deltaField, delta))
          }
          onRetry={() => {
            catalogRefreshRef.current = true;
            setCatalogRetry((n) => n + 1);
          }}
        />
      )}

      <ConfirmDialog
        open={confirmUnpair}
        title={t('unpairBtn')}
        message={t('unpairConfirm')}
        danger
        onClose={() => setConfirmUnpair(false)}
        onConfirm={() => {
          setConfirmUnpair(false);
          unpair();
          location.hash = '#pair';
        }}
      />

    </div>
  );
}
