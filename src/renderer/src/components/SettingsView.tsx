/**
 * SettingsView — full-page settings with a category rail (通用 / 外观 / 权限 / 引擎 /
 * 赛马 / 工具 / 通知 / 快捷键 / 存储 / 费率 / 关于). 全页实时保存：无草稿/保存钮，每个控件改动
 * 直接按字段 patch 写回 settings。模型页是 CLI 配置的只读快照
 * （~/.kimi-code、~/.codex）— 本程序
 * 不提供任何配置文件修改功能。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bell, Bookmark, Bot, Box, ChevronRight, CircleAlert, Coins, Database, FileLock2, FileText, GitBranch, Globe, Info, Keyboard, Monitor, Palette, Plug, RefreshCw, Search, Settings2, ShieldCheck, Smartphone, Sparkles, Wand2, X } from 'lucide-react';
import { Mic } from 'lucide-react';
import { Tip } from './Tip';
import type { AppSettings, BrowserAutomationLevel, ContextMenuStatus, EngineConfigsSnapshot, EngineId, NotificationSettings, TitleGenSettings } from '@shared/types';
import { BROWSER_LOCAL_DEV_WHITELIST_PRESET, MCP_TOOL_SUPPORT } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import { ACP_MANIFEST, engineManifest, engineSystemPromptInjection, isCustomAcpEngine, type EngineModelCatalogSource, type SystemPromptInjectionKind } from '@shared/engines';
import { resolveEngineTargetDefaults } from '@shared/engineTargetDefaults';
import { canonicalizeEngineModelId, engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { dshPresetDisplay, dshPresetLabel, filterDshPresetsForContext } from '@shared/dshPresets';
import { useChatStore } from '../store/chatStore';
import { selectEnabledCustomAcpProfiles, useCustomAcpStore } from '../store/customAcpStore';
import { useEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import { useAirspaceLayer } from '../store/airspaceStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { engineHintKey, useLang, useT, type MsgKey } from '../i18n';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from './EngineIcon';
import { RaceHorse } from './RaceHorse';
import { BrandHero, BrandSpinner } from './brand';
import { effortLabel } from '@shared/format';
import { DEFAULT_DEVICE_MONITOR_CONFIG, DEVICE_THRESHOLD_MIN_PERCENT, DEVICE_THRESHOLD_MAX_PERCENT, DEVICE_DURATION_MIN_SEC, DEVICE_DURATION_MAX_SEC } from '@shared/deviceMetrics';
import { useEngineCatalogs } from '../hooks/useEngineCatalogs';
import { useLayerEscape } from '../layers/useLayerEscape';
import { ESCAPE_PRIORITY, Z_CLASS } from '../layers/zIndex';
import { useLayerTransition } from '../layers/useLayerTransition';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';
import { McpServersSection, SkillsSection } from './SettingsExtensions';
import { XAgentSection } from './SettingsXAgent';
import { SessionLinkSection } from './SettingsSessionLink';
import { SettingsPromptsSection } from './SettingsPrompts';
import { AppearancePane } from './SettingsAppearance';
import { WorktreeManager } from './WorktreeManager';
import { SubagentRolesCard, KimiSubagentCard } from './SettingsSubagents';
import { subagentCapability, type SubagentCapabilityLevel } from '@shared/subagentCapabilities';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { DocumentsSection } from './SettingsDocuments';
import { WebBrowserSection } from './SettingsWebBrowser';
import { RemoteSection } from './SettingsRemote';
import { VoiceSection } from './SettingsVoice';
import { RacePane } from './SettingsRace';
import FadeScroll from './FadeScroll';
import { IconButton } from './IconButton';
import { Select } from './Select';
import { SettingGroup, SettingInfoTip, SettingRow, Toggle, applySettingsSearchHighlights, clearSettingsSearchHighlights } from './SettingRow';
import { EngineCliVersionSection } from './EngineCliVersionSection';
import { engineCliReadingFromSnapshot } from '@shared/engineCliReadings';
import { ENGINE_CONFIG_CARDS, ENGINE_DEFAULTS_HINTS, useEngineCatalogReload } from './SettingsPi';
import { type PaneProps, Section, Segmented } from './SettingsPrimitives';
import { PricingPane } from './SettingsPricingPane';
import { AboutPane } from './SettingsAboutPane';
import { DataDirCard, StorageUsageCard, FsGuardSection } from './SettingsStorageCards';
import { CodexConfigCard, KimiConfigCard, OpencodeConfigCard, OmpConfigCard, ClaudeConfigCard, DshConfigCard, CompatAuditCard, LogsCard } from './SettingsEngineCards';
import { EngineModelVisibility } from './SettingsModelVisibility';
import { SettingsCustomAcp } from './SettingsCustomAcp';

type MainCategory = 'general' | 'appearance' | 'permissions' | 'race' | 'notifications' | 'shortcuts' | 'storage' | 'pricing' | 'about';

/** 工具分组下挂的子设置页 id（同引擎分组结构，「工具」组标题可点 = 总览页）。 */
type ToolId = 'tool-browser' | 'tool-webbrowser' | 'tool-voice' | 'tool-documents' | 'tool-prompts' | 'tool-mcp' | 'tool-skills' | 'tool-xagent' | 'tool-worktree' | 'tool-title' | 'tool-remote';

/** 导航分类：固定页 + 引擎分组（总览页 'engines' + 主进程每引擎一个子页，按 engineOrder 列出）
 *  + 工具分组（总览页 'tools' + 每工具一个子页）。 */
type Category = MainCategory | 'engines' | 'tools' | EngineId | ToolId;

const CATEGORIES: Array<{ id: MainCategory; key: MsgKey; icon: React.ReactNode }> = [
  { id: 'general', key: 'settingsGeneral', icon: <Settings2 size={15} /> },
  // 外观（对话区宽度 / 主题 / 界面缩放 / 面板默认宽度 / 代码折叠阈值）独立成页，减轻「通用」负担。
  { id: 'appearance', key: 'settingsAppearance', icon: <Palette size={15} /> },
  // 权限（默认权限模式 / 工作区信任 / 敏感目录权限）独立成页 — 排在外观之后、引擎分组之前。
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

/** 工具分组子页 — 浏览器 / 桌面控制、文档、MCP、技能、标题生成（原 ToolsPane + 通用页移入）。 */
const TOOL_CATEGORIES: Array<{ id: ToolId; key: MsgKey; icon: React.ReactNode; hintKey: MsgKey }> = [
  { id: 'tool-browser', key: 'settingsToolBrowser', icon: <Monitor size={15} />, hintKey: 'settingsToolBrowserHint' },
  { id: 'tool-webbrowser', key: 'settingsToolWebBrowser', icon: <Globe size={15} />, hintKey: 'settingsToolWebBrowserHint' },
  { id: 'tool-voice', key: 'settingsToolVoice', icon: <Mic size={15} />, hintKey: 'settingsToolVoiceHint' },
  { id: 'tool-documents', key: 'settingsToolDocuments', icon: <FileText size={15} />, hintKey: 'settingsToolDocumentsHint' },
  { id: 'tool-prompts', key: 'settingsToolPrompts', icon: <Bookmark size={15} />, hintKey: 'settingsToolPromptsHint' },
  { id: 'tool-mcp', key: 'settingsToolMcp', icon: <Plug size={15} />, hintKey: 'settingsToolMcpHint' },
  { id: 'tool-skills', key: 'settingsToolSkills', icon: <Wand2 size={15} />, hintKey: 'settingsToolSkillsHint' },
  { id: 'tool-xagent', key: 'settingsToolXAgent', icon: <Bot size={15} />, hintKey: 'settingsToolXAgentHint' },
  { id: 'tool-worktree', key: 'settingsToolWorktree', icon: <GitBranch size={15} />, hintKey: 'settingsToolWorktreeHint' },
  { id: 'tool-title', key: 'settingsToolTitle', icon: <Sparkles size={15} />, hintKey: 'settingsToolTitleHint' },
  { id: 'tool-remote', key: 'settingsToolRemote', icon: <Smartphone size={15} />, hintKey: 'settingsToolRemoteHint' },
];

/** 设置搜索：每个导航分类的可搜索词条（具体配置项标题/标签的 i18n key）。
 *  搜索时先按分类标签 + 这些词条过滤左侧导航；进入页面后再按真实 DOM
 *  文本命中到具体配置行并高亮（见 applySettingsSearchHighlights）。 */
const CATEGORY_SEARCH_TERMS: Partial<Record<Category, readonly MsgKey[]>> = {
  general: [
    'language', 'closeBehavior', 'settingsOpenAtLogin', 'settingsContextMenu',
    'sendKey', 'engineTurnTimeout',
    'errorRetry', 'htmlPreviewEnabled', 'htmlPreviewExternalResources',
    'langZh', 'langEn',
    'closeToTray', 'closeQuit', 'sendEnter', 'sendCtrlEnter',
    'errorRetryAttempts', 'errorRetryMaxDelay',
    'errorRetryRateLimitPolicy', 'errorRetryRateLimitPolicyHint', 'errorRetryRateLimitDelay', 'errorRetryRateLimitNever',
    'folderPickerMode', 'folderPickerBuiltin', 'folderPickerNative',
    'folderPickerStart', 'folderPickerStartHome', 'folderPickerStartRoots',
    'deviceAlertTitle', 'deviceAlertThreshold', 'deviceAlertDuration', 'deviceAlertHint',
    'settingsOpenAtLoginHint', 'settingsOpenAtLoginQueryFailed', 'settingsContextMenuHintWindows', 'settingsContextMenuHintLinux', 'settingsContextMenuHintDarwin',
    'folderPickerModeHint', 'folderPickerStartHint', 'engineTurnTimeoutHint',
    'errorRetryHint', 'htmlPreviewEnabledHint', 'htmlPreviewExternalResourcesHint',
    'modePlan', 'permission', 'goal', 'settingsRace', 'xagentTitle', 'browserControl', 'computerControl',
  ],
  appearance: [
    'chatContentWidth', 'chatContentWidthHint', 'chatContentWidthReset',
    'chatContentWidthPresetDefault', 'chatContentWidthPresetMedium', 'chatContentWidthPresetWide', 'chatContentWidthPresetMax',
    'theme', 'modeLight', 'modeWhite', 'modeDark', 'modeSystem',
    'settingsZoom', 'settingsZoomHint', 'settingsZoomReset',
    'settingsPanelWidth', 'settingsPanelWidthHint', 'settingsTreeMiniWidth', 'settingsTreeMiniWidthHint',
    'settingsWidthReset', 'codeCollapseThreshold', 'codeCollapseThresholdHint',
    'verboseTranscriptTitle', 'verboseTranscriptAllEngines', 'verboseTranscriptMasterCount', 'verboseTranscriptHint',
    'composerFeatureSettingsTitle', 'composerFeatureSettingsHint', 'composerSettingsDevice',
    'composerSettingsDeviceHintUnified', 'composerSettingsDesktop', 'composerSettingsMobile',
    'composerSettingsResetDevice', 'composerSettingsReorderHint', 'composerSettingsPreview',
    'composerSettingsPreviewFits', 'composerSettingsPlusMenuZone', 'composerSettingsInlineBarZone',
    'composerSettingsExpandAuto', 'composerSettingsExpandMenuOnly', 'composerSettingsExpandModeTip',
    'composerSettingsVoiceStatusOn', 'composerSettingsVoiceStatusOff', 'composerSettingsMobileOptionBNote',
    'composerSettingsMobileShortcuts', 'composerSettingsMobileShortcutsHint',
    'composerSettingsShowModelProvider', 'composerSettingsShowModelProviderHint', 'composerSettingsShowModelProviderModeMulti', 'composerSettingsShowModelProviderModeAlways', 'composerSettingsShowModelProviderModeNever', 'composerSettingsShowProviderHost', 'composerSettingsShowProviderHostHint', 'composerSettingsPreviewProviderHidden',
    'composerSettingsActionSwarm', 'composerSettingsActionTower', 'composerSettingsActionFiles',
    'composerSettingsActionPhotos', 'composerSettingsActionExpand', 'composerSettingsActionSessionLink',
  ],
  permissions: [
    'defaultPlanMode', 'defaultPlanModeHint', 'defaultPermMode', 'defaultPermModeHint',
    'workspaceTrustSection', 'fsGuardSection',
    'modeAgent', 'modePlan', 'permManual', 'permAuto', 'permYolo',
    'workspaceAutoTrustLabel', 'workspaceAutoTrustHint',
    'fsGuardHint', 'fsGuardPatternPlaceholder', 'fsGuardOpEdit', 'fsGuardOpDelete',
    'fsGuardEffectDeny', 'fsGuardEffectApprove', 'fsGuardAddRule',
  ],
  race: [
    'raceRoleDefaults', 'raceEnableCDefault', 'raceEnableCHint', 'racePreJudgeLabel',
    'racePreJudgeDefaultMode', 'racePreJudgeDefaultModeHint', 'raceDesignateStrategyLabel',
    'racePaneHint',
  ],
  notifications: [
    'notifyTaskComplete', 'notifyQuestion', 'notifyError',
    'petSection', 'petModeHint', 'petOff', 'petDesktop', 'petOverlay',
  ],
  shortcuts: [
    'shortcutGroupComposer', 'shortcutGroupInput', 'shortcutGroupGlobal', 'shortcutGroupDashboard',
    'shortcutModeToggle', 'shortcutCycleModel', 'shortcutCycleEffort', 'shortcutOpenPrompts', 'shortcutSend',
    'shortcutPasteImage', 'shortcutNewSidechat', 'shortcutOpenDashboard', 'shortcutNewSession',
    'shortcutToggleSidebar', 'shortcutToggleWorkspaceList', 'shortcutOpenSettings', 'shortcutSaveFile', 'shortcutClose',
    'shortcutCycleSession', 'shortcutJumpSession', 'shortcutFocusComposer', 'shortcutFocusSwitch',
    'shortcutAnswerPermission', 'shortcutSearchNav', 'shortcutSearch', 'shortcutCancelTurn',
    'shortcutTypeToFocus', 'shortcutDashboardNav',
  ],
  storage: [
    'dataDir', 'dataDirCurrent', 'dataDirHint', 'dataDirPick', 'dataDirReset',
    'storageUsage', 'storageUsageTotal', 'storageUsageHint',
    'storageRescan', 'storageShadowClean', 'storageShadowGc', 'storageShadowPruneArchived', 'storageShadowManage',
    'storageCatShadow', 'storageCatMessages', 'storageCatChanges', 'storageCatPasted',
    'storageCatBrowser', 'storageCatLogs', 'storageCatSkills',
    'storageCatScratch', 'storageCatChromium', 'storageCatOther',
  ],
  pricing: [
    'settingsPricing', 'pricingCurrency', 'pricingCnyRate', 'pricingModelRequired',
    'pricingInvalid', 'pricingTimezoneBeijing', 'pricingTimezoneUtc',
    'pricingAutoGroup', 'pricingAutoGroupHint',
  ],
  about: [
    'settingsAbout', 'aboutTitle', 'aboutText', 'onboardingReplay',
    'aboutInfoTitle', 'aboutVersion', 'aboutBuildTime', 'aboutRuntime',
    'aboutPlatform', 'aboutLicense', 'aboutAuthor', 'aboutRepository', 'aboutCopyInfo',
    'appUpdateRowLabel', 'appUpdateTitle', 'appUpdateCheckNow', 'appUpdateAutoCheck',
    'appUpdateUpToDate', 'appUpdateLastChecked', 'appUpdateNeverChecked', 'appUpdateSkipped',
  ],
  engines: ['settingsEngines', 'supportedEngines', 'engineOrder', 'enginesOverviewHint', 'engineOrderDrag', 'cliSectionTitle', 'cliCheckUpdates', 'cliUpdate', 'cliCheckAndUpdate', 'cliStateOutdated', 'cliStateDelegated', 'cliDialogUpdater', 'cliDialogSelfUpdater', 'cliDialogLatestByUpdater', 'cliDialogRegistry', 'cliRegistryBtn', 'cliRegistryDialogTitle', 'cliUpdateRegistryLabel', 'cliUpdateRegistryHint', 'cliUpdateRegistryPlaceholder', 'cliRegistryPresetOfficial', 'cliSwitchRegistryLink', 'cliSectionHint'],
  tools: ['settingsTools', 'toolSections', 'toolOverviewHint'],
  'tool-browser': [
    'browserUseSection', 'browserUseLabel', 'browserUseModeLabel', 'browserUseWarmStartLabel',
    'browserUseToolProfileLabel', 'browserUseToolProfileHint',
    'browserNavWhitelist', 'browserDevtoolsWhitelist',
    'browserAutomationLevelLabel', 'browserAutomationWhitelistLabel',
    'computerUseLabel', 'computerUseModeLabel',
    'controlGlowLabel', 'controlGlowHint',
    'mcpEnginesLabel', 'browserUseModeManaged', 'browserUseModeManagedHint', 'browserUseModeEveryday', 'browserUseModeBuiltin',
  ],
  'tool-webbrowser': [
    'webSetUrlOpen', 'webSetRules', 'webSetPwManager', 'webSecPermissions', 'webChromeImportSection',
  ],
  'tool-voice': [
    'sttSection', 'sttEnableLabel', 'sttDesktopEnableLabel', 'sttTencentSecretId', 'sttTencentSecretKey', 'sttTencentAppId',
    'sttTencentEngine', 'sttTencentFilterPunc', 'sttTencentFilterModal', 'sttTencentConvertNum',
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
  'tool-xagent': [
    'xagentSectionTitle', 'xagentSectionHint', 'xagentEnabledLabel', 'xagentReturnModeLabel',
    'xagentTaskTimeoutLabel', 'xagentWaitTimeoutLabel', 'xagentEngineMatrixTitle',
    'sessionLinkSettingsTitle', 'sessionLinkSettingEnabled', 'sessionLinkSettingAllowCrossWs',
    'sessionLinkSettingMcpTools', 'sessionLinkSettingDefaultScope', 'sessionLinkSettingDefaultAwaitReturn',
    'sessionLinkSettingMaxDepth', 'sessionLinkSettingMaxFanout',
  ],
  'tool-title': ['titleGen', 'titleGenProgram', 'titleGenAi', 'titleGenBaseUrl', 'titleGenApiKey', 'titleGenModel'],
  'tool-prompts': [
    'promptsTitle', 'promptsNew', 'promptsImport', 'promptsExport',
    'promptsFileLocation', 'settingsToolPromptsHint',
  ],
  'tool-worktree': ['worktreePromptCommitLabel', 'worktreePromptConflictLabel', 'worktreePromptReset', 'wtManageSection', 'wtManageBranchesSection'],
  'tool-remote': [
    'remoteEnableLabel', 'remoteWizardTitle', 'remoteWizardOpen', 'remoteVpsPromptBtn', 'remoteTailscalePromptBtn',
    'remoteRelaysSection', 'remoteRelayUrl', 'remoteTailscaleLabel', 'remoteLanRelayLabel',
    'remoteDeviceTrustLabel', 'remoteMobilePrefsTitle', 'remoteCastLabel',
    'remotePairingSection', 'remoteHostSecret', 'remoteGenerateQr', 'remoteDevices', 'remotePushDevices',
  ],
};

export default function SettingsView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.shellView?.kind === 'settings');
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
  const customAcpSnapshot = useCustomAcpStore((s) => s.snapshot);
  const enabledCustomAcpCount = useMemo(
    () => selectEnabledCustomAcpProfiles(customAcpSnapshot).length,
    [customAcpSnapshot],
  );
  const isEngine = (c: Category): c is EngineId => (engineOrder as string[]).includes(c);
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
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
  // scrollTop 随之丢失 —— 按分类各记一份，切分类与重开设置都走共享契约 220 恢复核回贴。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollByCategoryRef = useRef(new Map<Category, number>());
  // 重开时抑制搜索 effect 抢滚动：搜索词保留后 DOM 节点身份全变，原逻辑会
  // scrollIntoView 到首个命中，既与回贴打架又肉眼可见地滑一下。
  const suppressSearchScrollRef = useRef(false);
  const { mounted, stage } = useLayerTransition(open);
  // airspace：整页设置视图会盖住 dock「网页」原生 view；view 类 reason 不渲染提示。
  useAirspaceLayer(mounted && !!settings, 'view', 'view.settings');

  const storeFocusEngine = useChatStore((s) =>
    s.shellView?.kind === 'settings' ? (s.shellView.focusEngine ?? null) : null,
  );
  const storeFocusCategory = useChatStore((s) =>
    s.shellView?.kind === 'settings' ? (s.shellView.focusCategory ?? null) : null,
  );
  const scrollRestore = useScrollPositionRestore({
    enabled: Boolean(open && settingsReady && mounted),
    restoreKey: `settings:${category}`,
    scrollRef: scrollerRef,
    contentRef: settingsPaneRef,
    savedPosition: { top: scrollByCategoryRef.current.get(category) ?? 0 },
    tolerancePx: 0,
    onSave: ({ top }) => scrollByCategoryRef.current.set(category, top),
  });

  useEffect(() => {
    if (open) {
      // 打开设置即探测一次可用性 — 导航置灰不依赖用户先点进某个引擎页。
      void refreshEngineConfigs();
    }
  }, [open, refreshEngineConfigs]);

  useLayoutEffect(() => {
    // 打开设置**保留**上次停留的分类与搜索词（soft keep-alive）——关闭只是
    // `return null` 卸载 DOM，二者在 state 里没丢，唯一例外是对话内/顶栏深链
    // （首次打开或已打开状态触发深链都会跳转）。滚动位置由共享 useScrollPositionRestore 回贴。
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (open) {
      const state = useChatStore.getState();
      const sv = state.shellView?.kind === 'settings' ? state.shellView : null;
      const focus = storeFocusEngine ?? sv?.focusEngine ?? null;
      if (focus && (isEngine(focus) || isCustomAcpEngine(focus))) {
        // 直达该引擎子页：清搜索、从头看（该页旧记忆位置作废，否则落在半截）。
        // setCategory / clearSettingsFocusEngine 触发重渲染 → 下一拍按新分类量胶囊与回贴。
        setCategory(focus);
        state.clearSettingsFocusEngine();
        state.clearSettingsFocusCategory?.();
        if (settingsQuery) setSettingsQuery('');
        scrollByCategoryRef.current.delete(focus);
        if (scrollerRef.current && focus === category) {
          scrollRestore.controller.start(scrollerRef.current, { top: 0 }, { tolerancePx: 0 });
        }
        return;
      }
      const focusCat = storeFocusCategory ?? sv?.focusCategory ?? null;
      if (
        focusCat &&
        (focusCat === 'engines' ||
          focusCat === 'tools' ||
          CATEGORIES.some((c) => c.id === focusCat) ||
          TOOL_CATEGORIES.some((c) => c.id === focusCat))
      ) {
        const nextCat = focusCat as Category;
        setCategory(nextCat);
        state.clearSettingsFocusCategory?.();
        if (settingsQuery) setSettingsQuery('');
        scrollByCategoryRef.current.delete(nextCat);
        if (scrollerRef.current && nextCat === category) {
          scrollRestore.controller.start(scrollerRef.current, { top: 0 }, { tolerancePx: 0 });
        }
        return;
      }
      if (justOpened) {
        // 搜索词保留 → 搜索 effect 会因 DOM 节点身份全变而 scrollIntoView 抢滚动，
        // 与回贴打架且肉眼可见地滑一下；本次只恢复高亮、不滚动（见搜索 effect）。
        suppressSearchScrollRef.current = true;
      }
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
  }, [open, settingsReady, category, engineOrder, settingsQuery, sidebarWidth, storeFocusEngine, storeFocusCategory]);

  useLayerEscape(open, () => useChatStore.getState().closeShellView('settings'), {
    scope: 'window',
    priority: ESCAPE_PRIORITY.shellView,
  });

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
        scrollRestore.preempt();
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
  if (!mounted || !settings) return null;

  const close = (): void => useChatStore.getState().closeShellView('settings');
  // 全页实时保存：单一数据源（store settings）+ 按字段 patch 写回，
  // 无草稿快照（旧快照整体回写会冲掉其他面板的即时改动）。
  const commit = (patch: SettingsWritePatch): void => void saveSettings(patch);

  /** 滚动实时记账（soft keep-alive）：托管给共享 scrollRestoreCore 区分「自身回贴」与「用户真实滚动」。 */
  const handleScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    scrollRestore.onScroll(e.currentTarget);
  };

  const isCustomAcpCategory = (c: Category): boolean => isCustomAcpEngine(c as EngineId);
  const isTool = (c: Category): c is ToolId => TOOL_CATEGORIES.some((x) => x.id === c);
  const categoryLabel = (c: Category): string =>
    c === 'engines'
      ? t('settingsEngines')
      : c === 'tools'
        ? t('settingsTools')
        : isCustomAcpCategory(c)
          ? t('customAcpSection')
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
      return [...own, ...engineOrder.map((id) => engineHintKey(id)), 'customAcpSection'];
    }
    if (isCustomAcpCategory(c)) {
      return [
        'customAcpSection',
        'customAcpSubtitle',
        'customAcpAdd',
        'customAcpCommand',
        'customAcpEnv',
        'customAcpProbeHandshake',
        'customAcpProbeSession',
        ...own,
      ];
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
    if (
      isCustomAcpCategory(c) &&
      customAcpSnapshot.profiles.some(
        (p) => p.label.toLocaleLowerCase().includes(query) || p.command.toLocaleLowerCase().includes(query),
      )
    ) {
      return true;
    }
    return categorySearchTerms(c).some((key) => t(key).toLocaleLowerCase().includes(query));
  };
  // 前三个固定页（通用 / 外观 / 权限）置于顶部；「赛马」紧随引擎分组（与手机端同序），其余固定页排在工具分组之后。
  const fixedTop = CATEGORIES.slice(0, 3).filter((c) => categoryVisible(c.id));
  const fixedAfterEngines = CATEGORIES.slice(3, 4).filter((c) => categoryVisible(c.id));
  const fixedBottom = CATEGORIES.slice(4).filter((c) => categoryVisible(c.id));
  const engineMatches = engineOrder.filter((id) => categoryVisible(id));
  const customAcpVisible = categoryVisible(ACP_MANIFEST.id);
  const toolMatches = TOOL_CATEGORIES.filter((c) => categoryVisible(c.id));
  const enginesGroupVisible = categoryVisible('engines') || engineMatches.length > 0 || customAcpVisible;
  const toolsGroupVisible = categoryVisible('tools') || toolMatches.length > 0;
  /** Enter 跳转目标：按导航视觉顺序取第一个可见分类；子页优先于其分组
   *  总览页（如搜「Kimi」直接进 Kimi 引擎页），内容区随后自动扫描该页并
   *  滚到首个命中的具体配置行。 */
  const firstNavMatch: Category | null =
    fixedTop[0]?.id ??
    engineMatches[0] ??
    (customAcpVisible ? ACP_MANIFEST.id : null) ??
    (categoryVisible('engines') ? 'engines' : null) ??
    fixedAfterEngines[0]?.id ??
    toolMatches[0]?.id ??
    (categoryVisible('tools') ? 'tools' : null) ??
    fixedBottom[0]?.id ??
    null;
  const anyNavMatch =
    fixedTop.length > 0 ||
    fixedAfterEngines.length > 0 ||
    fixedBottom.length > 0 ||
    enginesGroupVisible ||
    toolsGroupVisible;
  const navBtnCls = (active: boolean): string =>
    `relative mb-0.5 flex w-full items-center gap-2.5 rounded-lg px-1 py-1.5 text-ui transition ${active ? 'font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
    }`;

  return (
    <div className={`absolute inset-0 ${Z_CLASS.shellOverlay} flex bg-bg-canvas ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
      {/* 分类导航 — 宽度与侧栏一致（消除进出横向跳动） */}
      <aside style={{ width: sidebarWidth }} className="relative flex shrink-0 flex-col overflow-hidden">
        <div className="flex shrink-0 flex-col px-3 pt-2.5">
          <button onClick={close} className="mb-3 flex items-center gap-2 rounded-lg px-1 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
            <ArrowLeft size={15} /> {t('back')}
          </button>
            {/* 设置搜索 — 放大镜对齐首列轴线（23.5px），文本对齐左缘（41px）；
                按分类+词条过滤。Esc 在框内优先清空。 */}
            <div className="relative mb-3">
              <Search size={15} className="pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 text-ink-faint" />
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
                className="w-full rounded-lg border border-line bg-bg-panel py-1.5 pl-[29px] pr-7 text-ui outline-none transition placeholder:text-ink-faint focus:border-accent"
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
              <Tip key={id} content={t('engineNotInstalledHint')} disabled={installed}>
              <button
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
          {customAcpVisible && (
            <button
              ref={(el) => { navRefs.current[ACP_MANIFEST.id] = el; }}
              onClick={() => setCategory(ACP_MANIFEST.id)}
              className={`${navBtnCls(category === ACP_MANIFEST.id)} pl-[29px]`}
            >
              <EngineIcon engine={ACP_MANIFEST.id} size={14} />
              <span className="min-w-0 flex-1 truncate text-left">{t('customAcpSection')}</span>
              {(compatByEngine?.[ACP_MANIFEST.id]?.length ?? 0) > 0 && (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
              )}
              {enabledCustomAcpCount > 0 && (
                <span className="shrink-0 rounded bg-accent/15 px-1.5 text-[10px] font-medium tabular-nums text-accent">
                  {enabledCustomAcpCount}
                </span>
              )}
            </button>
          )}
          </>
          )}
          {fixedAfterEngines.length > 0 && <div className="mt-2" />}
          {fixedAfterEngines.map((c) => (
            <button key={c.id} ref={(el) => { navRefs.current[c.id] = el; }} onClick={() => setCategory(c.id)} className={navBtnCls(category === c.id)}>
              {c.icon} {t(c.key)}
            </button>
          ))}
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
          <div className="mx-auto max-w-4xl px-8 pb-8 pt-[17px]">
            <h1 data-settings-title className="mb-6 text-xl font-semibold leading-7">{categoryLabel(category)}</h1>
            <div ref={settingsPaneRef}>
            {category === 'general' && <GeneralPane settings={settings} commit={commit} />}
            {category === 'appearance' && <AppearancePane settings={settings} commit={commit} />}
            {category === 'permissions' && <PermissionsPane settings={settings} commit={commit} />}
            {category === 'storage' && <StoragePane settings={settings} commit={commit} />}
            {category === 'pricing' && <PricingPane settings={settings} commit={commit} />}
            {category === 'tools' && <ToolsOverviewPane onOpenTool={setCategory} />}
            {isTool(category) && <ToolPane tool={category} settings={settings} commit={commit} searchQuery={settingsQuery} />}
            {category === 'engines' && <EnginesOverviewPane settings={settings} commit={commit} onOpenEngine={setCategory} />}
            {isEngine(category) && <EnginePane engine={category} />}
            {isCustomAcpCategory(category) && <SettingsCustomAcp />}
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

function GeneralPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [loginItem, setLoginItem] = useState<{ supported: boolean; enabled: boolean; queryFailed?: boolean } | null>(null);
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
  const contextMenuHint = !contextMenu?.supported
    ? undefined
    : contextMenu.platform === 'win32'
      ? t('settingsContextMenuHintWindows')
      : contextMenu.platform === 'darwin'
        ? t('settingsContextMenuHintDarwin')
        : contextMenu.platform
          ? t('settingsContextMenuHintLinux')
          : undefined;
  const contextMenuStatus =
    contextMenu && (!contextMenu.supported || contextMenu.readOnly || contextMenu.pathMismatch || contextMenu.queryFailed || contextMenu.backendLabel) ? (
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-faint">
        {!contextMenu.supported && <span>{t('settingsContextMenuNotSupported')}</span>}
        {contextMenu.supported && contextMenu.backendLabel && (
          <span>{t('settingsContextMenuActiveOn').replace('{backend}', contextMenu.backendLabel)}</span>
        )}
        {contextMenu.supported && contextMenu.readOnly === true && <span>{t('settingsContextMenuDevMode')}</span>}
        {contextMenu.pathMismatch && (
          <span className="inline-flex items-center gap-1 rounded-md bg-warn/10 px-2 py-0.5 text-warn">
            <CircleAlert size={12} className="shrink-0" />
            {t('settingsContextMenuMismatch')}
          </span>
        )}
        {contextMenu.queryFailed && (
          <span className="inline-flex items-center gap-1 rounded-md bg-warn/10 px-2 py-0.5 text-warn">
            <CircleAlert size={12} className="shrink-0" />
            {t('settingsContextMenuQueryFailed')}
          </span>
        )}
      </div>
    ) : undefined;

  return (
    <div className="space-y-4">
      <SettingGroup>
        <SettingRow label={t('language')}>
          <Segmented
            value={settings.language}
            options={[
              { id: 'zh', label: t('langZh') },
              { id: 'en', label: t('langEn') },
            ]}
            onChange={(language) => commit({ language: language as AppSettings['language'] })}
          />
        </SettingRow>
        <SettingRow label={t('sendKey')}>
          <Segmented
            value={settings.sendKey}
            options={[
              { id: 'enter', label: t('sendEnter') },
              { id: 'ctrl-enter', label: t('sendCtrlEnter') },
            ]}
            onChange={(sendKey) => commit({ sendKey: sendKey as AppSettings['sendKey'] })}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup>
        {navigator.userAgent.includes('Windows') && (
          <SettingRow label={t('closeBehavior')}>
            <Segmented
              value={settings.closeBehavior ?? 'tray'}
              options={[
                { id: 'tray', label: t('closeToTray') },
                { id: 'quit', label: t('closeQuit') },
              ]}
              onChange={(closeBehavior) => commit({ closeBehavior: closeBehavior as AppSettings['closeBehavior'] })}
            />
          </SettingRow>
        )}
        <SettingRow
          label={t('settingsOpenAtLogin')}
          hint={t('settingsOpenAtLoginHint')}
          status={loginItem?.queryFailed ? <span className="text-[11px] text-warn">{t('settingsOpenAtLoginQueryFailed')}</span> : undefined}
        >
          <Toggle
            checked={settings.openAtLogin === true && (loginItem?.queryFailed === true || loginItem?.enabled === true)}
            disabled={!loginItem?.supported || loginItemBusy}
            onChange={(v) => {
              setLoginItemBusy(true);
              void window.cyberslots
                .appLoginItemSet(v)
                .then((r) => {
                  setLoginItem(r);
                  if (!r.queryFailed && r.enabled !== (settings.openAtLogin === true)) commit({ openAtLogin: r.enabled });
                })
                .catch(async () => {
                  try {
                    const current = await window.cyberslots.appLoginItemGet();
                    setLoginItem({ ...current, queryFailed: true });
                  } catch {
                    setLoginItem((current) => current ? { ...current, queryFailed: true } : current);
                  }
                })
                .finally(() => setLoginItemBusy(false));
            }}
          />
        </SettingRow>
        <SettingRow label={t('settingsContextMenu')} hint={contextMenuHint} status={contextMenuStatus}>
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
        </SettingRow>
        <SettingRow label={t('folderPickerMode')} hint={t('folderPickerModeHint')}>
          <Segmented
            value={settings.folderPickerMode ?? 'builtin'}
            options={[
              { id: 'builtin', label: t('folderPickerBuiltin') },
              { id: 'native', label: t('folderPickerNative') },
            ]}
            onChange={(mode) => commit({ folderPickerMode: mode as AppSettings['folderPickerMode'] })}
          />
        </SettingRow>
        <SettingRow label={t('folderPickerStart')} hint={t('folderPickerStartHint')}>
          <Segmented
            value={settings.folderPickerStart ?? 'home'}
            options={[
              { id: 'home', label: t('folderPickerStartHome') },
              { id: 'roots', label: t('folderPickerStartRoots') },
            ]}
            onChange={(start) => commit({ folderPickerStart: start as AppSettings['folderPickerStart'] })}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup>
        <SettingRow label={t('engineWireRuntime')} hint={t('engineWireRuntimeHint')}>
          <Toggle
            checked={settings.engineWireRuntime === true}
            onChange={(v) => commit({ engineWireRuntime: v })}
          />
        </SettingRow>
        <SettingRow label={t('engineTurnTimeout')} hint={t('engineTurnTimeoutHint')}>
          <input
            value={timeoutDraft}
            inputMode="numeric"
            onChange={(e) => setTimeoutDraft(e.target.value)}
            onBlur={saveTimeout}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
          />
        </SettingRow>
        <SettingRow
          label={t('errorRetry')}
          hint={t('errorRetryHint')}
          extra={
            retry.enabled ? (
              <div className="space-y-3">
                <div className="grid max-w-md grid-cols-2 gap-3">
                  <label className="text-xs text-ink-soft">
                    {t('errorRetryAttempts')}
                    <input
                      value={retryAttemptsDraft}
                      inputMode="numeric"
                      onChange={(e) => setRetryAttemptsDraft(e.target.value)}
                      onBlur={saveRetryAttempts}
                      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                      className="mt-1 w-full rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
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
                      className="mt-1 w-full rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
                    />
                  </label>
                </div>
                <div className="flex max-w-md flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-ink-soft">{t('errorRetryRateLimitPolicy')}</div>
                    <div className="mt-0.5 text-[11px] text-ink-faint">{t('errorRetryRateLimitPolicyHint')}</div>
                  </div>
                  <Segmented
                    small
                    value={retry.rateLimitPolicy ?? 'delay'}
                    options={[
                      { id: 'delay', label: t('errorRetryRateLimitDelay') },
                      { id: 'never', label: t('errorRetryRateLimitNever') },
                    ]}
                    onChange={(rateLimitPolicy) =>
                      commit({ errorRetry: { ...retry, rateLimitPolicy: rateLimitPolicy as 'delay' | 'never' } })
                    }
                  />
                </div>
              </div>
            ) : undefined
          }
        >
          <Toggle checked={retry.enabled} onChange={(enabled) => commit({ errorRetry: { ...retry, enabled } })} />
        </SettingRow>
        <SettingRow
          label={t('deviceAlertTitle')}
          hint={t('deviceAlertHint')}
          extra={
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
                    className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1 pr-8 font-mono text-ui outline-none"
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
                    className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1 pr-8 font-mono text-ui outline-none"
                  />
                  <span className="pointer-events-none absolute right-2.5 text-xs text-ink-faint">s</span>
                </div>
              </label>
            </div>
          }
        />
      </SettingGroup>

      <SettingGroup>
        <SettingRow label={t('htmlPreviewEnabled')} hint={t('htmlPreviewEnabledHint')}>
          <Toggle
            checked={settings.htmlPreviewEnabled !== false}
            onChange={(htmlPreviewEnabled) => commit({ htmlPreviewEnabled })}
          />
        </SettingRow>
        <SettingRow label={t('htmlPreviewExternalResources')} hint={t('htmlPreviewExternalResourcesHint')}>
          <Toggle
            checked={settings.htmlPreviewExternalResources === true}
            onChange={(htmlPreviewExternalResources) => commit({ htmlPreviewExternalResources })}
          />
        </SettingRow>
      </SettingGroup>
    </div>
  );
}

/** 存储 — 数据目录（userData 落盘位置）+ 程序日志（logs 落盘位置与入口）。 */
function StoragePane({ settings, commit }: PaneProps): JSX.Element {
  return (
    <div className="space-y-4">
      <StorageUsageCard />
      <DataDirCard />
      <LogsCard settings={settings} commit={commit} />
    </div>
  );
}

/** 权限 — 默认权限模式 / 工作区信任 / 敏感目录权限（从通用页移入独立菜单）。 */
function PermissionsPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-6">
      <SettingGroup>
        <SettingRow label={t('defaultPlanMode')} hint={t('defaultPlanModeHint')}>
          <Segmented
            value={settings.defaultPlanMode ? 'plan' : 'agent'}
            options={[
              { id: 'agent', label: t('modeAgent') },
              { id: 'plan', label: t('modePlan') },
            ]}
            onChange={(v) => commit({ defaultPlanMode: v === 'plan' })}
          />
        </SettingRow>
        <SettingRow label={t('defaultPermMode')} hint={t('defaultPermModeHint')}>
          <Segmented
            value={settings.defaultPermissionMode}
            options={[
              { id: 'default', label: t('permManual') },
              { id: 'auto', label: t('permAuto') },
              { id: 'yolo', label: t('permYolo') },
            ]}
            onChange={(defaultPermissionMode) => commit({ defaultPermissionMode: defaultPermissionMode as AppSettings['defaultPermissionMode'] })}
          />
        </SettingRow>
        <SettingRow label={t('workspaceAutoTrustLabel')} hint={t('workspaceAutoTrustHint')}>
          <Toggle checked={settings.workspaceAutoTrust} onChange={(v) => commit({ workspaceAutoTrust: v })} />
        </SettingRow>
      </SettingGroup>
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
      </Section>
    </div>
  );
}

/** 工具子页路由 — 每工具一个独立设置页（原 ToolsPane 拆开，避免单页过长）。 */
function ToolPane({ tool, settings, commit, searchQuery }: { tool: ToolId; searchQuery?: string } & PaneProps): JSX.Element {
  switch (tool) {
    case 'tool-browser':
      return <BrowserDesktopSection settings={settings} commit={commit} />;
    case 'tool-webbrowser':
      return <WebBrowserSection settings={settings} commit={commit} />;
    case 'tool-documents':
      return <DocumentsSection settings={settings} commit={commit} />;
    case 'tool-prompts':
      return <SettingsPromptsSection />;
    case 'tool-mcp':
      return <McpServersSection settings={settings} commit={commit} />;
    case 'tool-skills':
      return <SkillsSection settings={settings} commit={commit} />;
    case 'tool-xagent':
      // 跨引擎子代理（XAgent）与跨对话互读/派发（SessionLink）同属「让 AI 调度别的执行体」，同页上下排。
      return (
        <>
          <XAgentSection settings={settings} commit={commit} />
          <SessionLinkSection settings={settings} commit={commit} />
        </>
      );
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
      return <RemoteSection settings={settings} commit={commit} searchQuery={searchQuery} />;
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
  // 全自动精确源站白名单草稿：同 navWhitelist 模式（blur/Enter 提交）。
  const autoWhitelist = (settings.browserUse.automationWhitelist ?? []).join(', ');
  const [autoWhitelistDraft, setAutoWhitelistDraft] = useState(autoWhitelist);
  useEffect(() => setAutoWhitelistDraft(autoWhitelist), [autoWhitelist]);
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
  const commitAutoWhitelist = (): void => {
    const seen = new Set<string>();
    const next: string[] = [];
    for (const raw of autoWhitelistDraft.split(',')) {
      const s = raw.trim().toLowerCase();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      next.push(s);
      if (next.length >= 50) break;
    }
    if (next.join(', ') === autoWhitelist) return;
    commit({ browserUse: { ...settings.browserUse, automationWhitelist: next } });
  };
  const applyLocalDevAutoPreset = (): void => {
    const existing = settings.browserUse.automationWhitelist ?? [];
    const merged = Array.from(new Set([...existing, ...BROWSER_LOCAL_DEV_WHITELIST_PRESET])).slice(0, 50);
    setAutoWhitelistDraft(merged.join(', '));
    commit({ browserUse: { ...settings.browserUse, automationWhitelist: merged } });
  };
  const handleAutomationLevelChange = (v: string): void => {
    const level: BrowserAutomationLevel = v === 'whitelist' || v === 'all' ? v : 'off';
    if (level === 'all' && settings.browserUse.automationLevel !== 'all') {
      void window.cyberslots
        .browserAutomationConfirmAll()
        .then((updated) => {
          useChatStore.setState({ settings: updated });
        })
        .catch(() => undefined);
      return;
    }
    commit({ browserUse: { ...settings.browserUse, automationLevel: level } });
  };
    const bu = settings.browserUse;
  return (
    <div className="space-y-6">
      <Section title={t('browserUseSection')}>
        <SettingGroup>
          <SettingRow label={t('browserUseLabel')} hint={t('browserUseHint')}>
            <Toggle checked={settings.browserUse.enabled} onChange={(v) => commit({ browserUse: { ...settings.browserUse, enabled: v } })} />
          </SettingRow>
          <SettingRow
            label={t('browserUseModeLabel')}
            hint={bu.mode === 'builtin' ? `${t('browserUseModeHint')} · ${t('browserUseModeBuiltinHint')}` : t('browserUseModeHint')}
            extra={
              bu.mode === 'everyday' ? (
                <p className="text-[11px] leading-5 text-ink-faint">{t('browserUseModeEverydaySteps')}</p>
              ) : bu.mode !== 'builtin' ? (
                <p className="text-[11px] leading-5 text-ink-faint">{t('browserUseModeManagedHint')}</p>
              ) : undefined
            }
          >
            <Select
              value={bu.mode === 'everyday' ? 'everyday' : bu.mode === 'builtin' ? 'builtin' : 'managed'}
              onChange={(v) => commit({ browserUse: { ...bu, mode: v === 'everyday' ? 'everyday' : v === 'builtin' ? 'builtin' : 'managed' } })}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="managed">{t('browserUseModeManaged')}</option>
              <option value="everyday">{t('browserUseModeEveryday')}</option>
              <option value="builtin">{t('browserUseModeBuiltin')}</option>
            </Select>
          </SettingRow>
          {bu.mode === 'builtin' && (
            <>
              <SettingRow label={t('browserUseAgentTabsLabel')} hint={t('browserUseAgentTabsHint')}>
                <Toggle checked={bu.agentTabs} onChange={(v) => commit({ browserUse: { ...bu, agentTabs: v } })} />
              </SettingRow>
              <SettingRow label={t('browserUseDevtoolsReadPolicyLabel')} hint={t('browserUseDevtoolsReadPolicyHint')}>
                <Select
                  value={bu.devtoolsReadPolicy}
                  onChange={(v) => commit({ browserUse: { ...bu, devtoolsReadPolicy: v === 'session' ? 'session' : v === 'off' ? 'off' : 'ask' } })}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
                >
                  <option value="ask">{t('browserUseDevtoolsReadAsk')}</option>
                  <option value="session">{t('browserUseDevtoolsReadSession')}</option>
                  <option value="off">{t('browserUseDevtoolsReadOff')}</option>
                </Select>
              </SettingRow>
            </>
          )}
          <SettingRow label={t('browserUseWarmStartLabel')} hint={t('browserUseWarmStartHint')}>
            <Toggle checked={bu.warmStart} onChange={(v) => commit({ browserUse: { ...bu, warmStart: v } })} />
          </SettingRow>
          <SettingRow label={t('browserUseToolProfileLabel')} hint={t('browserUseToolProfileHint')}>
            <Select
              value={bu.toolProfile === 'core' || bu.toolProfile === 'testing' ? bu.toolProfile : 'full'}
              onChange={(v) =>
                commit({
                  browserUse: {
                    ...bu,
                    toolProfile: v === 'core' || v === 'testing' ? v : 'full',
                  },
                })
              }
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="full">{t('browserUseToolProfileFull')}</option>
              <option value="testing">{t('browserUseToolProfileTesting')}</option>
              <option value="core">{t('browserUseToolProfileCore')}</option>
            </Select>
          </SettingRow>
          <SettingRow label={t('browserNavWhitelist')} hint={t('browserNavWhitelistHint')}>
            <input
              value={navDraft}
              onChange={(e) => setNavDraft(e.target.value)}
              onBlur={commitNavWhitelist}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              placeholder="*.example.com"
              className="w-64 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
          </SettingRow>
          <SettingRow label={t('browserDevtoolsWhitelist')} hint={t('browserDevtoolsWhitelistHint')}>
            <input
              value={devtoolsDraft}
              onChange={(e) => setDevtoolsDraft(e.target.value)}
              onBlur={commitDevtoolsWhitelist}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              placeholder="*.example.com"
              className="w-64 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
          </SettingRow>
          <SettingRow
            label={t('browserAutomationLevelLabel')}
            hint={t('browserAutomationLevelHint')}
            extra={
              bu.automationLevel === 'all' ? (
                <p className="text-[11px] leading-5 text-err">{t('browserAutomationLevelAllActiveHint')}</p>
              ) : undefined
            }
          >
            <Select
              value={bu.automationLevel === 'whitelist' || bu.automationLevel === 'all' ? bu.automationLevel : 'off'}
              onChange={handleAutomationLevelChange}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="off">{t('browserAutomationLevelOff')}</option>
              <option value="whitelist">{t('browserAutomationLevelWhitelist')}</option>
              <option value="all">{t('browserAutomationLevelAll')}</option>
            </Select>
          </SettingRow>
          {bu.automationLevel === 'whitelist' && (
            <SettingRow
              label={t('browserAutomationWhitelistLabel')}
              hint={t('browserAutomationWhitelistHint')}
              extra={
                <button
                  type="button"
                  onClick={applyLocalDevAutoPreset}
                  className="rounded-lg bg-bg-hover px-2.5 py-1 text-[11px] font-medium text-ink transition hover:bg-bg-input"
                >
                  {t('browserAutomationPresetLocalBtn')}
                </button>
              }
            >
              <input
                value={autoWhitelistDraft}
                onChange={(e) => setAutoWhitelistDraft(e.target.value)}
                onBlur={commitAutoWhitelist}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                placeholder="http://localhost:*"
                className="w-64 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none placeholder:text-ink-faint"
              />
            </SettingRow>
          )}
          <SettingRow label={t('computerUseLabel')} hint={t('computerUseHint')}>
            <Toggle checked={settings.computerUse} onChange={(v) => commit({ computerUse: v })} />
          </SettingRow>
          <SettingRow
            label={t('computerUseModeLabel')}
            hint={t('computerUseModeHint')}
            extra={
              settings.computerUseMode === 'background' ? (
                <p className="text-[11px] leading-5 text-ink-faint">{t('computerUseModeBgHint')}</p>
              ) : undefined
            }
          >
            <Select
              value={settings.computerUseMode === 'background' ? 'background' : 'foreground'}
              onChange={(v) => commit({ computerUseMode: v === 'background' ? 'background' : 'foreground' })}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="foreground">{t('computerUseModeForeground')}</option>
              <option value="background">{t('computerUseModeBackground')}</option>
            </Select>
          </SettingRow>
          <SettingRow label={t('controlGlowLabel')} hint={t('controlGlowHint')}>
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
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="both">{t('controlGlowBoth')}</option>
              <option value="browser">{t('controlGlowBrowser')}</option>
              <option value="computer">{t('controlGlowComputer')}</option>
              <option value="off">{t('controlGlowOff')}</option>
            </Select>
          </SettingRow>
          <SettingRow
            label={t('mcpEnginesLabel')}
            extra={
              explain ? (
                <div className="rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
                  {ENGINE_LABELS[explain]}{t('punctColon')}{t('mcpToolUnsupported')}
                </div>
              ) : undefined
            }
          >
            <div className="flex flex-wrap gap-1.5">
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
          </SettingRow>
        </SettingGroup>
      </Section>
    </div>
  );
}

/** 桌面萌宠（settings.pet）— 通知分类下的子区块。 */
function PetSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  return (
    <Section title={t('petSection')}>
      <SettingGroup>
        <SettingRow label={t('petSection')}>
          <Segmented
            value={settings.pet}
            options={[
              { id: 'off', label: t('petOff') },
              { id: 'desktop', label: t('petDesktop') },
              { id: 'overlay', label: t('petOverlay') },
            ]}
            onChange={(v) => commit({ pet: v as AppSettings['pet'] })}
          />
        </SettingRow>
      </SettingGroup>
    </Section>
  );
}

/** 轻量辅助模型（settings.titleGen）— 独立设置子页，从通用页移入工具分组。用于自动生成会话标题与审批弹窗脚本意图/风险解读。 */
function TitleGenSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const titleGen = settings.titleGen ?? { mode: 'program', baseUrl: '', apiKey: '', model: '' };
  const patchTitleGen = (p: Partial<TitleGenSettings>): void => commit({ titleGen: { ...titleGen, ...p } });
  return (
    <Section title={t('titleGen')}>
      <SettingGroup>
        <SettingRow
          label={t('titleGen')}
          hint={t('titleGenHint')}
          extra={
            titleGen.mode === 'ai' ? (
              <div className="space-y-2">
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
            ) : undefined
          }
        >
          <Segmented
            value={titleGen.mode}
            options={[
              { id: 'program', label: t('titleGenProgram') },
              { id: 'ai', label: t('titleGenAi') },
            ]}
            onChange={(mode) => patchTitleGen({ mode: mode as TitleGenSettings['mode'] })}
          />
        </SettingRow>
      </SettingGroup>
    </Section>
  );
}

/** Worktree 隔离 — 合流面板「让 AI 提交 / 让 AI 解决冲突」的指令模板覆盖。 */
function WorktreePromptsSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const prompts = settings.worktreePrompts ?? {};
  const patchPrompts = (p: Partial<NonNullable<AppSettings['worktreePrompts']>>): void =>
    commit({ worktreePrompts: { ...prompts, ...p } });
  const textareaCls =
    'mt-1.5 w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] leading-5 text-ink-soft outline-none transition focus:border-accent placeholder:text-ink-faint';
  return (
    <Section title={t('settingsToolWorktree')}>
      <SettingGroup>
        <div data-settings-row data-settings-hint={t('worktreePromptCommitHint')} className="group/row px-4 py-3">
          <div className="flex items-center gap-1 text-ui font-medium">
            <span>{t('worktreePromptCommitLabel')}</span>
            <SettingInfoTip content={t('worktreePromptCommitHint')} />
          </div>
          <textarea
            value={prompts.commit ?? ''}
            onChange={(e) => patchPrompts({ commit: e.target.value || undefined })}
            rows={3}
            className={textareaCls}
          />
        </div>
        <div data-settings-row data-settings-hint={t('worktreePromptConflictHint')} className="group/row px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 text-ui font-medium">
              <span>{t('worktreePromptConflictLabel')}</span>
              <SettingInfoTip content={t('worktreePromptConflictHint')} />
            </div>
            <button
              onClick={() => commit({ worktreePrompts: {} })}
              className="text-[11px] text-ink-soft transition hover:text-ink"
            >
              {t('worktreePromptReset')}
            </button>
          </div>
          <textarea
            value={prompts.conflictResolve ?? ''}
            onChange={(e) => patchPrompts({ conflictResolve: e.target.value || undefined })}
            rows={3}
            className={textareaCls}
          />
        </div>
      </SettingGroup>
    </Section>
  );
}

// ----------------------------------------------------------------- engines
// 引擎总览：支持的引擎清单（安装态/版本/简介，点击进入子页）+
// 引擎总体配置（展示顺序）+ 跨引擎兼容性诊断。

function EnginesOverviewPane({ commit, onOpenEngine }: PaneProps & { onOpenEngine: (id: EngineId) => void }): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const availability = useChatStore((s) => s.engineAvailability);
  // 订阅胜出快照单槽：本页的 force/非 force 刷新都可能被更晚的请求超越，
  // 旧实现只认「自己那次没被超越」→ 被超越时整页停在「读取配置中」。
  const snap = useEngineConfigsSnapshot();

  useEffect(() => {
    void refreshEngineConfigsTracked().catch(() => undefined);
  }, [refreshEngineConfigsTracked]);

  const statusOf = useCallback(
    (id: EngineId): { installed?: boolean; version?: string } => {
      if (!snap) return { installed: availability?.[id] };
      return engineCliReadingFromSnapshot(snap, id);
    },
    [snap, availability],
  );

  return (
    <div className="space-y-7">
      <EngineCliVersionSection
        title={t('supportedEngines')}
        hint={t('engineOrderHint')}
        order={engineOrder}
        onOrderCommit={(next) => void commit({ engineOrder: next })}
        onOpenEngine={onOpenEngine}
        statusOf={statusOf}
      />
      {/* 跨引擎视角的兼容性诊断总卡（各引擎子页内另有单引擎过滤视图） */}
      <CompatAuditCard />
    </div>
  );
}

/** 子代理卡映射表：能力级别 → 卡片渲染器（表驱动，禁止再写逐引擎分支）。
 *  新增 unified 级引擎须先提供专属卡并登记进 SUBAGENT_CAPABILITIES。
 *  `ctx.snap` 是本页刚读到的引擎配置快照：unified 卡用它把 kimi 模型按 config.toml 的
 *  provider 分组（与赛马/引擎默认同一份 `enumerateEngineModelOptions`），不必再起一个 hook。 */
const SUBAGENT_CARD: Partial<
  Record<SubagentCapabilityLevel, (engine: EngineId, ctx: { snap: EngineConfigsSnapshot | null }) => JSX.Element>
> = {
  'per-role': (engine) => <SubagentRolesCard key={engine} engine={engine} />,
  unified: (_engine, ctx) => <KimiSubagentCard snap={ctx.snap} />,
};

/** 引擎只读配置卡映射表（按 manifest.modelCatalogSource 分派，避免 JSX 链式引擎比较）。 */
const SNAPSHOT_CONFIG_CARDS: Partial<
  Record<EngineModelCatalogSource, (snap: EngineConfigsSnapshot) => JSX.Element>
> = {
  'codex-config': (s) => <CodexConfigCard snap={s.codex} />,
  'kimi-catalog': (s) => <KimiConfigCard snap={s.kimi} />,
  'opencode-catalog': (s) => <OpencodeConfigCard snap={s.opencode} />,
  'omp-catalog': (s) => <OmpConfigCard snap={s['omp']} />,
  'claude-aliases': (s) => <ClaudeConfigCard snap={s.claude} />,
  'dsh-catalog': (s) => <DshConfigCard snap={s.dsh} />,
};

// 每引擎一个子页：只读展示 CLI 自己的配置（本程序永不写入）+ 该引擎的
// 兼容性诊断。未安装时卡片自带安装指引（导航只置灰不禁点）。

function EnginePane({ engine }: { engine: EngineId }): JSX.Element {
  const t = useT();
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const reloadCatalog = useEngineCatalogReload(engine);
  // 订阅胜出快照单槽（force 请求互相超越时旧实现只认自己那次，整页会停在「读取配置中」）。
  const snap = useEngineConfigsSnapshot();
  // ↻ 刷新进行中 — 图标按钮 busy 态换 BrandSpinner（完成即停，回到 ↻）。
  const [reloadBusy, setReloadBusy] = useState(false);

  // ↻ 一次点击同时刷新本页快照与全局 codex 目录/默认档（同一次读取，天然一致）；
  // 显式点击时传 force 跳过短 TTL 与 5min 运行时探针缓存（确保 Keyring 登出/改配置立即可见）并强拉当前引擎目录；
  // 切页自动刷新不强拉，复用缓存避免每次切任意引擎 Tab 都白跑 CLI。
  const reload = (forceCatalog?: boolean): void => {
    setReloadBusy(true);
    const jobs: Promise<unknown>[] = [refreshEngineConfigsTracked(!!forceCatalog)];
    if (forceCatalog) jobs.push(reloadCatalog(true));
    void Promise.allSettled(jobs).then(() => setReloadBusy(false));
  };
  // 切换引擎子页时重读一次 — 配置文件是磁盘上的活物。
  useEffect(() => reload(), [engine]);

  // 子代理卡映射表驱动（能力级别单一真源）；未注册能力的引擎（dsh）不渲染。
  const subagentCard = SUBAGENT_CARD[subagentCapability(engine)?.level ?? 'none'];
  const catalogSource = engineManifest(engine)?.modelCatalogSource;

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

      {/* 本程序侧每引擎新会话默认（模型/思考深度）。 */}
      <EngineDefaultsCard engine={engine} />
      {subagentCard?.(engine, { snap })}

      {!snap ? (
        <div className="flex flex-col items-center gap-2 py-8 text-ui text-ink-faint">
          {/* 面板内容区级等待按规范用 BrandHero（原来只有一个纯文字…） */}
          <BrandHero size={48} />
          {t('setReadingConfig')}
        </div>
      ) : (
        <>
          {catalogSource ? SNAPSHOT_CONFIG_CARDS[catalogSource]?.(snap) : null}
          {catalogSource ? ENGINE_CONFIG_CARDS[catalogSource]?.(snap, () => undefined) : null}
          <EngineModelVisibility key={engine} engine={engine} />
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
const SYS_PROMPT_HINT_KEY: Record<SystemPromptInjectionKind, MsgKey> = {
  developer: 'engineSystemPromptCodex',
  'context-seed': 'engineSystemPromptContextSeed',
  append: 'engineSystemPromptAppend',
};

export function sysPromptHintKey(engine: EngineId): MsgKey {
  return SYS_PROMPT_HINT_KEY[engineSystemPromptInjection(engine)];
}

function EngineDefaultsCard({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const singleEngineScope = useMemo(() => [engine] as const, [engine]);
  const { effectiveModelOptions, defaultModel, defaultEffort, effortOptions, modelKnown, dshCatalog } = useEngineCatalogs(true, singleEngineScope);
  const dshCatalogLoading = useChatStore((s) => s.dshCatalogLoading);
  const def = settings?.engineDefaults?.[engine] ?? {};
  // dsh 目录冷启动拉取在途（dsh web spawn 可达十几秒）——显「读取中」并禁用，防误判永远拉不到。
  const dshPending = engineUsesDshCatalog(engine) && dshCatalogLoading && !(dshCatalog && !dshCatalog.error && (dshCatalog.models?.length ?? 0) > 0);
  // 直接显示实际生效的默认模型（无「跟随引擎默认」哨兵）；默认值不可解析时保留空值清除入口，
  // 被隐藏的当前模型仍保留完整展示名与 group/groupLabel（3A）。
  const baseModelItems = effectiveModelOptions(engine, { current: def.modelId });
  const baseModelValues = baseModelItems.map((item) => item.value);
  const canonicalDefaultModelId = canonicalizeEngineModelId(engine, defaultModel(engine), baseModelValues);
  const hasCatalogDefault = Boolean(canonicalDefaultModelId && baseModelItems.some((item) => item.value === canonicalDefaultModelId));
  const canonicalModelId = canonicalizeEngineModelId(engine, def.modelId ?? '', baseModelValues);
  const effectiveModelId = canonicalModelId || (hasCatalogDefault ? canonicalDefaultModelId : '');
  const modelItems = dshPending
    ? [{ value: '', label: t('dshCatalogLoading') }]
    : hasCatalogDefault
      ? baseModelItems
      : [{ value: '', label: isCustomAcpEngine(engine) ? t('customAcpCliDefaultModel') : '—' }, ...baseModelItems];
  // 思考档统一经契约 734 单一真源 resolveEngineTargetDefaults 解析（陈旧档位自动钳位/回落，不冒充有效值）。
  const resolvedTarget = resolveEngineTargetDefaults({
    target: { modelId: canonicalModelId || undefined, effort: def.effort },
    ...(hasCatalogDefault ? { engineDefaults: { modelId: canonicalDefaultModelId }, catalogDefaultModelId: canonicalDefaultModelId } : {}),
    canonicalizeModelId: (id) => canonicalizeEngineModelId(engine, id, baseModelValues),
    effortsForModel: (id) => (id ? effortOptions(engine, id) : []),
    catalogDefaultEffortForModel: (id) => (id ? defaultEffort(engine, id) : undefined),
    catalogKnown: baseModelItems.length > 0,
    modelEffortsKnown: (id) => (id ? modelKnown(engine, id) : false),
    unknownEffortPolicy: 'fallback-when-supported',
  });
  const effortChoices = resolvedTarget.efforts;
  const resolvedDefaultEffort = resolvedTarget.defaultEffort;
  const effectiveEffort = resolvedTarget.effectiveEffort ?? '';
  // 未配置时的「实际会用什么」：剔除仅限 chat 会话的预设后再取 isDefault 项（实测 = standard）。
  // 胶囊直接把它作为选中项，故不再需要「跟随默认」这种含糊文案。
  const defaultPresetCandidates = filterDshPresetsForContext(dshCatalog?.presets, false);
  const dshDefaultPreset = defaultPresetCandidates.find((p) => p.isDefault) ?? defaultPresetCandidates[0];
  const selectedPresetId =
    def.agentPreset && defaultPresetCandidates.some((p) => p.id === def.agentPreset)
      ? def.agentPreset
      : (dshDefaultPreset?.id ?? '');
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
    <div data-settings-row data-settings-hint={t('engineDefaultHint')} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3">
      <div className="mb-2.5 flex items-center gap-1.5">
        <Settings2 size={14} className="shrink-0 text-ink-faint" />
        <span className="text-[13px] font-semibold">{t('engineDefaultTitle')}</span>
        <SettingInfoTip content={t('engineDefaultHint')} />
      </div>
      <div className="space-y-2.5">
        <label className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-[12px] text-ink-soft">{t('model')}</span>
          <Select
            value={effectiveModelId}
            onChange={(v) => {
              const normalized = hasCatalogDefault && v === canonicalDefaultModelId ? '' : v;
              // 同值 guard 必须同时核对原始 def.modelId：允许清掉「显式等于默认值」的冗余覆写。
              if (v === effectiveModelId && normalized === (def.modelId?.trim() ?? '')) return;
              patch({
                modelId: normalized,
                effort: '',
              });
            }}
            disabled={dshPending}
            items={modelItems}
            searchPlaceholder={t('ocSearchModel')}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:cursor-default disabled:opacity-40"
          />
        </label>
        {(() => {
          const catalogSource = engineManifest(engine)?.modelCatalogSource;
          return catalogSource ? ENGINE_DEFAULTS_HINTS[catalogSource]?.() : null;
        })()}
        <label className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-[12px] text-ink-soft">{t('effort')}</span>
          <Select
            value={dshPending ? '' : effectiveEffort}
            onChange={(v) => {
              const normalized = resolvedDefaultEffort && v === resolvedDefaultEffort ? '' : v;
              if (v === effectiveEffort && normalized === (def.effort?.trim() ?? '')) return;
              patch({ effort: normalized });
            }}
            disabled={dshPending || !effortChoices.length}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:cursor-default disabled:opacity-40"
          >
            {dshPending || !effortChoices.length || !effectiveEffort ? (
              <option value="">{dshPending ? t('dshCatalogLoading') : '—'}</option>
            ) : null}
            {!dshPending &&
              effortChoices.map((e) => (
                <option key={e} value={e}>
                  {effortLabel(e)}
                </option>
              ))}
          </Select>
        </label>
        {/* dsh 专属：agent preset（标准/极简/…）。仅 dsh 渲染 —— 其余引擎无此概念。
            用滑动胶囊（与设置页其它枚举项、新建页引擎选择同款），而非下拉：
            模式是「会话身份」且档位少，胶囊能一眼看全并可直点。 */}
        {engineSupportsAgentPreset(engine) && (
          <>
            {defaultPresetCandidates.length > 0 && (
              <div className="flex items-start gap-2">
                <span className="w-24 shrink-0 pt-1.5 text-[12px] text-ink-soft">{t('agentPreset')}</span>
                <div className="min-w-0 flex-1">
                  <Segmented
                    value={selectedPresetId}
                    options={defaultPresetCandidates.map((p) => ({ id: p.id, label: dshPresetLabel(p, lang) }))}
                    onChange={(id) => patch({ agentPreset: id })}
                  />
                  {/* 选中项的一句话描述：dsh 内置四档在 roster 里没有 name/description，
                      不显示这行用户就只看到「ptc / cordis」两个词。 */}
                  {(() => {
                    const sel = defaultPresetCandidates.find((p) => p.id === selectedPresetId);
                    const desc = sel ? dshPresetDisplay(sel, lang).description : undefined;
                    return desc ? <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{desc}</p> : null;
                  })()}
                  <p className="mt-1.5 text-[11px] leading-4 text-ink-faint">{t('agentPresetLocked')}</p>
                </div>
              </div>
            )}
            {dshCatalog?.presetsDegraded && (
              <p className="pl-26 text-[11px] leading-4 text-warn">{t('agentPresetDegraded')}</p>
            )}
            {/* dsh 宿主不可用：显式告知（此前静默 —— 目录为空则模式行整段不渲染，
                用户只看到「控件不见了」）。与新建页同一条文案键。 */}
            {dshCatalog?.error && (
              <p className="pl-26 text-[11px] leading-4 text-warn">{t('dshUnavailable', { reason: dshCatalog.error })}</p>
            )}
          </>
        )}
        <label className="group/row flex items-start gap-2">
          <span className="flex w-24 shrink-0 items-center gap-1 pt-2 text-[12px] text-ink-soft">
            <span>{t('engineSystemPrompt')}</span>
            <SettingInfoTip content={sysPromptHint} />
          </span>
          <div className="min-w-0 flex-1">
            <textarea
              value={sysPromptDraft}
              onChange={(e) => setSysPromptDraft(e.target.value)}
              onBlur={() => patch({ systemPrompt: sysPromptDraft })}
              placeholder={t('engineSystemPromptPlaceholder')}
              rows={3}
              className="w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] leading-5 text-ink-soft outline-none transition focus:border-accent placeholder:text-ink-faint"
            />
          </div>
        </label>
      </div>
    </div>
  );
}

// ------------------------------------------------------------ notifications


function NotificationsPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const patch = (p: Partial<NotificationSettings>): void => {
    commit({ notifications: { ...settings.notifications, ...p } });
  };

  const rows: Array<{ key: keyof NotificationSettings; label: MsgKey }> = [
    { key: 'taskComplete', label: 'notifyTaskComplete' },
    { key: 'question', label: 'notifyQuestion' },
    { key: 'error', label: 'notifyError' },
  ];

  return (
    <SettingGroup>
      {rows.map((r) => (
        <SettingRow key={r.key} label={t(r.label)}>
          <Toggle checked={settings.notifications[r.key]} onChange={(v) => patch({ [r.key]: v })} />
        </SettingRow>
      ))}
    </SettingGroup>
  );
}

// ---------------------------------------------------------------- about
// 独立组件见 ./SettingsAboutPane.tsx

// ------------------------------------------------------------- shortcuts

/** 快捷键说明清单 — 键位静态写死，说明文字走 i18n（key 为 MsgKey）。 */
const SHORTCUT_GROUPS: Array<{ titleKey: MsgKey; items: Array<{ keys: string[]; key: MsgKey }> }> = [
  {
    titleKey: 'shortcutGroupComposer',
    items: [
      { keys: ['Ctrl+Tab', 'Shift+Tab'], key: 'shortcutModeToggle' },
      { keys: ['Ctrl+M', 'Ctrl+Shift+M'], key: 'shortcutCycleModel' },
      { keys: ['Ctrl+E', 'Ctrl+Shift+E'], key: 'shortcutCycleEffort' },
      { keys: ['Ctrl+;'], key: 'shortcutOpenPrompts' },
      { keys: ['Ctrl+S'], key: 'shortcutNewSidechat' },
      { keys: ['Ctrl+K'], key: 'shortcutCancelTurn' },
      { keys: ['Ctrl+O'], key: 'shortcutToggleVerboseTranscript' },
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
      { keys: ['Ctrl+B'], key: 'shortcutToggleWorkspaceList' },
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

const MAC_CMD_SHORTCUTS = new Set([
  'Ctrl+V',
  'Ctrl+D',
  'Ctrl+N',
  'Ctrl+,',
  'Ctrl+F',
  'Ctrl+Shift+F',
  'Ctrl+B',
  'Ctrl+L',
  'Ctrl+K',
  'Ctrl+O',
  'Ctrl+;',
]);

const MAC_CMD_BY_ACTION: Partial<Record<MsgKey, string>> = {
  shortcutToggleSidebar: 'Cmd+Shift+B',
  shortcutSaveFile: 'Cmd+S',
  shortcutSelectAllFile: 'Cmd+A',
};

function formatShortcutLabel(keyLabel: string, isMac: boolean, actionKey: MsgKey): string {
  if (!isMac) return keyLabel;
  const override = MAC_CMD_BY_ACTION[actionKey];
  if (override) return override;
  if (!MAC_CMD_SHORTCUTS.has(keyLabel)) return keyLabel;
  return keyLabel.replace(/^Ctrl\+/, 'Cmd+');
}

function ShortcutsPane(): JSX.Element {
  const t = useT();
  const isMac = window.cyberslots.platform === 'darwin';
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
                      {formatShortcutLabel(k, isMac, it.key)}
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

export { Section, Segmented, Toggle, type PaneProps } from './SettingsPrimitives';
export { ClaudeConfigCard, OmpConfigCard } from './SettingsEngineCards';
