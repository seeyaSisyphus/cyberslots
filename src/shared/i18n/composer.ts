/**
 * 双端 Composer 功能区设置与 Swarm 文案（纯数据，遵守 check-reuse R2 / 契约 206）。
 */
export const composerSettingsZh = {
  composerFeatureSettingsTitle: "输入框功能区设置",
  composerFeatureSettingsHint:
    "统一配置双端输入框功能栏的显示位置与排列顺序，不再按引擎拆开配置；不支持当前会话的能力仍由输入框自动隐藏。",
  composerSettingsDeviceHintUnified:
    "电脑端与手机端各自独立保存一套顺序与位置偏好；从另一端复制是一次性操作。",
  composerSettingsResetDevice: "恢复默认",
  composerSettingsReorderHint: "调整顺序会同时决定输入框从左到右排列、加号菜单顺序与窄屏退避优先级（越靠前越晚收起）",
  composerSettingsMoveUp: "上移",
  composerSettingsMoveDown: "下移",
  composerSettingsDragReorder: "拖拽排序",
  composerSettingsPreview: "宽度预览",
  composerSettingsPreviewDesktopLabel: "电脑端典型宽度（{width}px）",
  composerSettingsPreviewMobileLabel: "手机端典型宽度（{width}px）",
  composerSettingsPreviewPlus: "加号内 {n} 项",
  composerSettingsPreviewFits: "常用尺寸可完整放下当前输入框内联按钮",
  composerSettingsPreviewTight:
    "窄屏手机约容纳 2–3 个内联按钮；当前共有 {total} 个内联项，其中 {collapsed} 项会先收进加号菜单",
  composerSettingsEngineUnsupported: "{engines} 不支持",
  composerSettingsEngineOnly: "仅 {engines}",
  composerSettingsEngineDshMode: "DSH 随会话模式",
  swarmSlashOn: "Swarm 已就绪：下条消息将以 /swarm 发送",
  swarmSlashOff: "Swarm：开启后下条消息将以 /swarm 发起协作",
  swarmModePlaceholder: "输入 Swarm 协作目标（发送时自动附带 /swarm）…",
  composerSettingsActionSwarm: "Swarm",
  composerSettingsActionTower: "Tower",
  composerSettingsActionFiles: "文件",
  composerSettingsActionPhotos: "照片",
  composerSettingsActionExpand: "长文展开",
} as const;

export type ComposerSettingsI18nKey = keyof typeof composerSettingsZh;

export const composerSettingsEn: Record<ComposerSettingsI18nKey, string> = {
  composerFeatureSettingsTitle: "Composer action bar",
  composerFeatureSettingsHint:
    "Configure placement and order once per device instead of per engine. Actions unsupported by the active session still stay hidden.",
  composerSettingsDeviceHintUnified:
    "Desktop and mobile keep separate order and placement profiles. Copying from the other device is one-time.",
  composerSettingsResetDevice: "Reset defaults",
  composerSettingsReorderHint:
    "Order controls left-to-right bar layout, plus menu order, and narrow-width keep priority (earlier items stay longest).",
  composerSettingsMoveUp: "Move up",
  composerSettingsMoveDown: "Move down",
  composerSettingsDragReorder: "Drag to reorder",
  composerSettingsPreview: "Width preview",
  composerSettingsPreviewDesktopLabel: "Typical desktop ({width}px)",
  composerSettingsPreviewMobileLabel: "Typical mobile ({width}px)",
  composerSettingsPreviewPlus: "{n} in plus menu",
  composerSettingsPreviewFits: "Current inline buttons fit at typical width",
  composerSettingsPreviewTight:
    "Compact phones comfortably fit 2–3 inline buttons; {total} enabled inline so {collapsed} will collapse into the plus menu",
  composerSettingsEngineUnsupported: "Not in {engines}",
  composerSettingsEngineOnly: "{engines} only",
  composerSettingsEngineDshMode: "DSH by session mode",
  swarmSlashOn: "Swarm armed: next message sends as /swarm",
  swarmSlashOff: "Swarm: arm next message with /swarm",
  swarmModePlaceholder: "Describe task for Swarm (sent as /swarm)…",
  composerSettingsActionSwarm: "Swarm",
  composerSettingsActionTower: "Tower",
  composerSettingsActionFiles: "Files",
  composerSettingsActionPhotos: "Photos",
  composerSettingsActionExpand: "Long input",
};
