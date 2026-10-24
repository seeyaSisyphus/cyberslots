/**
 * SettingsView — full-page settings with a category rail (通用 / 权限 / 存储 /
 * 引擎 / 工具 / 赛马 / 通知 / 快捷键 / 关于). 全页实时保存：无草稿/保存钮，每个控件改动
 * 直接按字段 patch 写回 settings。模型页是 CLI 配置的只读快照
 * （~/.kimi-code、~/.codex）— 本程序
 * 不提供任何配置文件修改功能。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, Bell, Box, CalendarDays, ChevronRight, CircleAlert, CircleCheck, Coins, Database, Eye, EyeOff, FileLock2, FileText, FolderInput, GitBranch, Globe, GripVertical, Info, Keyboard, Monitor, Pencil, Plug, Plus, RefreshCw, RotateCcw, Search, Settings2, ShieldCheck, Smartphone, Sparkles, Trash2, Upload, Wand2, X } from 'lucide-react';
import { Mic } from 'lucide-react';
import { Tip } from './Tip';

import type { AgyAccountsSnapshot, AgyImportCandidate, AgyQuotaInfo, AppSettings, ClaudeConfigSnapshot, CodexConfigSnapshot, CompatAuditKind, CompatAuditSnapshot, ContextMenuStatus, DshConfigSnapshot, EngineConfigsSnapshot, EngineId, FsGuardRule, HolidayCalendarStatus, KimiConfigSnapshot, NotificationSettings, OmpCatalog, OmpConfigSnapshot, OpencodeCatalog, OpencodeConfigSnapshot, OffpeakTimezone, OffpeakWindow, PricingCurrency, PricingEntry, PricingSourceEntry, RaceRoleDefaultSetting, TitleGenSettings } from '@shared/types';
import { MCP_TOOL_SUPPORT } from '@shared/types';
import { windowToDisplay, windowToUtc } from '@shared/offpeakWindow';
import { dshPresetDisplay, dshPresetLabel } from '@shared/dshPresets';
import { hiddenModelsDeltaForToggle, type HiddenModelsDelta } from '@shared/remote';
import type { DataDirInspect, DataDirMigrateProgress, StorageCategoryId, StorageUsage, ClaudeSkillProposalsProbeResult } from '@shared/ipc';
import { isRaceActive, RACE_ROLES, type RaceAdoptStrategy, type RacePreJudgeMode } from '@shared/race';
import { announceSystem, drainRaceRescue, useChatStore } from '../store/chatStore';
import { useAirspaceLayer } from '../store/airspaceStore';
import { useRaceStore } from '../store/raceStore';
import { adoptStrategyLabel, agyWindowLabel, engineHintKey, raceRoleKey, translate, useLang, useT, type MsgKey } from '../i18n';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from './EngineIcon';
import { RaceHorse } from './RaceHorse';
import { BrandHero, BrandMark, BrandSpinner } from './brand';
import { hourLabel } from '@shared/dates';
import { effortLabel, fmtBytes, fmtCtxWindow } from '@shared/format';
import {
  DEFAULT_DEVICE_MONITOR_CONFIG,
  DEVICE_THRESHOLD_MIN_PERCENT,
  DEVICE_THRESHOLD_MAX_PERCENT,
  DEVICE_DURATION_MIN_SEC,
  DEVICE_DURATION_MAX_SEC,
} from '@shared/deviceMetrics';
import { useRoleCatalogs } from './race/modelCatalogs';
import { ANTIGRAVITY_LABELS } from './race/modelCatalogs';
import { useEscClose } from '../hooks/useEscClose';
import { createPortal } from 'react-dom';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { McpServersSection, SkillsSection } from './SettingsExtensions';
import { WorktreeManager } from './WorktreeManager';
import { SubagentRolesCard, KimiSubagentCard } from './SettingsSubagents';
import { subagentCapability, type SubagentCapabilityLevel } from '@shared/subagentCapabilities';
import { VisionSection } from './SettingsVision';
import { DocumentsSection } from './SettingsDocuments';
import { WebBrowserSection } from './SettingsWebBrowser';
import { RemoteSection } from './SettingsRemote';
import { VoiceSection } from './SettingsVoice';
import FadeScroll from './FadeScroll';
import { IconButton } from './IconButton';
import { Select } from './Select';
import { EngineCliVersionSection } from './EngineCliVersionSection';

type MainCategory = 'general' | 'permissions' | 'race' | 'notifications' | 'shortcuts' | 'storage' | 'pricing' | 'about';
/** 工具分组下挂的子设置页 id（同引擎分组结构，「工具」组标题可点 = 总览页）。 */
type ToolId = 'tool-browser' | 'tool-webbrowser' | 'tool-voice' | 'tool-vision' | 'tool-documents' | 'tool-mcp' | 'tool-skills' | 'tool-worktree' | 'tool-title' | 'tool-remote';
/** 导航分类：固定页 + 引擎分组（总览页 'engines' + 主进程每引擎一个子页，按 engineOrder 列出）
 *  + 工具分组（总览页 'tools' + 每工具一个子页）。 */
type Category = MainCategory | 'engines' | 'tools' | EngineId | ToolId;

const CATEGORIES: Array<{ id: MainCategory; key: MsgKey; icon: React.ReactNode }> = [
  { id: 'general', key: 'settingsGeneral', icon: <Settings2 size={15} /> },
  // 权限（默认权限模式 / 工作区信任 / 敏感目录权限）独立成页 — 排在通用之后、引擎分组之前。
  { id: 'permissions', key: 'settingsPermissions', icon: <ShieldCheck size={15} /> },
  { id: 'race', key: 'settingsRace', icon: <RaceHorse size={16} /> },
  { id: 'notifications', key: 'settingsNotifications', icon: <Bell size={15} /> },
  { id: 'shortcuts', key: 'settingsShortcuts', icon: <Keyboard size={15} /> },
  // 存储（数据目录 / 程序日志）— 日志落在数据目录 logs 子目录下，随数据目录迁移，成对收纳。
  { id: 'storage', key: 'settingsStorage', icon: <Database size={15} /> },
  // 费率（费用估算的模型费率表：查看生效值 + 用户自定义覆盖）。
  { id: 'pricing', key: 'settingsPricing', icon: <Coins size={15} /> },
  { id: 'about', key: 'settingsAbout', icon: <Info size={15} /> },
];

/** 工具分组子页 — 浏览器 / 桌面控制、视觉、MCP、技能、标题生成（原 ToolsPane + 通用页移入）。 */
const TOOL_CATEGORIES: Array<{ id: ToolId; key: MsgKey; icon: React.ReactNode; hintKey: MsgKey }> = [
  { id: 'tool-browser', key: 'settingsToolBrowser', icon: <Monitor size={15} />, hintKey: 'settingsToolBrowserHint' },
  { id: 'tool-webbrowser', key: 'settingsToolWebBrowser', icon: <Globe size={15} />, hintKey: 'settingsToolWebBrowserHint' },
  { id: 'tool-voice', key: 'settingsToolVoice', icon: <Mic size={15} />, hintKey: 'settingsToolVoiceHint' },
  { id: 'tool-vision', key: 'settingsToolVision', icon: <Eye size={15} />, hintKey: 'settingsToolVisionHint' },
  { id: 'tool-documents', key: 'settingsToolDocuments', icon: <FileText size={15} />, hintKey: 'settingsToolDocumentsHint' },
  { id: 'tool-mcp', key: 'settingsToolMcp', icon: <Plug size={15} />, hintKey: 'settingsToolMcpHint' },
  { id: 'tool-skills', key: 'settingsToolSkills', icon: <Wand2 size={15} />, hintKey: 'settingsToolSkillsHint' },
  { id: 'tool-worktree', key: 'settingsToolWorktree', icon: <GitBranch size={15} />, hintKey: 'settingsToolWorktreeHint' },
  { id: 'tool-title', key: 'settingsToolTitle', icon: <Sparkles size={15} />, hintKey: 'settingsToolTitleHint' },
  { id: 'tool-remote', key: 'settingsToolRemote', icon: <Smartphone size={15} />, hintKey: 'settingsToolRemoteHint' },
];

/** 设置搜索：每个导航分类的可搜索词条（具体配置项标题/标签的 i18n key）。
 *  搜索时先按分类标签 + 这些词条过滤左侧导航；进入页面后再按真实 DOM
 *  文本命中到具体配置行并高亮（见 applySettingsSearchHighlights）。 */
const CATEGORY_SEARCH_TERMS: Partial<Record<Category, readonly MsgKey[]>> = {
  general: [
    'language', 'themeMode', 'closeBehavior', 'settingsOpenAtLogin', 'settingsContextMenu', 'settingsZoom',
    'settingsPanelWidth', 'settingsTreeMiniWidth', 'sendKey', 'engineTurnTimeout',
    'errorRetry', 'codeCollapseThreshold', 'htmlPreviewEnabled', 'htmlPreviewExternalResources',
    'langZh', 'langEn', 'modeLight', 'modeWhite', 'modeDark', 'modeSystem',
    'closeToTray', 'closeQuit', 'sendEnter', 'sendCtrlEnter',
    'settingsZoomReset', 'settingsWidthReset', 'errorRetryAttempts', 'errorRetryMaxDelay',
    'motionPack', 'motionStandard', 'motionSnappy', 'motionCalm', 'motionOff',
    'folderPickerMode', 'folderPickerBuiltin', 'folderPickerNative',
    'folderPickerStart', 'folderPickerStartHome', 'folderPickerStartRoots',
    'deviceAlertTitle', 'deviceAlertThreshold', 'deviceAlertDuration', 'deviceAlertHint',
  ],
  permissions: [
    'defaultPlanMode', 'defaultPermMode', 'workspaceTrustSection', 'fsGuardSection',
    'modeAgent', 'modePlan', 'permManual', 'permAuto', 'permYolo',
    'workspaceAutoTrustLabel', 'workspaceAutoTrustHint',
    'fsGuardHint', 'fsGuardPatternPlaceholder', 'fsGuardOpEdit', 'fsGuardOpDelete',
    'fsGuardEffectDeny', 'fsGuardEffectApprove', 'fsGuardAddRule',
  ],
  race: [
    'raceLineup', 'raceRoleDefaults', 'raceEnableCDefault', 'raceEnableCHint',
    'racePreJudgeDefaultMode', 'racePreJudgeDefaultModeHint', 'raceDesignateStrategyLabel',
    'raceFollowEngineDefault', 'raceEffortDefaultMax', 'racePaneHint',
  ],
  notifications: [
    'notifyTaskComplete', 'notifyQuestion', 'notifyError',
    'petSection', 'petModeHint', 'petOff', 'petDesktop', 'petOverlay',
  ],
  shortcuts: [
    'shortcutGroupComposer', 'shortcutGroupInput', 'shortcutGroupGlobal', 'shortcutGroupDashboard',
    'shortcutModeToggle', 'shortcutCycleModel', 'shortcutCycleEffort', 'shortcutSend',
    'shortcutPasteImage', 'shortcutNewSidechat', 'shortcutOpenDashboard', 'shortcutNewSession',
    'shortcutToggleSidebar', 'shortcutOpenSettings', 'shortcutSaveFile', 'shortcutClose',
    'shortcutCycleSession', 'shortcutJumpSession', 'shortcutFocusComposer', 'shortcutFocusSwitch',
    'shortcutAnswerPermission', 'shortcutSearchNav', 'shortcutSearch', 'shortcutCancelTurn',
    'shortcutTypeToFocus', 'shortcutDashboardNav',
  ],
  storage: [
    'dataDir', 'dataDirCurrent', 'dataDirHint', 'dataDirPick', 'dataDirReset',
    'storageUsage', 'storageUsageTotal', 'storageUsageHint',
    'storageRescan', 'storageShadowClean', 'storageShadowGc',
    'storageCatShadow', 'storageCatMessages', 'storageCatChanges', 'storageCatPasted',
    'storageCatBrowser', 'storageCatVision', 'storageCatLogs', 'storageCatSkills',
    'storageCatScratch', 'storageCatChromium', 'storageCatOther',
  ],
  pricing: [
    'settingsPricing', 'pricingCurrency', 'pricingCnyRate', 'pricingModelRequired',
    'pricingInvalid', 'pricingTimezoneBeijing', 'pricingTimezoneUtc',
    'pricingAutoGroup', 'pricingAutoGroupHint',
  ],
  about: ['settingsAbout', 'aboutText', 'onboardingReplay'],
  engines: ['settingsEngines', 'supportedEngines', 'engineOrder', 'enginesOverviewHint', 'engineOrderDrag', 'cliSectionTitle', 'cliCheckUpdates', 'cliUpdate', 'cliCheckAndUpdate', 'cliStateOutdated', 'cliStateDelegated', 'cliDialogUpdater', 'cliDialogSelfUpdater', 'cliDialogLatestByUpdater', 'cliSectionHint'],
  tools: ['settingsTools', 'toolSections', 'toolOverviewHint'],
  'tool-browser': [
    'browserUseSection', 'browserUseLabel', 'browserUseModeLabel', 'browserUseWarmStartLabel',
    'browserNavWhitelist', 'browserDevtoolsWhitelist', 'computerUseLabel', 'computerUseModeLabel',
    'controlGlowLabel', 'controlGlowHint',
    'mcpEnginesLabel', 'browserUseModeManaged', 'browserUseModeEveryday', 'browserUseModeBuiltin',
  ],
  'tool-webbrowser': [
    'webSetUrlOpen', 'webSetRules', 'webSetPwManager', 'webSecPermissions', 'webChromeImportSection',
  ],
  'tool-voice': [
    'sttSection', 'sttEnableLabel', 'sttTencentSecretId', 'sttTencentSecretKey', 'sttTencentAppId',
    'sttTencentEngine', 'sttTencentFilterPunc', 'sttTencentFilterModal', 'sttTencentConvertNum',
  ],
  'tool-vision': [
    'visionSection', 'visionEnabledLabel', 'visionBaseUrl', 'visionApiKey', 'visionModel',
    'visionTimeout', 'visionMaxTokens', 'visionMaxSide', 'visionMaxConcurrent', 'visionDeadline',
    'visionPrompt', 'visionQueryConditioned', 'visionTargets', 'visionOnError',
  ],
  'tool-documents': [
    'docSection', 'docKimiKapLabel', 'docOpencodePdfLabel', 'docOtherEnginesLabel',
    'docOverridesLabel', 'docOverrideAdd', 'docFailureCacheHint',
  ],
  'tool-mcp': [
    'mcpSection', 'mcpManagerLabel', 'mcpAddBtn', 'mcpImportCodex', 'mcpImportClaude',
    'mcpJsonBtn', 'mcpTest', 'mcpEngines', 'mcpTools',
  ],
  'tool-skills': [
    'skillSection', 'skillManagerLabel', 'skillManagedList', 'skillTargetGeneric',
    'skillReproject', 'skillInstallBtn', 'skillEmpty',
  ],
  'tool-title': ['titleGen', 'titleGenProgram', 'titleGenAi', 'titleGenBaseUrl', 'titleGenApiKey', 'titleGenModel'],
  'tool-worktree': ['worktreePromptCommitLabel', 'worktreePromptConflictLabel', 'worktreePromptReset', 'wtManageSection', 'wtManageBranchesSection'],
  'tool-remote': [
    'remoteEnableLabel', 'remoteRelayUrl', 'remoteDeviceTrustLabel', 'remoteMobilePrefsTitle',
    'remoteHostSecret', 'remoteGenerateQr', 'remoteDevices', 'remotePushDevices',
  ],
};

/** 透明 1px 拖影 — 隐藏系统默认的半透明行快照（拖拽重排的视觉反馈
 *  改走 FLIP 实体位移，见引擎顺序列表）。 */
const DRAG_BLANK_IMG = new Image();
DRAG_BLANK_IMG.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export default function SettingsView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.settingsOpen);
  const settings = useChatStore((s) => s.settings);
  // `settings` 首帧可能为 null（IPC 未回）→ 内容区整棵不渲染（见下方 early return），
  // 回贴 effect 那一次会落空。故用一个**稳定布尔**做依赖，等它就绪后补跑一次回贴；
  // 不直接把 `settings` 对象放进 deps —— 它每次保存都换身份，会让每次编辑都重贴滚动。
  const settingsReady = settings !== null;
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  // 导航置灰/小黄点数据源：引擎可用性（null = 尚未探测 → 不置灰）与兼容性审计。
  const availability = useChatStore((s) => s.engineAvailability);
  const compatByEngine = useChatStore((s) => s.compatAudit?.engines);
  const engineOrder = useEngineOrder();
  const [category, setCategory] = useState<Category>('general');
  // 导航选中项滑动高亮 — 与新建会话选引擎同款：测量选中按钮位置，
  // 用绝对定位的胶囊平移过渡代替逐按钮背景瞬移。
  const navRefs = useRef<Partial<Record<Category, HTMLButtonElement | null>>>({});
  const [navPill, setNavPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  // 跟踪打开/关闭沿 — 重开时保留上次停留的分类（soft keep-alive），
  // 仅「去引擎设置修改」深链会改写分类。
  const prevOpenRef = useRef(false);
  // 设置项搜索：过滤左侧导航 + 在内容区命中具体配置行。
  const [settingsQuery, setSettingsQuery] = useState('');
  const settingsPaneRef = useRef<HTMLDivElement | null>(null);
  const searchFlashTimerRef = useRef<number | null>(null);
  const lastSearchFirstHitRef = useRef<HTMLElement | null>(null);
  // 滚动位置记忆（soft keep-alive）：关设置只是 `return null`、整棵 DOM 卸载，
  // scrollTop 随之丢失 —— 按分类各记一份，切分类与重开设置都按它回贴。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollByCategoryRef = useRef(new Map<Category, number>());
  // 回贴待定目标：非 null = 正在等异步内容把可滚高度撑起来，期间持续重贴。
  const restoreTargetRef = useRef<number | null>(null);
  // 最近一次程序化写入后的**实际**落点（内容尚矮时会被浏览器钳小）。onScroll
  // 靠它区分「我们的回贴」与「用户真的滚了」—— 比时间窗守卫可靠（钳小值不等于目标值）。
  const lastWrittenRef = useRef<number | null>(null);
  // 重开时抑制搜索 effect 抢滚动：搜索词保留后 DOM 节点身份全变，原逻辑会
  // scrollIntoView 到首个命中，既与回贴打架又肉眼可见地滑一下。
  const suppressSearchScrollRef = useRef(false);

  useEffect(() => {
    if (open) {
      // 打开设置即探测一次可用性 — 导航置灰不依赖用户先点进某个引擎页。
      void refreshEngineConfigs();
    }
  }, [open, refreshEngineConfigs]);

  useLayoutEffect(() => {
    // 打开设置**保留**上次停留的分类与搜索词（soft keep-alive）——关闭只是
    // `return null` 卸载 DOM，二者在 state 里没丢，唯一例外是对话内
    // 「去引擎设置修改」深链（一次性）。滚动位置由下面两个 effect 单独回贴。
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (justOpened) {
      const focus = useChatStore.getState().settingsFocusEngine;
      if (focus && isEngine(focus)) {
        // 直达该引擎子页：清搜索、从头看（该页旧记忆位置作废，否则落在半截）。
        // setCategory 触发重渲染 → 本拍不量胶囊也不回贴（下一拍按新分类走）。
        setCategory(focus);
        useChatStore.getState().clearSettingsFocusEngine();
        if (settingsQuery) setSettingsQuery('');
        scrollByCategoryRef.current.delete(focus);
        return;
      }
      // 搜索词保留 → 搜索 effect 会因 DOM 节点身份全变而 scrollIntoView 抢滚动，
      // 与回贴打架且肉眼可见地滑一下；本次只恢复高亮、不滚动（见搜索 effect）。
      suppressSearchScrollRef.current = true;
    }
    const el = navRefs.current[category];
    if (!el) {
      setNavPill(null);
      return;
    }
    setNavPill((prev) => {
      // 胶囊位置与尺寸完全跟随按钮自身的盒模型，保持圆角胶囊与宽度稳定不变
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
        ? prev
        : next;
    });
  }, [open, category, engineOrder, settingsQuery]);

  // 滚动回贴（一）：按分类记忆把 scrollTop 写回去，必须与 DOM 重挂同拍完成
  // （layout effect），否则会先闪一帧顶部再跳。deps 刻意**不含 settingsQuery** ——
  // 输入搜索词时不得回贴，否则与搜索 effect 的「滚到首个命中」互相拉扯。
  // 含 `settingsReady`：首帧 settings 未就绪时内容区不渲染、这里会落空，就绪后补跑。
  useLayoutEffect(() => {
    if (!settingsReady) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // 关闭沿不重新武装待定窗口：离场动画期（mounted 仍 true、DOM 还在）不该再被
    // 拽动；记忆值由 onScroll 实时维护，这里无需再写。
    if (!open) return;
    const target = scrollByCategoryRef.current.get(category) ?? 0;
    restoreTargetRef.current = target;
    scroller.scrollTop = target;
    // 记**实际**落点：异步内容尚矮时会被浏览器钳小。onScroll 靠它区分
    // 「我们的回贴」与「用户真的滚了」（钳小值不等于目标值，时间窗守卫挡不住）。
    lastWrittenRef.current = scroller.scrollTop;
  }, [open, category, settingsReady]);

  // 滚动回贴（二）：引擎/费率页首帧是占位（异步快照到了才长起来），此时上面
  // 写的 scrollTop 会被钳在半截。观察**内容盒**（容器自身高度不变，变的是内容）
  // 在待定窗口内持续重贴，直到写进去的目标被完整接受或用户主动滚动为止。
  useEffect(() => {
    if (!settingsReady) return;
    const pane = settingsPaneRef.current;
    const scroller = scrollerRef.current;
    if (!pane || !scroller) return;
    const reapply = (): void => {
      const target = restoreTargetRef.current;
      if (target === null) return;
      // 值对账（**先于**任何写入）：当前值已偏离我们上次写入的落点 → 用户动过了，
      // 立即放弃待定。不能只靠 onScroll 事件判定「用户是否动过」—— scroll 事件是
      // 异步任务，可能晚于本次回调（MutationObserver 是微任务、ResizeObserver 在
      // 渲染步前），那样会把用户拽回旧位置，且随后的 scroll 事件读到的正是被拽回
      // 的值、恰等于 lastWritten 而被误当作程序化回贴 → 这次滚动连账都不记。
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
      // 被钳小（内容还不够高）→ 保持待定，等内容长高后再来。
      if (scroller.scrollTop >= target) restoreTargetRef.current = null;
    };
    // ResizeObserver 缺失（jsdom 等）时至少本拍重贴一次 —— 同 useEdgeFade 守卫口径。
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(reapply) : null;
    ro?.observe(pane);
    reapply();
    return () => ro?.disconnect();
  }, [open, category, settingsReady]);

  useEscClose(open, () => useChatStore.setState({ settingsOpen: false }));

  // 设置搜索命中高亮 + 首项滚动。内容 pane 在分类切换后重新渲染，
  // 这里用 rAF 等 React 提交完成后再扫描真实 DOM，避免量到旧树。
  useEffect(() => {
    const pane = settingsPaneRef.current;
    // 内容区还没挂上（settings 未就绪 / 关闭态）：**保留**抑制标志不动。
    // 清掉它会让「settings 迟到 → 内容挂上 → 搜索 effect 因 settings dep 重跑」
    // 那条路径丢掉抑制、首命中被当成新节点而 scrollIntoView 抢滚动 —— 正是本标志
    // 要防的场景。抑制标志由下面各条真实扫描路径负责清零。
    if (!pane) return;
    clearSettingsSearchHighlights(pane);
    if (searchFlashTimerRef.current !== null) {
      window.clearTimeout(searchFlashTimerRef.current);
      searchFlashTimerRef.current = null;
    }
    const q = settingsQuery.trim();
    if (!q) {
      lastSearchFirstHitRef.current = null;
      suppressSearchScrollRef.current = false;
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const hits = applySettingsSearchHighlights(pane, q);
      const first = hits[0];
      if (!first) {
        lastSearchFirstHitRef.current = null;
        suppressSearchScrollRef.current = false;
        return;
      }
      // 仅首个命中元素变化时滚动/脉冲，避免任意设置改动重渲染后
      // 又抢一次滚动（此时只是恢复被 React 重写的高亮类）。
      if (first !== lastSearchFirstHitRef.current) {
        // 重开设置那一拍：搜索词是保留来的，节点身份全变会误判成「新命中」。
        // 此时只登记、不滚动不脉冲 —— 否则与滚动回贴打架，还会肉眼可见地滑一下。
        if (suppressSearchScrollRef.current) {
          lastSearchFirstHitRef.current = first;
          suppressSearchScrollRef.current = false;
          return;
        }
        first.scrollIntoView({ block: 'center', behavior: 'smooth' });
        first.classList.add('search-flash');
        searchFlashTimerRef.current = window.setTimeout(() => {
          first.classList.remove('search-flash');
          searchFlashTimerRef.current = null;
        }, 2100);
        lastSearchFirstHitRef.current = first;
      }
      suppressSearchScrollRef.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, category, settingsQuery, settings]);
  const { mounted, stage } = useOverlayTransition(open);
  // airspace：整页设置视图会盖住 dock「网页」原生 view；view 类 reason 不渲染提示。
  useAirspaceLayer(mounted && !!settings, 'view', 'view.settings');

  if (!mounted || !settings) return null;

  const close = (): void => useChatStore.setState({ settingsOpen: false });
  // 全页实时保存：单一数据源（store settings）+ 按字段 patch 写回，
  // 无草稿快照（旧快照整体回写会冲掉其他面板的即时改动）。
  const commit = (patch: Partial<AppSettings>): void => void saveSettings(patch);

  /** 滚动实时记账（soft keep-alive）：必须在 onScroll 里存，不能在 effect 里存
   *  —— effect 执行时 DOM 可能已卸载/换成别的分类，读到的是垃圾值（同 ChatView）。
   *  与 `lastWrittenRef` 相等 = 这一拍是我们自己的程序化回贴，不记账也不撤销
   *  待定窗口；不等 = 用户真的滚了，撤销待定以免后续把用户拽回旧位置。
   *  记账后清掉基准：否则用户「滚走再滚回原值」会被误判成回贴而漏记（下次
   *  重开会落在中间那个值上）。 */
  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const top = e.currentTarget.scrollTop;
    if (top === lastWrittenRef.current) return;
    lastWrittenRef.current = null;
    restoreTargetRef.current = null;
    scrollByCategoryRef.current.set(category, top);
  };

  const isEngine = (c: Category): c is EngineId => (engineOrder as string[]).includes(c);
  const isTool = (c: Category): c is ToolId => TOOL_CATEGORIES.some((x) => x.id === c);
  const categoryLabel = (c: Category): string =>
    c === 'engines'
      ? t('settingsEngines')
      : c === 'tools'
        ? t('settingsTools')
        : isEngine(c)
          ? ENGINE_LABELS[c]
          : isTool(c)
            ? t(TOOL_CATEGORIES.find((x) => x.id === c)!.key)
            : t(CATEGORIES.find((x) => x.id === c)!.key);
  /** 分类的可搜索词条：静态表 + 工具 hint / 引擎 hint 自动并入（hint 正文很
   *  适合做搜索摘要，且不需要为每个子页逐词维护）。 */
  const categorySearchTerms = (c: Category): readonly MsgKey[] => {
    const own = CATEGORY_SEARCH_TERMS[c] ?? [];
    if (c === 'tools') {
      return [...own, ...TOOL_CATEGORIES.flatMap((x) => [x.key, x.hintKey])];
    }
    if (isTool(c)) {
      const tool = TOOL_CATEGORIES.find((x) => x.id === c)!;
      return [...own, tool.key, tool.hintKey];
    }
    if (c === 'engines') {
      return [...own, ...engineOrder.map((id) => engineHintKey(id))];
    }
    if (isEngine(c)) {
      return [engineHintKey(c), 'engineDefaultTitle', 'engineDefaultHint', ...own];
    }
    return own;
  };
  const query = settingsQuery.trim().toLocaleLowerCase();
  const categoryVisible = (c: Category): boolean => {
    if (!query) return true;
    if (categoryLabel(c).toLocaleLowerCase().includes(query)) return true;
    return categorySearchTerms(c).some((key) => t(key).toLocaleLowerCase().includes(query));
  };
  const fixedTop = CATEGORIES.slice(0, 2).filter((c) => categoryVisible(c.id));
  const fixedBottom = CATEGORIES.slice(2).filter((c) => categoryVisible(c.id));
  const engineMatches = engineOrder.filter((id) => categoryVisible(id));
  const toolMatches = TOOL_CATEGORIES.filter((c) => categoryVisible(c.id));
  const enginesGroupVisible = categoryVisible('engines') || engineMatches.length > 0;
  const toolsGroupVisible = categoryVisible('tools') || toolMatches.length > 0;
  /** Enter 跳转目标：按导航视觉顺序取第一个可见分类；子页优先于其分组
   *  总览页（如搜「Kimi」直接进 Kimi 引擎页），内容区随后自动扫描该页并
   *  滚到首个命中的具体配置行。 */
  const firstNavMatch: Category | null =
    fixedTop[0]?.id ??
    engineMatches[0] ??
    (categoryVisible('engines') ? 'engines' : null) ??
    toolMatches[0]?.id ??
    (categoryVisible('tools') ? 'tools' : null) ??
    fixedBottom[0]?.id ??
    null;
  const anyNavMatch =
    fixedTop.length > 0 ||
    fixedBottom.length > 0 ||
    enginesGroupVisible ||
    toolsGroupVisible;
  const navBtnCls = (active: boolean): string =>
    `relative mb-0.5 flex w-full items-center gap-2.5 rounded-lg px-1 py-1.5 text-ui transition ${active ? 'font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
    }`;

  return (
    <div className={`absolute inset-0 z-30 flex bg-bg-canvas ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
      {/* 分类导航 — 与画布同色融合；固定“返回”和搜索，下面的设置项菜单滚动 */}
      <aside className="relative flex w-56 shrink-0 flex-col overflow-hidden">
        <div className="flex shrink-0 flex-col px-3 pt-2.5">
          <button onClick={close} className="mb-3 flex items-center gap-2 rounded-lg px-1 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
            <ArrowLeft size={15} /> {t('back')}
          </button>
            {/* 设置搜索 — 按分类标签 + 具体配置项词条过滤导航；内容区按真实
                DOM 文本命中到具体行。Esc 在输入框内优先清空搜索而不是关设置。 */}
            <div className="relative mb-3">
              <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
              <input
                value={settingsQuery}
                onChange={(e) => setSettingsQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (!query) return;
                    const next = firstNavMatch;
                    if (next) setCategory(next);
                    return;
                  }
                  if (e.key !== 'Escape' || !settingsQuery) return;
                  e.stopPropagation();
                  setSettingsQuery('');
                  (e.target as HTMLInputElement).blur();
                }}
                placeholder={t('settingsSearchPlaceholder')}
                aria-label={t('settingsSearchPlaceholder')}
                className="w-full rounded-lg border border-line bg-bg-input py-1.5 pl-8 pr-7 text-ui outline-none transition placeholder:text-ink-faint focus:border-accent"
              />
              {settingsQuery && (
                <button
                  onClick={() => setSettingsQuery('')}
                  aria-label={t('remove')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        <div className="no-scrollbar relative min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {/* 选中项滑动高亮胶囊 — 同新建会话选引擎：跟随导航项平移 */}
          {navPill && (
            <div
              className="pointer-events-none absolute rounded-lg bg-bg-active shadow-sm transition-all duration-300 ease-out"
              style={{ left: navPill.left, top: navPill.top, width: navPill.width, height: navPill.height }}
            />
          )}
          {fixedTop.map((c) => (
            <button key={c.id} ref={(el) => { navRefs.current[c.id] = el; }} onClick={() => setCategory(c.id)} className={navBtnCls(category === c.id)}>
              {c.icon} {t(c.key)}
            </button>
          ))}
          {/* 引擎分组 — 组标题本身可点 = 引擎总览页（支持哪些引擎/安装态/顺序）；
              下挂每引擎一个子页，顺序跟随设置 engineOrder。未安装只置灰
              不禁点 — 页内自带安装指引，全禁用会把指引也锁死。 */}
          {enginesGroupVisible && (
          <>
          <button
            onClick={() => setCategory('engines')}
            ref={(el) => { navRefs.current['engines'] = el; }}
            className={`relative mb-0.5 mt-2 flex w-full items-center gap-2.5 rounded-lg px-1 py-1.5 text-ui transition ${category === 'engines' ? 'font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
              }`}
          >
            <Box size={15} /> {t('settingsEngines')}
          </button>
          {engineMatches.map((id) => {
            const installed = availability?.[id] ?? true;
            const hasIssue = (compatByEngine?.[id]?.length ?? 0) > 0;
            return (
              <Tip content={t('engineNotInstalledHint')} disabled={installed}>
              <button
                key={id}
                ref={(el) => { navRefs.current[id] = el; }}
                onClick={() => setCategory(id)}
                // pl-[29px]：aside px-3(12) + 29 = 41px = 组标题「引擎」文字左缘
                // （px-1(4) + Box 图标 15 + gap-2.5(10)），子项图标与之同线
                className={`${navBtnCls(category === id)} pl-[29px] ${installed ? '' : 'opacity-55'}`}
              >
                <EngineIcon engine={id} size={14} />
                <span className="min-w-0 flex-1 truncate text-left">{ENGINE_LABELS[id]}</span>
                {/* 兼容性审计有条目 → 子项小黄点（承接侧栏齿轮黄点的定位链路） */}
                {hasIssue && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />}
                {!installed && (
                  <span className="shrink-0 rounded bg-warn/10 px-1 text-[10px] text-warn">{t('engineNotInstalled')}</span>
                )}
              </button>
              </Tip>
            );
          })}
          </>
          )}
          {/* 工具分组 — 同引擎分组：组标题可点 = 工具总览页（各工具子页索引），下挂每工具一个子页。 */}
          {toolsGroupVisible && (
          <>
          <button
            onClick={() => setCategory('tools')}
            ref={(el) => { navRefs.current['tools'] = el; }}
            className={`relative mb-0.5 mt-2 flex w-full items-center gap-2.5 rounded-lg px-1 py-1.5 text-ui transition ${category === 'tools' ? 'font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
              }`}
          >
            <Monitor size={15} /> {t('settingsTools')}
          </button>
          {toolMatches.map((c) => (
            <Tip key={c.id} content={t(c.hintKey)}>
            <button
              ref={(el) => { navRefs.current[c.id] = el; }}
              onClick={() => setCategory(c.id)}
              // 与引擎子项同线：pl-[29px] = px-1(4) + 组标题图标 15 + gap-2.5(10)
              className={`${navBtnCls(category === c.id)} pl-[29px]`}
            >
              {c.icon}
              <span className="min-w-0 flex-1 truncate text-left">{t(c.key)}</span>
            </button>
            </Tip>
          ))}
          </>
          )}
          <div className="mt-2" />
          {fixedBottom.map((c) => (
            <button key={c.id} ref={(el) => { navRefs.current[c.id] = el; }} onClick={() => setCategory(c.id)} className={navBtnCls(category === c.id)}>
              {c.icon} {t(c.key)}
            </button>
          ))}
          {!anyNavMatch && (
            <p className="px-1 py-2 text-[11.5px] leading-5 text-ink-faint">{t('settingsSearchNoNav')}</p>
          )}
          </div>
        </aside>

      {/* 内容区 — 与主界面同款左上大圆角浮层 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-[20px] bg-bg shadow-sm">
        {/* overflow-anchor:none — 引擎卡片「模型展示」列表向下展开时，Chromium 滚动
            锚定可能选中展开区下方的元素做补偿（scrollTop 上调），把鼠标点击的
            provider 组头往上推（opencode 卡实测、omp 卡因锚点落点不同无此现象）。
            关掉锚定后展开只向下生长，点击行位置稳定。 */}
        <FadeScroll
          from="main"
          className="flex-1"
          scrollClassName="h-full [overflow-anchor:none]"
          scrollRef={scrollerRef}
          onScroll={handleScroll}
        >
          <div className="mx-auto max-w-4xl px-8 py-8">
            <h1 className="mb-6 text-xl font-semibold">{categoryLabel(category)}</h1>
            <div ref={settingsPaneRef}>
            {category === 'general' && <GeneralPane settings={settings} commit={commit} />}
            {category === 'permissions' && <PermissionsPane settings={settings} commit={commit} />}
            {category === 'storage' && <StoragePane settings={settings} commit={commit} />}
            {category === 'pricing' && <PricingPane settings={settings} commit={commit} />}
            {category === 'tools' && <ToolsOverviewPane onOpenTool={setCategory} />}
            {isTool(category) && <ToolPane tool={category} settings={settings} commit={commit} />}
            {category === 'engines' && <EnginesOverviewPane settings={settings} commit={commit} onOpenEngine={setCategory} />}
            {isEngine(category) && <EnginePane engine={category} />}
            {category === 'race' && <RacePane settings={settings} commit={commit} />}
            {category === 'notifications' && (
              <div className="space-y-7">
                <NotificationsPane settings={settings} commit={commit} />
                <PetSection settings={settings} commit={commit} />
              </div>
            )}
            {category === 'shortcuts' && <ShortcutsPane />}
            {category === 'about' && <AboutPane />}
            </div>
          </div>
        </FadeScroll>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- general

interface PaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

function GeneralPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [loginItem, setLoginItem] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [loginItemBusy, setLoginItemBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void window.cyberslots
      .appLoginItemGet()
      .then((r) => {
        if (alive) setLoginItem(r);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const [contextMenu, setContextMenu] = useState<ContextMenuStatus | null>(null);
  const [contextMenuBusy, setContextMenuBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void window.cyberslots
      .appContextMenuGet()
      .then((r) => {
        if (alive) setContextMenu(r);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const zoom = settings.zoomFactor ?? 1;
  // 回合活性看门狗（分钟，全引擎）：连续无响应判僵死；0 = 关。非法/空输入回退默认 30。
  const timeoutMin = settings.engineTurnTimeoutMin ?? 30;
  const [timeoutDraft, setTimeoutDraft] = useState(String(timeoutMin));
  useEffect(() => setTimeoutDraft(String(timeoutMin)), [timeoutMin]);
  const saveTimeout = (): void => {
    const raw = timeoutDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(0, Math.min(720, n)) : 30;
    setTimeoutDraft(String(next));
    if (next !== timeoutMin) commit({ engineTurnTimeoutMin: next });
  };
  // 硬件高负载提醒阈值：占用率与持续秒数由共享常量定界（见 @shared/deviceMetrics）。
  const deviceMonitor = settings.deviceMonitor ?? {
    thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
    minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
  };
  const [thresholdDraft, setThresholdDraft] = useState(String(deviceMonitor.thresholdPercent));
  useEffect(() => setThresholdDraft(String(deviceMonitor.thresholdPercent)), [deviceMonitor.thresholdPercent]);
  const saveThreshold = (): void => {
    const raw = thresholdDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(DEVICE_THRESHOLD_MIN_PERCENT, Math.min(DEVICE_THRESHOLD_MAX_PERCENT, n)) : deviceMonitor.thresholdPercent;
    setThresholdDraft(String(next));
    if (next !== deviceMonitor.thresholdPercent) {
      commit({ deviceMonitor: { ...deviceMonitor, thresholdPercent: next } });
    }
  };
  const [durationDraft, setDurationDraft] = useState(String(deviceMonitor.minDurationSec));
  useEffect(() => setDurationDraft(String(deviceMonitor.minDurationSec)), [deviceMonitor.minDurationSec]);
  const saveDuration = (): void => {
    const raw = durationDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(DEVICE_DURATION_MIN_SEC, Math.min(DEVICE_DURATION_MAX_SEC, n)) : deviceMonitor.minDurationSec;
    setDurationDraft(String(next));
    if (next !== deviceMonitor.minDurationSec) {
      commit({ deviceMonitor: { ...deviceMonitor, minDurationSec: next } });
    }
  };
  // 错误自动重试：额外次数 1–20；最大退避 1–60 分钟。
  const retry = settings.errorRetry;
  const [retryAttemptsDraft, setRetryAttemptsDraft] = useState(String(retry.maxAttempts));
  useEffect(() => setRetryAttemptsDraft(String(retry.maxAttempts)), [retry.maxAttempts]);
  const saveRetryAttempts = (): void => {
    const raw = retryAttemptsDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : retry.maxAttempts;
    setRetryAttemptsDraft(String(next));
    if (next !== retry.maxAttempts) commit({ errorRetry: { ...retry, maxAttempts: next } });
  };
  const retryMaxDelayMin = Math.max(1, Math.min(60, Math.round(retry.maxDelayMs / 60_000)));
  const [retryMaxDelayDraft, setRetryMaxDelayDraft] = useState(String(retryMaxDelayMin));
  useEffect(() => setRetryMaxDelayDraft(String(retryMaxDelayMin)), [retryMaxDelayMin]);
  const saveRetryMaxDelay = (): void => {
    const raw = retryMaxDelayDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(60, n)) : retryMaxDelayMin;
    setRetryMaxDelayDraft(String(next));
    if (next !== retryMaxDelayMin) commit({ errorRetry: { ...retry, maxDelayMs: next * 60_000 } });
  };
  // 代码折叠行数阈值：超过该行数的代码块自动折叠；0 = 不折叠。非法/空输入回退默认 20。
  const collapseLines = settings.codeCollapseThreshold ?? 20;
  const [collapseDraft, setCollapseDraft] = useState(String(collapseLines));
  useEffect(() => setCollapseDraft(String(collapseLines)), [collapseLines]);
  const saveCollapse = (): void => {
    const raw = collapseDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(0, Math.min(200, n)) : 20;
    setCollapseDraft(String(next));
    if (next !== collapseLines) commit({ codeCollapseThreshold: next });
  };
  // 右侧面板宽度：设置页与面板左缘拖拽把手共用此值；非法/空输入回退默认 800。
  const panelW = settings.panelDefaultWidth ?? 800;
  const [panelWDraft, setPanelWDraft] = useState(String(panelW));
  useEffect(() => setPanelWDraft(String(panelW)), [panelW]);
  const savePanelW = (): void => {
    const raw = panelWDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(200, Math.min(1140, n)) : 800;
    setPanelWDraft(String(next));
    if (next !== panelW) commit({ panelDefaultWidth: next });
  };
  // 文件树收起宽度：打开文件预览时文件树压缩到的宽度；非法/空输入回退默认 240。
  const treeW = settings.treeMiniWidth ?? 240;
  const [treeWDraft, setTreeWDraft] = useState(String(treeW));
  useEffect(() => setTreeWDraft(String(treeW)), [treeW]);
  const saveTreeW = (): void => {
    const raw = treeWDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(180, Math.min(320, n)) : 240;
    setTreeWDraft(String(next));
    if (next !== treeW) commit({ treeMiniWidth: next });
  };
  return (
    <div className="space-y-7">
      <Section title={t('language')}>
        <Segmented
          value={settings.language}
          options={[
            { id: 'zh', label: t('langZh') },
            { id: 'en', label: t('langEn') },
          ]}
          onChange={(language) => commit({ language: language as AppSettings['language'] })}
        />
      </Section>
      <Section title={t('themeMode')}>
        <Segmented
          value={settings.themeMode}
          options={[
            { id: 'light', label: t('modeLight') },
            { id: 'white', label: t('modeWhite') },
            { id: 'dark', label: t('modeDark') },
            { id: 'system', label: t('modeSystem') },
          ]}
          onChange={(themeMode) => commit({ themeMode: themeMode as AppSettings['themeMode'] })}
        />
      </Section>
      <Section title={t('motionPack')}>
        <Segmented
          value={settings.motionPack ?? 'standard'}
          options={[
            { id: 'standard', label: t('motionStandard') },
            { id: 'snappy', label: t('motionSnappy') },
            { id: 'calm', label: t('motionCalm') },
            { id: 'off', label: t('motionOff') },
          ]}
          onChange={(motionPack) => commit({ motionPack: motionPack as AppSettings['motionPack'] })}
        />
        <p className="text-[11px] leading-5 text-ink-faint">{t('motionPackHint')}</p>
      </Section>
      {/* 关闭时行为（Windows 专属）：非 Windows 不渲染，主进程也不生效。 */}
      {navigator.userAgent.includes('Windows') && (
        <Section title={t('closeBehavior')}>
          <Segmented
            value={settings.closeBehavior ?? 'tray'}
            options={[
              { id: 'tray', label: t('closeToTray') },
              { id: 'quit', label: t('closeQuit') },
            ]}
            onChange={(closeBehavior) => commit({ closeBehavior: closeBehavior as AppSettings['closeBehavior'] })}
          />
          <p className="text-[11px] leading-5 text-ink-faint">{t('closeBehaviorHint')}</p>
        </Section>
      )}
      <Section title={t('folderPickerMode')}>
        <Segmented
          value={settings.folderPickerMode ?? 'builtin'}
          options={[
            { id: 'builtin', label: t('folderPickerBuiltin') },
            { id: 'native', label: t('folderPickerNative') },
          ]}
          onChange={(mode) => commit({ folderPickerMode: mode as AppSettings['folderPickerMode'] })}
        />
        <p className="text-[11px] leading-5 text-ink-faint">{t('folderPickerModeHint')}</p>
        <Segmented
          value={settings.folderPickerStart ?? 'home'}
          options={[
            { id: 'home', label: t('folderPickerStartHome') },
            { id: 'roots', label: t('folderPickerStartRoots') },
          ]}
          onChange={(start) => commit({ folderPickerStart: start as AppSettings['folderPickerStart'] })}
        />
        <p className="text-[11px] leading-5 text-ink-faint">{t('folderPickerStartHint')}</p>
      </Section>
      <Section title={t('settingsOpenAtLogin')}>
        <Toggle
          checked={settings.openAtLogin === true && loginItem?.enabled === true}
          disabled={!loginItem?.supported || loginItemBusy}
          onChange={(v) => {
            setLoginItemBusy(true);
            void window.cyberslots
              .appLoginItemSet(v)
              .then((r) => {
                // 先落系统真源、再回显、最后按真实结果写偏好（主进程侧会再幂等应用一次）：
                // Linux 写 ~/.config/autostart 可能失败（只读/权限），Windows 注册表也可能被
                // 安全软件拦下 —— 失败时开关与偏好都不得停在「已开」。
                setLoginItem(r);
                if (r.enabled !== (settings.openAtLogin === true)) commit({ openAtLogin: r.enabled });
              })
              .finally(() => setLoginItemBusy(false));
          }}
        />
        <p className="text-[11px] leading-5 text-ink-faint">{t('settingsOpenAtLoginHint')}</p>
      </Section>
      <Section title={t('settingsContextMenu')}>
        <div className="flex items-center gap-3">
          <Toggle
            checked={contextMenu?.enabled === true}
            disabled={!contextMenu?.supported || contextMenu?.readOnly === true || contextMenuBusy}
            onChange={(v) => {
              setContextMenuBusy(true);
              void window.cyberslots
                .appContextMenuSet(v)
                .then((r) => {
                  setContextMenu(r);
                  commit({ contextMenuEnabled: r.enabled });
                })
                .finally(() => setContextMenuBusy(false));
            }}
          />
          {contextMenu?.pathMismatch && (
            <span className="flex items-center gap-1 rounded-md bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
              <CircleAlert size={12} className="shrink-0" />
              {t('settingsContextMenuMismatch')}
            </span>
          )}
          {/* 查询失败 ≠ 未启用：开关展示的是偏好回退值，必须提示「状态未知」。 */}
          {contextMenu?.queryFailed && (
            <span className="flex items-center gap-1 rounded-md bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
              <CircleAlert size={12} className="shrink-0" />
              {t('settingsContextMenuQueryFailed')}
            </span>
          )}
        </div>
        {/* 文案按平台分流：Windows 走资源管理器注册表，Linux 走文件管理器动作文件；
            生效后端显示名由主进程下发（渲染层不猜桌面环境）。 */}
        <p className="text-[11px] leading-5 text-ink-faint">
          {!contextMenu?.supported
            ? t('settingsContextMenuNotSupported')
            : contextMenu?.platform === 'win32'
              ? t('settingsContextMenuHintWindows')
              : contextMenu?.platform
                ? t('settingsContextMenuHintLinux')
                : t('settingsContextMenuHintUnsupported')}
        </p>
        {contextMenu?.supported && contextMenu?.backendLabel && (
          <p className="text-[11px] leading-5 text-ink-faint">
            {t('settingsContextMenuActiveOn').replace('{backend}', contextMenu.backendLabel)}
          </p>
        )}
        {/* 有落点但当前不可写（开发模式）：禁用的开关必须说明原因，不留「点了没反应」。 */}
        {contextMenu?.supported && contextMenu?.readOnly === true && (
          <p className="text-[11px] leading-5 text-ink-faint">{t('settingsContextMenuDevMode')}</p>
        )}
      </Section>
      <Section title={t('settingsZoom')}>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              const next = Math.max(0.75, Math.min(1.5, Math.round((zoom - 0.1) * 100) / 100));
              void window.cyberslots.appZoomSet(next).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg border border-line bg-bg-input px-3 py-1.5 text-ui transition hover:bg-bg-hover"
          >
            -
          </button>
          <span className="min-w-16 text-center font-mono text-ui tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            onClick={() => {
              const next = Math.max(0.75, Math.min(1.5, Math.round((zoom + 0.1) * 100) / 100));
              void window.cyberslots.appZoomSet(next).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg border border-line bg-bg-input px-3 py-1.5 text-ui transition hover:bg-bg-hover"
          >
            +
          </button>
          <button
            onClick={() => {
              void window.cyberslots.appZoomSet(1).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsZoomReset')}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('settingsZoomHint', { pct: Math.round(zoom * 100) })}</p>
      </Section>
      <Section title={t('settingsPanelWidth')}>
        <div className="flex items-center gap-2">
          <input
            value={panelWDraft}
            inputMode="numeric"
            onChange={(e) => setPanelWDraft(e.target.value)}
            onBlur={savePanelW}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
          />
          <button
            onClick={() => commit({ panelDefaultWidth: 800 })}
            className="rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsWidthReset')}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('settingsPanelWidthHint')}</p>
      </Section>
      <Section title={t('settingsTreeMiniWidth')}>
        <div className="flex items-center gap-2">
          <input
            value={treeWDraft}
            inputMode="numeric"
            onChange={(e) => setTreeWDraft(e.target.value)}
            onBlur={saveTreeW}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
          />
          <button
            onClick={() => commit({ treeMiniWidth: 240 })}
            className="rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsWidthReset')}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('settingsTreeMiniWidthHint')}</p>
      </Section>
      <Section title={t('sendKey')}>
        <Segmented
          value={settings.sendKey}
          options={[
            { id: 'enter', label: t('sendEnter') },
            { id: 'ctrl-enter', label: t('sendCtrlEnter') },
          ]}
          onChange={(sendKey) => commit({ sendKey: sendKey as AppSettings['sendKey'] })}
        />
      </Section>
      <Section title={t('engineTurnTimeout')}>
        <div className="flex items-center gap-2">
          <input
            value={timeoutDraft}
            inputMode="numeric"
            onChange={(e) => setTimeoutDraft(e.target.value)}
            onBlur={saveTimeout}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
          />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('engineTurnTimeoutHint')}</p>
      </Section>
      <Section title={t('deviceAlertTitle')}>
        <div className="grid max-w-md grid-cols-2 gap-3">
          <label className="text-xs text-ink-soft">
            {t('deviceAlertThreshold')}
            <div className="relative mt-1 flex items-center">
              <input
                value={thresholdDraft}
                inputMode="numeric"
                onChange={(e) => setThresholdDraft(e.target.value)}
                onBlur={saveThreshold}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 pr-8 font-mono text-ui outline-none"
              />
              <span className="pointer-events-none absolute right-2.5 text-xs text-ink-faint">%</span>
            </div>
          </label>
          <label className="text-xs text-ink-soft">
            {t('deviceAlertDuration')}
            <div className="relative mt-1 flex items-center">
              <input
                value={durationDraft}
                inputMode="numeric"
                onChange={(e) => setDurationDraft(e.target.value)}
                onBlur={saveDuration}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 pr-8 font-mono text-ui outline-none"
              />
              <span className="pointer-events-none absolute right-2.5 text-xs text-ink-faint">s</span>
            </div>
          </label>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('deviceAlertHint')}</p>
      </Section>
      <Section title={t('errorRetry')}>
        <div className="flex items-center justify-between">
          <Toggle checked={retry.enabled} onChange={(enabled) => commit({ errorRetry: { ...retry, enabled } })} />
        </div>
        <div className="mt-3 grid max-w-md grid-cols-2 gap-3">
          <label className="text-xs text-ink-soft">
            {t('errorRetryAttempts')}
            <input
              value={retryAttemptsDraft}
              inputMode="numeric"
              onChange={(e) => setRetryAttemptsDraft(e.target.value)}
              onBlur={saveRetryAttempts}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="mt-1 w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
            />
          </label>
          <label className="text-xs text-ink-soft">
            {t('errorRetryMaxDelay')}
            <input
              value={retryMaxDelayDraft}
              inputMode="numeric"
              onChange={(e) => setRetryMaxDelayDraft(e.target.value)}
              onBlur={saveRetryMaxDelay}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="mt-1 w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
            />
          </label>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('errorRetryHint')}</p>
      </Section>
      <Section title={t('codeCollapseThreshold')}>
        <div className="flex items-center gap-2">
          <input
            value={collapseDraft}
            inputMode="numeric"
            onChange={(e) => setCollapseDraft(e.target.value)}
            onBlur={saveCollapse}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
          />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('codeCollapseThresholdHint')}</p>
      </Section>
      <Section title={t('htmlPreviewEnabled')}>
        <div className="flex items-center justify-between">
          <Toggle
            checked={settings.htmlPreviewEnabled !== false}
            onChange={(htmlPreviewEnabled) => commit({ htmlPreviewEnabled })}
          />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('htmlPreviewEnabledHint')}</p>
      </Section>
      <Section title={t('htmlPreviewExternalResources')}>
        <div className="flex items-center justify-between">
          <Toggle
            checked={settings.htmlPreviewExternalResources === true}
            onChange={(htmlPreviewExternalResources) => commit({ htmlPreviewExternalResources })}
          />
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('htmlPreviewExternalResourcesHint')}</p>
      </Section>
    </div>
  );
}

/** 存储 — 数据目录（userData 落盘位置）+ 程序日志（logs 落盘位置与入口）。
 *  日志本就在数据目录的 logs 子目录下，改数据目录日志随之迁移，成对收纳。 */
function StoragePane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-7">
      <StorageUsageCard />
      <DataDirCard />
      <LogsCard settings={settings} commit={commit} />
      <p className="text-[11px] leading-5 text-ink-faint">{t('storageHint')}</p>
    </div>
  );
}

/** 权限 — 默认权限模式 / 工作区信任 / 敏感目录权限（从通用页移入独立菜单）。 */
function PermissionsPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-7">
      <Section title={t('defaultPlanMode')}>
        <Segmented
          value={settings.defaultPlanMode ? 'plan' : 'agent'}
          options={[
            { id: 'agent', label: t('modeAgent') },
            { id: 'plan', label: t('modePlan') },
          ]}
          onChange={(v) => commit({ defaultPlanMode: v === 'plan' })}
        />
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('defaultPlanModeHint')}</p>
      </Section>
      <Section title={t('defaultPermMode')}>
        {/* 档位与 Composer 权限选择器一致（plan 由 Agent/Plan 开关承载，不在此列）。 */}
        <Segmented
          value={settings.defaultPermissionMode}
          options={[
            { id: 'default', label: t('permManual') },
            { id: 'auto', label: t('permAuto') },
            { id: 'yolo', label: t('permYolo') },
          ]}
          onChange={(defaultPermissionMode) => commit({ defaultPermissionMode: defaultPermissionMode as AppSettings['defaultPermissionMode'] })}
        />
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('defaultPermModeHint')}</p>
      </Section>
      <Section title={t('workspaceTrustSection')}>
        <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('workspaceAutoTrustLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('workspaceAutoTrustHint')}</div>
          </div>
          <Toggle checked={settings.workspaceAutoTrust} onChange={(v) => commit({ workspaceAutoTrust: v })} />
        </div>
      </Section>
      <FsGuardSection settings={settings} commit={commit} />
    </div>
  );
}

/** 工具分组总览页 — 各工具子页索引卡（同引擎总览结构，「工具」组标题落此页）。 */
function ToolsOverviewPane({ onOpenTool }: { onOpenTool: (id: ToolId) => void }): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-7">
      <Section title={t('toolSections')}>
        <div className="w-full space-y-1.5">
          {TOOL_CATEGORIES.map((c) => (
            <button
              key={c.id}
              onClick={() => onOpenTool(c.id)}
              className="flex w-full items-center gap-3 rounded-xl border border-line bg-bg-panel px-4 py-3 text-left transition hover:bg-bg-hover"
            >
              {c.icon}
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-semibold">{t(c.key)}</span>
                <span className="block truncate text-[11px] leading-5 text-ink-faint">{t(c.hintKey)}</span>
              </span>
              <ChevronRight size={14} className="shrink-0 text-ink-faint" />
            </button>
          ))}
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('toolOverviewHint')}</p>
      </Section>
    </div>
  );
}

/** 工具子页路由 — 每工具一个独立设置页（原 ToolsPane 拆开，避免单页过长）。 */
function ToolPane({ tool, settings, commit }: { tool: ToolId } & PaneProps): JSX.Element {
  switch (tool) {
    case 'tool-browser':
      return <BrowserDesktopSection settings={settings} commit={commit} />;
    case 'tool-webbrowser':
      return <WebBrowserSection settings={settings} commit={commit} />;
    case 'tool-vision':
      return <VisionSection settings={settings} commit={commit} />;
    case 'tool-documents':
      return <DocumentsSection settings={settings} commit={commit} />;
    case 'tool-mcp':
      return <McpServersSection settings={settings} commit={commit} />;
    case 'tool-skills':
      return <SkillsSection settings={settings} commit={commit} />;
    case 'tool-title':
      return <TitleGenSection settings={settings} commit={commit} />;
    case 'tool-worktree':
      // AI 指令模板配置在上，管理视图在下（用户 2026-10-07 口径）。
      return (
        <>
          <WorktreePromptsSection settings={settings} commit={commit} />
          <div className="mt-7">
            <WorktreeManager />
          </div>
        </>
      );
    case 'tool-remote':
      return <RemoteSection settings={settings} />;
    case 'tool-voice':
      return <VoiceSection settings={settings} commit={commit} />;
  }
}

/** 浏览器 / 桌面控制（browser use / computer use）— 独立设置子页。 */
function BrowserDesktopSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  // navigate 白名单草稿：输入过程不落盘，blur/Enter 时 trim + 转小写后提交（同 claudeMcpConfig 模式）。
    const navWhitelist = (settings.browserUse.navWhitelist ?? []).join(', ');
  const [navDraft, setNavDraft] = useState(navWhitelist);
  useEffect(() => setNavDraft(navWhitelist), [navWhitelist]);
  // 数据采集白名单草稿：同 navWhitelist 模式（blur/Enter 提交）。
  const devtoolsWhitelist = (settings.browserUse.devtoolsWhitelist ?? []).join(', ');
  const [devtoolsDraft, setDevtoolsDraft] = useState(devtoolsWhitelist);
  useEffect(() => setDevtoolsDraft(devtoolsWhitelist), [devtoolsWhitelist]);
  // 引擎支持矩阵说明：点击置灰/警示 chip 展开原因（再点收起）。
  const [explain, setExplain] = useState<EngineId | null>(null);
  const engineOrder = useEngineOrder();
  const commitNavWhitelist = (): void => {
    const next = navDraft.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (next.join(', ') === navWhitelist) return;
      commit({ browserUse: { ...settings.browserUse, navWhitelist: next } });
  };
  const commitDevtoolsWhitelist = (): void => {
    const next = devtoolsDraft.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (next.join(', ') === devtoolsWhitelist) return;
      commit({ browserUse: { ...settings.browserUse, devtoolsWhitelist: next } });
  };
    const bu = settings.browserUse;
  return (
    <div className="space-y-7">
      <Section title={t('browserUseSection')}>
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('browserUseLabel')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserUseHint')}</div>
            </div>
            <Toggle checked={settings.browserUse.enabled} onChange={(v) => commit({ browserUse: { ...settings.browserUse, enabled: v } })} />
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('browserUseModeLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserUseModeHint')}</div>
            <Select
                value={settings.browserUse.mode === 'everyday' ? 'everyday' : settings.browserUse.mode === 'builtin' ? 'builtin' : 'managed'}
                onChange={(v) => commit({ browserUse: { ...settings.browserUse, mode: v === 'everyday' ? 'everyday' : v === 'builtin' ? 'builtin' : 'managed' } })}
              className="mt-2 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="managed">{t('browserUseModeManaged')}</option>
              <option value="everyday">{t('browserUseModeEveryday')}</option>
              <option value="builtin">{t('browserUseModeBuiltin')}</option>
            </Select>
              {settings.browserUse.mode === 'builtin' && (
              <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('browserUseModeBuiltinHint')}</p>
            )}
              {settings.browserUse.mode === 'everyday' && (
              <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('browserUseModeEverydaySteps')}</p>
            )}
          </div>
            {bu.mode === 'builtin' && (
              <>
                <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-ui font-medium">{t('browserUseAgentTabsLabel')}</div>
                    <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserUseAgentTabsHint')}</div>
                  </div>
                  <Toggle checked={bu.agentTabs} onChange={(v) => commit({ browserUse: { ...bu, agentTabs: v } })} />
                </div>
                <div className="rounded-xl border border-line px-4 py-3">
                  <div className="text-ui font-medium">{t('browserUseDevtoolsReadPolicyLabel')}</div>
                  <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserUseDevtoolsReadPolicyHint')}</div>
                  <Select
                    value={bu.devtoolsReadPolicy}
                    onChange={(v) => commit({ browserUse: { ...bu, devtoolsReadPolicy: v === 'session' ? 'session' : v === 'off' ? 'off' : 'ask' } })}
                    className="mt-2 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
                  >
                    <option value="ask">{t('browserUseDevtoolsReadAsk')}</option>
                    <option value="session">{t('browserUseDevtoolsReadSession')}</option>
                    <option value="off">{t('browserUseDevtoolsReadOff')}</option>
                  </Select>
                </div>
              </>
            )}
          <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('browserUseWarmStartLabel')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserUseWarmStartHint')}</div>
            </div>
            <Toggle checked={settings.browserUse.warmStart} onChange={(v) => commit({ browserUse: { ...settings.browserUse, warmStart: v } })} />
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('browserNavWhitelist')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserNavWhitelistHint')}</div>
            <input
              value={navDraft}
              onChange={(e) => setNavDraft(e.target.value)}
              onBlur={commitNavWhitelist}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="mt-2 w-full max-w-md rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
            />
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('browserDevtoolsWhitelist')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('browserDevtoolsWhitelistHint')}</div>
            <input
              value={devtoolsDraft}
              onChange={(e) => setDevtoolsDraft(e.target.value)}
              onBlur={commitDevtoolsWhitelist}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="mt-2 w-full max-w-md rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
            />
          </div>
          <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('computerUseLabel')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('computerUseHint')}</div>
            </div>
            <Toggle checked={settings.computerUse} onChange={(v) => commit({ computerUse: v })} />
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('computerUseModeLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('computerUseModeHint')}</div>
            <Select
              value={settings.computerUseMode === 'background' ? 'background' : 'foreground'}
              onChange={(v) => commit({ computerUseMode: v === 'background' ? 'background' : 'foreground' })}
              className="mt-2 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="foreground">{t('computerUseModeForeground')}</option>
              <option value="background">{t('computerUseModeBackground')}</option>
            </Select>
            {settings.computerUseMode === 'background' && (
              <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('computerUseModeBgHint')}</p>
            )}
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('controlGlowLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('controlGlowHint')}</div>
            <Select
              value={settings.controlGlow === 'both' || settings.controlGlow === 'browser' || settings.controlGlow === 'off' ? settings.controlGlow : 'computer'}
              onChange={(v) =>
                commit({
                  controlGlow:
                    v === 'off'
                      ? 'off'
                      : v === 'browser'
                        ? 'browser'
                        : v === 'computer'
                          ? 'computer'
                          : 'both',
                })
              }
              className="mt-2 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="both">{t('controlGlowBoth')}</option>
              <option value="browser">{t('controlGlowBrowser')}</option>
              <option value="computer">{t('controlGlowComputer')}</option>
              <option value="off">{t('controlGlowOff')}</option>
            </Select>
          </div>
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('mcpEnginesLabel')}</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {engineOrder.map((id) => {
                const support = MCP_TOOL_SUPPORT[id];
                const blocked = support !== 'supported';
                return (
                  <button
                    key={id}
                    onClick={() => blocked && setExplain(explain === id ? null : id)}
                    className={`rounded-full border px-2.5 py-0.5 text-[11.5px] transition ${
                      support === 'supported'
                        ? 'cursor-default border-line text-ink-soft'
                        : 'border-line text-ink-faint opacity-60 hover:bg-bg-hover'
                    }`}
                  >
                    {ENGINE_LABELS[id]}
                  </button>
                );
              })}
            </div>
            {explain && (
              <div className="mt-2 rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
                {ENGINE_LABELS[explain]}：{t('mcpToolUnsupported')}
              </div>
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}

/** 桌面萌宠（settings.pet）— 通知分类下的子区块。 */
function PetSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-7">
      <Section title={t('petSection')}>
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('petModeHint')}</div>
          <Segmented
            value={settings.pet}
            options={[
              { id: 'off', label: t('petOff') },
              { id: 'desktop', label: t('petDesktop') },
              { id: 'overlay', label: t('petOverlay') },
            ]}
            onChange={(v) => commit({ pet: v as AppSettings['pet'] })}
          />
        </div>
      </Section>
    </div>
  );
}

/** 轻量辅助模型（settings.titleGen）— 独立设置子页，从通用页移入工具分组。用于自动生成会话标题与审批弹窗脚本意图/风险解读。 */
function TitleGenSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const titleGen = settings.titleGen ?? { mode: 'program', baseUrl: '', apiKey: '', model: '' };
  const patchTitleGen = (p: Partial<TitleGenSettings>): void => commit({ titleGen: { ...titleGen, ...p } });
  return (
    <div className="space-y-7">
      <Section title={t('titleGen')}>
        <Segmented
          value={titleGen.mode}
          options={[
            { id: 'program', label: t('titleGenProgram') },
            { id: 'ai', label: t('titleGenAi') },
          ]}
          onChange={(mode) => patchTitleGen({ mode: mode as TitleGenSettings['mode'] })}
        />
        {titleGen.mode === 'ai' && (
          <div className="mt-3 space-y-2">
            <input
              value={titleGen.baseUrl}
              placeholder={t('titleGenBaseUrl')}
              onChange={(e) => patchTitleGen({ baseUrl: e.target.value })}
              className="w-full max-w-md rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
            <input
              type="password"
              value={titleGen.apiKey}
              placeholder={t('titleGenApiKey')}
              onChange={(e) => patchTitleGen({ apiKey: e.target.value })}
              className="w-full max-w-md rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
            <input
              value={titleGen.model}
              placeholder={t('titleGenModel')}
              onChange={(e) => patchTitleGen({ model: e.target.value })}
              className="w-full max-w-md rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
          </div>
        )}
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('titleGenHint')}</p>
      </Section>
    </div>
  );
}

/** Worktree 隔离 — 合流面板「让 AI 提交 / 让 AI 解决冲突」的指令模板覆盖
 *  （settings.worktreePrompts；占位符见各行小字，留空回落内置默认）。
 *  实时保存：同 TitleGenSection，每次改动直接 commit 写回。 */
function WorktreePromptsSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const prompts = settings.worktreePrompts ?? {};
  const patchPrompts = (p: Partial<NonNullable<AppSettings['worktreePrompts']>>): void =>
    commit({ worktreePrompts: { ...prompts, ...p } });
  const textareaCls =
    'mt-1.5 w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] leading-5 text-ink-soft outline-none transition focus:border-accent placeholder:text-ink-faint';
  return (
    <div className="space-y-7">
      <Section title={t('settingsToolWorktree')}>
        <div className="space-y-4">
          <div>
            <div className="text-ui font-medium">{t('worktreePromptCommitLabel')}</div>
            <textarea
              value={prompts.commit ?? ''}
              onChange={(e) => patchPrompts({ commit: e.target.value || undefined })}
              rows={3}
              className={textareaCls}
            />
            <span className="mt-1 block text-[11px] leading-5 text-ink-faint">{t('worktreePromptCommitHint')}</span>
          </div>
          <div>
            <div className="text-ui font-medium">{t('worktreePromptConflictLabel')}</div>
            <textarea
              value={prompts.conflictResolve ?? ''}
              onChange={(e) => patchPrompts({ conflictResolve: e.target.value || undefined })}
              rows={3}
              className={textareaCls}
            />
            <span className="mt-1 block text-[11px] leading-5 text-ink-faint">{t('worktreePromptConflictHint')}</span>
          </div>
          <div className="flex justify-end">
            <button
              onClick={() => commit({ worktreePrompts: {} })}
              className="text-[11px] text-ink-soft transition hover:text-ink"
            >
              {t('worktreePromptReset')}
            </button>
          </div>
        </div>
      </Section>
    </div>
  );
}


/** 费率管理：展示当前生效费率表（来源徽章 builtin/online/user）+ 用户自定义
 *  覆盖编辑（settings.userPricing，最高优先级来源）。编辑/新增走行内草稿，
 *  保存即 commit → 主进程 setUserPricing 同步生效；恢复默认 = 删对应覆盖。 */
interface PricingEditDraft {
  model: string;
  /** 本条费率的原币（与错峰档一致）。 */
  currency: PricingCurrency;
  input: string;
  output: string;
  cacheRead: string;
  /** 按上下文长度分档（max 为空 = 无上限；多档按 max 升序）。 */
  contextTiers: Array<{ max: string; input: string; output: string; cacheRead: string }>;
  offpeak: boolean;
  opInput: string;
  opOutput: string;
  opCacheRead: string;
  /** 错峰窗口草稿的编辑/展示时区（保存时统一换算回 UTC 存储）。 */
  windowsTimezone: OffpeakTimezone;
  /** 错峰时段窗口草稿（按 windowsTimezone 显示的小时字符串对）。 */
  windows: Array<{ start: string; end: string }>;
  /** 非工作日全天谷价（法定工作日口径：周末 + 法定节假日；调休补班日按工作日）。 */
  workdaysOnly: boolean;
}
/** 错峰预填默认（DeepSeek 官方窗口 UTC；仅编辑草稿初始值，用户可改）。 */
const OFFPEAK_WINDOWS_PRESET = [
  { start: '10', end: '1' },
  { start: '4', end: '6' },
];


/** 费率条目原币：缺省 = usd（兼容旧数据）。 */
function pricingCurrencyOf(e: { currency?: PricingCurrency }): PricingCurrency {
  return e.currency === 'cny' ? 'cny' : 'usd';
}

/** 原币费率数值：CNY 保留 2 位（官网人民币标价精度），USD 最多 4 位。 */
function fmtPricingRate(v: number, c: PricingCurrency): string {
  return `${c === 'cny' ? '¥' : '$'}${String(+(v.toFixed(c === 'cny' ? 2 : 4)))}`;
}

/** 错峰窗口编辑/展示时区：缺省 = utc（兼容旧数据）。 */
function offpeakTimezoneOf(e: { offpeak?: { timezone?: OffpeakTimezone } }): OffpeakTimezone {
  return e.offpeak?.timezone === 'beijing' ? 'beijing' : 'utc';
}

/** 按展示时区格式化窗口列表（存储值恒为 UTC）。 */
function fmtPricingWindows(windows: readonly OffpeakWindow[], timezone: OffpeakTimezone): string {
  return windows.map((w) => {
    const d = windowToDisplay(w, timezone);
    return `${hourLabel(d.start)}–${hourLabel(d.end)}`;
  }).join('  ');
}

type PricingSortKey = 'model' | 'input' | 'output' | 'cacheRead' | 'offpeak' | 'source';

/** 排序取值：币种不同的费率先按 cnyRate 折算成 USD 再比，避免 ¥10 > $9 这类误排。 */
function pricingSortValue(e: PricingSourceEntry, key: PricingSortKey, cnyRate: number): number | string {
  const usd = (v: number): number => (pricingCurrencyOf(e) === 'cny' ? v / cnyRate : v);
  switch (key) {
    case 'model':
      return e.model;
    case 'input':
      return usd(e.input);
    case 'output':
      return usd(e.output);
    case 'cacheRead':
      return usd(e.cacheRead);
    case 'offpeak':
      return e.offpeak ? 1 : 0;
    case 'source':
      return e.source === 'user' ? 0 : e.source === 'online' ? 1 : 2;
  }
}

function draftFromEntry(e: PricingSourceEntry): PricingEditDraft {
  const currency: PricingCurrency = e.currency === 'cny' ? 'cny' : 'usd';
  const timezone = offpeakTimezoneOf(e);
  return {
    model: e.model,
    currency,
    input: String(e.input),
    output: String(e.output),
    cacheRead: String(e.cacheRead),
    contextTiers: (e.contextTiers ?? []).map((t) => ({
      max: t.max === undefined ? '' : String(t.max),
      input: String(t.input),
      output: String(t.output),
      cacheRead: String(t.cacheRead),
    })),
    offpeak: !!e.offpeak,
    opInput: String(e.offpeak?.input ?? e.input / 2),
    opOutput: String(e.offpeak?.output ?? e.output / 2),
    opCacheRead: String(e.offpeak?.cacheRead ?? e.cacheRead / 2),
    windowsTimezone: timezone,
    windows: e.offpeak?.windows.length
      ? e.offpeak.windows.map((w) => {
          const d = windowToDisplay(w, timezone);
          return { start: String(d.start), end: String(d.end) };
        })
      : OFFPEAK_WINDOWS_PRESET.map((w) => ({ ...w })),
    workdaysOnly: !!e.offpeak?.workdaysOnly,
  };
}

function PricingPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  // 表内数值按各行官方原币展示/编辑（USD 模型 $、国内模型 ¥），
  // 这里的 displayCurrency 只控制用量页汇总币种；cnyRate 同时用于主进程把
  // CNY 原价条目折算成 USD 汇总。
  const [table, setTable] = useState<PricingSourceEntry[] | null>(null);
  const [query, setQuery] = useState('');
  /** 正在编辑的行：模型 key；'__add__' = 新增行（弹窗）。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<PricingEditDraft | null>(null);
  const [err, setErr] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const addTransition = useOverlayTransition(addOpen, MOTION_MODAL);
  const closeAddModal = (): void => { setAddOpen(false); setErr(''); setEditing(null); setDraft(null); };
  useEscClose(addOpen, closeAddModal);
  const userPricing = settings.userPricing ?? [];
  const excluded = settings.pricingExcluded ?? [];
  /** 非工作日日历状态（法定节假日 + 调休补班）——「非工作日全天谷价」的判定依据。
   *  数据源是第三方开放镜像，取不到时降级为只认周末；这里把降级态透出到界面。
   *
   *  三态必须分开，不能把「查询失败」压成「未加载」：失败时主进程实际已按
   *  「只认周末」计费，若沿用 null 走「未加载」分支，编辑行会向用户断言
   *  「按法定工作日口径判定」而状态条整体消失 —— 既误导又抽掉重试入口。
   *    undefined = 加载中 / null = 查询失败（按降级态渲染，保留刷新按钮）。 */
  const [calendar, setCalendar] = useState<HolidayCalendarStatus | null | undefined>(undefined);
  const [calendarRefreshing, setCalendarRefreshing] = useState(false);
  const reloadCalendar = useCallback((): void => {
    void window.cyberslots
      .holidayCalendarStatus()
      .then(setCalendar)
      .catch(() => setCalendar(null));
  }, []);
  useEffect(() => {
    reloadCalendar();
  }, [reloadCalendar]);
  const refreshCalendar = (): void => {
    setCalendarRefreshing(true);
    void window.cyberslots
      .holidayCalendarRefresh()
      .then(setCalendar)
      .catch(() => reloadCalendar())
      .finally(() => setCalendarRefreshing(false));
  };
  /** 降级态：日历没拿到（查询失败，或当年确无数据）—— 计费实际只认周末。
   *  加载中（undefined）**不算**降级，避免首帧闪一下黄标。
   *  查询失败（null）保守按降级提示：无法确知主进程状态时，宁可多提示，不可谎报已生效。 */
  const calendarDegraded = calendar === null || (calendar !== undefined && calendar.currentYearReady === false);

  // 打开页/覆盖变更后重拉生效表（来源徽章与生效值随覆盖即时刷新）。
  useEffect(() => {
    let alive = true;
    void window.cyberslots
      .pricingTable()
      .then((r) => {
        if (alive) setTable(r);
      })
      .catch(() => {
        if (alive) setTable([]);
      });
    return () => {
      alive = false;
    };
  }, [settings.userPricing, settings.pricingExcluded]);

  const cnyRate = settings.cnyRate;
  const filtered = useMemo(
    () => (table ?? []).filter((e) => !query.trim() || e.model.includes(query.trim().toLowerCase())),
    [table, query],
  );
  // 排序：默认模型名升序（与主进程返回顺序一致）；再次点击切换方向。
  const [sort, setSort] = useState<{ key: PricingSortKey; dir: 'asc' | 'desc' }>({ key: 'model', dir: 'asc' });
  const sorted = useMemo(() => {
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const av = pricingSortValue(a, sort.key, cnyRate);
      const bv = pricingSortValue(b, sort.key, cnyRate);
      if (typeof av === 'string') {
        return dir * av.localeCompare(bv as string, settings.language === 'zh' ? 'zh-Hans-CN' : 'en', { numeric: true, sensitivity: 'base' });
      }
      return dir * ((av as number) - (bv as number));
    });
  }, [filtered, sort, cnyRate, settings.language]);

  const toggleSort = (key: PricingSortKey): void => {
    setSort((prev) => {
      if (prev.key === key) return { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
      return { key, dir: key === 'model' || key === 'source' ? 'asc' : 'desc' };
    });
  };

  const startEdit = (e: PricingSourceEntry): void => {
    setErr('');
    setEditing(e.model);
    setDraft(draftFromEntry(e));
  };
  const startAdd = (): void => {
    setErr('');
    setEditing('__add__');
    setDraft({
      model: '', currency: 'usd', input: '', output: '', cacheRead: '',
      contextTiers: [],
      offpeak: false, opInput: '', opOutput: '', opCacheRead: '',
      windowsTimezone: 'utc',
      windows: OFFPEAK_WINDOWS_PRESET.map((w) => ({ ...w })),
      workdaysOnly: false,
    });
    setAddOpen(true);
  };
  const cancelEdit = (): void => {
    setErr('');
    setEditing(null);
    setDraft(null);
    setAddOpen(false);
  };

  const saveDraft = (): void => {
    if (!draft) return;
    const num = (v: string): number | null => {
      const n = Number(v);
      return v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null;
    };
    const model = draft.model.trim().toLowerCase();
    if (editing === '__add__' && !model) {
      setErr(t('pricingModelRequired'));
      return;
    }
    const i = num(draft.input);
    const o = num(draft.output);
    const c = draft.cacheRead.trim() === '' ? 0 : num(draft.cacheRead);
    if (i === null || o === null || c === null) {
      setErr(t('pricingInvalid'));
      return;
    }
    const entry: PricingEntry = { model, currency: draft.currency, input: i, output: o, cacheRead: c };
    if (draft.contextTiers.length > 0) {
      const parsed: PricingEntry['contextTiers'] = [];
      for (const tier of draft.contextTiers) {
        const ti = num(tier.input);
        const to = num(tier.output);
        const tc = num(tier.cacheRead);
        if (ti === null || to === null || tc === null) {
          setErr(t('pricingInvalid'));
          return;
        }
        const maxText = tier.max.trim();
        let max: number | undefined;
        if (maxText !== '') {
          const maxNum = num(maxText);
          if (maxNum === null) {
            setErr(t('pricingInvalid'));
            return;
          }
          max = maxNum;
        }
        parsed.push({
          input: ti,
          output: to,
          cacheRead: tc,
          ...(max !== undefined ? { max } : {}),
        });
      }
      parsed.sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY));
      for (let k = 1; k < parsed.length; k += 1) {
        if (parsed[k - 1]?.max === parsed[k]?.max) {
          setErr(t('pricingInvalid'));
          return;
        }
      }
      entry.contextTiers = parsed;
    }
    if (draft.offpeak) {
      const oi = num(draft.opInput);
      const oo = num(draft.opOutput);
      const oc = num(draft.opCacheRead);
      if (oi === null || oo === null || oc === null) {
        setErr(t('pricingInvalid'));
        return;
      }
      // 窗口校验：至少一条，UTC 0–24，start ≠ end（允许跨午夜环绕）。
      const hour = (v: string): number | null => {
        const n = Number(v);
        return v.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 24 ? n : null;
      };
      const ws: Array<{ start: number; end: number }> = [];
      for (const w of draft.windows) {
        const s = hour(w.start);
        const e2 = hour(w.end);
        if (s === null || e2 === null || s === e2) {
          setErr(t('pricingInvalid'));
          return;
        }
        const stored = windowToUtc({ start: s, end: e2 }, draft.windowsTimezone);
        if (stored.start === stored.end) {
          setErr(t('pricingInvalid'));
          return;
        }
        ws.push(stored);
      }
      if (ws.length === 0) {
        setErr(t('pricingInvalid'));
        return;
      }
      entry.offpeak = { input: oi, output: oo, cacheRead: oc, windows: ws };
      // 时区**显式落两档**，不能只在 beijing 时落：timezone 是「哪一天算非工作日」
      // 的判定输入（计费语义），省略会让「切到 UTC 保存」把口径变更藏进缺省值，
      // 用户以为只是显示切换。显式落值也让指纹稳定可比。
      entry.offpeak.timezone = draft.windowsTimezone;
      // 非工作日全天谷价：只有勾选才落字段（缺省 = 旧行为，兼容存量条目）。
      if (draft.workdaysOnly) entry.offpeak.workdaysOnly = true;
    }
    commit({
      userPricing: [...userPricing.filter((e) => e.model !== model), entry],
      pricingExcluded: excluded.filter((m) => m !== model),
    });
    cancelEdit();
  };

  // ---- 冲突提示（用户值 vs 官方最新值不一致；忽略后官方值再变才重现） ----
  const [conflict, setConflict] = useState<{ entry: PricingSourceEntry; x: number; y: number } | null>(null);
  useEscClose(conflict !== null, () => setConflict(null));
  const hasConflict = (e: PricingSourceEntry): boolean =>
    e.source === 'user' && !!e.official && e.userFp !== e.official.fp && e.ignoredSyncFp !== e.official.fp;
  /** 同步官方值 = 删除用户覆盖（值即回落官方，来源徽章同步归位）。 */
  const syncOfficial = (model: string): void => {
    commit({ userPricing: userPricing.filter((u) => u.model !== model) });
    setConflict(null);
  };
  /** 忽略 = 记录官方当前值指纹，官方值再变（指纹不同）前不再提示。 */
  const ignoreOfficial = (model: string, fp: string): void => {
    commit({ userPricing: userPricing.map((u) => (u.model === model ? { ...u, ignoredSyncFp: fp } : u)) });
    setConflict(null);
  };

  const grid = 'grid grid-cols-[minmax(0,1fr)_5.5rem_5.5rem_6rem_4.5rem_4.5rem_6.5rem] items-center gap-x-2';
  const inputCls = 'w-20 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none placeholder:text-ink-faint focus:border-accent';
  const tzLabel = (tz: OffpeakTimezone): string => (tz === 'beijing' ? t('pricingTimezoneBeijing') : t('pricingTimezoneUtc'));
  const sortHead = (label: string, key: PricingSortKey, align: 'left' | 'center' | 'right' = 'right'): JSX.Element => {
    const active = sort.key === key;
    const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    // 右对齐/居中的表头：排序图标绝对定位到按钮右外侧，不参与布局 ——
    // 隐藏时表头文字右边缘/中心与单元格数值严格对齐，不会出现“空了一截”。
    const iconCls =
      align === 'left'
        ? `shrink-0 self-center transition-opacity ${active ? 'text-accent' : 'opacity-0 group-hover:opacity-100'}`
        : `absolute -right-3.5 top-1/2 -translate-y-1/2 transition-opacity ${active ? 'text-accent' : 'opacity-0 group-hover:opacity-100'}`;
    return (
      <Tip content={label} side="bottom">
      <button
        type="button"
        onClick={() => toggleSort(key)}
        className={`group relative flex cursor-pointer items-baseline transition ${
          align === 'right' ? 'justify-end' : align === 'center' ? 'justify-center' : ''
        } ${active ? 'font-medium text-ink' : 'text-ink-faint hover:text-ink'}`}
      >
        <span>{label}</span>
        <Icon size={11} className={iconCls} />
      </button>
      </Tip>
    );
  };

  return (
    <div className="space-y-5">
      <Section title={t('settingsPricing')}>
        {/* 汇总币种切换：只影响用量页费用合计；下面表格按各行原币展示/编辑。 */}
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-ink-faint">{t('pricingCurrency')}</span>
            <div className="flex rounded-lg border border-line bg-bg-input p-0.5">
              {(['usd', 'cny'] as const).map((cur) => (
                <button
                  key={cur}
                  onClick={() => commit({ displayCurrency: cur })}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    settings.displayCurrency === cur ? 'bg-accent text-white' : 'text-ink-soft hover:text-ink'
                  }`}
                >
                  {cur === 'usd' ? '$ USD' : '¥ CNY'}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-1.5">
            <span className="text-[11px] text-ink-faint">{t('pricingCnyRate')}</span>
            <input
              type="number"
              step="0.01"
              min="0.01"
              value={settings.cnyRate}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) commit({ cnyRate: v });
              }}
              className="w-16 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none focus:border-accent"
            />
            <span className="text-[11px] text-ink-faint">{t('pricingCnyRateHint')}</span>
          </label>
          <span className="text-[11px] text-ink-faint">{t('pricingSummaryOnlyHint')}</span>
        </div>
        {/* 用量按渠道自动合并（总开关）：只影响用量页「按模型」列表的分组与显示名，
            不改费率表条目、不改合计。默认关；关闭时输出与历史逐字段一致。 */}
        <div className="mb-3 flex flex-wrap items-center gap-2.5">
          <Toggle
            checked={settings.usageGrouping?.enabled === true}
            onChange={(v) => commit({ usageGrouping: { enabled: v } })}
            ariaLabel={t('pricingAutoGroup')}
          />
          <span className="text-ui font-medium text-ink-soft">{t('pricingAutoGroup')}</span>
          <span className="text-[11px] text-ink-faint">{t('pricingAutoGroupHint')}</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative flex-1 max-w-xs">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
            <input
              value={query}
              placeholder={t('pricingSearchPlaceholder')}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-line bg-bg-input py-1.5 pl-7 pr-2.5 text-ui outline-none placeholder:text-ink-faint"
            />
          </div>
          {userPricing.length > 0 && (
            <button
              onClick={() => commit({ userPricing: [] })}
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <RotateCcw size={13} /> {t('pricingResetAll')}
            </button>
          )}
          <button
            onClick={startAdd}
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Plus size={13} /> {t('pricingAdd')}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingHint')}</p>
        <p className="mt-1 text-[11px] leading-5 text-ink-faint">
          {t('pricingUnitNote')} · {t('usageCostHint')}
        </p>
        {/* 非工作日日历状态：不引入全局开关（是否启用是每行费率自己的事），
            这里只交代「判定依据从哪来 + 当前是否降级」与手动刷新入口。
            查询失败（calendar === null）时**照常渲染**并显示降级态 —— 抽掉状态条
            会让用户既看不到降级、也失去刷新入口。 */}
        {calendar !== undefined && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-ink-faint">{t('pricingCalendarLabel')}</span>
            {calendar !== null && calendar.currentYearReady ? (
              <span className="text-ink-soft">{t('pricingCalendarReady', { y: new Date().getFullYear() })}</span>
            ) : (
              <span className="flex items-center gap-1 text-warn">
                <CircleAlert size={12} />
                {calendar === null
                  ? t('pricingCalendarUnavailable')
                  : t('pricingCalendarDegraded', { y: new Date().getFullYear() })}
              </span>
            )}
            {calendar !== null && calendar.years.length > 0 && (
              <span className="text-ink-faint">
                {t('pricingCalendarYears', {
                  // 年份项只出「年 · 节假日/补班」数字，不用任何 CJK 标点 ——
                  // 括号由 i18n 模板承载，否则英文界面会混进全角括号（契约 206）。
                  list: calendar.years.map((y) => `${y.year} · ${y.offDays}/${y.workDays}`).join('  '),
                })}
              </span>
            )}
            {/* 历史年份缺口：费用对历史回合逐条重算，缺年份的法定节假日会被按高峰
                计价（偏高）。这不影响新回合，但会让旧对话的费用显示虚高 —— 明说。 */}
            {calendar !== null && calendar.missingYears.length > 0 && (
              <span className="flex items-center gap-1 text-warn">
                <CircleAlert size={12} />
                {t('pricingCalendarMissingYears', { list: calendar.missingYears.join(' / ') })}
              </span>
            )}
            <button
              onClick={refreshCalendar}
              disabled={calendarRefreshing}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
            >
              {calendarRefreshing ? <BrandSpinner size={11} /> : <RefreshCw size={11} />}
              {t('pricingCalendarRefresh')}
            </button>
            <Tip content={t('pricingCalendarTip')} side="bottom">
              <span className="cursor-help text-ink-faint">
                <Info size={12} />
              </span>
            </Tip>
          </div>
        )}
      </Section>
      {/* 表格：单一滚动容器 + header sticky 吸顶 — 滚动只发生在表格区域内，
          不撑开设置页；header 与行同容器同宽，列不随滚动条占位错位。 */}
      <div className="max-h-[55vh] overflow-y-auto overflow-x-hidden rounded-xl border border-line">
        <div className={`${grid} sticky top-0 z-10 border-b border-line bg-bg-input px-4 py-2 text-[11px] text-ink-faint`}>
          {sortHead(t('usageColModel'), 'model', 'left')}
          {sortHead(t('pricingColRateInput'), 'input')}
          {sortHead(t('pricingColRateOutput'), 'output')}
          {sortHead(t('pricingColRateCache'), 'cacheRead')}
          {sortHead(t('pricingColOffpeak'), 'offpeak', 'center')}
          {sortHead(t('pricingColSource'), 'source', 'center')}
          <span />
        </div>
        {/* 新增弹窗（见下方 portal）；这里不再行内渲染 */}
        {table === null ? (
          <div className="flex items-center gap-2 px-4 py-4 text-ui text-ink-faint">
            <BrandSpinner size={13} color="var(--accent)" /> …
          </div>
        ) : sorted.length === 0 ? (
          <div className="px-4 py-4 text-ui text-ink-faint">—</div>
        ) : (
          sorted.map((e) =>
            editing === e.model && draft ? (
              <div key={e.model} className="border-b border-line px-4 py-2.5 last:border-b-0">
                <PricingEditRow draft={draft} setDraft={setDraft} err={err} isNew={false} onSave={saveDraft} onCancel={cancelEdit} inputCls={inputCls} calendarDegraded={calendarDegraded} />
              </div>
            ) : (
              <div key={e.model} className={`${grid} group border-b border-line px-4 py-2 last:border-b-0 hover:bg-bg-hover/50`}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-ui text-ink">{e.model}</span>
                  {e.contextTiers && e.contextTiers.length > 0 && (
                    <Tip content={e.contextTiers
                        .map((t) => {
                          const c = pricingCurrencyOf(e);
                          return `≤ ${t.max ?? '∞'} tokens · ${fmtPricingRate(t.input, c)} / ${fmtPricingRate(t.output, c)} / ${fmtPricingRate(t.cacheRead, c)}`;
                        })
                        .join('\n')} side="bottom">
                    <span
                      className="shrink-0 rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft"
                    >
                      {t('pricingContextTierBadge')}×{e.contextTiers.length}
                    </span>
                    </Tip>
                  )}
                </span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.input, pricingCurrencyOf(e))}</span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.output, pricingCurrencyOf(e))}</span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.cacheRead, pricingCurrencyOf(e))}</span>
                <span className="flex items-center justify-center">
                  {e.offpeak && (
                    <Tip content={`${t('pricingOffpeakHint')}: ${fmtPricingRate(e.offpeak.input, pricingCurrencyOf(e))} / ${fmtPricingRate(e.offpeak.output, pricingCurrencyOf(e))} / ${fmtPricingRate(e.offpeak.cacheRead, pricingCurrencyOf(e))}\n${t('pricingWindows')} (${tzLabel(offpeakTimezoneOf(e))}): ${fmtPricingWindows(e.offpeak.windows, offpeakTimezoneOf(e))}${e.offpeak.workdaysOnly ? `\n${t('pricingWorkdaysOnly')}` : ''}`} side="bottom">
                    <span className="flex items-center gap-0.5 whitespace-nowrap rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft">
                      {t('pricingColOffpeak')}
                      {/* 日历条件用图标标记而非文字后缀：该列固定 4.5rem=72px，
                          「错峰 · 非工作日」在中文下折 2 行、英文 Off-peak ·
                          non-workdays 折 4 行，会把整行撑高（实测）。图标语言无关、
                          恒占位，详情由悬浮提示承载。 */}
                      {e.offpeak.workdaysOnly && <CalendarDays size={10} className="shrink-0 text-accent" />}
                    </span>
                    </Tip>
                  )}
                </span>
                <span
                  className={`justify-self-center rounded px-1.5 py-0.5 text-[10px] ${
                    e.source === 'user' ? 'bg-accent/10 text-accent' : e.source === 'online' ? 'bg-info/10 text-info' : 'bg-bg-active text-ink-faint'
                  }`}
                >
                  {e.source === 'user' ? t('pricingSourceUser') : e.source === 'online' ? t('pricingSourceOnline') : t('pricingSourceBuiltin')}
                </span>
                <span className="flex items-center justify-end gap-0.5">
                  {hasConflict(e) && (
                    <Tip content={t('pricingConflictBadge')}>
                    <button
                      onClick={(ev) => {
                        const r = ev.currentTarget.getBoundingClientRect();
                        setConflict({ entry: e, x: r.left, y: r.bottom + 6 });
                      }}
                      className="rounded-md p-1 text-warn transition hover:bg-bg-hover"
                    >
                      <CircleAlert size={13} />
                    </button>
                    </Tip>
                  )}
                  <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                    <Tip content={t('pricingEdit')}><button onClick={() => startEdit(e)} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
                      <Pencil size={13} />
                    </button></Tip>
                    <Tip content={e.source === 'user' ? t('pricingDelete') : t('pricingExclude')}>
                    <button
                      onClick={() => {
                        setTable((prev) => (prev ? prev.filter((x) => x.model !== e.model) : prev));
                        if (e.source === 'user') {
                          commit({ userPricing: userPricing.filter((x) => x.model !== e.model) });
                        } else {
                          commit({ pricingExcluded: [...excluded.filter((m) => m !== e.model), e.model] });
                        }
                      }}
                      className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    >
                      <Trash2 size={13} />
                    </button>
                    </Tip>
                  </span>
                </span>
              </div>
            ),
          )
        )}
      </div>

      {/* 已排除来源行：不在上方表格显示，也不参与费用估算；用户覆盖可复活。 */}
      {excluded.length > 0 && (
        <div className="rounded-xl border border-line bg-bg-panel p-3">
          <div className="flex items-center gap-2">
            <h3 className="text-ui font-medium text-ink">{t('pricingExcludedTitle')}</h3>
            <span className="text-[11px] text-ink-faint">{t('pricingExcludedCount', { n: excluded.length })}</span>
            <button
              onClick={() => commit({ pricingExcluded: [] })}
              className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <RotateCcw size={13} /> {t('pricingRestoreAll')}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {excluded.map((m) => (
              <span key={m} className="flex items-center gap-1 rounded-md border border-line bg-bg-input px-1.5 py-0.5 font-mono text-[11px] text-ink-soft">
                {m}
                <Tip content={t('pricingRestore')}>
                <button
                  onClick={() => commit({ pricingExcluded: excluded.filter((x) => x !== m) })}
                  className="rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <RotateCcw size={11} />
                </button>
                </Tip>
              </span>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingExcludedHint')}</p>
        </div>
      )}

      {/* 冲突详情浮层：portal 到 body（表格滚动容器会裁 absolute 浮层）；
          全屏透明遮罩点击关闭 + Esc 关闭。 */}
      {conflict && createPortal(
        <>
          <div data-airspace-safe="settings-view-overlay" className="fixed inset-0 z-50" onClick={() => setConflict(null)} />
          <div
            className="fixed z-50 w-72 rounded-xl border border-line bg-bg-panel p-3 shadow-2xl"
            style={{
              left: Math.min(conflict.x, window.innerWidth - 300),
              top: Math.min(conflict.y, window.innerHeight - 230),
            }}
          >
            <div className="mb-2 flex items-center gap-1.5 text-ui font-medium text-warn">
              <CircleAlert size={13} />
              {t('pricingConflictTitle')}
              <span className="ml-auto rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-faint">
                {conflict.entry.official!.origin === 'online' ? t('pricingSourceOnline') : t('pricingSourceBuiltin')}
              </span>
            </div>
            <div className="space-y-1 font-mono text-[11px] text-ink-soft">
              <div className="truncate text-ink">{conflict.entry.model}</div>
              <div>
                {t('pricingColRateInput')} {fmtPricingRate(conflict.entry.official!.input, conflict.entry.official!.currency)} ·{' '}
                {t('pricingColRateOutput')} {fmtPricingRate(conflict.entry.official!.output, conflict.entry.official!.currency)} ·{' '}
                {t('pricingColRateCache')} {fmtPricingRate(conflict.entry.official!.cacheRead, conflict.entry.official!.currency)}
              </div>
              {conflict.entry.official!.contextTiers && conflict.entry.official!.contextTiers.length > 0 && (
                <div>
                  {t('pricingContextTiers')}:{' '}
                  {conflict.entry.official!.contextTiers
                    .map((ct) => {
                      const c = conflict.entry.official!.currency;
                      return `≤${ct.max ?? '∞'} ${fmtPricingRate(ct.input, c)}/${fmtPricingRate(ct.output, c)}/${fmtPricingRate(ct.cacheRead, c)}`;
                    })
                    .join('  ')}
                </div>
              )}
              {conflict.entry.official!.offpeak && (
                <div>
                  {t('pricingColOffpeak')} {fmtPricingRate(conflict.entry.official!.offpeak!.input, conflict.entry.official!.currency)} /{' '}
                  {fmtPricingRate(conflict.entry.official!.offpeak!.output, conflict.entry.official!.currency)} ·{' '}
                  {t('pricingWindows')} ({tzLabel(offpeakTimezoneOf(conflict.entry.official!))}) {fmtPricingWindows(conflict.entry.official!.offpeak!.windows, offpeakTimezoneOf(conflict.entry.official!))}
                  {/* 日历条件是本次冲突最常见的成因（官方条目新带 workdaysOnly），
                      这里不写出来，用户会看到官方档与自己「逐字相同」而误判为
                      只是时段写法不同，随手同步却不明白引入了什么。 */}
                  {conflict.entry.official!.offpeak!.workdaysOnly && <div>{t('pricingWorkdaysOnly')}</div>}
                </div>
              )}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => syncOfficial(conflict.entry.model)}
                className="rounded-lg bg-accent px-2.5 py-1 text-ui font-medium text-white transition hover:opacity-90"
              >
                {t('pricingConflictSync')}
              </button>
              <button
                onClick={() => ignoreOfficial(conflict.entry.model, conflict.entry.official!.fp)}
                className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('pricingConflictIgnore')}
              </button>
            </div>
          </div>
        </>,
        document.body,
      )}

      {/* 新增费率弹窗 */}
      {addTransition.mounted && createPortal(
        <div
          data-airspace-safe="settings-view-overlay"
          className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${addTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
        >
          <div
            className={`w-[640px] max-h-[80vh] overflow-y-auto rounded-2xl border border-line bg-bg p-5 shadow-2xl ${addTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
          >
            <h3 className="mb-4 text-base font-medium text-ink">{t('pricingAdd')}</h3>
            {draft && (
              <PricingEditRow draft={draft} setDraft={setDraft} err={err} isNew onSave={saveDraft} onCancel={closeAddModal} inputCls={inputCls} calendarDegraded={calendarDegraded} />
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** 费率编辑行（编辑既有 / 新增共用）：三档高峰值 + 可选错峰档。 */
function PricingEditRow({
  draft,
  setDraft,
  err,
  isNew,
  onSave,
  onCancel,
  inputCls,
  calendarDegraded,
}: {
  draft: PricingEditDraft;
  setDraft: (d: PricingEditDraft) => void;
  err: string;
  isNew: boolean;
  onSave: () => void;
  onCancel: () => void;
  inputCls: string;
  /** 日历降级态（查询失败或当年无数据）：勾选「非工作日全天谷价」时就地提示
   *  「当前只按周末判定」。传布尔而非整个状态 —— 判定口径只有一处（PricingPane），
   *  避免「可点性判定与展示判定各写一遍」的分叉。 */
  calendarDegraded: boolean;
}): JSX.Element {
  const t = useT();
  const patch = (p: Partial<PricingEditDraft>): void => setDraft({ ...draft, ...p });
  /** 费率输入只放行数字与一个小数点，非法字符直接滤掉。 */
  const numText = (v: string): string => {
    const s = v.replace(/[^\d.]/g, '');
    const dot = s.indexOf('.');
    return dot === -1 ? s : s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
  };
  /** 切换编辑时区时把窗口数值一并换算，保持同一段绝对时间不漂移。 */
  const changeTimezone = (next: OffpeakTimezone): void => {
    const converted = draft.windows.map((w) => {
      const s = Number(w.start);
      const e = Number(w.end);
      if (!Number.isFinite(s) || !Number.isFinite(e)) return w;
      const utc = windowToUtc({ start: s, end: e }, draft.windowsTimezone);
      const d = windowToDisplay(utc, next);
      return { start: String(d.start), end: String(d.end) };
    });
    patch({ windowsTimezone: next, windows: converted });
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={draft.model}
          placeholder={t('pricingModelPlaceholder')}
          onChange={(e) => patch({ model: e.target.value })}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
        />
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          <span>{t('pricingEntryCurrency')}</span>
          <Select
            value={draft.currency}
            onChange={(v) => patch({ currency: v as PricingCurrency })}
            className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none focus:border-accent"
          >
            <option value="usd">$ USD</option>
            <option value="cny">¥ CNY</option>
          </Select>
        </label>
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateInput')}
          <input value={draft.input} onChange={(e) => patch({ input: numText(e.target.value) })} className={inputCls} />
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateOutput')}
          <input value={draft.output} onChange={(e) => patch({ output: numText(e.target.value) })} className={inputCls} />
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('pricingColRateCache')}
          <input value={draft.cacheRead} onChange={(e) => patch({ cacheRead: numText(e.target.value) })} className={inputCls} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            checked={draft.contextTiers.length > 0}
            onChange={(e) => patch({ contextTiers: e.target.checked ? [{ max: '', input: '', output: '', cacheRead: '' }] : [] })}
            className="accent-accent"
          />
          {t('pricingContextTiers')}
        </label>
        {draft.contextTiers.length > 0 && (
          <button
            onClick={() => patch({ contextTiers: [...draft.contextTiers, { max: '', input: '', output: '', cacheRead: '' }] })}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Plus size={12} /> {t('pricingAddContextTier')}
          </button>
        )}
      </div>
      {draft.contextTiers.length > 0 && (
        <div className="rounded-lg border border-line bg-bg-panel px-2.5 py-2">
          <div className="space-y-1.5">
            {draft.contextTiers.map((tier, i) => (
              <div key={i} className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-ink-faint">≤</span>
                <input
                  value={tier.max}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, max: numText(e.target.value) } : x)),
                    })
                  }
                  placeholder="∞"
                  title={t('pricingContextMax')}
                  className="w-24 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none placeholder:text-ink-faint focus:border-accent"
                />
                <span className="text-[10px] text-ink-faint">tokens</span>
                <span className="text-[11px] text-ink-faint">{t('pricingColRateInput')}</span>
                <input
                  value={tier.input}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, input: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <span className="text-[11px] text-ink-faint">{t('pricingColRateOutput')}</span>
                <input
                  value={tier.output}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, output: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <span className="text-[11px] text-ink-faint">{t('pricingColRateCache')}</span>
                <input
                  value={tier.cacheRead}
                  onChange={(e) =>
                    patch({
                      contextTiers: draft.contextTiers.map((x, j) => (j === i ? { ...x, cacheRead: numText(e.target.value) } : x)),
                    })
                  }
                  className={inputCls}
                />
                <Tip content={t('remove')}>
                <button
                  disabled={draft.contextTiers.length <= 1}
                  onClick={() => patch({ contextTiers: draft.contextTiers.filter((_, j) => j !== i) })}
                  className="cursor-pointer rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                >
                  <X size={12} />
                </button>
                </Tip>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingContextTiersHint')}</p>
        </div>
      )}
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <input type="checkbox" checked={draft.offpeak} onChange={(e) => patch({ offpeak: e.target.checked })} className="accent-accent" />
          {t('pricingEnableOffpeak')}
        </label>
      </div>
      {draft.offpeak && (
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateInput')}
            <input value={draft.opInput} onChange={(e) => patch({ opInput: numText(e.target.value) })} className={inputCls} />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateOutput')}
            <input value={draft.opOutput} onChange={(e) => patch({ opOutput: numText(e.target.value) })} className={inputCls} />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-ink-faint">
            {t('pricingColRateCache')}
            <input value={draft.opCacheRead} onChange={(e) => patch({ opCacheRead: numText(e.target.value) })} className={inputCls} />
          </label>
        </div>
      )}
      {draft.offpeak && (
        <div className="rounded-lg border border-line bg-bg-panel px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-faint">
            <span className="font-medium text-ink-soft">{t('pricingWindows')}</span>
            <Select
              value={draft.windowsTimezone}
              onChange={(v) => changeTimezone(v as OffpeakTimezone)}
              className="rounded-md border border-line bg-bg-input px-1.5 py-0.5 text-ui outline-none focus:border-accent"
            >
              <option value="utc">{t('pricingTimezoneUtc')}</option>
              <option value="beijing">{t('pricingTimezoneBeijing')}</option>
            </Select>
            <span className="rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft">
              {draft.workdaysOnly ? t('pricingWindowsFillWorkday') : t('pricingWindowsFill')}
            </span>
            <button
              onClick={() => patch({ windows: [...draft.windows, { start: '0', end: '1' }] })}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Plus size={12} /> {t('pricingAddWindow')}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {draft.windows.map((w, i) => (
              <div key={i} className="flex items-center gap-1 rounded-md border border-line bg-bg-input px-1.5 py-1">
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  value={w.start}
                  title={t('pricingWindowStart')}
                  placeholder="0"
                  onChange={(e) =>
                    patch({
                      windows: draft.windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)),
                    })
                  }
                  className="w-14 rounded border-0 bg-transparent px-1 text-right text-ui tabular-nums outline-none focus:ring-1 focus:ring-accent"
                />
                <span className="text-ink-faint">–</span>
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  value={w.end}
                  title={t('pricingWindowEnd')}
                  placeholder="24"
                  onChange={(e) =>
                    patch({
                      windows: draft.windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)),
                    })
                  }
                  className="w-14 rounded border-0 bg-transparent px-1 text-right text-ui tabular-nums outline-none focus:ring-1 focus:ring-accent"
                />
                <Tip content={t('remove')}>
                <button
                  disabled={draft.windows.length <= 1}
                  onClick={() => patch({ windows: draft.windows.filter((_, j) => j !== i) })}
                  className="cursor-pointer rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                >
                  <X size={12} />
                </button>
                </Tip>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">
            {draft.workdaysOnly ? t('pricingWindowsHintWorkday') : t('pricingWindowsHint')}
          </p>
          {/* 非工作日全天谷价：DeepSeek 官方口径的日历条件（周末 + 法定节假日；
              调休补班日按工作日）。勾选后上方时段语义收窄为「工作日内的谷价时段」。 */}
          <label className="mt-2 flex items-center gap-1.5 border-t border-line pt-2 text-[11px] text-ink-soft">
            <input
              type="checkbox"
              checked={draft.workdaysOnly}
              onChange={(e) => patch({ workdaysOnly: e.target.checked })}
              className="accent-accent"
            />
            {t('pricingWorkdaysOnly')}
          </label>
          {draft.workdaysOnly && (
            <p className="mt-1.5 text-[11px] leading-5 text-ink-faint">
              {calendarDegraded
                ? t('pricingWorkdaysOnlyDegraded', { y: new Date().getFullYear() })
                : t('pricingWorkdaysOnlyHint')}
            </p>
          )}
          {/* 上下文分档优先于错峰档（types.ts 已声明该优先级）：两者同开时
              勾选项在命中分档的请求上**完全不生效**，不提示会让用户以为它坏了。
              这是「按上下文长度分档」与「按时间分档」两套维度撞车的必然结果。 */}
          {draft.workdaysOnly && draft.contextTiers.length > 0 && (
            <p className="mt-1.5 text-[11px] leading-5 text-warn">{t('pricingWorkdaysOnlyTierConflict')}</p>
          )}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        {err && <span className="mr-auto text-[11px] text-err">{err}</span>}
        <button onClick={onCancel} className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
          {t('cancel')}
        </button>
        <button onClick={onSave} className="rounded-lg bg-accent px-3 py-1 text-ui font-medium text-white transition hover:opacity-90">
          {isNew ? t('pricingAdd') : t('save')}
        </button>
      </div>
    </div>
  );
}

/** 敏感目录权限控制表（settings.fsGuard）— 规则表格编辑器。
 *  本地草稿承载「添加后尚未输入 pattern」的编辑中行；提交时过滤空 pattern
 *  （主进程 sanitizeFsGuardRules 也会剔除）。settings 回流时仅在已提交内容
 *  与草稿不一致时才回灌，避免打字中被打断。空数组 = 无管控（合法）。 */
function FsGuardSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const rules = settings.fsGuard ?? [];
  const [draft, setDraft] = useState<FsGuardRule[]>(rules);
  useEffect(() => {
    setDraft((cur) =>
      JSON.stringify(cur.filter((r) => r.pattern.trim())) === JSON.stringify(rules) ? cur : rules,
    );
  }, [rules]);
  const persist = (next: FsGuardRule[]): void => {
    setDraft(next);
    commit({ fsGuard: next.filter((r) => r.pattern.trim()) });
  };
  const patchRow = (id: string, p: Partial<FsGuardRule>): FsGuardRule[] =>
    draft.map((r) => (r.id === id ? { ...r, ...p } : r));
  // 至少保留一个管控动作 —— 空 ops 规则无意义且会被消毒剔除。
  const toggleOp = (row: FsGuardRule, op: 'edit' | 'delete'): void => {
    const ops = row.ops.includes(op) ? row.ops.filter((o) => o !== op) : [...row.ops, op];
    if (ops.length === 0) return;
    persist(patchRow(row.id, { ops }));
  };
  // pattern 失焦提交；清空后失焦 = 删除该行（空 pattern 不允许留存）。
  const commitPattern = (row: FsGuardRule): void => {
    persist(row.pattern.trim() ? draft : draft.filter((r) => r.id !== row.id));
  };
  return (
    <Section title={t('fsGuardSection')}>
      <div className="space-y-2">
        {draft.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2">
            <input
              value={r.pattern}
              placeholder={t('fsGuardPatternPlaceholder')}
              onChange={(e) => setDraft(patchRow(r.id, { pattern: e.target.value }))}
              onBlur={() => commitPattern(r)}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
            <label className="flex cursor-pointer items-center gap-1 text-ui text-ink-soft">
              <input type="checkbox" checked={r.ops.includes('edit')} onChange={() => toggleOp(r, 'edit')} />
              {t('fsGuardOpEdit')}
            </label>
            <label className="flex cursor-pointer items-center gap-1 text-ui text-ink-soft">
              <input type="checkbox" checked={r.ops.includes('delete')} onChange={() => toggleOp(r, 'delete')} />
              {t('fsGuardOpDelete')}
            </label>
            <Select
              value={r.effect}
              onChange={(v) => persist(patchRow(r.id, { effect: v as FsGuardRule['effect'] }))}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="deny">{t('fsGuardEffectDeny')}</option>
              <option value="approve">{t('fsGuardEffectApprove')}</option>
            </Select>
            <IconButton
              bare
              label={t('remove')}
              onClick={() => persist(draft.filter((x) => x.id !== r.id))}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={13} />
            </IconButton>
          </div>
        ))}
        <button
          onClick={() => setDraft([...draft, { id: crypto.randomUUID(), pattern: '', ops: ['edit', 'delete'], effect: 'deny' }])}
          className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <Plus size={13} /> {t('fsGuardAddRule')}
        </button>
      </div>
      <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('fsGuardHint')}</p>
    </Section>
  );
}

/** 数据目录卡 — 自定义 userData 落盘位置。选目录后弹确认框：「迁移数据并重启」
 *  （主进程全量复制，跳过 Chromium 缓存）或「仅切换」写指针；指针写入后重启生效，
 *  目录不存在时主进程会在下次启动自动创建。
 *  迁移弹窗四态：checking（目标预检中：可写性 + 剩余空间比对，先亮窗再回填）→
 *  confirm（选择）→ migrating（不可关闭，进度条 + 总百分比）→ done（复制完成、
 *  指针已写，选删/留原目录后重启）。 */

/** 剥掉 ipcRenderer.invoke 的错误包装前缀（Error invoking remote method '<channel>':
 *  Error: …），只把主进程的真实原因交给用户，避免界面贴一串技术噪声。 */
function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /Error invoking remote method '[^']+':\s*(?:Error:\s*)?([\s\S]*)$/.exec(raw);
  return (m?.[1] || raw).trim();
}

function DataDirCard(): JSX.Element {
  const t = useT();
  const [current, setCurrent] = useState<string | null>(null);
  const [pending, setPending] = useState('');
  const [busy, setBusy] = useState(false);
  // 迁移确认弹窗：migPath = 用户选择的原始入参（'' = 恢复默认），info = 主进程预览。
  const [migPath, setMigPath] = useState<string | null>(null);
  const [migInfo, setMigInfo] = useState<DataDirInspect | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [migFailed, setMigFailed] = useState(false);
  const [migErrorMsg, setMigErrorMsg] = useState<string | null>(null);
  // 预检失败（inspect IPC 异常）：复制根本没开始，不能复用「迁移失败，已保持原
  //  目录」的总结，单独一条提示 + 真实原因。
  const [migPreflightErr, setMigPreflightErr] = useState<string | null>(null);
  const [migProgress, setMigProgress] = useState<DataDirMigrateProgress | null>(null);
  // 前置检查不通过的业务提示（有任务进行中）；与 migFailed（IPC 异常）分开呈现。
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  // 迁移完成态：sourceDir = 原数据目录（删除确认）；beaconAtSource = 原目录
  // 含兜底指引（默认目录+打包版），提示用户勿手动整删。
  const [migDone, setMigDone] = useState<{ target: string; sourceDir: string; beaconAtSource: boolean } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeFail, setRemoveFail] = useState(false);
  const modalOpen = migPath !== null || migDone !== null;
  const { mounted, stage } = useOverlayTransition(modalOpen, MOTION_MODAL);
  // 预检请求序号：目标目录预扫（逐层统计，GB 级目录可达数秒）期间弹窗先亮着，
  // 用户换目录/关窗时序号自增 → 在途结果作废，杜绝慢扫描回来重新点亮弹窗。
  const migSeq = useRef(0);
  const closeModal = (): void => {
    migSeq.current += 1;
    setMigPath(null);
  };
  useEscClose(modalOpen, () => {
    if (!migrating && !migDone) closeModal();
  });
  useEffect(() => {
    void window.cyberslots.dataDirGet().then(setCurrent).catch(() => undefined);
  }, []);
  const apply = async (path: string): Promise<void> => {
    setBusy(true);
    try {
      const res = await window.cyberslots.dataDirSet(path);
      setCurrent(res.current);
      setPending(res.pending);
    } catch {
      /* 主进程已记日志；保持原状即可 */
    } finally {
      setBusy(false);
    }
  };
  const beginSwitch = async (path: string): Promise<void> => {
    const seq = (migSeq.current += 1);
    // 先亮弹窗（migInfo=null = 预检中）再等主进程预扫：目标目录统计期间界面必须
    // 有反馈，否则点完选目录后到弹窗出现之间的静默期像卡死。
    setMigPath(path);
    setMigInfo(null);
    setMigFailed(false);
    setMigErrorMsg(null);
    setMigPreflightErr(null);
    setBusyMsg(null);
    try {
      const info = await window.cyberslots.dataDirInspect(path);
      if (seq !== migSeq.current) return;
      // 目标即当前目录：无数据可迁，直接写指针（用于撤销未重启的 pending 变更）。
      if (info.isCurrent) {
        setMigPath(null);
        void apply(path);
        return;
      }
      setMigInfo(info);
    } catch (err) {
      if (seq !== migSeq.current) return;
      // 预检本身失败（IPC 异常）：就地给真实原因，不留空弹窗、也不放行迁移。
      setMigPreflightErr(stripIpcError(err));
    }
  };
  const migrate = async (): Promise<void> => {
    if (migPath === null || migrating) return;
    const path = migPath;
    setMigrating(true);
    setMigFailed(false);
    setMigErrorMsg(null);
    setBusyMsg(null);
    setMigProgress(null);
    // 前置闸口：主进程拒绝（运行中会话/赛马/定时任务）→ 弹窗内提示，不进入复制。
    try {
      const busyNow = await window.cyberslots.dataDirMigrateCheck();
      const total = busyNow.runningSessions + busyNow.activeRaces + busyNow.runningCrons;
      if (total > 0) {
        const parts: string[] = [];
        if (busyNow.runningSessions > 0) parts.push(t('dataDirMigrateBusySessions', { n: busyNow.runningSessions }));
        if (busyNow.activeRaces > 0) parts.push(t('dataDirMigrateBusyRaces', { n: busyNow.activeRaces }));
        if (busyNow.runningCrons > 0) parts.push(t('dataDirMigrateBusyCrons', { n: busyNow.runningCrons }));
        setMigFailed(false);
        setBusyMsg(t('dataDirMigrateBusy', { desc: parts.join('、') }));
        setMigrating(false);
        return;
      }
    } catch {
      /* 检查失败不阻断 —— 主进程 migrate 内还会再拦一道 */
    }
    const offProgress = window.cyberslots.onDataDirMigrateProgress(setMigProgress);
    try {
      const res = await window.cyberslots.dataDirMigrate(path);
      offProgress();
      // 复制完成、指针已写：切换到 done 态（删除/保留原目录二选一后重启）。
      setMigDone({ target: res.target, sourceDir: res.sourceDir, beaconAtSource: res.beaconAtSource });
      return;
    } catch (err) {
      setMigFailed(true);
      setMigErrorMsg(stripIpcError(err));
    } finally {
      offProgress();
      setMigrating(false);
    }
  };
  // done 态收尾：remove = 安排删除原目录（写待删标记，重启后从新目录启动时
  // 才真正进回收站——彼时旧目录无 Chromium 句柄）；随后重启。
  const finishMigrate = async (remove: boolean): Promise<void> => {
    if (!migDone || removing) return;
    const { sourceDir } = migDone;
    setRemoving(true);
    setRemoveFail(false);
    if (remove) {
      try {
        await window.cyberslots.dataDirRemoveOld(sourceDir);
      } catch {
        setRemoveFail(true);
        setRemoving(false);
        return;
      }
    }
    try {
      await window.cyberslots.appRelaunch();
    } catch {
      /* relaunch 失败：关弹窗退回手动重启提示（迁移本身已成功，指针已写，
         pending 变更在外层卡上以 dataDirRestart 呈现）。 */
      setMigDone(null);
      setRemoving(false);
    }
  };
  const switchOnly = (): void => {
    if (migPath === null || migrating) return;
    const path = migPath;
    closeModal();
    void apply(path);
  };
  const changed = !!pending && pending !== current;
  return (
    <div className="rounded-xl border border-line bg-bg-panel/50 px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{t('dataDir')}</span>
      </div>
      <div className="mb-2 text-[11px] leading-5 text-ink-faint">{t('dataDirHint')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={pending || current || ''}>
          {pending || current || t('dataDirCurrent')}
        </span>
        <button
          onClick={() => {
            void window.cyberslots.dialogPickFolder().then((dir) => {
              if (dir) void beginSwitch(dir);
            });
          }}
          disabled={busy}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
        >
          {busy ? <BrandSpinner size={12} color="var(--accent)" /> : t('dataDirPick')}
        </button>
        <button
          onClick={() => void beginSwitch('')}
          disabled={busy || !pending}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
        >
          {t('dataDirReset')}
        </button>
      </div>
      {changed && <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirRestart')}</div>}
      {mounted && (migInfo || migDone) && (
        <div data-airspace-safe="settings-view-overlay" className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
          <div
            className={`w-[440px] rounded-2xl border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
          >
            {migDone ? (
              /* ---------- done 态：迁移完成，删除/保留原目录二选一 ---------- */
              <div className="view-enter">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <CircleCheck size={15} className="text-ok" />
                  {t('dataDirMigrateDoneTitle')}
                </div>
                <div className="mt-3 space-y-1 rounded-lg border border-line bg-bg-panel px-3 py-2">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirModalTarget')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={migDone.target}>
                      {migDone.target}
                    </span>
                  </div>
                </div>
                <div className="mt-2 text-[11px] leading-5 text-ink-faint">{t('dataDirMigrateDoneHint')}</div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate rounded-lg bg-bg-panel px-2 py-1.5 font-mono text-[10.5px] text-ink-faint" title={migDone.sourceDir}>
                    {migDone.sourceDir}
                  </span>
                </div>
                {migDone.beaconAtSource && (
                  <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirMigrateDoneBeacon')}</div>
                )}
                {removeFail && <div className="mt-2 text-[11px] leading-5 text-err">{t('dataDirMigrateRemoveFail')}</div>}
                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    onClick={() => void finishMigrate(false)}
                    disabled={removing}
                    className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
                  >
                    {t('dataDirMigrateDoneKeep')}
                  </button>
                  <button
                    onClick={() => void finishMigrate(true)}
                    disabled={removing}
                    className="flex items-center gap-2 rounded-lg bg-err px-3 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                  >
                    {removing ? <BrandSpinner size={12} color="#fff" /> : <Trash2 size={13} className="self-center" />}
                    {t('dataDirMigrateDoneRemove')}
                  </button>
                </div>
              </div>
            ) : (
              /* ---------- confirm / migrating 态 ---------- */
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-semibold">
                    <FolderInput size={15} />
                    {t('dataDirModalTitle')}
                  </span>
                  {/* 迁移进行中不可关闭 —— 关窗不中止主进程复制，半途而废毫无收益 */}
                  {!migrating && (
                    <button onClick={closeModal} aria-label={t('close')} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95">
                      <X size={16} />
                    </button>
                  )}
                </div>

                <div className="mt-3 space-y-1 rounded-lg border border-line bg-bg-panel px-3 py-2">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirCurrent')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={current ?? ''}>
                      {current}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirModalTarget')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={migInfo?.target ?? migPath ?? ''}>
                      {migInfo?.target || migPath || '…'}
                    </span>
                  </div>
                </div>
                {migInfo === null && !migPreflightErr && (
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] leading-5 text-ink-soft">
                    <BrandSpinner size={12} color="var(--accent)" />
                    {t('dataDirChecking')}
                  </div>
                )}
                {migPreflightErr && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    <div>{t('dataDirPreflightFail')}</div>
                    <div className="mt-0.5 break-all font-mono text-[10.5px] text-err/90">{migPreflightErr}</div>
                  </div>
                )}
                {migInfo?.nonEmpty && !migrating && <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirModalNonEmpty')}</div>}
                {migInfo?.writeError && !migrating && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    {t('dataDirModalWriteErr')}（{migInfo.writeError}）
                  </div>
                )}
                {migInfo?.insufficientSpace && !migrating && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    {t('dataDirModalSpaceErr', {
                      free: (migInfo.freeBytes ? migInfo.freeBytes / (1024 * 1024 * 1024) : 0).toFixed(1),
                      req: (migInfo.requiredBytes / (1024 * 1024 * 1024)).toFixed(1),
                    })}
                  </div>
                )}
                {migFailed && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    <div>{t('dataDirMigrateFail')}</div>
                    {migErrorMsg && <div className="mt-0.5 break-all font-mono text-[10.5px] text-err/90">{migErrorMsg}</div>}
                  </div>
                )}
                {busyMsg && !migrating && <div className="mt-2 text-[11px] leading-5 text-warn">{busyMsg}</div>}
                {migrating ? (
                  /* 迁移中：进度条 + 百分比 + 活性行。percent=null（预扫失败）→ 不定进度动画。 */
                  <div className="mt-4">
                    <div className="flex items-baseline gap-2">
                      <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                        <BrandSpinner size={13} color="var(--accent)" />
                        {t('dataDirMigrating')}
                      </span>
                      <span className="flex-1" />
                      {migProgress?.percent != null && (
                        <span className="font-mono text-[13px] font-semibold tabular-nums text-accent">{migProgress.percent}%</span>
                      )}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-bg-hover">
                      {migProgress?.percent != null ? (
                        <div
                          className="h-full rounded-full bg-accent transition-[width] duration-300 ease-out"
                          style={{ width: `${Math.max(migProgress.percent, 1)}%` }}
                        />
                      ) : (
                        <div className="progress-indeterminate h-full rounded-full bg-accent" />
                      )}
                    </div>
                    <div className="mt-1.5 truncate font-mono text-[10.5px] leading-4 text-ink-faint">
                      {migProgress
                        ? migProgress.percent != null
                          ? t('dataDirMigrateProgress', { name: migProgress.current || '…', percent: migProgress.percent, items: migProgress.items })
                          : t('dataDirMigrateIndeterminate', { name: migProgress.current || '…', items: migProgress.items })
                        : t('dataDirMigrateCounting')}
                    </div>
                    <div className="mt-3 text-[11px] leading-5 text-ink-faint">{t('dataDirMigratingLockHint')}</div>
                    {/* 迁移中无任何按钮 —— 唯一路径是等完成进 done 态 */}
                  </div>
                ) : (
                  <div className="mt-4 space-y-1.5">
                    <button
                      onClick={() => void migrate()}
                      disabled={migrating || migInfo === null || migInfo.writable === false || migInfo.insufficientSpace}
                      className="flex w-full items-center gap-2 rounded-lg border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover disabled:opacity-50"
                    >
                      <FolderInput size={13} className="shrink-0 self-center text-accent" />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-ink">{t('dataDirModalMigrate')}</span>
                        <span className="block text-[11px] leading-4 text-ink-faint">{t('dataDirModalMigrateHint')}</span>
                      </span>
                    </button>
                    <button
                      onClick={switchOnly}
                      disabled={migrating}
                      className="flex w-full items-center gap-2 rounded-lg border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover disabled:opacity-50"
                    >
                      <ChevronRight size={13} className="shrink-0 self-center text-ink-soft" />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-ink">{t('dataDirModalSwitchOnly')}</span>
                        <span className="block text-[11px] leading-4 text-ink-faint">{t('dataDirModalSwitchOnlyHint')}</span>
                      </span>
                    </button>
                  </div>
                )}

                {!migrating && (
                  <div className="mt-4 flex items-center justify-end">
                    <button
                      onClick={closeModal}
                      className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('cancel')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- storage usage

/** 占用分类 → 文案 key（与主进程 storageUsage 归并桶一一对应）。 */
const STORAGE_CAT_KEYS: Record<StorageCategoryId, MsgKey> = {
  shadow: 'storageCatShadow',
  messages: 'storageCatMessages',
  changes: 'storageCatChanges',
  pasted: 'storageCatPasted',
  browser: 'storageCatBrowser',
  vision: 'storageCatVision',
  logs: 'storageCatLogs',
  skills: 'storageCatSkills',
  scratch: 'storageCatScratch',
  chromium: 'storageCatChromium',
  other: 'storageCatOther',
};

/** 堆叠条按序取色（分类数不定，循环使用品牌/语义色板）。 */
const STORAGE_PALETTE = ['var(--accent)', 'var(--ok)', 'var(--warn)', 'var(--err)', 'var(--ink-soft)', 'var(--ink-faint)'];

/** 存储占用卡 — userData 分类占用一览 + 影子快照的孤儿清理 / 安全压缩。 */
function StorageUsageCard(): JSX.Element {
  const t = useT();
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [scanning, setScanning] = useState(false);
  const [acting, setActing] = useState<'clean' | 'gc' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = (force: boolean): void => {
    setScanning(true);
    void window.cyberslots
      .storageUsageGet(force)
      .then(setUsage)
      .catch(() => undefined)
      .finally(() => setScanning(false));
  };
  useEffect(() => load(false), []);
  const run = async (kind: 'clean' | 'gc'): Promise<void> => {
    setActing(kind);
    setNote(null);
    try {
      if (kind === 'clean') {
        const r = await window.cyberslots.storageShadowClean();
        setNote(r.freedBytes > 0 ? t('storageCleanDone', { size: fmtBytes(r.freedBytes), repos: r.removedRepos, tmps: r.removedTmpPacks }) : t('storageCleanNoop'));
      } else {
        const r = await window.cyberslots.storageShadowGc();
        setNote(r ? t('storageGcDone', { before: fmtBytes(r.beforeBytes), after: fmtBytes(r.afterBytes) }) : t('storageCleanNoop'));
      }
      load(true); // 磁盘占用已变，重扫刷新
    } catch {
      /* 主进程已记日志 */
    } finally {
      setActing(null);
    }
  };
  // 混排对齐规范①②：行内容高定死 26px（按钮 = leading 24 + border 上下各 1），
  // 文本行 leading 跟随 26、items-baseline 锚定；按钮/色点/spinner 一律 self-center。
  const actionBtn = 'inline-flex shrink-0 items-center justify-center self-center rounded-lg border border-line px-2.5 text-[11px] leading-[24px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50';
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-baseline gap-3">
        <span className="text-[13px] font-semibold leading-[26px]">{t('storageUsage')}</span>
        <span className="flex-1" />
        {scanning && (
          <span className="self-center">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        )}
        <button onClick={() => load(true)} disabled={scanning || acting !== null} className={actionBtn}>
          {t('storageRescan')}
        </button>
      </div>
      <div className="mb-2 text-[11px] leading-5 text-ink-faint">{t('storageUsageHint')}</div>
      {!usage && scanning && (
        <div className="flex items-center gap-2 py-1.5 text-[11px] text-ink-faint">
          <BrandSpinner size={12} color="var(--accent)" /> {t('storageScanning')}
        </div>
      )}
      {usage && usage.total > 0 && (
        <>
          <div className="mt-2 flex items-baseline gap-3">
            {/* 总占用 = 各分类之和；右侧数值用 mono + accent 提层级 */}
            <span className="text-[11px] leading-5 text-ink-faint">{t('storageUsageTotal')}</span>
            <span className="flex-1" />
            <span className="font-mono text-[12px] font-semibold tabular-nums text-ink">{fmtBytes(usage.total)}</span>
          </div>
          <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-bg-hover">
            {usage.categories.map((c, i) => (
              <div
                key={c.id}
                title={`${t(STORAGE_CAT_KEYS[c.id])} ${fmtBytes(c.bytes)}`}
                style={{ width: `${Math.max((c.bytes / usage.total) * 100, 0.4)}%`, background: STORAGE_PALETTE[i % STORAGE_PALETTE.length] }}
              />
            ))}
          </div>
          <div className="mt-2.5 space-y-1.5">
            {usage.categories.map((c, i) => (
              <div key={c.id} className="flex items-baseline gap-2 text-[12px] leading-[26px]">
                <span className="h-2 w-2 shrink-0 self-center rounded-full" style={{ background: STORAGE_PALETTE[i % STORAGE_PALETTE.length] }} />
                <span className="min-w-0 flex-1 truncate text-ink-soft">{t(STORAGE_CAT_KEYS[c.id])}</span>
                <span className="shrink-0 font-mono text-[11px] text-ink-faint">{fmtBytes(c.bytes)}</span>
                {c.id === 'shadow' && (
                  <span className="flex shrink-0 items-center gap-1.5 self-center">
                    <button onClick={() => void run('clean')} disabled={acting !== null} className={actionBtn}>
                      {acting === 'clean' ? <BrandSpinner size={11} color="var(--accent)" /> : t('storageShadowClean')}
                    </button>
                    <button onClick={() => void run('gc')} disabled={acting !== null} className={actionBtn}>
                      {acting === 'gc' ? <BrandSpinner size={11} color="var(--accent)" /> : t('storageShadowGc')}
                    </button>
                  </span>
                )}
              </div>
            ))}
          </div>
          {note && <div className="mt-2 text-[11px] leading-5 text-ok">{note}</div>}
        </>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- engines
// 引擎总览：支持的引擎清单（安装态/版本/简介，点击进入子页）+
// 引擎总体配置（展示顺序）+ 跨引擎兼容性诊断。

function EnginesOverviewPane({ commit, onOpenEngine }: PaneProps & { onOpenEngine: (id: EngineId) => void }): JSX.Element {
  const t = useT();
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const availability = useChatStore((s) => s.engineAvailability);
  const [snap, setSnap] = useState<EngineConfigsSnapshot | null>(null);
  useEffect(() => {
    void refreshEngineConfigs().then(setSnap);
  }, [refreshEngineConfigs]);

  // 引擎列表顺序：拖拽排序 — 拖动中实时预览重排（FLIP 位移动画），
  // 松手提交完整序列；取消（Esc/拖出）则弹回原序。
  const engineOrder = useEngineOrder();
  const [dragId, setDragId] = useState<EngineId | null>(null);
  const [draft, setDraft] = useState<EngineId[] | null>(null);
  const dropCommitted = useRef(false);
  const rowRefs = useRef(new Map<EngineId, HTMLDivElement>());
  const flipTops = useRef(new Map<EngineId, number>());
  const order = draft ?? engineOrder;

  /** 重排前先快照各行纵坐标 — 渲染后在 useLayoutEffect 里做 FLIP 反演位移。 */
  const snapshotRows = (): void => {
    flipTops.current.clear();
    for (const [id, el] of rowRefs.current) flipTops.current.set(id, el.getBoundingClientRect().top);
  };
  useLayoutEffect(() => {
    // FLIP：新位置先反向平移回旧位置，下一帧释放到 0 — 行以缓动曲线“让位”
    // 而非瞬移。无快照时不动（仅拖拽/弹回引发的重排才有动画）。
    for (const [id, el] of rowRefs.current) {
      const prevTop = flipTops.current.get(id);
      if (prevTop === undefined) continue;
      const dy = prevTop - el.getBoundingClientRect().top;
      if (!dy) continue;
      el.style.transition = 'none';
      el.style.transform = `translateY(${dy}px)`;
      requestAnimationFrame(() => {
        el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
        el.style.transform = '';
      });
    }
    flipTops.current.clear();
  });

  /** 拖到某行上方 → 把被拖引擎插到该行位置（预览序，未提交）。 */
  const previewMove = (overId: EngineId): void => {
    if (!dragId || dragId === overId) return;
    const cur = draft ?? engineOrder;
    const from = cur.indexOf(dragId);
    const to = cur.indexOf(overId);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...cur];
    next.splice(from, 1);
    next.splice(to, 0, dragId);
    snapshotRows();
    setDraft(next);
  };
  const commitDrag = (): void => {
    if (draft && draft.join('|') !== engineOrder.join('|')) commit({ engineOrder: draft });
    dropCommitted.current = true;
  };
  const endDrag = (): void => {
    setDragId(null);
    if (!dropCommitted.current && draft) {
      // 未落在有效目标上（Esc/拖出窗口）→ 弹回原序（同样走 FLIP）。
      snapshotRows();
      setDraft(null);
    }
    dropCommitted.current = false;
  };
  // 提交后 settings 回到与预览序一致 → 静默释放 draft（无视觉跳变）。
  useEffect(() => {
    if (draft && !dragId && draft.join('|') === engineOrder.join('|')) setDraft(null);
  }, [draft, dragId, engineOrder]);

  /** 快照 → 安装态/版本（kimi/codex 无 CLI 探测，安装态用配置存在性近似，
   *  版本号来自 npm 包/`--version` 探测；快照未到时回退 store 可用性，
   *  undefined = 探测中）。 */
  const statusOf = (id: EngineId): { installed?: boolean; version?: string } => {
    if (!snap) return { installed: availability?.[id] };
    switch (id) {
      case 'codex':
        return { installed: snap.codex.exists, version: snap.codex.version };
      case 'kimi':
        return { installed: snap.kimi.exists, version: snap.kimi.version };
      case 'opencode':
        return { installed: snap.opencode.installed, version: snap.opencode.version };
      case 'omp':
        return { installed: snap['omp'].installed, version: snap['omp'].version };
      case 'antigravity':
        return { installed: snap.antigravity.installed, version: snap.antigravity.version };
      case 'claude':
        return { installed: snap.claude.installed, version: snap.claude.version };
      case 'dsh':
        // 主进程 dsh 探测尚未填充时 snap.dsh 可能为 undefined — 防御性可选链。
        return { installed: snap.dsh?.installed, version: snap.dsh?.version };
    }
  };

  return (
    <div className="space-y-7">
      <Section title={t('supportedEngines')}>
        <div className="w-full space-y-1.5">
          {engineOrder.map((id) => {
            const { installed, version } = statusOf(id);
            const off = installed === false;
            return (
              <button
                key={id}
                onClick={() => onOpenEngine(id)}
                title={off ? t('engineNotInstalledHint') : undefined}
                className={`flex w-full items-center gap-3 rounded-xl border border-line bg-bg-panel px-4 py-3 text-left transition hover:bg-bg-hover ${off ? 'opacity-55' : ''}`}
              >
                <EngineIcon engine={id} size={18} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-semibold">{ENGINE_LABELS[id]}</span>
                  <span className="block truncate text-[11px] leading-5 text-ink-faint">{t(engineHintKey(id))}</span>
                </span>
                {installed === undefined ? (
                  <BrandSpinner size={12} color="var(--accent)" />
                ) : (
                  <span className={`shrink-0 rounded-md px-1.5 text-[10px] ${installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
                    {installed ? `${t('setInstalled')}${version ? ` ${version}` : ''}` : t('engineNotInstalled')}
                  </span>
                )}
                <ChevronRight size={14} className="shrink-0 text-ink-faint" />
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('enginesOverviewHint')}</p>
      </Section>
      {/* 引擎 CLI 版本与升级 — 紧接「支持的引擎」（同为「我有哪些引擎、什么状态」的语义），
          排在拖拽排序之前：版本落后是比排序更该先被看见的事。 */}
      <EngineCliVersionSection />
      <Section title={t('engineOrder')}>
        <div className="w-full max-w-md space-y-1" onDragOver={(e) => e.preventDefault()}>
          {order.map((id, i) => {
            const dragging = dragId === id;
            return (
              <div
                key={id}
                ref={(el) => {
                  if (el) rowRefs.current.set(id, el);
                  else rowRefs.current.delete(id);
                }}
                draggable
                onDragStart={(e) => {
                  setDragId(id);
                  dropCommitted.current = false;
                  e.dataTransfer.effectAllowed = 'move';
                  // 隐藏系统拖影 — 行本体留在列表里随预览重排移动，
                  // 观感是“实体在列表内滑动”而非半透明副本飘移。
                  e.dataTransfer.setDragImage(DRAG_BLANK_IMG, 0, 0);
                }}
                onDragEnter={() => previewMove(id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrag();
                }}
                onDragEnd={endDrag}
                title={t('engineOrderDrag')}
                className={`relative flex select-none items-center gap-2.5 rounded-lg border px-3 py-1.5 ${dragging
                  ? 'z-10 cursor-grabbing border-accent/60 bg-bg-hover shadow-lg'
                  : 'cursor-grab border-line bg-bg-input'
                  }`}
              >
                <GripVertical size={13} className={`shrink-0 ${dragging ? 'text-accent' : 'text-ink-faint/60'}`} />
                <span className="w-3 text-center text-[11px] tabular-nums text-ink-faint">{i + 1}</span>
                <EngineIcon engine={id} size={14} />
                <span className="flex-1 text-ui">{ENGINE_LABELS[id]}</span>
              </div>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('engineOrderHint')}</p>
      </Section>
      {/* 跨引擎视角的兼容性诊断总卡（各引擎子页内另有单引擎过滤视图） */}
      <CompatAuditCard />
    </div>
  );
}

/** 子代理卡映射表：能力级别 → 卡片渲染器（表驱动，禁止再写逐引擎分支）。
 *  新增 unified 级引擎须先提供专属卡并登记进 SUBAGENT_CAPABILITIES。 */
const SUBAGENT_CARD: Partial<Record<SubagentCapabilityLevel, (engine: EngineId) => JSX.Element>> = {
  'per-role': (engine) => <SubagentRolesCard engine={engine} />,
  unified: () => <KimiSubagentCard />,
};

// 每引擎一个子页：只读展示 CLI 自己的配置（本程序永不写入）+ 该引擎的
// 兼容性诊断。未安装时卡片自带安装指引（导航只置灰不禁点）。

function EnginePane({ engine }: { engine: EngineId }): JSX.Element {
  const t = useT();
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const [snap, setSnap] = useState<EngineConfigsSnapshot | null>(null);
  // ↻ 刷新进行中 — 图标按钮 busy 态换 BrandSpinner（完成即停，回到 ↻）。
  const [reloadBusy, setReloadBusy] = useState(false);

  // ↻ 一次点击同时刷新本页快照与全局 codex 目录/默认档（同一次读取，天然一致）；
  // 显式点击时连当前引擎的模型目录一并强制重拉（否则目录走进程级缓存，
  // 改完 models.yml 点 ↻ 看不到新模型）；切页自动刷新不强拉，避免每次白跑 CLI。
  const reload = (forceCatalog?: boolean): void => {
    setReloadBusy(true);
    // 显式点击刷新 → force 跳过主进程短 TTL 缓存，确保改完配置立刻可见。
    const jobs: Promise<unknown>[] = [refreshEngineConfigs(true).then(setSnap)];
    // omp 使用 oh-my-pi 的 `omp models --json` 目录 → 同一次强制重拉。
    if (forceCatalog && engine === 'omp') jobs.push(loadOmpCatalog(true));
    if (forceCatalog && engine === 'opencode') jobs.push(loadOpencodeCatalog(true));
    if (forceCatalog && engine === 'dsh') jobs.push(loadDshCatalog(true));
    void Promise.allSettled(jobs).then(() => setReloadBusy(false));
  };
  // 切换引擎子页时重读一次 — 配置文件是磁盘上的活物。
  useEffect(() => reload(), [engine]);

  // antigravity 无 CLI 配置快照 — 账号导入池卡片自成一页。
  if (engine === 'antigravity') {
    return (
      <div className="space-y-5">
        <AntigravityAccountsCard />
        <CompatAuditCard engine="antigravity" />
      </div>
    );
  }

  // 子代理卡映射表驱动（能力级别单一真源）；未注册能力的引擎（dsh/antigravity）不渲染。
  const subagentCard = SUBAGENT_CARD[subagentCapability(engine)?.level ?? 'none'];

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-2 rounded-xl border border-line bg-bg-panel px-4 py-3">
        <FileLock2 size={15} className="mt-0.5 shrink-0 text-ink-faint" />
        <p className="text-[12px] leading-5 text-ink-faint">{t('modelsReadonlyHint')}</p>
        <IconButton bare
        label={t('cfgReload')} onClick={() => reload(true)} disabled={reloadBusy} className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:hover:bg-transparent">
          {reloadBusy ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={13} />}
        </IconButton>
      </div>

      {/* 本程序侧每引擎新会话默认（模型/思考深度）— antigravity 分支已提前返回，
       *  其默认模型在账号专页设置。 */}
      <EngineDefaultsCard engine={engine} />
      {subagentCard?.(engine)}

      {!snap ? (
        <div className="flex flex-col items-center gap-2 py-8 text-ui text-ink-faint">
          {/* 面板内容区级等待按规范用 BrandHero（原来只有一个纯文字…） */}
          <BrandHero size={48} />
          {t('setReadingConfig')}
        </div>
      ) : (
        <>
          {engine === 'codex' && <CodexConfigCard snap={snap.codex} />}
          {engine === 'kimi' && <KimiConfigCard snap={snap.kimi} />}
          {engine === 'opencode' && <OpencodeConfigCard snap={snap.opencode} />}
          {engine === 'omp' && <OmpConfigCard snap={snap['omp']} />}
          {engine === 'claude' && <ClaudeConfigCard snap={snap.claude} />}
          {engine === 'dsh' && <DshConfigCard snap={snap.dsh} />}
        </>
      )}
      <CompatAuditCard engine={engine} />
    </div>
  );
}

/** 每引擎新会话默认（模型 + 思考深度）— 只影响新建会话：
 *  新会话优先用这里设置的配置，未设置的字段回落引擎自身配置默认；
 *  历史对话不经过创建路径，继续使用会话里已选过的配置。 */
/**
 * 「系统提示词注入方式」说明的 i18n key —— **与主进程真注入面逐引擎对齐**
 * （真源 `src/main/engine/systemPromptSeed.ts` 的 `CONTEXT_SEED_SYSTEM_PROMPT_ENGINES`）：
 *   · codex 走 developer 消息（`-c developer_instructions`）；
 *   · claude / omp 真追加 `--append-system-prompt`；
 *   · kimi / opencode / **dsh** 无真注入面 → 随首条用户消息（contextSeed）。
 *
 * 尾支（`engineSystemPromptAppend` = 「真追加」）**只对确有此面的引擎成立**：dsh 曾落到
 * 尾支 → 设置页对它声称「会真注入」，而 dsh 实际走 contextSeed（等于撒谎）。
 * 导出本函数以便单测钉住逐引擎取值（门禁的 `fallback.settingsViewSysPrompt` 面
 * 只能核「源码里提到了谁」，核不了「落到哪一支」）。
 */
export function sysPromptHintKey(engine: EngineId): MsgKey {
  if (engine === 'codex') return 'engineSystemPromptCodex';
  if (engine === 'kimi' || engine === 'opencode' || engine === 'dsh') return 'engineSystemPromptContextSeed';
  return 'engineSystemPromptAppend';
}

function EngineDefaultsCard({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const { modelOptions, effortOptions, dshCatalog } = useRoleCatalogs(true);
  const dshCatalogLoading = useChatStore((s) => s.dshCatalogLoading);
  const def = settings?.engineDefaults?.[engine] ?? {};
  const models = modelOptions(engine);
  const efforts = effortOptions(engine, def.modelId ?? '');
  // dsh 目录冷启动拉取在途（dsh web spawn 可达十几秒）——显「读取中」并禁用，防误判永远拉不到。
  const dshPending = engine === 'dsh' && dshCatalogLoading && !(dshCatalog && !dshCatalog.error && dshCatalog.models.length > 0);
  // 未配置时的「实际会用什么」：取 dsh 清单里 isDefault 标记项（实测 = standard）。
  // 胶囊直接把它作为选中项，故不再需要「跟随默认」这种含糊文案。
  const dshDefaultPreset = dshCatalog?.presets.find((p) => p.isDefault) ?? dshCatalog?.presets[0];
  const patch = (p: Partial<{ modelId: string; effort: string; systemPrompt: string; agentPreset: string }>): void => {
    // 只提交本引擎条目（SettingsStore.set 按引擎合并）：避免用本地快照的整表
    // 覆盖另一端（手机端 RPC settings.update）刚改的其它引擎默认值。
    void saveSettings({ engineDefaults: { [engine]: { ...def, ...p } } });
  };
  // 系统提示词多行文本：本地草稿 + 失焦提交（同 FsGuardSection 草稿模式）。
  // 受控 value 若直接绑 store，会在「每次击键 → 异步 saveSettings 回流」时被打断
  //（旧值回流纠正 DOM）；这里输入只更新本地草稿，失焦才落盘，输入全程流畅。
  // store 外部回流（refreshSettings/切引擎重载）时才回灌草稿。
  const [sysPromptDraft, setSysPromptDraft] = useState(def.systemPrompt ?? '');
  useEffect(() => {
    const v = def.systemPrompt ?? '';
    setSysPromptDraft((cur) => (cur === v ? cur : v));
  }, [def.systemPrompt]);
  // 每引擎系统提示词注入方式说明（与主进程注入面保持一致）—— 键的选取见
  // `sysPromptHintKey`（导出以便单测钉住，见同目录的 .engineCopy 用例）。
  const sysPromptHint = t(sysPromptHintKey(engine));
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('engineDefaultTitle')}</span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('engineDefaultHint')}</p>
      <div className="space-y-2.5">
        <label className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-[12px] text-ink-soft">{t('model')}</span>
          <Select
            value={def.modelId ?? ''}
            onChange={(v) => patch({ modelId: v, effort: '' })}
            disabled={dshPending}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:cursor-default disabled:opacity-40"
          >
            <option value="">{dshPending ? t('dshCatalogLoading') : t('engineDefaultFollow')}</option>
            {models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-[12px] text-ink-soft">{t('effort')}</span>
          <Select
            value={def.effort ?? ''}
            onChange={(v) => patch({ effort: v })}
            disabled={!efforts.length}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:cursor-default disabled:opacity-40"
          >
            <option value="">{dshPending ? t('dshCatalogLoading') : t('engineDefaultFollow')}</option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {effortLabel(e)}
              </option>
            ))}
          </Select>
        </label>
        {/* dsh 专属：agent preset（标准/极简/…）。仅 dsh 渲染 —— 其余引擎无此概念。
            用滑动胶囊（与设置页其它枚举项、新建页引擎选择同款），而非下拉：
            模式是「会话身份」且档位少，胶囊能一眼看全并可直点。 */}
        {engine === 'dsh' && (dshCatalog?.presets?.length ?? 0) > 0 && (
          <div className="flex items-start gap-2">
            <span className="w-24 shrink-0 pt-1.5 text-[12px] text-ink-soft">{t('agentPreset')}</span>
            <div className="min-w-0 flex-1">
              <Segmented
                value={def.agentPreset ?? dshDefaultPreset?.id ?? ''}
                options={(dshCatalog?.presets ?? []).map((p) => ({ id: p.id, label: dshPresetLabel(p, lang) }))}
                onChange={(id) => patch({ agentPreset: id })}
              />
              {/* 选中项的一句话描述：dsh 内置四档在 roster 里没有 name/description，
                  不显示这行用户就只看到「ptc / cordis」两个词。 */}
              {(() => {
                const sel = (dshCatalog?.presets ?? []).find((p) => p.id === (def.agentPreset ?? dshDefaultPreset?.id ?? ''));
                const desc = sel ? dshPresetDisplay(sel, lang).description : undefined;
                return desc ? <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{desc}</p> : null;
              })()}
              <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{t('agentPresetLocked')}</p>
            </div>
          </div>
        )}
        {engine === 'dsh' && dshCatalog?.presetsDegraded && (
          <p className="pl-26 text-[11px] leading-4 text-warn">{t('agentPresetDegraded')}</p>
        )}
        {/* dsh 宿主不可用：显式告知（此前静默 —— 目录为空则模式行整段不渲染，
            用户只看到「控件不见了」）。与新建页同一条文案键。 */}
        {engine === 'dsh' && dshCatalog?.error && (
          <p className="pl-26 text-[11px] leading-4 text-warn">{t('dshUnavailable', { reason: dshCatalog.error })}</p>
        )}
        <label className="flex items-start gap-2">
          <span className="w-24 shrink-0 pt-2 text-[12px] text-ink-soft">{t('engineSystemPrompt')}</span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <textarea
              value={sysPromptDraft}
              onChange={(e) => setSysPromptDraft(e.target.value)}
              onBlur={() => patch({ systemPrompt: sysPromptDraft })}
              placeholder={t('engineSystemPromptPlaceholder')}
              rows={3}
              className="w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] leading-5 text-ink-soft outline-none transition focus:border-accent placeholder:text-ink-faint"
            />
            <p className="text-[11px] leading-5 text-ink-faint">{sysPromptHint}</p>
          </div>
        </label>
      </div>
    </div>
  );
}

function CardShell({
  title,
  configPath,
  children,
}: {
  title: string;
  configPath: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-3 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{title}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={configPath}>
          {configPath}
        </span>
      </div>
      {children}
    </div>
  );
}

function CodexConfigCard({ snap }: { snap: CodexConfigSnapshot }): JSX.Element {
  const t = useT();
  const authLabel =
    snap.authMode === 'chatgpt' ? t('cfgAuthChatGPT') : snap.authMode === 'apikey' ? t('cfgAuthApiKey') : t('cfgAuthNone');
  return (
    <CardShell title="Codex" configPath={snap.configPath}>
      {!snap.exists ? (
        <div className="text-ui text-ink-faint">{t('cfgNotFound')}</div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          <ReadonlyRow label={t('cfgActiveModel')} value={`${snap.model ?? '—'}${snap.reasoningEffort ? ` · ${snap.reasoningEffort}` : ''}`} />
          <ReadonlyRow label={t('cfgAuth')} value={authLabel} />
          <ReadonlyRow label={t('cfgActiveProvider')} value={snap.activeProvider ?? t('setBuiltinOpenai')} />
          {snap.providers.length > 0 ? (
            snap.providers.map((p) => (
              <div key={p.id} className="rounded-lg border border-line bg-bg-input px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{p.name ?? p.id}</span>
                  <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">{p.wireApi}</span>
                  <span className={`rounded-md px-1.5 text-[10px] ${p.hasKey ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
                    {p.hasKey ? t('cfgKeySet') : `${t('cfgKeyMissing')}${p.envKey ? ` (${p.envKey})` : ''}`}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{p.baseUrl}</div>
              </div>
            ))
          ) : (
            <div className="text-[11.5px] text-ink-faint">{t('cfgNoProviders')}</div>
          )}
        </div>
      )}
    </CardShell>
  );
}

function KimiConfigCard({ snap }: { snap: KimiConfigSnapshot }): JSX.Element {
  const t = useT();
  return (
    <CardShell title="Kimi Code" configPath={snap.configPath}>
      {!snap.exists ? (
        <div className="text-ui text-ink-faint">{t('cfgNotFound')}</div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          <ReadonlyRow label={t('cfgActiveModel')} value={snap.defaultModel ?? '—'} />
          {snap.providers.map((p) => (
            <div key={p.id} className="rounded-lg border border-line bg-bg-input px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="font-medium">{p.id}</span>
                <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">{p.type}</span>
                <span className={`rounded-md px-1.5 text-[10px] ${p.hasKey ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
                  {p.hasKey ? t('cfgKeySet') : t('cfgKeyMissing')}
                </span>
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{p.baseUrl}</div>
              {p.models.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {p.models.map((m) => (
                    <span key={m.alias} title={m.model} className="rounded-md bg-bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                      {m.alias}
                      {m.maxContextSize ? ` · ${Math.round(m.maxContextSize / 1024)}K` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </CardShell>
  );
}

function ReadonlyRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-[11px] text-ink-faint">{label}</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-ink">{value}</span>
    </div>
  );
}

/** opencode 区块 — 无 provider
 *  管理（凭据/模型完全委托 opencode 自身：zen 免费模型免登录可用）。
 *  catalog 加载后展示「模型展示」管理区 — openchamber 同款黑名单机制，
 *  隐藏的模型不再出现在选择器/赛马配置里（不碰 opencode 配置文件）。 */
function OpencodeConfigCard({ snap }: { snap: OpencodeConfigSnapshot }): JSX.Element {
  const t = useT();
  const catalog = useChatStore((s) => s.opencodeCatalog);
  const loadCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  // 目录拉取进行中（本地态 — store 的 in-flight 标记非响应式，不驱动重绘）
  const [catalogBusy, setCatalogBusy] = useState(false);
  const runLoadCatalog = async (force?: boolean): Promise<void> => {
    setCatalogBusy(true);
    try {
      await loadCatalog(force);
    } finally {
      setCatalogBusy(false);
    }
  };
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">opencode</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.configPath}>
          {snap.configPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('ocHint1')}<span className="font-mono">opencode auth login</span>{t('ocHint2')}
      </div>
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">{t('ocNotFound')}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label="opencode.json" value={snap.configExists ? t('setExists') : t('setNotCreatedOptional')} />
          {catalog ? (
            catalog.error ? (
              <div className="text-[11.5px] text-err">{t('ocProvidersFailed', { err: catalog.error })}</div>
            ) : (
              <OpencodeModelVisibility catalog={catalog} />
            )
          ) : (
            <button
              onClick={() => void runLoadCatalog()}
              disabled={catalogBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
            >
              {catalogBusy && <BrandSpinner size={12} color="var(--accent)" />}
              {t('ocLoadModels')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** omp (Oh My Pi) 区块 — 无 provider 管理，凭据/模型完全委托 oh-my-pi
 *  自身（~/.omp，终端运行 `omp` 登录）。展示安装/版本（pin 基线 17.1.8，越线提示
 *  契约风险）与目录加载；并常驻两条行为提示：子代理免审批、魔法关键词。 */
const OMP_PINNED_VERSION = '17.1.8';

/** omp 配置卡：`~/.omp` 配置与 `omp models --json` 目录。
 *
 *  导出供单测（`SettingsView.ompVisibility.test.tsx`）。 */
export function OmpConfigCard({ snap }: { snap: OmpConfigSnapshot }): JSX.Element {
  const t = useT();
  const catalog = useChatStore((s) => s.ompCatalog);
  const loadCatalog = useChatStore((s) => s.loadOmpCatalog);
  // 目录拉取进行中（本地态 — store 的 in-flight 标记非响应式，不驱动重绘）
  const [catalogBusy, setCatalogBusy] = useState(false);
  const runLoadCatalog = async (force?: boolean): Promise<void> => {
    setCatalogBusy(true);
    try {
      await loadCatalog(force);
    } finally {
      setCatalogBusy(false);
    }
  };
  const versionDrift = snap.installed && snap.version && snap.version !== OMP_PINNED_VERSION;
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{ENGINE_LABELS['omp']}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.configPath}>
          {snap.configPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('ompHint1')}<span className="font-mono">omp</span>{t('ompHint2')}
        <span className="font-mono">ultrathink / orchestrate / workflowz</span>{t('ompHint3')}
      </div>
      {versionDrift && (
        <div className="mb-2 rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
          {t('ompVersionDrift', { v: snap.version ?? '', base: OMP_PINNED_VERSION })}
        </div>
      )}
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">
          {t('ompNotFound1')}<span className="font-mono">irm https://omp.sh/install.ps1 | iex</span>{t('ompNotFound2')}
        </div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label="~/.omp/agent" value={snap.configExists ? t('setExists') : t('ompNotInited')} />
          {catalog ? (
            catalog.error ? (
              <div className="text-[11.5px] text-err">{t('ompCatalogFailed', { err: catalog.error })}</div>
            ) : catalog.models.length === 0 ? (
              <div className="text-[11.5px] text-ink-faint">{t('ompCatalogEmpty')}</div>
            ) : (
              <>
                <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
                  <span>{t('ompCatalogCount', { n: catalog.models.length, p: new Set(catalog.models.map((m) => m.provider)).size })}</span>
                  <button
                    onClick={() => void runLoadCatalog(true)}
                    disabled={catalogBusy}
                    className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    {catalogBusy && <BrandSpinner size={11} color="var(--accent)" />}
                    {t('ompRefetch')}
                  </button>
                </div>
                <OmpModelVisibility catalog={catalog} />
              </>
            )
          ) : (
            <button
              onClick={() => void runLoadCatalog()}
              disabled={catalogBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
            >
              {catalogBusy && <BrandSpinner size={12} color="var(--accent)" />}
              {t('ompLoadCatalog')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Claude Code 区块 — 无 provider 管理，凭据/模型完全委托 claude 自身
 *  （终端运行 `claude` 或 `claude login` 登录，或设 ANTHROPIC_API_KEY）。
 *  展示安装/版本/登录布尔态 — 本程序只读不写 ~/.claude，绝不外泄凭据。 */
export function ClaudeConfigCard({ snap }: { snap: ClaudeConfigSnapshot }): JSX.Element {
  const t = useT();
  const authLabel =
    snap.authMethod === 'oauth' ? t('clAuthOauth') : snap.authMethod === 'apikey' ? t('clAuthApiKey') : t('cfgAuthNone');
  const mcpConfig = useChatStore((s) => s.settings?.claudeMcpConfig ?? '');
  const cliPath = useChatStore((s) => s.settings?.claudeCliPath ?? '');
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const [mcpDraft, setMcpDraft] = useState(mcpConfig);
  const [cliDraft, setCliDraft] = useState(cliPath);
  const skillProposals = useChatStore((s) => s.settings?.claudeSkillProposals === true);
  const modelId = useChatStore((s) => s.settings?.engineDefaults?.claude?.modelId ?? '');
  const [probe, setProbe] = useState<ClaudeSkillProposalsProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const probeSeq = useRef(0);
  const probeKey = `${snap.cliPath ?? ''}\u0000${snap.version ?? ''}\u0000${modelId}`;
  useEffect(() => {
    // CLI 入口/版本/默认模型变了 → 旧探针结论立即作废（在途结果也靠 seq 丢弃）。
    probeSeq.current += 1;
    setProbe(null);
    setProbing(false);
  }, [probeKey]);
  useEffect(() => setMcpDraft(mcpConfig), [mcpConfig]);
  useEffect(() => setCliDraft(cliPath), [cliPath]);

  /** 能力探针：只在用户点「检测支持」时跑；主进程 5min 缓存，按钮 force 重测。 */
  const runProbe = async (force: boolean): Promise<void> => {
    const seq = ++probeSeq.current;
    setProbing(true);
    try {
      const fn = typeof window !== 'undefined' ? window.cyberslots?.claudeSkillProposalsProbe : undefined;
      if (typeof fn !== 'function') {
        if (seq === probeSeq.current) setProbe({ supported: null, envState: 'unset', error: 'probe channel unavailable' });
        return;
      }
      const res = await fn(force);
      if (seq === probeSeq.current) setProbe(res ?? { supported: null, envState: 'unset', error: 'no response' });
    } catch (e) {
      if (seq === probeSeq.current) {
        setProbe({ supported: null, envState: 'unset', error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      if (seq === probeSeq.current) setProbing(false);
    }
  };
  // 探针只在用户点「检测支持」时跑：打开设置页不应真实 spawn CLI / 加载用户 MCP/hooks。

  // 自定义启动命令变更 → 存盘后重拉快照（入口变化会作废旧探针结论，需重新检测）。
  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    void saveSettings({ claudeCliPath: next }).then(() => void refreshEngineConfigs(true));
  };
  const envState = probe?.envState ?? 'unset';
  // 关闭永远可点；开启要求探针确认支持，且用户环境不是显式 off / remote 空值。
  const canTurnOn = probe?.supported === true && envState !== 'off' && envState !== 'remote-empty';
  const canToggle = !probing && (skillProposals || canTurnOn);
  const probeLabel = probing
    ? t('clSkillProposalsProbing')
    : !probe
      ? t('clSkillProposalsNotChecked')
      : probe.supported === true
        ? t('clSkillProposalsSupported')
        : probe.supported === false
          ? t('clSkillProposalsUnsupported')
          : t('clSkillProposalsUnknown');
  const envHint =
    envState === 'on'
      ? t('clSkillProposalsEnvOn')
      : envState === 'off'
        ? t('clSkillProposalsEnvOff')
        : envState === 'incomplete'
          ? t('clSkillProposalsEnvIncomplete')
          : envState === 'remote-empty'
            ? t('clSkillProposalsEnvRemoteEmpty')
            : null;
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">Claude Code</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.cliPath}>
          {snap.cliPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('clHint1')}<span className="font-mono">claude login</span>{t('clHint2')}
        <span className="font-mono"> ANTHROPIC_API_KEY</span>{t('clHint3')}
      </div>
      {/* 自定义启动命令：始终可见（自动探测失败时，设它正是修复手段）。
          可填完整路径（cli.js/.cmd/.exe）或 PATH 上的命令名（如 cc）；
          不支持 shell 别名。仅对新开会话生效。 */}
      <div className="mb-3 flex items-center gap-2">
        <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clLaunchCmd')}</span>
        <input
          value={cliDraft}
          placeholder={t('clLaunchPlaceholder')}
          onChange={(e) => setCliDraft(e.target.value)}
          onBlur={saveCliPath}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
        />
      </div>
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">
          {t('clNotFound1')}<span className="font-mono">npm i -g @anthropic-ai/claude-code</span>{t('clNotFound2')}
        </div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label={t('cfgAuth')} value={authLabel} />
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clLoginState')}</span>
            <span className={`rounded-md px-1.5 text-[10px] ${snap.loggedIn ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
              {snap.loggedIn ? t('clLoggedIn') : t('clNotLoggedIn')}
            </span>
          </div>
          {/* MCP：claude 自身 ~/.claude 的 MCP 服务器无需配置自动加载；此处只为叠加
              额外服务器（指向一个 MCP JSON 文件，→ --mcp-config），仅对新开会话生效。 */}
          <div className="flex items-center gap-2 pt-1">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clExtraMcp')}</span>
            <input
              value={mcpDraft}
              placeholder={t('clMcpPlaceholder')}
              onChange={(e) => setMcpDraft(e.target.value)}
              onBlur={() => mcpDraft !== mcpConfig && void saveSettings({ claudeMcpConfig: mcpDraft.trim() })}
              className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
            />
          </div>
          {/* ProposeSkills：上游 opt-in 能力；应用开关只在 spawn 时注入受控 env，
              不写 ~/.claude。能力必须先经探针确认，未确认/不支持时开关禁用。 */}
          <div className="flex items-center gap-2 pt-1">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clSkillProposals')}</span>
            <Toggle
              checked={skillProposals}
              onChange={(v) => void saveSettings({ claudeSkillProposals: v })}
              disabled={!canToggle}
            />
            <button
              type="button"
              onClick={() => void runProbe(true)}
              disabled={probing}
              className="rounded-md px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            >
              {probing ? t('clSkillProposalsProbing') : t('clSkillProposalsProbe')}
            </button>
            <span
              className={`min-w-0 flex-1 truncate text-[10px] ${
                probe?.supported === true ? 'text-ok' : probe?.supported === false ? 'text-warn' : 'text-ink-faint'
              }`}
            >
              {probeLabel}
            </span>
          </div>
          <div className="pl-[88px] text-[10.5px] leading-4 text-ink-faint">
            {t('clSkillProposalsDesc')}
            {envHint && <span className="block text-warn">{envHint}</span>}
            {probe?.error && (
              <span className="block break-words text-err">{t('clSkillProposalsProbeError', { msg: probe.error })}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** DSH (deepseek-harness) 区块 — 预览引擎：dshEnabled 总开关 + CLI 路径/源码目录
 *  覆盖（本程序侧 settings，仅对新开会话生效）；凭据/模型完全委托 DSH 自身
 * （host 配置 llm.providers/models），本程序只读既有会话与凭据；仅为跨引擎交接
 *  写入本会话自己的新会话文件（见 src/main/engine/codec/dshCodec）。
 *  snap 对 undefined 防御 — 主进程 dsh 探测未填充时不炸。 */
function DshConfigCard({ snap }: { snap: DshConfigSnapshot | undefined }): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const dshEnabled = settings?.dshEnabled ?? false;
  const cliPath = settings?.dshCliPath ?? '';
  const sourceDir = settings?.dshSourceDir ?? '';
  const [cliDraft, setCliDraft] = useState(cliPath);
  const [srcDraft, setSrcDraft] = useState(sourceDir);
  useEffect(() => setCliDraft(cliPath), [cliPath]);
  useEffect(() => setSrcDraft(sourceDir), [sourceDir]);
  // 路径/开关变更 → 存盘后重拉快照（探测缓存按入口 keying；可用性里的
  // dshEnabled 门控也靠这次刷新重建）。
  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    void saveSettings({ dshCliPath: next }).then(() => void refreshEngineConfigs(true));
  };
  const saveSourceDir = (): void => {
    const next = srcDraft.trim();
    if (next === sourceDir) return;
    void saveSettings({ dshSourceDir: next }).then(() => void refreshEngineConfigs(true));
  };
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">DeepSeek Harness</span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap?.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap?.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">{t('dshHint')}</div>
      <div className="mb-3 flex items-center justify-between gap-6">
        <div className="min-w-0 flex-1">
          <div className="text-ui font-medium">{t('dshEnableLabel')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('dshEnableHint')}</div>
        </div>
        <Toggle
          checked={dshEnabled}
          onChange={(v) => void saveSettings({ dshEnabled: v }).then(() => void refreshEngineConfigs(true))}
        />
      </div>
      {/* CLI 路径 / 源码目录覆盖：始终可见（自动探测失败时，设它正是修复手段）。 */}
      <div className="mb-2 flex items-center gap-2">
        <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('dshCliPath')}</span>
        <input
          value={cliDraft}
          placeholder={t('dshCliPathPlaceholder')}
          onChange={(e) => setCliDraft(e.target.value)}
          onBlur={saveCliPath}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
        />
      </div>
      <div className="mb-3 flex items-center gap-2">
        <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('dshSourceDir')}</span>
        <input
          value={srcDraft}
          placeholder={t('dshSourceDirPlaceholder')}
          onChange={(e) => setSrcDraft(e.target.value)}
          onBlur={saveSourceDir}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
        />
      </div>
      {!snap?.installed ? (
        <div className="text-ui text-ink-faint">{t('dshNotFound')}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          {snap.home && <ReadonlyRow label="DSH_HOME" value={snap.home} />}
          {snap.error && <div className="text-ui text-err">{snap.error}</div>}
        </div>
      )}
    </div>
  );
}

/** 额度重置倒计时（与切号弹窗同格式）。 */
function fmtAgyReset(sec?: number): string {
  if (sec == null || sec <= 0) return '';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return translate('agyResetInDays', { d, h });
  if (h > 0) return translate('agyResetInHours', { h, m });
  return translate('agyResetInMins', { m });
}

/** Antigravity 账号导入池 — 列账号 + 额度总览 + 手动切号。本程序只使用
 *  在此显式导入的账号（切号弹窗/额度扫描只认导入池）。导入 = 从
 *  cockpit 账号库拷贝凭据副本到 userData/agy-accounts.json，不需任何
 *  OAuth 登录；移除仅删副本，不碰 cockpit / 当前 keyring。 */
function AntigravityAccountsCard(): JSX.Element {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const sending = useChatStore((s) => s.sending);
  const dispatching = useChatStore((s) => s.dispatching);
  const races = useRaceStore((s) => s.races);
  const [snap, setSnap] = useState<AgyAccountsSnapshot | null>(null);
  const [quota, setQuota] = useState<Record<string, AgyQuotaInfo>>({});
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [candidates, setCandidates] = useState<AgyImportCandidate[] | null>(null);
  const [candError, setCandError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // agy 新会话默认模型（全局设置，与账号解耦）— 未在 composer 显式选模型时生效。
  const agyDefaultModel = useChatStore((s) => s.settings?.antigravityDefaultModel ?? '');
  const agyEffortDef = useChatStore((s) => s.settings?.engineDefaults?.antigravity?.effort ?? '');
  const agyHiddenList = useChatStore((s) => s.settings?.antigravityHiddenModels);
  const agyAutoSwitch = useChatStore((s) => s.settings?.antigravityAutoSwitch ?? false);
  const agyThreshold5h = useChatStore((s) => s.settings?.antigravityQuotaThreshold5h ?? 15);
  const agyThreshold7d = useChatStore((s) => s.settings?.antigravityQuotaThreshold7d ?? 5);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const settings = useChatStore((s) => s.settings);
  const { effortOptions } = useRoleCatalogs(true);
  const agyHidden = useMemo(() => new Set(agyHiddenList ?? []), [agyHiddenList]);
  const agyEfforts = effortOptions('antigravity', agyDefaultModel);
  const toggleAgyHidden = (slug: string): void => {
    const next = new Set(agyHidden);
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    void saveSettings({ antigravityHiddenModels: [...next] });
  };

  const loadQuota = (force?: boolean): void => {
    setQuotaBusy(true);
    setQuotaFailed(false);
    void window.cyberslots
      .agyQuota(force)
      .then((list) => {
        const map: Record<string, AgyQuotaInfo> = {};
        for (const q of list) map[q.accountId] = q;
        setQuota(map);
        setQuotaBusy(false);
      })
      .catch(() => {
        // IPC 异常也要落地为失败态 — 否则行内永远停在「额度加载中」。
        setQuotaBusy(false);
        setQuotaFailed(true);
      });
  };
  useEffect(() => {
    void window.cyberslots.agyAccountsList().then((s) => {
      setSnap(s);
      if (s.accounts.length > 0) loadQuota();
    });
  }, []);

  const openImport = (): void => {
    setImportOpen(true);
    setCandidates(null);
    setCandError(null);
    setPicked(new Set());
    void window.cyberslots.agyImportCandidates().then((r) => {
      setCandidates(r.candidates);
      setCandError(r.error ?? null);
    });
  };
  const togglePick = (id: string): void => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const doImport = (): void => {
    if (picked.size === 0 || busy) return;
    setBusy(true);
    void window.cyberslots.agyAccountsImport([...picked]).then((s) => {
      setSnap(s);
      setBusy(false);
      setImportOpen(false);
      loadQuota(true);
    });
  };
  const remove = (id: string): void => {
    void window.cyberslots.agyAccountRemove(id).then(setSnap);
  };
  /** 从导出文件（[{email, refresh_token}]）导入 — 文件选择/解析全在主进程。 */
  const importFromFile = (): void => {
    if (fileBusy) return;
    setFileBusy(true);
    window.cyberslots
      .agyAccountsImportFile()
      .then((s) => {
        if (s) {
          // null = 用户取消选择，不动现状。
          setSnap(s);
          loadQuota(true);
        }
      })
      .finally(() => setFileBusy(false));
  };
  /** 手动切号（复用切号弹窗同一 IPC）：覆写 keyring，不携带会话续接。
   *  主动切号门禁：有进行中的 antigravity 任务时拒绝 —— keyring 是全局
   *  单槽、即时生效，中途切换会把在飞回合与后续回合劈到两个账号
   *  （在途 agy 进程启动时已绑定旧账号，见集成文档 §3.9）。 */
  const switchTo = (id: string): void => {
    if (switchingId) return;
    if (busyAgy > 0) return;
    setSwitchingId(id);
    setSwitchError(null);
    const from = snap?.active;
    window.cyberslots
      .agyAccountSwitch(id)
      .then((res) => {
        void window.cyberslots.agyAccountsList().then(setSnap);
        // 步骤6：手动切号成功 → 复活曾因互斥/熔断停滞的赛马选手（精确补跑、幂等）。
        drainRaceRescue();
        // 对话自动跟随：keyring 实时读取，各 antigravity 会话（含赛马角色）
        // 下一回合自然用新账号。给普通会话（非赛马角色，角色会话带 raceId）
        // 插一条跟随公告；赛马靠编排器下一回合自然换号，不插播（同自动切号惯例）。
        for (const m of useChatStore.getState().sessions) {
          if (m.engine === 'antigravity' && !m.raceId && m.status !== 'closed') {
            announceSystem(m.id, t('agyFollowAnnounce', { from: from ?? '?', to: res.email }));
          }
        }
      })
      .catch((e) => setSwitchError(e instanceof Error ? e.message : String(e)))
      .finally(() => setSwitchingId(null));
  };

  /** 进行中的 Antigravity 任务数（主动切号门禁）：
   *  ① antigravity 会话 running/starting/awaiting 或正在发送 —— 覆盖普通
   *     会话与赛马角色会话（角色会话也进 sessions 表，运行态同源）；
   *  ② 兜底扫赛马组：进行中赛马含 antigravity 角色且角色会话尚未收录进
   *     会话表（race.role 事件竞态窗口）时保守视为忙。 */
  const busyAgy = useMemo(() => {
    let n = 0;
    for (const m of sessions) {
      if (m.engine !== 'antigravity') continue;
      if (m.status === 'running' || m.status === 'starting' || m.status === 'awaiting' || sending[m.id] || dispatching[m.id]) n++;
    }
    for (const g of Object.values(races)) {
      if (!isRaceActive(g)) continue;
      if (!Object.values(g.roles).some((r) => r?.engine === 'antigravity')) continue;
      for (const sid of Object.values(g.sessions)) {
        if (sid && !sessions.some((m) => m.id === sid)) {
          n++;
          break;
        }
      }
    }
    return n;
  }, [sessions, sending, races]);

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{t('agyAccountsTitle')}</span>
        <span className="min-w-0 flex-1" />
        {snap && (
          <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">{t('agyImportedCount', { n: snap.accounts.length })}</span>
        )}
        <IconButton
          bare
          label={t('quotaRefresh')}
          onClick={() => loadQuota(true)}
          className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {quotaBusy ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={13} />}
        </IconButton>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('agyPoolHint')}
      </div>
      {/* agy 默认模型—未在 composer 显式选模型时生效（已隐藏的模型不列，当前默认除外） */}
      <div className="mb-3 flex items-center gap-2">
        <span className="shrink-0 text-[12px] text-ink-soft">{t('cfgActiveModel')}</span>
        <Select
          value={agyDefaultModel}
          onChange={(v) => void saveSettings({ antigravityDefaultModel: v })}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
        >
          <option value="">{t('agyFollowDefault', { model: ANTIGRAVITY_LABELS['claude-sonnet-4-6']! })}</option>
          {Object.entries(ANTIGRAVITY_LABELS)
            .filter(([slug]) => !agyHidden.has(slug) || slug === agyDefaultModel)
            .map(([slug, label]) => (
              <option key={slug} value={slug}>
                {label}
              </option>
          ))}
        </Select>
      </div>
      {/* agy 新会话默认思考深度（仅 claude 系模型有档位）— 与默认模型一起存 engineDefaults */}
      <div className="mb-3 flex items-center gap-2">
        <span className="shrink-0 text-[12px] text-ink-soft">{t('effort')}</span>
        <Select
          value={agyEffortDef}
          onChange={(v) =>
            void saveSettings({
              engineDefaults: {
                ...(settings?.engineDefaults ?? {}),
                antigravity: { modelId: agyDefaultModel, effort: v },
              },
            })
          }
          disabled={!agyEfforts.length}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:cursor-default disabled:opacity-40"
        >
          <option value="">{t('engineDefaultFollow')}</option>
          {agyEfforts.map((e) => (
            <option key={e} value={e}>
              {effortLabel(e)}
            </option>
          ))}
        </Select>
      </div>
      {/* 隐藏模型—只影响本程序内的模型选择器/赛马配置，不限制 agy 实际可用模型 */}
      <div className="mb-3">
        <div className="mb-1.5 text-[11px] leading-5 text-ink-faint">
          {t('agyHideHint')}
        </div>
        <div className="overflow-hidden rounded-lg border border-line bg-bg-input">
          {Object.entries(ANTIGRAVITY_LABELS).map(([slug, label], i) => {
            const off = agyHidden.has(slug);
            const isDefault = (agyDefaultModel || 'claude-sonnet-4-6') === slug;
            return (
              <div
                key={slug}
                className={`flex items-center gap-2.5 px-3 py-1.5 ${i > 0 ? 'border-t border-line' : ''} ${off ? 'opacity-45' : ''}`}
                title={slug}
              >
                <span className="min-w-0 flex-1 truncate text-[12px]">{label}</span>
                {isDefault && <span className="shrink-0 rounded bg-accent/15 px-1.5 text-[10px] text-accent">{t('defaultBadge')}</span>}
                <IconButton
                  onClick={() => toggleAgyHidden(slug)}
                  bare
                  label={off ? t('showWord') : t('hideWord')}
                  className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  {off ? <EyeOff size={13} /> : <Eye size={13} />}
                </IconButton>
              </div>
            );
          })}
        </div>
      </div>
      {/* 额度不足自动切号——开启后回合结束主动检测，低于阈值就换有 buffer 的账号；真耗尽报错作兜底 */}
      <div className="mb-3 rounded-lg border border-line bg-bg-input px-3 py-2.5">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={agyAutoSwitch}
            onChange={(e) => void saveSettings({ antigravityAutoSwitch: e.target.checked })}
          />
          <span className="flex-1 text-[12px] font-medium">{t('agyAutoSwitchLabel')}</span>
        </label>
        <div className="mt-1 text-[11px] leading-5 text-ink-faint">
          {t('agyAutoSwitchHint')}
        </div>
        {agyAutoSwitch && (
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {/* 5h 窗桶小消耗快但自愈快，阈值宜高；7d 窗桶大恢复慢，阈值宜低（否则全池同时不合格） */}
            {(
              [
                [t('agyWin5h'), agyThreshold5h, 'antigravityQuotaThreshold5h'],
                [t('agyWin7d'), agyThreshold7d, 'antigravityQuotaThreshold7d'],
              ] as const
            ).map(([label, value, key]) => (
              <label key={key} className="flex items-center gap-2">
                <span className="shrink-0 text-[12px] text-ink-soft">{label}{t('agyThresholdSuffix')}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={value}
                  onChange={(e) => {
                    const v = Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0)));
                    void saveSettings({ [key]: v });
                  }}
                  className="w-16 rounded-md border border-line bg-bg px-2 py-1 text-right font-mono text-[12px] outline-none transition focus:border-accent"
                />
                <span className="shrink-0 text-[11px] text-ink-faint">%</span>
              </label>
            ))}
            <span className="basis-full text-[11px] leading-4 text-ink-faint">
              {t('agyThresholdHint')}
            </span>
          </div>
        )}
      </div>
      {!snap ? (
        <div className="flex flex-col items-center gap-2 py-6 text-ui text-ink-faint">
          <BrandHero size={48} />
          {t('agyReadingPool')}
        </div>
      ) : (
        <div className="space-y-1.5">
          {snap.accounts.length === 0 && (
            <div className="rounded-lg border border-dashed border-line px-3 py-2.5 text-[12px] text-ink-faint">
              {t('agyNoneImported')}
            </div>
          )}
          {/* 进行中任务门禁提示：存在在跑的 antigravity 任务（含赛马角色）时禁止主动切号 */}
          {busyAgy > 0 && (
            <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11.5px] leading-5 text-warn">
              {t('agyBusySwitch', { n: busyAgy })}
            </div>
          )}
          {/* 卡片网格：当前活动账号置顶，其余保持导入顺序（仅展示层排序）。 */}
          <div className="grid grid-cols-2 gap-2">
            {[...snap.accounts]
              .sort((x, y) => (y.email === snap.active ? 1 : 0) - (x.email === snap.active ? 1 : 0))
              .map((a) => {
                const q = quota[a.id];
                const isActive = snap.active && a.email === snap.active;
                const switching = switchingId === a.id;
                const coolingMs = snap.blocked?.[a.email];
                const cooling = coolingMs !== undefined && coolingMs > Date.now();
                return (
                  <div
                    key={a.id}
                    className={`flex flex-col rounded-xl border p-2.5 transition-colors duration-300 ${isActive ? 'border-accent/50 bg-accent/5' : 'border-line bg-bg-input'}`}
                  >
                    <div className="mb-1.5 flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[12px] font-semibold" title={a.email}>
                        {a.email}
                      </span>
                      {cooling && (
                        <span className="shrink-0 rounded bg-warn/15 px-1.5 text-[10px] text-warn">
                          {t('agyCooling')} · {fmtAgyReset(Math.max(1, Math.ceil((coolingMs - Date.now()) / 1000)))}
                        </span>
                      )}
                      {isActive ? (
                        <span className="shrink-0 rounded bg-accent/15 px-1.5 text-[10px] text-accent">{t('agyCurrent')}</span>
                      ) : (
                        <IconButton
                          bare
                          label={t('agySwitchToTitle')}
                          onClick={() => switchTo(a.id)}
                          disabled={!!switchingId || busyAgy > 0}
                          className="flex shrink-0 items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
                        >
                          {switching && <BrandSpinner size={10} />}
                          {t('agySwitchBtn')}
                        </IconButton>
                      )}
                      <IconButton
                        bare
                        label={t('agyRemoveTitle')}
                        onClick={() => remove(a.id)}
                        className="shrink-0 rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                      >
                        <X size={12} />
                      </IconButton>
                    </div>
                    <div className="flex-1 rounded-lg bg-bg-panel px-2.5 py-2">
                      {q && q.ok && q.groups.length > 0 ? (
                        <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                          {q.groups.map((g) => {
                            const remain = Math.max(0, Math.round(100 - g.utilization));
                            const color = remain > 30 ? 'text-ok' : remain > 10 ? 'text-warn' : 'text-err';
                            const bar = remain > 30 ? 'bg-ok' : remain > 10 ? 'bg-warn' : 'bg-err';
                            return (
                              <div key={g.group} className="min-w-0">
                                <div className="flex items-baseline justify-between gap-1">
                                  <span className="min-w-0 truncate text-[11px] font-medium text-ink-soft" title={g.models?.join(', ')}>
                                    {agyWindowLabel(t, g.group)}
                                  </span>
                                  <span className={`shrink-0 font-mono text-[11px] ${color}`}>{remain}%</span>
                                </div>
                                <div className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-bg-active/60">
                                  <span className={`absolute inset-y-0 left-0 rounded-full ${bar}`} style={{ width: `${remain}%` }} />
                                </div>
                                {g.resetsInSeconds != null && (
                                  <div className="mt-0.5 truncate text-[10px] text-ink-faint">{fmtAgyReset(g.resetsInSeconds)}</div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : q && !q.ok ? (
                        <div className="text-[11px] text-ink-faint">{t('agyQuotaFailedDetail', { err: q.error?.slice(0, 60) ?? '' })}</div>
                      ) : q ? (
                        // ok 但 0 组：响应成功却解析不出分组（字段漂移，主进程已留档）——明示而非空白。
                        <div className="text-[11px] text-ink-faint">{t('agyNoQuotaData')}</div>
                      ) : quotaBusy ? (
                        <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                          <BrandSpinner size={11} /> {t('agyQuotaLoading')}
                        </div>
                      ) : quotaFailed ? (
                        <div className="text-[11px] text-ink-faint">{t('agyQuotaFailedRetry')}</div>
                      ) : (
                        <div className="text-[11px] text-ink-faint">{t('agyQuotaNotLoaded')}</div>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
          {switchError && <div className="text-[11.5px] text-err">{t('agySwitchFailed', { err: switchError })}</div>}
          {snap.error && <div className="text-[11.5px] text-warn">{snap.error}</div>}

          {!importOpen ? (
            <div className="flex items-center gap-1.5">
              <button
                onClick={openImport}
                className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
              >
                <Plus size={13} /> {t('agyImportBtn')}
              </button>
              <IconButton
                bare
                label={t('agyImportFileTitle')}
                onClick={importFromFile}
                disabled={fileBusy}
                className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
              >
                {fileBusy ? <BrandSpinner size={13} /> : <Upload size={13} />} {t('agyImportFileBtn')}
              </IconButton>
            </div>
          ) : (
            <div className="rounded-lg border border-line px-3 py-2.5">
              <div className="mb-1.5 flex items-center gap-2">
                <span className="text-[11.5px] font-medium">{t('agyPickAccounts')}</span>
                <span className="flex-1" />
                <button
                  onClick={() => setImportOpen(false)}
                  className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <X size={13} />
                </button>
              </div>
              {!candidates ? (
                <div className="flex flex-col items-center gap-2 py-5 text-[11.5px] text-ink-faint">
                  <BrandHero size={48} />
                  {t('agyScanning')}
                </div>
              ) : candError ? (
                <div className="py-2 text-[11.5px] text-err">{candError}</div>
              ) : candidates.length === 0 ? (
                <div className="py-2 text-[11.5px] text-ink-faint">{t('agyNoCandidates')}</div>
              ) : candidates.every((c) => c.imported) ? (
                // 已导入的不再列出 — 全部导过时明示而非空白；刷新凭据走文件导入。
                <div className="py-2 text-[11.5px] text-ink-faint">{t('agyAllImported')}</div>
              ) : (
                <>
                  <div className="max-h-56 space-y-0.5 overflow-y-auto">
                    {candidates
                      .filter((c) => !c.imported)
                      .map((c) => {
                        const disabled = !c.hasToken;
                        return (
                          <label
                            key={c.id}
                            className={`flex items-center gap-2 rounded-md px-1.5 py-1 text-[12px] ${disabled ? 'opacity-45' : 'cursor-pointer hover:bg-bg-hover'}`}
                          >
                            <input
                              type="checkbox"
                              disabled={disabled}
                              checked={picked.has(c.id)}
                              onChange={() => togglePick(c.id)}
                            />
                            <span className="min-w-0 flex-1 truncate">{c.email}</span>
                            {disabled && <span className="shrink-0 text-[10px] text-warn">{t('agyNoToken')}</span>}
                          </label>
                        );
                      })}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      onClick={doImport}
                      disabled={picked.size === 0 || busy}
                      className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {busy && <BrandSpinner size={12} />}
                      {picked.size > 0 ? t('agyImportN', { n: picked.size }) : t('agyImportWord')}
                    </button>
                    <span className="text-[10.5px] text-ink-faint">{t('agyImportedNote')}</span>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const AUDIT_KIND_KEYS: Record<CompatAuditKind, MsgKey> = {
  'unknown-event': 'auditUnknownEvent',
  'rejected-method': 'auditRejectedMethod',
  'parse-error': 'auditParseError',
  'model-drift': 'auditModelDrift',
  'protocol-mismatch': 'auditProtocolMismatch',
  'deprecated-event': 'auditDeprecatedEvent',
  'usage-dropped': 'auditUsageDropped',
  'steer-unconfirmed': 'auditSteerUnconfirmed',
  'transcript-anomaly': 'auditTranscriptAnomaly',
};

/** 引擎兼容性诊断 — 各 adapter 降级点的审计计数（未知事件/被拒方法/
 *  解析失败）。用户侧降级静默，这里是维护者的可见入口：引擎升级后
 *  协议漂移（砍方法/加事件/改格式）第一时间在此显形，原始报文样本
 *  可从 JSONL 日志导出排查。传 engine 时只看该引擎（引擎子页内嵌）。 */
function CompatAuditCard({ engine }: { engine?: EngineId }): JSX.Element {
  const t = useT();
  const audit = useChatStore((s) => s.compatAudit);
  const engines = (Object.entries(audit?.engines ?? {}) as Array<[EngineId, CompatAuditSnapshot['engines'][EngineId]]>).filter(
    ([id]) => !engine || id === engine,
  );
  const hasIssues = engines.some(([, list]) => (list?.length ?? 0) > 0);
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{t('auditTitle')}</span>
        <span className="min-w-0 flex-1" />
        <span className={`rounded-md px-1.5 text-[10px] ${hasIssues ? 'bg-warn/10 text-warn' : 'bg-ok/10 text-ok'}`}>
          {hasIssues ? t('auditHasIssues') : t('auditNoIssues')}
        </span>
      </div>
      <div className="mb-2 text-[11px] leading-5 text-ink-faint">
        {t('auditHint')}
      </div>
      {hasIssues && (
        <div className="mb-2 space-y-2">
          {engines.map(([id, list]) =>
            !list?.length ? null : (
              <div key={id}>
                {/* 引擎子页内嵌时页面语境已明确 — 不重复引擎名小标题 */}
                {!engine && <div className="mb-0.5 text-[11px] font-medium text-ink-soft">{ENGINE_LABELS[id] ?? id}</div>}
                <div className="space-y-0.5">
                  {list.map((e) => (
                    <div key={`${e.kind}:${e.detail}`} className="flex items-center gap-2 text-[11.5px]">
                      <span className="shrink-0 rounded bg-warn/10 px-1 text-[10px] text-warn">{t(AUDIT_KIND_KEYS[e.kind])}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-ink-soft" title={e.detail}>{e.detail}</span>
                      <span className="shrink-0 text-ink-faint">×{e.count}</span>
                      <span className="shrink-0 text-[10.5px] text-ink-faint">{new Date(e.lastTs).toLocaleTimeString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            ),
          )}
        </div>
      )}
      {/* 日志文件只在首条记账后才存在 — 无条目时不给定位按钮。 */}
      {audit && hasIssues && (
        <IconButton
          onClick={() => void window.cyberslots.openIn('explorer', audit.logFile)}
          className="rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover"
          bare
          label={audit.logFile}
        >
          {t('auditOpenLog')}
        </IconButton>
      )}
    </div>
  );
}

/** 程序日志卡 — 本程序自身运行日志（main-/renderer-*.jsonl）的落盘位置与
 *  入口。区别于上面的引擎兼容性审计（那是协议降级记账），这里是会话/
 *  引擎进程/赛马/定时任务等程序行为的排障现场。 */
function LogsCard({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [dir, setDir] = useState('');
  useEffect(() => {
    void window.cyberslots.logsDir().then(setDir).catch(() => undefined);
  }, []);
  // 日志保留时长（天，1–365）：非法/空输入回退默认 14；改动即存盘并触发主进程清理。
  const retention = settings.logRetentionDays ?? 14;
  const [retentionDraft, setRetentionDraft] = useState(String(retention));
  useEffect(() => setRetentionDraft(String(retention)), [retention]);
  const saveRetention = (): void => {
    const raw = retentionDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(365, n)) : 14;
    setRetentionDraft(String(next));
    if (next !== retention) commit({ logRetentionDays: next });
  };
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{t('logsTitle')}</span>
      </div>
      <div className="mb-2 text-[11px] leading-5 text-ink-faint">{t('logsHint')}</div>
      <div className="mb-3 flex items-center gap-2">
        <span className="shrink-0 text-[11px] text-ink-soft">{t('logRetentionDays')}</span>
        <input
          value={retentionDraft}
          inputMode="numeric"
          onChange={(e) => setRetentionDraft(e.target.value)}
          onBlur={saveRetention}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="w-16 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
        />
        <span className="text-[11px] text-ink-faint">{t('logRetentionUnit')}</span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('logRetentionHint')}</p>
      <div className="flex items-center gap-2">
        <button
          onClick={() => void window.cyberslots.logsOpenDir()}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover"
        >
          {t('logsOpenDir')}
        </button>
        {dir && (
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={dir}>
            {dir}
          </span>
        )}
      </div>
    </div>
  );
}

/** 模型展示管理的归一化行 — opencode/omp 目录各自映射后交给 ModelVisibility 渲染。 */
interface VisibilityRow {
  slug: string;
  providerID: string;
  providerName: string;
  label: string;
  contextWindow?: number;
}

function OpencodeModelVisibility({ catalog }: { catalog: OpencodeCatalog }): JSX.Element {
  const t = useT();
  const hiddenList = useChatStore((s) => s.settings?.opencodeHiddenModels);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const rows = useMemo(
    () =>
      catalog.models.map((m) => ({
        slug: m.slug,
        providerID: m.providerID,
        providerName: m.providerName,
        label: m.displayName ?? m.modelID,
        contextWindow: m.contextWindow,
      })),
    [catalog],
  );
  return (
    <ModelVisibility
      rows={rows}
      hiddenList={hiddenList}
      hint={t('ocHideHint')}
      onPersist={(delta) => void saveSettings({ opencodeHiddenModelsDelta: delta })}
    />
  );
}

/** omp 的模型展示管理 — 与 opencode 同款 UI；黑名单为 `ompHiddenModels`。
 *  只影响本程序内的选择器/赛马配置，不限制引擎实际可用模型。
 *
 *  导出供单测。 */
export function OmpModelVisibility({ catalog }: { catalog: OmpCatalog }): JSX.Element {
  const t = useT();
  const hiddenList = useChatStore((s) => s.settings?.ompHiddenModels);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const rows = useMemo(
    () =>
      catalog.models.map((m) => ({
        slug: m.slug,
        providerID: m.provider,
        providerName: m.providerName ?? m.provider,
        label: m.displayName ?? m.modelID,
        contextWindow: m.contextWindow,
      })),
    [catalog],
  );
  return (
    <ModelVisibility
      rows={rows}
      hiddenList={hiddenList}
      hint={t('ompHideHint')}
      onPersist={(delta) => void saveSettings({ ompHiddenModelsDelta: delta })}
    />
  );
}

/** 模型展示管理 — provider 可折叠分组，每行一个眼睛开关（隐藏行半透明
 *  保留在列表里可随时恢复），搭配 provider 级批量隐藏/显示与搜索过滤。
 *  黑名单经 onPersist 即时写回 settings（即时保存，不依赖底部保存按钮）。
 *
 *  `onPersist` 收的是**增量**（`{add,remove}`）而非整表：见 `persist()` 的注释
 *  —— 整表写入会替用户没看过的 slug 做断言，并把本地残缺目录的派生清理夹带出去。
 *
 *  导出以便单测直接钉住写入语义（`SettingsView.modelVisibility.test.tsx`）：
 *  该性质（不夹带派生元素）是**静默丢数据**级的，必须在组件层可测。 */
export function ModelVisibility({
  rows,
  hiddenList,
  hint,
  onPersist,
}: {
  rows: VisibilityRow[];
  hiddenList: string[] | undefined;
  hint: string;
  onPersist: (delta: HiddenModelsDelta) => void;
}): JSX.Element {
  const t = useT();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  const q = query.trim().toLowerCase();
  const matched = useMemo(
    () =>
      q
        ? rows.filter(
          (m) =>
            m.slug.toLowerCase().includes(q) ||
            m.label.toLowerCase().includes(q) ||
            m.providerName.toLowerCase().includes(q),
        )
        : rows,
    [rows, q],
  );
  /** provider 分组（保持目录顺序）。 */
  const groups = useMemo(() => {
    const out = new Map<string, { name: string; models: VisibilityRow[] }>();
    for (const m of matched) {
      const g = out.get(m.providerID) ?? { name: m.providerName, models: [] };
      g.models.push(m);
      out.set(m.providerID, g);
    }
    return out;
  }, [matched]);

  const persist = (delta: HiddenModelsDelta): void => {
    // **只提交本次真正改动的那几个 slug**（增量），不再整表写回。
    //
    // 原先这里还带一步「只保留当前目录仍存在的 slug」的清理，然后整表下发 —— 那是一个
    // 静默丢数据的通道：`rows` 来自本地目录，而本地目录**可以是残缺的**
    //（`loadOpencodeCatalog` 把加载失败也缓存成 `{models: []}`），一旦目录缺项，用户
    // 随手 toggle 另一个模型就会把对端隐藏的模型从全局数组里 GC 掉，且两端都一致地
    // 显示错误结果（主进程权威），任何「比对两端快照」的验收都发现不了。
    // 增量写不碰没被点过的 slug，这条通道从根上不存在。
    onPersist(delta);
  };
  const toggleOne = (slug: string): void => {
    persist(hiddenModelsDeltaForToggle(slug, hidden.has(slug)));
  };
  const setProvider = (models: VisibilityRow[], hide: boolean): void => {
    // 批量也只报「本组这一批」：整组 hide = add 该组全部；整组 show = remove 该组全部。
    const slugs = models.map((m) => m.slug);
    if (!slugs.length) return;
    persist(hide ? { add: slugs } : { remove: slugs });
  };
  const toggleExpand = (providerID: string): void => {
    const next = new Set(expanded);
    if (next.has(providerID)) next.delete(providerID);
    else next.add(providerID);
    setExpanded(next);
  };

  const visibleTotal = rows.filter((m) => !hidden.has(m.slug)).length;

  return (
    <div className="pt-2">
      <div className="mb-2 flex items-center gap-2.5">
        <span className="text-ui font-semibold text-ink">{t('mvTitle')}</span>
        <span className="rounded-md bg-bg-panel px-2 py-0.5 text-[11px] text-ink-faint">
          {t('mvShown', { a: visibleTotal, b: rows.length })}
        </span>
        <span className="flex-1" />
        <div className="flex items-center gap-2 rounded-lg border border-line bg-bg-input px-2.5 py-1.5">
          <Search size={13} className="shrink-0 text-ink-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('ocSearchModel')}
            className="w-44 bg-transparent text-ui outline-none placeholder:text-ink-faint"
          />
        </div>
      </div>
      <div className="mb-2 text-[12px] leading-5 text-ink-faint">{hint}</div>
      <div className="overflow-hidden rounded-lg border border-line bg-bg-input">
        {[...groups.entries()].map(([providerID, g], i) => {
          const open = !!q || expanded.has(providerID);
          const shown = g.models.filter((m) => !hidden.has(m.slug)).length;
          return (
            <div key={providerID} className={i > 0 ? 'border-t border-line' : ''}>
              {/* 组头：折叠开关 + 可见计数 + 批量操作 */}
              <div
                className="group flex cursor-pointer select-none items-center gap-2 px-3 py-2.5 transition hover:bg-bg-hover"
                onClick={() => toggleExpand(providerID)}
              >
                <ChevronRight size={14} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
                <span className="min-w-0 truncate text-ui font-medium">{g.name}</span>
                <span className={`text-[11.5px] ${shown === 0 ? 'text-warn' : 'text-ink-faint'}`}>
                  {shown}/{g.models.length}
                </span>
                <span className="flex-1" />
                <div className="flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.models, true);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink"
                  >
                    {t('mvHideAll')}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.models, false);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink"
                  >
                    {t('mvShowAll')}
                  </button>
                </div>
              </div>
              {open && (
                <div className="pb-1.5">
                  {g.models.map((m) => {
                    const off = hidden.has(m.slug);
                    return (
                      <div
                        key={m.slug}
                        className={`group flex cursor-pointer items-center gap-2.5 py-2 pl-9 pr-3 transition hover:bg-bg-hover ${off ? 'opacity-45' : ''}`}
                        onClick={() => toggleOne(m.slug)}
                        title={m.slug}
                      >
                        <span className="min-w-0 flex-1 truncate text-ui">{m.label}</span>
                        {m.contextWindow ? (
                          <span className="shrink-0 text-[11px] text-ink-faint">{fmtCtxWindow(m.contextWindow)}</span>
                        ) : null}
                        {/* 眼睛常驻可见 — 隐藏/显示的可操作性一目了然，hover 提亮 */}
                        <span
                          className={`shrink-0 rounded p-1 transition ${off ? 'text-ink-soft' : 'text-ink-faint/50 group-hover:text-ink-soft'}`}
                          title={off ? t('mvShowModel') : t('mvHideModel')}
                        >
                          {off ? <EyeOff size={15} /> : <Eye size={15} />}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {!groups.size && <div className="px-3 py-2.5 text-[12px] text-ink-faint">{t('ocNoMatch')}</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ notifications

// ------------------------------------------------------------------ race

/** 赛马默认配置：各角色默认引擎/模型/思考档 + 第三选手开关。
 *  发起面板打开时以此预填；模型/档位选「跟随默认」（空值）时，
 *  发起面板会自动取引擎默认模型 + 最大思考档。 */
function RacePane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const { modelOptions, effortOptions } = useRoleCatalogs(true);
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const race = settings.race ?? { enableRacerC: false, roles: {} };

  // AI 初审模式滑动胶囊
  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const currentMode = (race.defaultPreJudgeMode ?? 'off') as RacePreJudgeMode;
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[currentMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [currentMode]);

  const patchRole = (role: string, patch: Partial<RaceRoleDefaultSetting>): void => {
    const cur: RaceRoleDefaultSetting = race.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
    const next = { ...cur, ...patch };
    commit({ race: { ...race, roles: { ...race.roles, [role]: next } } });
  };

  return (
    <div className="space-y-8">
      <Section title={t('raceLineup')}>
        <label className="flex cursor-pointer select-none items-center justify-between gap-6">
          <div className="min-w-0 flex-1">
            <div className="text-body">{t('raceEnableCDefault')}</div>
            <div className="mt-0.5 text-[12px] text-ink-faint">{t('raceEnableCHint')}</div>
          </div>
          <input
            type="checkbox"
            checked={race.enableRacerC}
            onChange={(e) => commit({ race: { ...race, enableRacerC: e.target.checked } })}
          />
        </label>
        <div className="mt-4">
          <div className="text-body">{t('racePreJudgeDefaultMode')}</div>
          <div className="mt-0.5 text-[12px] text-ink-faint">{t('racePreJudgeDefaultModeHint')}</div>
          <div className="relative mt-2 flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
            {preJudgePill && (
              <div
                className="pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-300 ease-out"
                style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
              />
            )}
            {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                ref={(el) => { preJudgeTabRefs.current[mode] = el; }}
                title={t(`racePreJudgeTooltip_${mode}`)}
                onClick={() => commit({ race: { ...race, defaultPreJudgeMode: mode } })}
                className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12.5px] transition ${currentMode === mode
                  ? 'font-medium text-ink'
                  : 'text-ink-soft hover:text-ink'
                  }`}
              >
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-medium [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                </span>
              </button>
            ))}
          </div>
          {/* suggest/auto 显示默认引擎配置 */}
          {(currentMode === 'suggest' || currentMode === 'auto') && (() => {
            const d: RaceRoleDefaultSetting = race.roles['preJudge'] ?? { engine: 'codex', modelId: '', effort: '' };
            const mOpts = modelOptions(d.engine);
            const effOpts = effortOptions(d.engine, d.modelId);
            return (
              <div className="mt-2 grid grid-cols-[88px_1fr_1.4fr_110px] items-center gap-2">
                <span className="text-[12.5px] font-medium text-ink">{t(raceRoleKey('preJudge'))}</span>
                <Select
                  value={d.engine}
                  onChange={(v) => patchRole('preJudge', { engine: v as EngineId, modelId: '', effort: '' })}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                >
                  {engineOrder.map((eng) => (
                    <option key={eng} value={eng} disabled={raceAvailability ? !raceAvailability[eng] : false}>
                      {ENGINE_LABELS[eng]}
                      {raceAvailability && !raceAvailability[eng] ? t('raceNotInstalled') : ''}
                    </option>
                  ))}
                </Select>
                <Select
                  value={d.modelId}
                  onChange={(v) => patchRole('preJudge', { modelId: v, effort: '' })}
                  className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
                >
                  <option value="">{t('raceFollowEngineDefault')}</option>
                  {d.modelId && !mOpts.some((o) => o.value === d.modelId) && <option value={d.modelId}>{d.modelId}</option>}
                  {mOpts.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
                <Select
                  value={d.effort ?? ''}
                  onChange={(v) => patchRole('preJudge', { effort: v })}
                  disabled={effOpts.length === 0}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
                >
                  <option value="">{t('raceEffortDefaultMax')}</option>
                  {effOpts.map((ef) => (
                    <option key={ef} value={ef}>
                      {effortLabel(ef)}
                    </option>
                  ))}
                </Select>
              </div>
            );
          })()}
          {/* designate 模式显示默认策略选择网格 */}
          {currentMode === 'designate' && (() => {
            const letters = ['A', 'B', ...(race.enableRacerC ? ['C'] : [])];
            const strategies: RaceAdoptStrategy[] = [
              ...letters.map(l => `adopt${l}` as RaceAdoptStrategy),
              ...letters.map(l => `prefer${l}` as RaceAdoptStrategy),
            ];
            const selected = race.defaultDesignateStrategy;
            return (
              <div className="mt-2">
                <div className="mb-1.5 text-[12px] font-medium text-ink-soft">{t('raceDesignateStrategyLabel')}</div>
                <div className={`grid gap-2 ${race.enableRacerC ? 'grid-cols-3' : 'grid-cols-2'}`}>
                  {strategies.map(st => (
                    <button key={st}
                      onClick={() => commit({ race: { ...race, defaultDesignateStrategy: st } })}
                      className={`rounded-xl border px-3 py-2 text-[12px] transition ${selected === st
                        ? 'border-accent bg-accent-soft font-semibold text-accent'
                        : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'}`}>
                      {adoptStrategyLabel(t, st)}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      </Section>

      <Section title={t('raceRoleDefaults')}>
        <div className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_110px] gap-2 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
          <span>{t('raceColRole')}</span>
          <span>{t('engine')}</span>
          <span>{t('model')}</span>
          <span>{t('effort')}</span>
        </div>
        {RACE_ROLES.map((role) => {
          const d: RaceRoleDefaultSetting = race.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
          const mOpts = modelOptions(d.engine);
          const effOpts = effortOptions(d.engine, d.modelId);
          return (
            <div key={role} className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_110px] items-center gap-2">
              <span className="text-[12.5px] font-medium text-ink">{t(raceRoleKey(role))}</span>
              <Select
                value={d.engine}
                onChange={(v) => patchRole(role, { engine: v as EngineId, modelId: '', effort: '' })}
                className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                {engineOrder.map((eng) => (
                  <option key={eng} value={eng} disabled={raceAvailability ? !raceAvailability[eng] : false}>
                    {ENGINE_LABELS[eng]}
                    {raceAvailability && !raceAvailability[eng] ? t('raceNotInstalled') : ''}
                  </option>
                ))}
              </Select>
              <Select
                value={d.modelId}
                onChange={(v) => patchRole(role, { modelId: v, effort: '' })}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                <option value="">{t('raceFollowEngineDefault')}</option>
                {d.modelId && !mOpts.some((o) => o.value === d.modelId) && <option value={d.modelId}>{d.modelId}</option>}
                {mOpts.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
              <Select
                value={d.effort ?? ''}
                onChange={(v) => patchRole(role, { effort: v })}
                disabled={effOpts.length === 0}
                className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
              >
                <option value="">{t('raceEffortDefaultMax')}</option>
                {effOpts.map((ef) => (
                  <option key={ef} value={ef}>
                    {effortLabel(ef)}
                  </option>
                ))}
              </Select>
            </div>
          );
        })}
        <p className="mt-2 text-[11.5px] leading-5 text-ink-faint">
          {t('racePaneHint')}
        </p>
      </Section>
    </div>
  );
}

function NotificationsPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const patch = (p: Partial<NotificationSettings>): void => {
    commit({ notifications: { ...settings.notifications, ...p } });
  };

  const rows: Array<{ key: keyof NotificationSettings; label: MsgKey; hint: MsgKey }> = [
    { key: 'taskComplete', label: 'notifyTaskComplete', hint: 'notifyTaskCompleteHint' },
    { key: 'question', label: 'notifyQuestion', hint: 'notifyQuestionHint' },
    { key: 'error', label: 'notifyError', hint: 'notifyErrorHint' },
  ];

  return (
    <div className="space-y-3">
      {rows.map((r) => (
        <div key={r.key} className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t(r.label)}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t(r.hint)}</div>
          </div>
          <Toggle checked={settings.notifications[r.key]} onChange={(v) => patch({ [r.key]: v })} />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- about

function AboutPane(): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-2 text-ui text-ink-soft">
      {/* 品牌展示位：完整拉霸仪式动效 */}
      <BrandHero size={72} />
      <div className="flex items-center gap-2 text-lg font-semibold text-ink">
        <BrandMark size={22} className="text-accent" />
        {t('appName')} · CyberSlots
      </div>
      <div>{t('aboutText')}</div>
      <div className="font-mono text-[11.5px] text-ink-faint">v0.1.0</div>
      {/* 重看新手引导（04-48）：重开欢迎层并强刷引擎探测（force 绕过 TTL 缓存）。
          不预清 onboardingCompleted —— 关闭欢迎层时幂等重写已完成标记。 */}
      <div className="pt-2">
        <button
          onClick={() => {
            void useChatStore
              .getState()
              .refreshEngineConfigs(true)
              .catch(() => undefined);
            useChatStore.setState({ settingsOpen: false, onboardingOpen: true });
          }}
          className="flex items-center gap-1.5 rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <RotateCcw size={13} />
          {t('onboardingReplay')}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------- shortcuts

/** 快捷键说明清单 — 键位静态写死，说明文字走 i18n（key 为 MsgKey）。 */
const SHORTCUT_GROUPS: Array<{ titleKey: MsgKey; items: Array<{ keys: string[]; key: MsgKey }> }> = [
  {
    titleKey: 'shortcutGroupComposer',
    items: [
      { keys: ['Ctrl+Tab', 'Shift+Tab'], key: 'shortcutModeToggle' },
      { keys: ['Ctrl+M', 'Ctrl+Shift+M'], key: 'shortcutCycleModel' },
      { keys: ['Ctrl+E', 'Ctrl+Shift+E'], key: 'shortcutCycleEffort' },
      { keys: ['Ctrl+S'], key: 'shortcutNewSidechat' },
      { keys: ['Ctrl+K'], key: 'shortcutCancelTurn' },
      { keys: ['Enter', 'Ctrl+Enter'], key: 'shortcutSend' },
    ],
  },
  {
    titleKey: 'shortcutGroupInput',
    items: [{ keys: ['Ctrl+V'], key: 'shortcutPasteImage' }],
  },
  {
    titleKey: 'shortcutGroupGlobal',
    items: [
      { keys: ['Ctrl+D'], key: 'shortcutOpenDashboard' },
      { keys: ['Ctrl+N'], key: 'shortcutNewSession' },
      { keys: ['Ctrl+`'], key: 'shortcutToggleSidebar' },
      { keys: ['Ctrl+,'], key: 'shortcutOpenSettings' },
      { keys: ['Ctrl+F'], key: 'shortcutSearch' },
      { keys: ['Ctrl+Shift+F'], key: 'shortcutWorkspaceSearch' },
      { keys: ['Ctrl+S'], key: 'shortcutSaveFile' },
      { keys: ['Ctrl+A'], key: 'shortcutSelectAllFile' },
      { keys: ['Alt+↑', 'Alt+↓'], key: 'shortcutCycleSession' },
      { keys: ['Alt+1-9'], key: 'shortcutJumpSession' },
      { keys: ['Alt+W'], key: 'shortcutToggleWorkspaces' },
      { keys: ['Alt+P'], key: 'shortcutToggleProjects' },
      { keys: ['Ctrl+L'], key: 'shortcutFocusComposer' },
      { keys: ['a-z', '0-9'], key: 'shortcutTypeToFocus' },
      { keys: ['1-9'], key: 'shortcutAnswerPermission' },
      { keys: ['↓', '↑', 'Enter'], key: 'shortcutSearchNav' },
      { keys: ['Esc'], key: 'shortcutFocusSwitch' },
      { keys: ['Esc'], key: 'shortcutClose' },
    ],
  },
  {
    titleKey: 'shortcutGroupDashboard',
    items: [{ keys: ['/', 'j/k', 'Enter'], key: 'shortcutDashboardNav' }],
  },
];

function ShortcutsPane(): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-6">
      {SHORTCUT_GROUPS.map((g) => (
        <Section key={g.titleKey} title={t(g.titleKey)}>
          <div className="overflow-hidden rounded-xl border border-line bg-bg-panel">
            {g.items.map((it, i) => (
              <div
                key={it.key}
                className={`flex items-center justify-between gap-4 px-3 py-2 ${i > 0 ? 'border-t border-line' : ''}`}
              >
                <span className="min-w-0 text-ui text-ink">{t(it.key)}</span>
                <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                  {it.keys.map((k) => (
                    <kbd
                      key={k}
                      className="rounded-md border border-line bg-bg px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft"
                    >
                      {k}
                    </kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </Section>
      ))}
    </div>
  );
}

// -------------------------------------------------------------- primitives
// ---------------------------------------------------------- settings search

/** 设置行候选评分：搜索命中文本后向上找最有「配置行」语义的祖先。
 *  标题元素最高优；圆角描边卡片/分段控件其次；越细碎的元素得分越低，
 *  避免只高亮某个单选按钮而不是整条配置。 */
function settingsRowScore(el: HTMLElement): number {
  if (el.hasAttribute('data-settings-section-title')) return 8;
  if (el.hasAttribute('data-settings-section')) return 1;
  const cls = typeof el.className === 'string' ? el.className.split(/\s+/) : [];
  const hasAll = (...tokens: string[]): boolean => tokens.every((tok) => cls.includes(tok));
  if (hasAll('rounded-xl', 'border-line')) return 6;
  if (hasAll('rounded-lg', 'border-line')) return 5;
  if (el.tagName === 'LABEL') return 4;
  if (hasAll('flex', 'items-center', 'justify-between')) return 4;
  if (cls.includes('rounded-lg')) return 2;
  if (cls.includes('mb-2.5') || cls.includes('mb-1.5')) return 1;
  return 0;
}

function settingsHitForText(start: HTMLElement, pane: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = start;
  let best: HTMLElement | null = null;
  let bestScore = 0;
  while (cur && cur !== pane) {
    if (cur instanceof HTMLElement) {
      const score = settingsRowScore(cur);
      if (score > bestScore) {
        best = cur;
        bestScore = score;
      }
      if (cur.hasAttribute('data-settings-section')) break;
    }
    cur = cur.parentElement;
  }
  return best;
}

function collectSettingsSearchHits(pane: HTMLElement, rawQuery: string): HTMLElement[] {
  const q = rawQuery.trim().toLocaleLowerCase();
  if (!q) return [];
  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
  const hits: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  let node: Node | null = walker.nextNode();
  while (node) {
    const value = node.nodeValue;
    const parent = node.parentElement;
    if (value && parent instanceof HTMLElement && value.toLocaleLowerCase().includes(q)) {
      const hit = settingsHitForText(parent, pane);
      if (hit && !seen.has(hit)) {
        seen.add(hit);
        hits.push(hit);
      }
    }
    node = walker.nextNode();
  }
  return hits;
}

function clearSettingsSearchHighlights(pane: HTMLElement): void {
  pane.querySelectorAll<HTMLElement>('.settings-search-hit, .search-flash').forEach((el) => {
    el.classList.remove('settings-search-hit');
    el.classList.remove('search-flash');
  });
}

function applySettingsSearchHighlights(pane: HTMLElement, rawQuery: string): HTMLElement[] {
  const hits = collectSettingsSearchHits(pane, rawQuery);
  hits.forEach((hit) => hit.classList.add('settings-search-hit'));
  return hits;
}



export function Section({ title, children }: { title: string; children: React.ReactNode }): JSX.Element {
  return (
    <section data-settings-section>
      <div data-settings-section-title className="mb-2 text-[12px] font-semibold text-ink-soft">{title}</div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="mb-2.5">
      <div className="mb-1 text-[11px] text-ink-faint">{label}</div>
      {children}
    </div>
  );
}

export function Segmented({
  value,
  options,
  onChange,
  small,
}: {
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
  small?: boolean;
}): JSX.Element {
  // 选中项滑动高亮胶囊 — 与新建会话选引擎同款：测量选中按钮位置，
  // 用绝对定位的胶囊平移过渡代替逐按钮背景瞬移。
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[value];
    if (!el) return;
    setPill((prev) => {
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
        ? prev
        : next;
    });
  }, [value, options]);

  return (
    <div className={`relative inline-flex items-center gap-0.5 rounded-lg border border-line bg-bg-panel ${small ? 'p-0.5' : 'p-1'}`}>
      {pill && (
        <div
          className="pointer-events-none absolute rounded-md bg-bg shadow-sm transition-all duration-300 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
        />
      )}
      {options.map((o) => (
        <button
          key={o.id}
          ref={(el) => { btnRefs.current[o.id] = el; }}
          onClick={() => onChange(o.id)}
          className={`relative rounded-md transition ${small ? 'px-2 py-0.5 text-[10.5px]' : 'px-3.5 py-1.5 text-ui'} ${value === o.id ? 'font-medium text-ink' : 'text-ink-soft hover:text-ink'
            }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, disabled, ariaLabel }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; ariaLabel?: string }): JSX.Element {
  return (
    <button
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${checked ? 'bg-accent' : 'bg-bg-active'}`}
    >
      <span className={`block h-4 w-4 rounded-full bg-white shadow-sm transition ${checked ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
    </button>
  );
}
