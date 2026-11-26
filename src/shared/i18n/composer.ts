/**
 * 双端 Composer 功能区设置与 Swarm 文案（纯数据，遵守 check-reuse R2 / 契约 206）。
 */
export const composerSettingsZh = {
  composerFeatureSettingsTitle: "输入框功能区设置",
  composerFeatureSettingsHint:
    "统一配置双端输入框功能栏的显示位置与排列顺序，不再按引擎拆开配置；不支持当前会话的能力仍由输入框自动隐藏。",
  composerSettingsDeviceHintUnified:
    "电脑端与手机端各自独立保存布局偏好；直接在下方菜单与输入栏中拖拽调整位置和顺序。",
  composerSettingsResetDevice: "恢复默认",
  composerSettingsReorderHint: "拖拽可调整菜单或底栏顺序；电脑端支持在加号菜单与输入框底栏之间互相拖放",
  composerSettingsMoveUp: "上移",
  composerSettingsMoveDown: "下移",
  composerSettingsMoveLeft: "左移",
  composerSettingsMoveRight: "右移",
  composerSettingsDragReorder: "拖拽排序",
  composerSettingsPreview: "布局预览",
  composerSettingsPreviewDesktopLabel: "电脑端典型宽度（{width}px）",
  composerSettingsPreviewMobileLabel: "手机端典型宽度（{width}px）",
  composerSettingsPreviewPlus: "加号内 {n} 项",
  composerSettingsPreviewFits: "常用尺寸可完整放下当前输入框内联按钮",
  composerSettingsPreviewTight:
    "窄宽下当前共有 {total} 个内联项，其中 {collapsed} 项会先收进加号菜单",
  composerSettingsPlusMenuZone: "+ 菜单",
  composerSettingsInlineBarZone: "输入框底栏",
  composerSettingsPlusMenuEmpty: "暂无放在加号菜单里的动作，可从下方底栏拖回此处",
  composerSettingsInlineBarEmpty: "可将上方加号菜单中的动作拖入此处固定显示",
  composerSettingsMobileOptionBNote:
    "手机端所有功能入口默认收在加号菜单，减少输入栏拥挤；激活模式后仍会在输入框内显示高亮快捷图标。",
  composerSettingsFixedItem: "固定",
  composerSettingsMoveToBar: "移入输入框",
  composerSettingsMoveToMenu: "收进加号",
  composerSettingsExpandAuto: "自动",
  composerSettingsExpandMenuOnly: "仅加号",
  composerSettingsExpandModeTip:
    "自动：平时在加号菜单，超过 3 行或已展开时自动在输入框底栏显示；仅加号：始终留在加号菜单中",
  composerSettingsVoiceStatusOn: "语音麦克风：随设置开启在发送旁显示",
  composerSettingsVoiceStatusOff: "语音麦克风：语音输入关闭时隐藏",
  composerSettingsMobileShortcuts: "激活模式显示快捷图标",
  composerSettingsMobileShortcutsHint:
    "开启后，计划、目标、Swarm、Tower、赛马与跨引擎子代理在激活时额外出现在输入框内；加号菜单仍保留入口。",
  composerSettingsBrowserControl: "浏览器控制",
  composerSettingsComputerControl: "电脑控制",
  composerSettingsPlaceholderSample: "输入消息…",
  composerSettingsEngineUnsupported: "{engines} 不支持",
  composerSettingsEngineOnly: "仅 {engines}",
  composerSettingsEngineDshMode: "DSH 随会话模式",
  composerSettingsWillCollapseHint: "窄宽下将自动折叠进加号菜单",
  swarmSlashOn: "Swarm 已就绪：下条消息将以 /swarm 发送",
  swarmSlashOff: "Swarm：开启后下条消息将以 /swarm 发起协作",
  swarmModePlaceholder: "输入 Swarm 协作目标（发送时自动附带 /swarm）…",
  composerSettingsActionSwarm: "Swarm",
  composerSettingsActionTower: "Tower",
  composerSettingsActionFiles: "文件",
  composerSettingsActionPhotos: "照片",
  composerSettingsActionExpand: "放大输入框",
} as const;

export type ComposerSettingsI18nKey = keyof typeof composerSettingsZh;

export const composerSettingsEn: Record<ComposerSettingsI18nKey, string> = {
  composerFeatureSettingsTitle: "Composer action bar",
  composerFeatureSettingsHint:
    "Configure placement and order once per device instead of per engine. Actions unsupported by the active session still stay hidden.",
  composerSettingsDeviceHintUnified:
    "Desktop and mobile keep separate layout profiles. Reorder items and arrange zones directly in the preview below.",
  composerSettingsResetDevice: "Reset defaults",
  composerSettingsReorderHint:
    "Drag items to reorder; on desktop you can also drag actions between the plus menu and input bar",
  composerSettingsMoveUp: "Move up",
  composerSettingsMoveDown: "Move down",
  composerSettingsMoveLeft: "Move left",
  composerSettingsMoveRight: "Move right",
  composerSettingsDragReorder: "Drag to reorder",
  composerSettingsPreview: "Layout preview",
  composerSettingsPreviewDesktopLabel: "Typical desktop ({width}px)",
  composerSettingsPreviewMobileLabel: "Typical mobile ({width}px)",
  composerSettingsPreviewPlus: "{n} in plus menu",
  composerSettingsPreviewFits: "Current inline buttons fit at typical width",
  composerSettingsPreviewTight:
    "{total} enabled inline so {collapsed} will fold into the plus menu at narrow width",
  composerSettingsPlusMenuZone: "Plus menu",
  composerSettingsInlineBarZone: "Input bar",
  composerSettingsPlusMenuEmpty: "No optional actions in plus menu; drag items back from the bar below",
  composerSettingsInlineBarEmpty: "Drag actions from the plus menu above to pin them inline",
  composerSettingsMobileOptionBNote:
    "On mobile, actions stay in the plus menu to keep the bar clean; when enabled below, active modes show highlighted inline shortcuts.",
  composerSettingsFixedItem: "Fixed",
  composerSettingsMoveToBar: "Pin to bar",
  composerSettingsMoveToMenu: "Move to plus",
  composerSettingsExpandAuto: "Auto",
  composerSettingsExpandMenuOnly: "Plus only",
  composerSettingsExpandModeTip:
    "Auto: appears in the plus menu and inline once input exceeds 3 lines or expands; Plus only: always stays in the plus menu",
  composerSettingsVoiceStatusOn: "Voice mic: shown next to send",
  composerSettingsVoiceStatusOff: "Voice mic: hidden while speech input is off",
  composerSettingsMobileShortcuts: "Show active mode shortcuts",
  composerSettingsMobileShortcutsHint:
    "When on, Plan, Goal, Swarm, Tower, Race, and cross-engine subagents also appear inline while active; the plus menu keeps its entry.",
  composerSettingsBrowserControl: "Browser control",
  composerSettingsComputerControl: "Computer control",
  composerSettingsPlaceholderSample: "Message AI…",
  composerSettingsEngineUnsupported: "Not in {engines}",
  composerSettingsEngineOnly: "{engines} only",
  composerSettingsEngineDshMode: "DSH by session mode",
  composerSettingsWillCollapseHint: "Folds into the plus menu at narrow width",
  swarmSlashOn: "Swarm armed: next message sends as /swarm",
  swarmSlashOff: "Swarm: arm next message with /swarm",
  swarmModePlaceholder: "Describe task for Swarm (sent as /swarm)…",
  composerSettingsActionSwarm: "Swarm",
  composerSettingsActionTower: "Tower",
  composerSettingsActionFiles: "Files",
  composerSettingsActionPhotos: "Photos",
  composerSettingsActionExpand: "Expand input",
};
