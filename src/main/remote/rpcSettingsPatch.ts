/**
 * rpcSettingsPatch — 手机端设置补丁白名单消毒与字段校验。
 */
import { type AppSettings, type EngineId } from '@shared/types';
import { REMOTE_ENGINE_IDS } from './rpcShared';
import { validateAndMergeWarmupPatch } from './antigravityWarmupRpc';
import { sanitizeRemoteSttPatch } from './sttPatch';
import { sanitizeXAgentPublicPatch } from './xagentRpc';
import { sanitizeSessionLinkSettings } from '@shared/sessionLink';
import { sanitizeDeviceThresholds } from '@shared/deviceMetrics';
import type { HiddenModelsDelta, SettingsWritePatch } from '@shared/remote';
import { MODEL_VISIBILITY_SPEC_LIST } from '@shared/modelCatalog';
import { sanitizeComposerLayoutPatch } from '@shared/composerLayout';
import { sanitizeVerboseTranscriptMap } from '@shared/transcriptFold';
import { mergeEngineDefaultsPatch } from '@shared/engineDefaults';
import { mergeRaceSettingsPatch } from '@shared/raceSettings';
import { sanitizeKimiSubagentModel } from '../config/settings';

/** 手机端可修改的公开设置白名单消毒。只允许改 PublicSettings 投影出来的字段，
 *  且嵌套对象必须与当前值合并，避免把 browserUse 等内部字段冲掉。
 *
 *  返回值是 `SettingsWritePatch`：除最终设置值外，还可能携带 `*Delta` **命令字段**
 *  （此处只校验形状、原样透传，由调用方 `resolveHiddenModelsDeltaPatch` 对权威当前值
 *  合并成最终数组并剥离）。 */
export function sanitizeRemotePublicPatch(raw: unknown, current: AppSettings): SettingsWritePatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const patch: SettingsWritePatch = {};

  if (p.language !== undefined) {
    if (p.language === 'zh' || p.language === 'en') patch.language = p.language;
  }
  if (p.themeMode !== undefined) {
    if (p.themeMode === 'light' || p.themeMode === 'white' || p.themeMode === 'dark' || p.themeMode === 'system') patch.themeMode = p.themeMode;
  }
  if (p.closeBehavior !== undefined) {
    if (p.closeBehavior === 'quit' || p.closeBehavior === 'tray') patch.closeBehavior = p.closeBehavior;
  }
  if (p.defaultPermissionMode !== undefined) {
    if (p.defaultPermissionMode === 'default' || p.defaultPermissionMode === 'auto' || p.defaultPermissionMode === 'yolo') {
      patch.defaultPermissionMode = p.defaultPermissionMode;
    }
  }
  if (p.defaultPlanMode !== undefined) {
    if (typeof p.defaultPlanMode === 'boolean') patch.defaultPlanMode = p.defaultPlanMode;
  }
  if (p.engineOrder !== undefined) {
    if (Array.isArray(p.engineOrder)) {
      const order = [
        ...new Set(
          p.engineOrder.filter((x): x is EngineId => typeof x === 'string' && (REMOTE_ENGINE_IDS as string[]).includes(x)),
        ),
      ];
      for (const id of REMOTE_ENGINE_IDS) {
        if (!order.includes(id)) order.push(id);
      }
      patch.engineOrder = order;
    }
  }
  if (p.notifications !== undefined) {
    if (p.notifications && typeof p.notifications === 'object' && !Array.isArray(p.notifications)) {
      const n = p.notifications as Record<string, unknown>;
      const cur = current.notifications;
      patch.notifications = {
        taskComplete: typeof n.taskComplete === 'boolean' ? n.taskComplete : cur.taskComplete,
        question: typeof n.question === 'boolean' ? n.question : cur.question,
        error: typeof n.error === 'boolean' ? n.error : cur.error,
      };
    }
  }
  // 旧版缓存手机包可能仍 POST `vision`：视觉子系统已移除，字段被白名单静默丢弃
  // （不报错、不写盘；投影恒 {enabled:false}，旧包开关表现为回弹）。
  if (p.browserUse !== undefined) {
    if (p.browserUse && typeof p.browserUse === 'object' && !Array.isArray(p.browserUse)) {
      const b = p.browserUse as Record<string, unknown>;
      const cur = current.browserUse;
      patch.browserUse = {
        ...cur,
        enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
        mode: b.mode === 'managed' || b.mode === 'everyday' || b.mode === 'builtin' ? b.mode : cur.mode,
      };
    }
  }
  if (p.computerUse !== undefined) {
    if (typeof p.computerUse === 'boolean') patch.computerUse = p.computerUse;
  }
  if (typeof p.antigravityAutoSwitch === 'boolean') patch.antigravityAutoSwitch = p.antigravityAutoSwitch;
  if (p.antigravityWarmup !== undefined) {
    const merged = validateAndMergeWarmupPatch(p.antigravityWarmup, current.antigravityWarmup);
    if (!merged.ok) return null;
    patch.antigravityWarmup = merged.value;
  }
  if (p.computerUseMode === 'foreground' || p.computerUseMode === 'background') patch.computerUseMode = p.computerUseMode;
    if (p.fullLoadRttMs !== undefined) {
      if (typeof p.fullLoadRttMs === 'number' && Number.isFinite(p.fullLoadRttMs)) {
        patch.fullLoadRttMs = Math.max(50, Math.min(2000, Math.round(p.fullLoadRttMs)));
      }
    }
  if (p.engineTurnTimeoutMin !== undefined) {
    if (typeof p.engineTurnTimeoutMin === 'number' && Number.isFinite(p.engineTurnTimeoutMin)) {
      patch.engineTurnTimeoutMin = Math.max(0, Math.min(720, Math.round(p.engineTurnTimeoutMin)));
    }
  }
  if (p.cronParallelConcurrency !== undefined) {
    if (typeof p.cronParallelConcurrency === 'number' && Number.isFinite(p.cronParallelConcurrency)) {
      patch.cronParallelConcurrency = Math.max(1, Math.min(20, Math.round(p.cronParallelConcurrency)));
    }
  }
  if (p.deviceMonitor !== undefined) {
    if (p.deviceMonitor && typeof p.deviceMonitor === 'object' && !Array.isArray(p.deviceMonitor)) {
      const dm = p.deviceMonitor as Record<string, unknown>;
      const cur = current.deviceMonitor;
      patch.deviceMonitor = sanitizeDeviceThresholds(
        {
          thresholdPercent: dm.thresholdPercent !== undefined ? dm.thresholdPercent : cur.thresholdPercent,
          minDurationSec: dm.minDurationSec !== undefined ? dm.minDurationSec : cur.minDurationSec,
        },
        // 本次输入非法时保留用户原值，而不是静默重置为编译期默认。
        cur,
      );
    }
  }

  // 手机端首选主题/语言存在 settings.remote 下：整对象合并写回（sanitizeRemoteSettings
  //  保留 hostSecretEncrypted/devices 等既有字段，不会因这次写丢配对信息）。
  // 手机端存在即说明本机已启用远程（配对必有 remote 记录）；缺失时跳过这两个偏好。
  if ((p.mobileTheme !== undefined || p.mobileLanguage !== undefined) && current.remote) {
    const nextRemote: NonNullable<AppSettings['remote']> = { ...current.remote };
    let touched = false;
    if (p.mobileTheme === 'dark' || p.mobileTheme === 'light' || p.mobileTheme === 'system') {
      nextRemote.mobileTheme = p.mobileTheme;
      touched = true;
    }
    if (p.mobileLanguage === 'zh' || p.mobileLanguage === 'en' || p.mobileLanguage === 'auto') {
      nextRemote.mobileLanguage = p.mobileLanguage;
      touched = true;
    }
    // 非法值一律不写（避免无意义回写）。
    if (touched) patch.remote = nextRemote;
  }
  if (p.displayCurrency !== undefined) {
    if (p.displayCurrency === 'usd' || p.displayCurrency === 'cny') patch.displayCurrency = p.displayCurrency;
  }
  if (p.cnyRate !== undefined) {
    if (typeof p.cnyRate === 'number' && Number.isFinite(p.cnyRate)) {
      patch.cnyRate = Math.max(1, Math.min(20, Math.round(p.cnyRate * 10000) / 10000));
    }
  }
  if (p.codeCollapseThreshold !== undefined) {
    if (typeof p.codeCollapseThreshold === 'number' && Number.isFinite(p.codeCollapseThreshold)) {
      patch.codeCollapseThreshold = Math.max(0, Math.min(200, Math.round(p.codeCollapseThreshold)));
    }
  }
  if (p.mobileVerboseTranscript !== undefined) {
    // 详细过程（CLI 风格）· 手机端独立开关：只接受普通对象，键必须是当前在册引擎、
    // 值必须是 boolean；非法项逐条丢弃，全部非法时不写盘（不落空对象）。
    // 消毒真源与桌面设置落盘共用 `@shared/transcriptFold.sanitizeVerboseTranscriptMap`。
    // **桌面字段 `verboseTranscript` 永不放行**：它是桌面显示偏好，手机端无权改写
    // （白名单里没有它 → 随载荷静默丢弃）。
    const cleaned = sanitizeVerboseTranscriptMap(p.mobileVerboseTranscript);
    if (cleaned) patch.mobileVerboseTranscript = cleaned;
  }
  if (p.workspaceAutoTrust !== undefined) {
    if (typeof p.workspaceAutoTrust === 'boolean') patch.workspaceAutoTrust = p.workspaceAutoTrust;
  }
  if (p.htmlPreviewEnabled !== undefined) {
    if (typeof p.htmlPreviewEnabled === 'boolean') patch.htmlPreviewEnabled = p.htmlPreviewEnabled;
  }
  if (p.htmlPreviewExternalResources !== undefined) {
    if (typeof p.htmlPreviewExternalResources === 'boolean') {
      patch.htmlPreviewExternalResources = p.htmlPreviewExternalResources;
    }
  }
  if (p.composerLayout !== undefined) {
    if (!p.composerLayout || typeof p.composerLayout !== 'object' || Array.isArray(p.composerLayout)) return null;
    const cleaned = sanitizeComposerLayoutPatch(p.composerLayout);
    const mobileLayoutPatch = {
      ...(cleaned.mobile !== undefined ? { mobile: cleaned.mobile } : {}),
      ...(cleaned.mobileActiveShortcuts !== undefined
        ? { mobileActiveShortcuts: cleaned.mobileActiveShortcuts }
        : {}),
    };
    if (Object.keys(mobileLayoutPatch).length > 0) patch.composerLayout = mobileLayoutPatch;
  }
  if (p.errorRetry !== undefined) {
    if (p.errorRetry && typeof p.errorRetry === 'object' && !Array.isArray(p.errorRetry)) {
      const r = p.errorRetry as Record<string, unknown>;
      // 局部更新：放行开关、次数与 429 限流策略，退避/抖动继续沿用桌面侧已调好的值。
      const next = { ...current.errorRetry };
      if (typeof r.enabled === 'boolean') next.enabled = r.enabled;
      if (typeof r.maxAttempts === 'number' && Number.isFinite(r.maxAttempts)) {
        next.maxAttempts = Math.max(1, Math.min(10, Math.round(r.maxAttempts)));
      }
      if (r.rateLimitPolicy === 'delay' || r.rateLimitPolicy === 'never') {
        next.rateLimitPolicy = r.rateLimitPolicy;
      }
      patch.errorRetry = next;
    }
  }
  if (p.engineDefaults !== undefined) {
    // 语义在 shared/engineDefaults 单点维护：未提供的字段保持原值，
    // 显式空值（'' / null / 纯空白）删除该字段 = 回落引擎自身默认。
    // 手机端曾用 undefined 表达「跟随引擎默认」，经 JSON 序列化丢键后
    // 被当作「未提供」→ 保留旧值，用户侧表现为「改了又弹回去」。
    patch.engineDefaults = mergeEngineDefaultsPatch(current.engineDefaults, p.engineDefaults);
  }
  if (p.race !== undefined) {
    const race = mergeRaceSettingsPatch(current.race, p.race);
    if (!race) return null;
    patch.race = race;
  }
  if (p.kimiSubagentModel !== undefined) {
    const raw = p.kimiSubagentModel;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const cfg = raw as Record<string, unknown>;
    // model 必填；force 缺省按 false（与共享 sanitizeKimiSubagentModel 的归一口径一致，
    // 未来非手机客户端只发 {model} 时不整包拒绝），但 force 类型非法仍拒绝。
    if (typeof cfg.model !== 'string' || (cfg.force !== undefined && typeof cfg.force !== 'boolean')) return null;
    const next = sanitizeKimiSubagentModel(cfg);
    if (!next) return null;
    patch.kimiSubagentModel = next;
  }
  if (p.builtinAgentTakeovers !== undefined) {
    // 同名接管键集：形状校验同开关集；逐键合法性（必须是台账登记过 takeover 的键）
    // 的唯一真源仍是 SettingsStore.set → sanitizeBuiltinAgentTakeovers。
    if (!Array.isArray(p.builtinAgentTakeovers) || p.builtinAgentTakeovers.some((v) => typeof v !== 'string')) return null;
    patch.builtinAgentTakeovers = p.builtinAgentTakeovers as string[];
  }
  if (p.builtinAgentSwitches !== undefined) {
    // 引擎内置代理开关（进程级 env 注入集）：这里只做**形状**校验，逐键合法性/去重的
    // 唯一真源仍是 SettingsStore.set → sanitizeBuiltinAgentSwitches（伪造 env 名在那里被丢）。
    if (!Array.isArray(p.builtinAgentSwitches) || p.builtinAgentSwitches.some((v) => typeof v !== 'string')) return null;
    patch.builtinAgentSwitches = p.builtinAgentSwitches as string[];
  }
  // 模型展示黑名单：**逐 slug 增量**写，主进程对权威当前值合并。
  //
  // 为什么不是整表（这是跨端同步正确性的关键，勿改回整表）：用户的动作是「点某一行
  // 的眼睛」，他从未检视数组里另外那几百项；整表写入等于替他没看过的每一项都做断言，
  // 一旦另一端在此期间改了别的 slug，这次整表就把对方静默抹掉 —— 且**两端会一致地
  // 显示错误结果**（主进程权威、两端都忠实投影），任何「比对两端快照」的验收都抓不到。
  // 整表还必然夹带**派生元素**：桌面 `ModelVisibility.persist()` 会拿本地目录对整个
  // 全局数组做「清理不在目录里的残留」，而本地目录可以是残缺的
  //（`loadOpencodeCatalog` 把失败也缓存成 `{models: []}`，chatStore.ts:1581）——
  // 目录一缺，别人隐藏的模型就被顺手 GC 掉。增量写不碰没点过的 slug，这条通道从根上不存在。
  //
  // 形状非法 → 整 patch 拒绝（同 builtinAgentSwitches 的「不产生半截写入」口径）。
  // 合并后的空数组如实落 `[]`（不收敛成 undefined）：黑名单是**两态**
  //（「一个都不隐藏」≠「未配置」），收敛成 undefined 会让「全部显示」变成静默 no-op
  //（`SettingsStore.set` 的 `{...get(), ...clean}` 会保留旧值）。这与相邻
  // `sanitizeBuiltinAgentSwitches` 的 `out.length ? out : undefined` 惯例**刻意相反** ——
  // 那边 undefined 与 `[]` 等价（都不注入 env），不可照抄。
  // 形状校验：delta 必须是 `{add?: string[], remove?: string[]}`。
  // **不在这里合并** —— 合并真源是 @shared/remote 的 `resolveHiddenModelsDeltaPatch`
  //（与桌面 IPC.settingsSet 同一份实现），由调用方对**权威当前值**应用；
  // sanitize 里看不到「合并基准」，预合并一次会让两处实现分叉。
  for (const spec of MODEL_VISIBILITY_SPEC_LIST) {
    const key = spec.deltaField;
    // 退役 id 兼容键由同一 manifest 声明，归一后绝不落盘。
    const raw = p[key] !== undefined
      ? p[key]
      : (spec.legacyDeltaField ? p[spec.legacyDeltaField] : undefined);
    if (raw === undefined) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const d = raw as Record<string, unknown>;
    for (const side of ['add', 'remove'] as const) {
      const v = d[side];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) return null;
    }
    // 形状合法 → 原样透传命令字段（值域裁剪与合并由 resolveHiddenModelsDeltaPatch 做）。
    patch[key] = d as HiddenModelsDelta;
  }
  if (p.subagentRoles !== undefined) {
    // 只做类型粗筛：逐引擎合并的唯一真源在 SettingsStore.set（mergeSubagentRolesPatch）。
    // 这里**绝不能**再预合并一次——「清空某引擎」是用删键表达的，预合并的结果再进
    // set 的第二遍合并会被当成「未提供」，被删的引擎当场复活（手机端把最后一个覆盖
    // 改回「跟随引擎默认」时下拉弹回旧值的根因）。
    if (!p.subagentRoles || typeof p.subagentRoles !== 'object' || Array.isArray(p.subagentRoles)) return null;
    patch.subagentRoles = p.subagentRoles as AppSettings['subagentRoles'];
  }
  if (p.stt !== undefined) {
    const sttPatch = sanitizeRemoteSttPatch(p.stt, current.stt);
    if (sttPatch) patch.stt = sttPatch;
  }
  const xagentPatch = sanitizeXAgentPublicPatch(p.xagent, current);
  if (xagentPatch) patch.xagent = xagentPatch;
  if (p.sessionLink !== undefined) {
    if (!p.sessionLink || typeof p.sessionLink !== 'object' || Array.isArray(p.sessionLink)) return null;
    patch.sessionLink = sanitizeSessionLinkSettings({ ...current.sessionLink, ...p.sessionLink });
  }

  return patch;
}
