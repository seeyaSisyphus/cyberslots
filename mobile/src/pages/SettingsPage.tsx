/** SettingsPage — 查看 + 修改桌面公开设置（像素级对齐桌面设置页的分段控件/开关/卡片行）。 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, RotateCw, X } from 'lucide-react';
import { useAutoUpdate } from '../hooks/useAutoUpdate';

import { two } from '@shared/dates';
import {
  BUILTIN_SUBAGENT_ROLES,
  builtinAgentSwitchKey,
  engineBuiltinAgents,
  mergedSubagentRoles,
  restoreClaudeSubagentPresets,
} from '@shared/subagentPresets';
import { isValidSubagentModel, subagentCapability } from '@shared/subagentCapabilities';
// 移动端 EngineId 是 string 别名（跨进程协议值不做收窄），@shared 的判定按引擎
// union 收窄 → 调用处显式断言；未知引擎由各函数自身兜底。
import { ENGINE_LABELS, type EngineId as SharedEngineId } from '@shared/types';
import {
  DEFAULT_DEVICE_MONITOR_CONFIG,
  DEVICE_DURATION_MAX_SEC,
  DEVICE_DURATION_MIN_SEC,
  DEVICE_THRESHOLD_MAX_PERCENT,
  DEVICE_THRESHOLD_MIN_PERCENT,
} from '@shared/deviceMetrics';

import { BrandSpinner } from '../components/BrandSpinner';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EngineIcon } from '../components/EngineIcon';
import { PushDeviceManager } from '../components/PushDeviceManager';
import { InstallCard } from '../components/InstallCard';
import { PushSettings } from '../components/PushSettings';
import { MobileSelect } from '../components/SelectSheet';
import { ModelVisibilitySheet } from '../components/ModelVisibilitySheet';
import { modelSlugProvider } from '../components/ModelList';
import { Segmented } from '../components/Segmented';
import { SubagentApplyStatusLine } from '../components/SubagentApplyStatusLine';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { useThemeStore, type MobileThemeMode } from '../theme';
import { useT, useLocale, type MobileLocale, type MobileMsgKey } from '../i18n';
import { dshPresetDisplay, dshPresetLabel } from '@shared/dshPresets';
// 黑名单增量的合并真源：与主进程 `sanitizeRemotePublicPatch` 用的是**同一份**实现 ——
// 本地乐观投影与服务端必须同口径，否则界面当场与权威值分叉。
import { mergeHiddenModelsDelta } from '@shared/remote';
import type { ContextFallbackRule, EngineId, PublicSettings, PublicSettingsPatch, PublicSTTSettings, RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { useHaptic, haptics } from '../hooks/useHaptic';
import { copyText } from '../services/clipboard';

function encodeBase64Url(json: string): string {
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function formatBuildTime(raw: string): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (isNaN(d.getTime())) return raw;
  const y = d.getFullYear();
  const m = two(d.getMonth() + 1);
  const date = two(d.getDate());
  const h = two(d.getHours());
  const min = two(d.getMinutes());
  const s = two(d.getSeconds());
  return `${y}-${m}-${date} ${h}:${min}:${s}`;
}


/** 引擎显示名 —— 直接用 `@shared/types` 的单一真源。
 *  本文件原持一份拷贝，与真源在 claude / dsh 上不一致（Claude/Claude Code、
 *  DSH/DeepSeek Harness），且与移动端另两份拷贝彼此也不一致。
 *  移动端 EngineId 是 string 别名，故断言放宽；调用处 `?? id` 兜底。 */
const ENGINE_LABEL_MAP = ENGINE_LABELS as Record<string, string>;

type Category = 'general' | 'permissions' | 'context' | 'engines' | 'notifications' | 'tools' | 'info';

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
  { id: 'permissions', key: 'catPermissions' },
  { id: 'context', key: 'catContext' },
  { id: 'engines', key: 'catEngines' },
  { id: 'notifications', key: 'catNotifications' },
  { id: 'tools', key: 'catTools' },
  { id: 'info', key: 'catDevice' },
];

function applyPublicSettingsPatch(prev: PublicSettings, patch: PublicSettingsPatch): PublicSettings {
  // 命令字段（`*Delta`）先剥离：它们是**写形态**，不是设置项。顶层 `...patch` spread 会把
  // 它们原样挂进本地 settings（`{opencodeHiddenModelsDelta: {...}}`），既污染本地快照，
  // 又让下游 `settings.opencodeHiddenModels` 的语义变得可疑 —— 服务端同样要剥离
  //（`resolveHiddenModelsDeltaPatch`），两端同口径。
  const { opencodeHiddenModelsDelta, ompHiddenModelsDelta, ompRpcHiddenModelsDelta, ...plain } = patch;
  void opencodeHiddenModelsDelta;
  void ompHiddenModelsDelta;
  void ompRpcHiddenModelsDelta;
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
  // 模型展示黑名单（第四条先例，2026-10-05）：走**增量** `{add,remove}`，本地乐观投影
  // 必须与服务端同一套合并口径（`mergeHiddenModelsDelta`），否则本地与服务端各算一套、
  // 界面当场与权威值分叉。为什么不整表：用户的动作是「点某一行的眼睛」，他从未检视数组里
  // 另外那几百项，整表写入等于替他没看过的每一项做断言 —— 另一端在此期间改的 slug 会被
  // 静默抹掉，且两端会**一致地**显示错误结果（主进程权威），任何「比对两端快照」的验收
  // 都抓不到。增量写不碰没点过的 slug，这条丢更新的通道从根上不存在。
  const opencodeHiddenModels = patch.opencodeHiddenModelsDelta
    ? mergeHiddenModelsDelta(prev.opencodeHiddenModels, patch.opencodeHiddenModelsDelta)
    : prev.opencodeHiddenModels;
  const ompHiddenModels = patch.ompHiddenModelsDelta
    ? mergeHiddenModelsDelta(prev.ompHiddenModels, patch.ompHiddenModelsDelta)
    : prev.ompHiddenModels;
  const ompRpcHiddenModels = patch.ompRpcHiddenModelsDelta
    ? mergeHiddenModelsDelta(prev.ompRpcHiddenModels, patch.ompRpcHiddenModelsDelta)
    : prev.ompRpcHiddenModels;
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
  return {
    ...prev,
    ...plain,
    notifications: patch.notifications ? { ...prev.notifications, ...patch.notifications } : prev.notifications,
    // errorRetry 是嵌套对象且 patch 允许部分字段 → 显式深合并（否则回落到部分形态）。
    errorRetry: patch.errorRetry
      ? {
          enabled: patch.errorRetry.enabled ?? prev.errorRetry?.enabled ?? false,
          maxAttempts: patch.errorRetry.maxAttempts ?? prev.errorRetry?.maxAttempts ?? 3,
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
    vision: patch.vision ? { ...prev.vision, ...patch.vision } : prev.vision,
    browserUse: patch.browserUse ? { ...prev.browserUse, ...patch.browserUse } : prev.browserUse,
    stt,
    engineDefaults,
    subagentRoles,
    opencodeHiddenModels,
    ompHiddenModels,
    ompRpcHiddenModels,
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

/** 引擎编译期内置代理（与桌面 SettingsSubagents.EngineBuiltinAgentsBlock 同源同口径）：
 *  claude 内置 Explore 的模型解析被 CLI 硬编码落 opus 别名槽位、Plan 真跟随主模型 —— 本应用
 *  既不注册也不覆盖，但必须如实说出来，否则设置页的「跟随主模型」与引擎实际行为相反即是静默谎言。
 *  引擎侧开关（escapeEnv）不走引擎配置面写入，而是**进程级 env 注入**：勾选集存
 *  settings.builtinAgentSwitches，主进程 spawn 时按台账取变量名注册（值只做选择，用户值
 *  不可能携带任意 env 名 —— 防注入）。
 *  同名接管（takeover）是**第二个**受控口子：把来源角色的 prompt/工具/模型顶到引擎原生
 *  agent 名上注册 —— 代价（引擎只读护栏与 CLAUDE.md 隔离失效）在块内常驻明示，
 *  来源角色不存在时勾选行禁用并点名去恢复模板。 */
function EngineBuiltinAgentsBlock({
  engine,
  commit,
  modelLabels,
}: {
  engine: EngineId;
  commit: (patch: PublicSettingsPatch) => void;
  /** 别名槽位 → 展示名（claude；与桌面 claudeModelLabels 同源）：
   *  内置代理文案「固定 opus 槽位 → {actual}」两端必须显示同一个真实模型名。 */
  modelLabels?: Record<string, string>;
}): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  // 下发证据档（主进程 SSOT；hook 必须在早退之前）：无档位不渲染（不编造）。
  const evidence = useRemoteStore((s) => s.subagentApplyEvidence?.[engine]);
  const agents = engineBuiltinAgents(engine);
  if (agents.length === 0) return null;
  const switches = settings?.builtinAgentSwitches ?? [];
  const escapeEnvs = agents.map((a) => a.escapeEnv?.name).filter((v): v is string => !!v);
  /** 开关写入（整体覆盖集合）：空集合会被桌面 sanitize 收敛回 undefined = 不注入任何变量。 */
  const toggleSwitch = (key: string, on: boolean): void => {
    const next = on ? [...new Set([...switches, key])] : switches.filter((v) => v !== key);
    commit({ builtinAgentSwitches: next });
  };
  const storedRoles = settings?.subagentRoles?.[engine] ?? [];
  const takeovers = settings?.builtinAgentTakeovers ?? [];
  /** 接管写入（整体覆盖集合，与开关集同款纪律）：键 = `<engine>:<AgentId>`；
   *  只对台账登记了 takeover 的条目开放，来源角色缺失时勾选行禁用（桌面同款语义）。 */
  const toggleTakeover = (key: string, on: boolean): void => {
    const next = on ? [...new Set([...takeovers, key])] : takeovers.filter((v) => v !== key);
    commit({ builtinAgentTakeovers: next });
  };
  const hasTakeover = agents.some((a) => !!a.takeover);
  return (
    <SettingGroup>
      <div className="px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-medium text-ink-soft">{t('engineBuiltinAgentsTitle')}</span>
          <span className="ml-auto shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
            {t('engineBuiltinAgentsReadonly')}
          </span>
        </div>
        {agents.map((a) => {
          const takeover = a.takeover;
          const switchKey = builtinAgentSwitchKey(engine, a.id);
          // {role} 与桌面同口径：优先角色显示名（用户看到的是「深度探索」），角色缺失时回落 slug。
          const roleSlug = takeover?.appRoleSlug ?? '';
          const roleReady = !!roleSlug && storedRoles.some((r) => r.slug === roleSlug);
          const roleName = storedRoles.find((r) => r.slug === roleSlug)?.displayName ?? roleSlug;
          const takeoverOn = takeovers.includes(switchKey);
          return (
            <div key={a.id} className="mt-2 flex items-start gap-2">
              <span className="shrink-0 text-[12px] leading-5">{a.icon}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="shrink-0 font-mono text-[11.5px] leading-5 text-ink-soft">{a.id}</span>
                  {/* {actual}：移动端设置层没有「别名 → 实际模型 id」映射（该映射只随会话
                      runtime 投影下发），故回落别名自身 —— 与桌面 claudeLabels[alias] ?? alias
                      的兜底同口径；有网关重映射时桌面多显示实际模型，手机端不猜。 */}
                  <span className="ml-auto shrink-0 whitespace-nowrap text-[10.5px] leading-5 text-ink-soft">
                    {a.modelPolicy.kind === 'inherit'
                      ? t('engineBuiltinAgentInherit')
                      : t('engineBuiltinAgentAliasCap', {
                          alias: a.modelPolicy.alias,
                          actual: modelLabels?.[a.modelPolicy.alias] ?? a.modelPolicy.alias,
                        })}
                  </span>
                </div>
                <div className="truncate text-[10.5px] leading-4 text-ink-faint" title={a.description}>
                  {a.description}
                </div>
                {/* 引擎侧开关（受控 env 注入）：本应用唯一能改写内置模型策略的口子。
                    标签用引擎侧真实变量名，值只做选择 —— 用户值不带 env 名，杜绝任意注入。 */}
                {a.escapeEnv && (
                  <label className="mt-1 flex items-start gap-2 py-0.5 text-[10.5px] leading-4 text-ink-faint">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 shrink-0"
                      style={{ accentColor: 'var(--accent)' }}
                      checked={switches.includes(switchKey)}
                      onChange={(e) => toggleSwitch(switchKey, e.target.checked)}
                    />
                    <span className="min-w-0">{t('engineBuiltinAgentEscapeToggle', { env: a.escapeEnv.name })}</span>
                  </label>
                )}
                {/* 同名接管（默认关闭）：把来源角色的 prompt/工具/模型顶到引擎原生 agent 名上；
                    来源角色缺失时禁用并点名缺谁（与桌面同款语义，不猜不造定义）。代价提示
                    在块尾常驻一条（手机端没有悬停，不藏进 tooltip）。 */}
                {takeover && (
                  <label className="mt-1 flex items-start gap-2 py-0.5 text-[10.5px] leading-4 text-ink-faint">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 shrink-0 disabled:opacity-50"
                      style={{ accentColor: 'var(--accent)' }}
                      disabled={!roleReady && !takeoverOn}
                      checked={takeoverOn}
                      onChange={(e) => toggleTakeover(switchKey, e.target.checked)}
                    />
                    <span className="min-w-0">{t('engineBuiltinAgentTakeoverToggle', { agent: a.id, role: roleName })}</span>
                  </label>
                )}
                {takeover && !roleReady && (
                  <p className="mt-0.5 text-[10.5px] leading-4 text-warn">
                    {t('engineBuiltinAgentTakeoverNeedsRole', { role: roleName })}
                  </p>
                )}
              </div>
            </div>
          );
        })}
        {hasTakeover && (
          <p className="mt-2 text-[10.5px] leading-4 text-ink-faint">{t('engineBuiltinAgentTakeoverHint')}</p>
        )}
        {evidence && (
          <p className="mt-2 flex items-center gap-1.5 text-[10.5px] leading-4 text-ink-faint">
            <span className={'h-1.5 w-1.5 shrink-0 rounded-full ' + (evidence === 'ack' ? 'bg-accent' : 'bg-warn')} />
            {t(evidence === 'ack' ? 'subagentEvidenceAck' : 'subagentEvidenceAssumed')}
          </p>
        )}
        {escapeEnvs.length > 0 && (
          <p className="mt-2 text-[10.5px] leading-4 text-ink-faint">
            {t('engineBuiltinAgentsHint', { env: escapeEnvs.join(' / ') })}
          </p>
        )}
      </div>
    </SettingGroup>
  );
}

/** 模型目录项 → 选择器选项：provider 分组与对话内模型选择器**同一口径**
 *  （`SessionToolbar.groupModels`：slug 的 `provider/` 前缀即分组键）。
 *  主进程目录 label 拼的是「provider / 展示名」，分组头已表达 provider →
 *  行内去掉同前缀，避免组头下每行再重复一遍。无斜杠的槽位（claude 别名 /
 *  `inherit`）不分组、原样展示。 */
function modelOptionOf(m: { value: string; label: string }): { value: string; label: string; group?: string } {
  const group = modelSlugProvider(m.value);
  const prefix = group ? `${group} / ` : '';
  // 大小写不敏感：opencode 的 label 用 providerName（`Anthropic / …`），slug 前缀是
  // providerID（`anthropic`）—— 同一 provider 的两种写法，不能因大小写漏剥。
  const bare =
    prefix && m.label.toLowerCase().startsWith(prefix.toLowerCase()) ? m.label.slice(prefix.length) : m.label;
  return {
    value: m.value,
    label: bare,
    ...(group ? { group } : {}),
  };
}

/** 子代理角色（引擎级作用域）：只提供模型覆盖，其余字段原样回传不丢。
 *  与桌面同源 —— 内置角色清单与「不覆盖」真值语义都来自 @shared，不另立一份。 */
function SubagentRolesSection({
  engine,
  models,
  modelsAvailable,
  commit,
  modelLabels,
}: {
  engine: EngineId;
  models: ReadonlyArray<{ value: string; label: string }>;
  modelsAvailable: boolean;
  commit: (patch: PublicSettingsPatch) => void;
  modelLabels?: Record<string, string>;
}): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const [restoring, setRestoring] = useState(false);
  const restoringRef = useRef(false);
  const rows = useMemo(
    () => mergedSubagentRoles(engine, settings?.subagentRoles?.[engine]),
    [engine, settings?.subagentRoles],
  );
  if (rows.length === 0 && engine !== 'claude') return null;
  const restorePresets = async (): Promise<void> => {
    if (engine !== 'claude' || restoringRef.current) return;
    const current = useRemoteStore.getState();
    if (!current.settings || current.settings.subagentRoles?.claude?.length) return;
    restoringRef.current = true;
    setRestoring(true);
    try {
      // 不走乐观 commit：只有服务端确认后的 settings 才展示角色；失败沿用 store 的提示与对账。
      await current.updateSettings({ subagentRoles: { claude: restoreClaudeSubagentPresets([]) } });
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
   *  @shared/subagentCapabilities，与桌面 Composer / SettingsSubagents 同口径。 */
  const baseOptions = [
    { value: 'inherit', label: t('engineDefaultFollow') },
    ...models.filter((m) => isValidSubagentModel(engine as SharedEngineId, m.value)).map(modelOptionOf),
  ];
  /** 当前角色模型即使被隐藏也保留：目录已被服务端按展示黑名单过滤，缺了它选择器
   *  只剩「跟随引擎默认」，用户既看不到原模型也无法改回（与模型选择器同口径）。 */
  const optionsFor = (current: string): typeof baseOptions => {
    if (!current || current === 'inherit' || baseOptions.some((o) => o.value === current)) return baseOptions;
    const group = modelSlugProvider(current);
    return [{ value: current, label: current, ...(group ? { group } : {}) }, ...baseOptions];
  };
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
      <p className="mb-1 px-1 text-[11.5px] leading-relaxed text-ink-faint">
        {t('subagentHint', { follow: t('engineDefaultFollow') })}
        {scope === 'global' ? ` ${t('subagentScopeEngineHint')}` : ''}
      </p>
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
            hint={(() => {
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
              options={optionsFor(r.model)}
              onChange={(model) => setModel(r.slug, model)}
              placeholder={t('engineDefaultFollow')}
              className="max-w-[190px]"
              listStyle="model"
            />
          </SettingRow>
        ))}
      </SettingGroup>
      {/* 生效进度：codex/omp 改动要等本引擎的对话收尾才挂起换配置（claude 热下发、
          opencode/kimi 等共享 server 换代，都在主进程算好后推过来）。 */}
      <SubagentApplyStatusLine engine={engine} />
    </Section>
  );
}

function KimiSubagentSection({ models }: { models: ReadonlyArray<{ value: string; label: string }> }): JSX.Element {
  const t = useT();
  const cfg = useRemoteStore((s) => s.settings?.kimiSubagentModel);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const model = cfg?.model ?? 'inherit';
  // 候选项与写入入口**同源同口径**（@shared/subagentCapabilities）：kimi 的值是用户自定义
  // 别名，语法与逐角色引擎的模型 id 不同（实测含空格/斜杠的 `GLM 5.3`、`wb/deepseek-flash`）。
  // 两端各写一份正则的后果就是「下拉给得出、主进程存不下」→ RPC -32602 →「设置保存失败」。
  const options = [
    { value: 'inherit', label: t('engineDefaultFollow') },
    ...(model !== 'inherit' && !models.some((m) => m.value === model) ? [{ value: model, label: model }] : []),
    ...models.filter((m) => m.value !== 'inherit' && isValidSubagentModel('kimi', m.value)),
  ];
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
      <p className="px-1 text-[11.5px] leading-relaxed text-ink-faint">{t('kimiSubagentHint')}</p>
      {!cfg && <p className="px-1 text-[11.5px] text-warn">{t('kimiSubagentUpgrade')}</p>}
      <SettingGroup>
        <SettingRow label={t('subagentModels')}>
          <MobileSelect title={t('subagentModels')} value={model} options={options} disabled={!cfg || saving}
            onChange={(value) => void save({ model: value })} className="max-w-[190px]" />
        </SettingRow>
        <SettingRow label={t('kimiSubagentForce')} hint={t('kimiSubagentForceHint')}>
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

function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }): JSX.Element {
  return (
    <button
      disabled={disabled}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40"
      style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
      aria-pressed={checked}
    >
      <span
        className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
        style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
      />
    </button>
  );
}
function SettingGroup({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return (
    <div
      className={`overflow-hidden rounded-2xl bg-bg-panel/75 divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] ${className}`}
    >
      {children}
    </div>
  );
}

function SettingRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink leading-snug">
          {label}
        </div>
        {hint && (
          <div className="mt-0.5 text-[11.5px] text-ink-faint leading-normal">
            {hint}
          </div>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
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

/** 满窗降切规则行：本地草稿 + 失焦提交（同系统提示词草稿模式，防回流打断输入）。 */
function FallbackRuleRow({
  rule,
  onCommit,
  onRemove,
}: {
  rule: ContextFallbackRule;
  onCommit: (next: ContextFallbackRule) => void;
  onRemove: () => void;
}): JSX.Element {
  const t = useT();
  const [match, setMatch] = useState(rule.match);
  const [to, setTo] = useState(rule.to);
  useEffect(() => {
    setMatch(rule.match);
    setTo(rule.to);
  }, [rule.match, rule.to]);
  const commitLocal = (): void => {
    const next = { match: match.trim(), to: to.trim() };
    if (next.match !== rule.match || next.to !== rule.to) onCommit(next);
  };
  const inputClass =
    'min-w-0 flex-1 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-[12px] font-mono text-ink outline-none transition focus:ring-1 focus:ring-accent';
  return (
    <div className="flex items-center gap-2 px-4 py-3">
      <input
        value={match}
        onChange={(e) => setMatch(e.target.value)}
        onBlur={commitLocal}
        placeholder={t('contextFallbackMatch')}
        className={inputClass}
      />
      <span className="shrink-0 text-ink-faint">→</span>
      <input
        value={to}
        onChange={(e) => setTo(e.target.value)}
        onBlur={commitLocal}
        placeholder={t('contextFallbackTo')}
        className={inputClass}
      />
      <button
        type="button"
        onClick={onRemove}
        aria-label={t('delete')}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition active:scale-90 active:bg-bg-hover"
      >
        <X size={14} />
      </button>
    </div>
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
  const [category, setCategory] = useState<Category>(focusEngine ? 'engines' : savedCategory);
  const [selectedEngine, setSelectedEngine] = useState<string>(focusEngine ?? settings?.engineOrder[0] ?? 'codex');
  // 滚动容器 ref + 待定回贴目标（同桌面 SettingsView 的两段式：先同拍写、再等异步内容长高重贴）。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const restoreTargetRef = useRef<number | null>(null);
  // 最近一次程序化写入后的实际落点 —— onScroll 靠它区分「我们的回贴」与「用户真滚了」。
  const lastWrittenRef = useRef<number | null>(null);
  // 深链是「带着目的进来」→ 引擎页旧记忆位置作废、从头看（否则落在半截）。
  // 初值分支已在 useState 里落到 engines，这里处理**挂载后 prop 变化**（同一实例内
  // 再次深链）；首帧那次不必重复写。
  useEffect(() => {
    if (!focusEngine) return;
    savedScrollByCategory.delete('engines');
    restoreTargetRef.current = 0;
    lastWrittenRef.current = 0;
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    setSelectedEngine(focusEngine);
    setCategory('engines');
  }, [focusEngine]);
  // 分类变化即记账（含用户点分类、深链改分类）；重挂载时初值来自 savedCategory，故此处
  // 只在真实切换时写，首帧渲染不会把初值又写一遍（写了也是同值，无副作用）。
  useEffect(() => {
    savedCategory = category;
  }, [category]);
  // 滚动回贴：与 DOM 提交同拍写回该分类的记忆位置（layout effect，避免先闪一帧顶部）。
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const target = savedScrollByCategory.get(category) ?? 0;
    restoreTargetRef.current = target;
    scroller.scrollTop = target;
    lastWrittenRef.current = scroller.scrollTop;
  }, [category]);

  // 滚动回贴（二）：引擎页目录是异步 RPC（实测 4–46s），首帧内容矮 → 上面写的
  // scrollTop 被钳在半截。等内容长高期间持续重贴，直到能承载目标或用户主动滚动。
  // 内容变化以 MutationObserver 捕获（目录到达 = React 插入新行）；容器自身尺寸
  // 变化（转屏/软键盘）用 ResizeObserver 兜底 —— 与 useEdgeFade 同款守卫口径。
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const reapply = (): void => {
      const target = restoreTargetRef.current;
      if (target === null) return;
      // 值对账（**先于**任何写入）：当前值已偏离我们上次写入的落点 → 用户动过了，
      // 立即放弃待定。不能只靠 onScroll 事件判定 —— scroll 事件是异步任务，可能
      // 晚于本次回调（MutationObserver 是微任务、ResizeObserver 在渲染步前），
      // 那样会把用户拽回旧位置，且随后的 scroll 事件读到的正是被拽回的值、
      // 恰等于 lastWritten 而被误当作程序化回贴 → 这次滚动连账都不记。
      if (scroller.scrollTop !== lastWrittenRef.current) {
        restoreTargetRef.current = null;
        return;
      }
      // 直接写目标、**不自行钳制**：钳是浏览器的事（内容不够高时它自己会截断），
      // 手写 `Math.min(target, scrollHeight - clientHeight)` 反而引入「高度不可测」
      // 这一额外依赖（jsdom 恒 0、真实浏览器布局前也可能为 0）→ 会把位置钳成 0。
      if (scroller.scrollTop !== target) scroller.scrollTop = target;
      lastWrittenRef.current = scroller.scrollTop;
      // 目标被完整接受 → 回贴完成，撤下待定（此后由 onScroll 正常记账）。
      if (scroller.scrollTop >= target) restoreTargetRef.current = null;
    };
    const mo = new MutationObserver(reapply);
    mo.observe(scroller, { childList: true, subtree: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(reapply) : null;
    ro?.observe(scroller);
    reapply();
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
  }, [category]);

  /** 滚动实时记账：与 `lastWrittenRef` 相等 = 我们自己的程序化回贴，跳过；
   *  不等 = 用户真的滚了 → 撤销待定窗口，免得后续把用户拽回旧位置。 */
  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const top = e.currentTarget.scrollTop;
    if (top === lastWrittenRef.current) return;
    lastWrittenRef.current = null;
    restoreTargetRef.current = null;
    savedScrollByCategory.set(category, top);
  };
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  // 「下一次目录请求是否由重试触发」的一次性意图（ref）+ 非空计数（驱动 effect）：
  // 不能用 `retry > 0` 恒真 —— 置位后无复位路径，用户点过一次重试后本页每次进入
  // 「引擎」分类都会绕开桌面聚合缓存，反而让某引擎挂掉的机器反复重付段预算。
  const catalogRefreshRef = useRef(false);
  const [catalogRetry, setCatalogRetry] = useState(0);
  const [addingFallback, setAddingFallback] = useState(false);
  /** 模型展示管理抽屉（opencode / omp / omp-rpc 专属）。 */
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const commit = (patch: PublicSettingsPatch): void => {
    if (settings) useRemoteStore.setState({ settings: applyPublicSettingsPatch(settings, patch) });
    void updateSettings(patch);
  };

  const rows: Array<[string, string]> = [
    [t('buildTime'), formatBuildTime(__BUILD_AT__)],
    [t('hostName'), hostInfo?.hostName ?? ''],
    [t('desktopVersion'), hostInfo?.appVersion ?? ''],
    [t('protocolVersion'), String(settings ? 1 : '')],
    [t('relayUrlText'), relayUrl],
    [t('deviceNameText'), deviceName],
    [t('deviceIdText'), deviceId || ''],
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
    if (category !== 'engines') return;
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError(false);
    // 一次响应已含全部引擎 + 档位，切换引擎 chip 不必重拉（目录探测是秒级重操作）。
    // 重试带 refresh 绕开桌面聚合缓存：段级失败（如某引擎启动失败）时若仍走缓存，
    // 60s 内重试永远得到同一份缺段目录。**首次不带** —— 首次也带就等于永不命中该缓存。
    const wantRefresh = catalogRefreshRef.current;
    catalogRefreshRef.current = false;
    client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', wantRefresh ? { refresh: true } : {}, CATALOG_TIMEOUT_MS)
      .then((c) => {
        if (!cancelled) setCatalog(c);
      })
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
    const order = [...settings.engineOrder];
    const to = index + dir;
    if (to < 0 || to >= order.length) return;
    const [item] = order.splice(index, 1);
    if (!item) return;
    order.splice(to, 0, item);
    commit({ engineOrder: order });
  };

  const engineDef = settings.engineDefaults?.[selectedEngine] ?? {};
  const engineModels = catalog?.[selectedEngine]?.models ?? [];
  const selectedModel = engineModels.find((m) => m.value === engineDef.modelId);
  // 未选具体模型（跟随引擎默认 / 模型不在目录里）时用引擎级兜底档位：
  //  codex/omp/claude 桌面端在同样场景下可选档位，手机端缺这层兜底会整行禁用。
  const engineEfforts = selectedModel
    ? selectedModel.efforts
    : catalog?.[selectedEngine]?.defaultEfforts ?? [];
  // dsh 模式清单（仅 dsh 有）。isDefault 项 = 本程序未配时实际生效的那个，
  // 故「跟随引擎默认」这一档要如实带上它的名字（用户要求看到实际值）。
  const enginePresets = catalog?.[selectedEngine]?.presets ?? [];
  const defaultPreset = enginePresets.find((p) => p.isDefault) ?? enginePresets[0];

  // ── 模型展示管理（opencode / omp / omp-rpc）──
  // omp 与 omp-rpc **同二进制同模型目录**，但**黑名单各自独立、互不套用**（`ompHiddenModels`
  // 与 `ompRpcHiddenModels` 是设置页两栏各自那一栏的设置）—— 与桌面 `Composer`/`modelCatalogs`、
  // 主进程 `rpcHandler` 目录分支 / `remoteService.filterHiddenModels` 同口径。若把 omp-rpc 的
  // `onPersist` 落到 omp 名单上，就会污染另一栏的隐藏集（跨引擎静默耦合）。
  // `rows` 取**未过滤**的 `visibility.rows`（管理面），不是 `models`（选择面，已滤掉
  // 黑名单）—— 用 `models` 渲染管理列表会让刚隐藏的模型当场消失、用户再也点不回来。
  // 黑名单本体恒下发数组；`undefined` = 电脑端版本较旧没有该功能 → 只读态。
  const visibilityEngine =
    selectedEngine === 'opencode' || selectedEngine === 'omp' || selectedEngine === 'omp-rpc' ? selectedEngine : null;
  const visibilityRows = catalog?.[selectedEngine]?.visibility?.rows ?? [];
  const visibilityHidden =
    visibilityEngine === 'opencode'
      ? settings.opencodeHiddenModels
      : visibilityEngine === 'omp'
        ? settings.ompHiddenModels
        : visibilityEngine === 'omp-rpc'
          ? settings.ompRpcHiddenModels
        : undefined;

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col text-ink">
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
                <SettingRow label={t('hapticFeedbackLabel')} hint={t('hapticFeedbackHint')}>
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
                  <SettingRow label={t('errorRetryAttempts')}>
                    <NumberField
                      value={settings.errorRetry.maxAttempts}
                      min={1}
                      max={10}
                      onCommit={(maxAttempts) => commit({ errorRetry: { enabled: true, maxAttempts } })}
                    />
                  </SettingRow>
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

        {category === 'context' && (
          <>
            <Section title={t('catContext')}>
              <SettingGroup>
                <SettingRow label={t('autoCompactRatio')} hint={t('autoCompactRatioHint')}>
                  <Segmented
                    value={String(settings.autoCompactRatio)}
                    options={[
                      { id: '0', label: t('close') },
                      { id: '50', label: '50%' },
                      { id: '60', label: '60%' },
                      { id: '70', label: '70%' },
                      { id: '80', label: '80%' },
                      { id: '90', label: '90%' },
                      { id: '95', label: '95%' },
                    ]}
                    onChange={(v) => commit({ autoCompactRatio: Number(v) })}
                  />
                </SettingRow>
                <SettingRow label={t('codeCollapseThreshold')} hint={t('codeCollapseThresholdHint')}>
                  <NumberField
                    value={settings.codeCollapseThreshold ?? 20}
                    min={0}
                    max={200}
                    onCommit={(codeCollapseThreshold) => commit({ codeCollapseThreshold })}
                  />
                </SettingRow>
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

            <Section title={t('contextFallbackTitle')}>
              <SettingGroup>
                {(settings.contextFallbackRules ?? []).length === 0 && !addingFallback && (
                  <p className="px-4 py-3 text-[12px] text-ink-faint">{t('contextFallbackEmpty')}</p>
                )}
                {(settings.contextFallbackRules ?? []).map((rule, i) => (
                  <FallbackRuleRow
                    key={`${rule.match}→${rule.to}`}
                    rule={rule}
                    onCommit={(next) =>
                      commit({
                        contextFallbackRules: (settings.contextFallbackRules ?? []).map((r, idx) => (idx === i ? next : r)),
                      })
                    }
                    onRemove={() =>
                      commit({
                        contextFallbackRules: (settings.contextFallbackRules ?? []).filter((_, idx) => idx !== i),
                      })
                    }
                  />
                ))}
                {addingFallback && (
                  <FallbackRuleRow
                    rule={{ match: '', to: '' }}
                    onCommit={(next) => {
                      setAddingFallback(false);
                      if (next.match && next.to && next.match !== next.to) {
                        commit({ contextFallbackRules: [...(settings.contextFallbackRules ?? []), next] });
                      }
                    }}
                    onRemove={() => setAddingFallback(false)}
                  />
                )}
              </SettingGroup>
              <div className="mt-1.5 flex items-start justify-between gap-2 px-1">
                <span className="text-[11px] leading-5 text-ink-faint">{t('contextFallbackHint')}</span>
                {!addingFallback && (
                  <button
                    type="button"
                    onClick={() => setAddingFallback(true)}
                    className="shrink-0 rounded-lg px-2.5 py-1 text-[12px] font-medium text-accent transition active:scale-95"
                    style={{ background: 'var(--bg-active)' }}
                  >
                    {t('contextFallbackAdd')}
                  </button>
                )}
              </div>
            </Section>
          </>
        )}

        {category === 'engines' && (
          <>
            <Section title={t('engineOrder')}>
              <SettingGroup>
                {settings.engineOrder.map((id, i) => (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2.5 px-4 py-3 transition hover:bg-bg-hover/30"
                  >
                    <span className="flex min-w-0 items-center gap-2.5 text-[13px] text-ink">
                      <EngineIcon engine={id} size={15} className="shrink-0" />
                      <span className="truncate font-medium">{ENGINE_LABEL_MAP[id] ?? id}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveEngine(i, -1)}
                        disabled={i === 0}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft hover:bg-bg-hover/80 hover:text-ink disabled:opacity-25 active:scale-90"
                        aria-label="上移"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveEngine(i, 1)}
                        disabled={i === settings.engineOrder.length - 1}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft hover:bg-bg-hover/80 hover:text-ink disabled:opacity-25 active:scale-90"
                        aria-label="下移"
                      >
                        <ArrowDown size={14} />
                      </button>
                    </span>
                  </div>
                ))}
              </SettingGroup>
              <p className="mt-1.5 px-1 text-[11px] text-ink-faint">
                {t('engineOrderHint')}
              </p>
            </Section>

            <Section title={t('engineDefaults')}>
              <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
                {settings.engineOrder.map((id) => (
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
                    {ENGINE_LABEL_MAP[id] ?? id}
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
                  {(catalogError || !catalog?.[selectedEngine]) && (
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
                        value={engineDef.modelId ?? ''}
                        options={[
                          { value: '', label: t('engineDefaultFollow') },
                          ...engineModels.map(modelOptionOf),
                        ]}
                        onChange={(modelId) => {
                          // 只提交被改引擎的条目（服务端按引擎合并），不把本地整表写回，
                          //  避免覆盖另一端刚改的其它引擎默认值。
                          // 空串 = 显式清空（跟随引擎默认）：写成 undefined 会在 JSON 序列化时
                          //  丢键，服务端按「未提供」保留旧值 → 界面回弹，即用户看到的「设置失败」。
                          commit({ engineDefaults: { [selectedEngine]: { modelId, effort: '' } } });
                        }}
                        placeholder={t('engineDefaultFollow')}
                        className="max-w-[200px]"
                        listStyle="model"
                      />
                    </SettingRow>
                    <SettingRow label={t('engineDefaultEffort')}>
                      <MobileSelect
                        title={t('engineDefaultEffort')}
                        value={engineDef.effort ?? ''}
                        disabled={!engineEfforts.length}
                        options={[
                          { value: '', label: t('engineDefaultFollow') },
                          ...engineEfforts.map((ef) => ({
                            value: ef,
                            label: ef,
                          })),
                        ]}
                        onChange={(effort) => {
                          commit({ engineDefaults: { [selectedEngine]: { effort } } });
                        }}
                        placeholder={t('engineDefaultFollow')}
                        className="max-w-[140px]"
                      />
                    </SettingRow>
                    {/* dsh 专属：默认模式（agent preset）。仅 dsh 渲染 —— 其余引擎无此概念。
                        「跟随引擎默认」档的文案带上实际会用的那个（isDefault），
                        否则用户看不出未配置时到底跑哪种模式。 */}
                    {selectedEngine === 'dsh' && enginePresets.length > 0 && (
                      <SettingRow
                        label={t('agentPreset')}
                        hint={(() => {
                          // 描述必须外显（手机端无 hover）：dsh 内置四档在 roster 里
                          // 没有 name/description，不显示这行用户只看到「PTC / 创造」。
                          const sel = enginePresets.find((p) => p.id === (engineDef.agentPreset ?? defaultPreset?.id ?? ''));
                          return sel ? dshPresetDisplay(sel, currentLocale).description : undefined;
                        })()}
                      >
                        <MobileSelect
                          title={t('agentPreset')}
                          value={engineDef.agentPreset ?? ''}
                          options={[
                            {
                              value: '',
                              label: defaultPreset
                                ? t('agentPresetFollowNamed', { name: dshPresetLabel(defaultPreset, currentLocale) })
                                : t('engineDefaultFollow'),
                            },
                            ...enginePresets.map((p) => ({ value: p.id, label: dshPresetLabel(p, currentLocale) })),
                          ]}
                          onChange={(agentPreset) => {
                            // 空串 = 显式清空（回落 dsh 侧 roster 默认）：与服务端
                            // mergeEngineDefaultsPatch 的「空串删除字段」语义一致，
                            // 不可写 undefined（JSON 丢键 → 服务端当「未提供」保留旧值）。
                            commit({ engineDefaults: { [selectedEngine]: { agentPreset } } });
                          }}
                          placeholder={t('engineDefaultFollow')}
                          className="max-w-[200px]"
                        />
                      </SettingRow>
                    )}
                  </SettingGroup>
                </>
              )}
            </Section>

            {/* 模型展示管理（opencode / omp / omp-rpc）：**独立 Section**，不塞进上面 engineDefaults 的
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
                          : t('mvShown', {
                              a: visibilityRows.filter((r) => !visibilityHidden.includes(r.slug)).length,
                              b: visibilityRows.length,
                            })}
                      </span>
                    </span>
                    <ChevronRight size={16} className="shrink-0 text-ink-faint" />
                  </button>
                </SettingGroup>
              </Section>
            )}

            {/* 子代理角色（引擎级作用域）：与桌面设置页同源同形 —— 只提供模型覆盖，
                其余字段（prompt/tools/description）原样回传不丢。 */}
            {selectedEngine === 'kimi' && <KimiSubagentSection models={engineModels} />}
            {selectedEngine !== 'kimi' && (selectedEngine === 'claude' || (!catalogLoading && catalog)) && (
              <SubagentRolesSection
                key={selectedEngine}
                engine={selectedEngine}
                models={engineModels}
                modelsAvailable={selectedEngine !== 'claude' || (!catalogLoading && !!catalog?.claude?.models.length)}
                // 别名 → 展示名（claude；两端同源）：内置代理文案用它显示真实模型名。
                modelLabels={catalog?.claude?.modelLabels}
                commit={commit}
              />
            )}
          </>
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
                {settings.dshEnabled !== undefined && (
                  <SettingRow label="DSH">
                    <Toggle checked={settings.dshEnabled} onChange={(v) => commit({ dshEnabled: v })} />
                  </SettingRow>
                )}
                <SettingRow label={t('terminalScrollbackLabel')} hint={t('terminalScrollbackHint')}>
                  <Toggle
                    checked={!!settings.terminalScrollback}
                    onChange={(v) => commit({ terminalScrollback: v })}
                  />
                </SettingRow>
              </SettingGroup>
            </Section>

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
                        placeholder={settings.stt.tencentAsr?.hasSecretKey ? '已配置 (输入可覆盖)' : '••••••••••••••••'}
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
                        placeholder="选填"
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
                {rows.map(([k, v]) => (
                  <div
                    key={k}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-[12.5px]"
                  >
                    <span className="shrink-0 text-ink-soft">{k}</span>
                    <div className="flex min-w-0 items-center justify-end gap-1.5">
                      <span className="truncate font-mono text-[11.5px] text-ink" title={v}>
                        {v}
                      </span>
                      {k === t('buildTime') && (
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
                <div className="mt-2 px-1 text-[11.5px] leading-relaxed text-ink-faint">{t('relaySwitchHint')}</div>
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

            <div className="mt-4 rounded-2xl bg-bg-panel/75 p-3.5 text-[11.5px] leading-relaxed text-ink-faint">
              {t('transferCodeHint')}
            </div>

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
      </div>

      {/* 模型展示管理抽屉（portal 顶层，仅 opencode / omp / omp-rpc 可达） */}
      {visibilityEngine && (
        <ModelVisibilitySheet
          open={visibilityOpen}
          onClose={() => setVisibilityOpen(false)}
          engineLabel={ENGINE_LABEL_MAP[visibilityEngine] ?? visibilityEngine}
          rows={visibilityRows}
          hiddenList={visibilityHidden}
          loading={catalogLoading && !catalog}
          // 「段不可得」也算失败：桌面按载荷契约「段不可得 → 不下发该键」投影，此时
          // `catalog[engine]` 缺席**不等于**该引擎没有模型。若不并进来，抽屉会显示
          // 「该引擎目录里没有可管理的模型」且**不给重试** —— 一句假话，还和身后页面上
          // 的「目录加载失败 + 重试」互相矛盾（用户被困在抽屉里，只能关掉再去找页面按钮）。
          failed={(!catalogLoading && !catalog) || (!!catalog && !catalog[selectedEngine])}
          stale={catalogError}
          hint={
            visibilityEngine === 'omp'
              ? t('ompHideHint')
              : visibilityEngine === 'omp-rpc'
                ? t('ompRpcHideHint')
                : t('ocHideHint')
          }
          onPersist={(delta) =>
            // 只提交被改动的 slug（增量）；服务端对权威当前值合并。
            // 三个引擎各走**自己那一栏**的 delta 键（互不套用）。
            commit(
              visibilityEngine === 'omp'
                ? { ompHiddenModelsDelta: delta }
                : visibilityEngine === 'omp-rpc'
                  ? { ompRpcHiddenModelsDelta: delta }
                  : { opencodeHiddenModelsDelta: delta },
            )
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
