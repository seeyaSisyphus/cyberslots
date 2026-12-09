import type { SharedI18nKey } from '@shared/i18n/index';

export type MobileCopyOverrideReason = 'compact' | 'touch' | 'platform';

export interface MobileCopyOverrideEntry {
  readonly reason: MobileCopyOverrideReason;
  readonly note: string;
  readonly zh?: string;
  readonly en?: string;
}

/**
 * 移动端对共享基座词条的显式分叉登记（契约 206）。
 *
 * 规则（由 test/i18nParity.test.ts 守卫）：
 * - 键必须存在於共享基座 @shared/i18n；
 * - 必须给出 compact | touch | platform 理由与非空 note；
 * - 提供的 zh / en 必须确实与共享基座不同（禁止冗余同文覆写）；
 * - 禁止在 mobile/src/i18n/{zh,en}.ts 中静默覆写共享键。
 */
export const MOBILE_COPY_OVERRIDES: Partial<Record<SharedI18nKey, MobileCopyOverrideEntry>> = {
  worktreeBarPending: { reason: 'compact', note: '移动端窄屏合流行条省略 isolated checkout 背景说明', en: '{n} commits pending merge' },
  workflowProcessMissing: { reason: 'compact', note: "省略桌面端括号补充说明", zh: '执行过程记录已被清理。', en: 'Process log was cleaned up.' },
  workflowProcessUnavailable: { reason: 'compact', note: "省略桌面端括号补充说明", zh: '本次未获得执行过程记录。', en: 'No process log available.' },
  shadowRefusalDriveRootHint: { reason: 'platform', note: "移动端不提桌面磁盘清理遗留影子仓库细节", zh: '快照会把系统盘塞满，故对该工作区停用了影子 git。任务可正常进行，但本会话的文件改动无法回退 —— 建议改用具体子目录作为工作区。', en: 'Snapshots would fill the system drive, so shadow git is disabled for this workspace. The task runs normally, but file changes in this session cannot be reverted — use a specific subfolder as the workspace instead.' },
  shadowRefusalTooLargeHint: { reason: 'platform', note: "移动端不提桌面清理释放磁盘细节", zh: '快照规模按实际会纳入的文件集合统计（git 不可用时退化为全量扫描），当前仍超出快照上限，故对该工作区停用了影子 git。任务可正常进行，但本会话的文件改动无法回退 —— 建议改用具体子目录作为工作区。', en: 'The snapshot limit is measured on the set of files the snapshot would actually include (falling back to a full scan when git is unavailable). This workspace still exceeds it, so shadow git is disabled for it. The task runs normally, but file changes in this session cannot be reverted — use a specific subfolder as the workspace instead.' },
  shadowRefusalRepoTooLargeHint: { reason: 'platform', note: "移动端明确引导回电脑端「设置 → 存储」处理", zh: '影子仓库体积超出上限，无法继续为该工作区拍快照。任务可正常进行，但本会话的文件改动无法回退；可在电脑端「设置 → 存储」压缩或清理后重启恢复。', en: 'The shadow repo exceeded its size limit and can no longer snapshot this workspace. The task runs normally, but file changes in this session cannot be reverted — compact or clean it in the desktop Settings → Storage, then restart.' },
  shadowRefusalScanTimeoutHint: { reason: 'compact', note: "英文紧凑文案省去尾句 No need to switch workspaces.", en: "Scanning this workspace's size timed out, so it cannot be snapshotted right now. This is usually a transient disk or machine load issue — it retries automatically and recovers shortly. File changes in this session cannot be reverted in the meantime." },
  shadowRefusalSnapshotFailedHint: { reason: 'compact', note: "移动端紧凑措辞", zh: '影子 git 索引可能被外部进程锁定或写入失败，暂时无法拍快照与统计行数；任务和文件改动列表仍正常显示，但期间改动暂不能回退。恢复后将自动清除本提示。', en: 'The shadow git index may be locked by another process or unwritable, so snapshots and line stats are paused. The task and modified file list still work, but changes cannot be reverted until it recovers.' },
  towerRailNoBoard: { reason: 'compact', note: "英文用代词 it 代替 the tower 的紧凑句式", en: 'The tower is on but not initialized yet — the mission board appears after it plans its first missions.' },
  "towerDegrade_owned-by-other-session": { reason: 'compact', note: "移动端中文省略尾句「请检查状态归属或重新开启」", zh: '当前塔状态的持有者与本次对话不一致。为避免串用其他对话的任务，已隐藏该看板。' },
  "towerDegrade_version-mismatch": { reason: 'compact', note: "移动端省略「或先关闭塔」操作建议", zh: '塔的协议文件版本与本程序不兼容（本程序支持 v1）。可能是 kimi 引擎升级后改了磁盘格式 —— 请更新本程序。', en: "The tower's protocol file version is not compatible with this app (v1 supported). The kimi engine may have changed its on-disk format — update this app." },
  towerDegrade_malformed: { reason: 'compact', note: "移动端行条省略「展开汇报」桌面引导语", zh: '塔的协议文件不可读（内容损坏）。看板无法显示，但塔本身仍在运行。', en: "The tower's protocol file is unreadable (corrupted). The board cannot be shown, but the tower itself is still running." },
  xagentAskReturnReady: { reason: 'compact', note: "移动端行条紧凑措辞", zh: '子代理已完成（{n}），等待回传', en: '{n} subagent(s) done — ready to send back' },
  xagentAskReturnFailed: { reason: 'compact', note: "移动端紧凑重试提示", zh: '回传结果失败，请重试', en: 'Failed to send results — retry' },
  goalDeleteTitle: { reason: 'compact', note: "移动端中文使用「清除目标」替代英文混排「清除 Goal」（契约 25）", zh: '清除目标' },
  ctxOverflowRail: { reason: 'compact', note: "移动端窄屏紧凑提示，操作按钮已在行内提供", zh: '上下文占用 {used} 已超出模型窗口 {size}', en: 'Context ({used}) exceeds the model window ({size})' },
  cronRailMove: { reason: 'compact', note: "英文采用 Move to this chat 明确语义", en: 'Move to this chat' },
  cronRailCopyBlocked: { reason: 'compact', note: "移动端紧凑排版措辞", zh: '含一次性任务，复制会两边都触发，请改用「移动」', en: 'Includes one-shot tasks — copying would fire twice; use Move' },
  cronRailFailed: { reason: 'compact', note: "英文采用 Action failed, please retry", en: 'Action failed, please retry' },
  cronRailDisabled: { reason: 'compact', note: "英文采用紧凑词 Paused", en: 'Paused' },
  cronRailDone: { reason: 'compact', note: "英文采用紧凑词 Done", en: 'Done' },
  settingEffectModelHot: {
    reason: 'compact',
    note: '移动端 Toast 窄屏省略「到引擎会话 / 当前」紧凑措辞',
    zh: '已热切：下一次模型调用即用新模型（回合不中断）',
    en: 'Hot-switched: the next model call uses the new model',
  },
  settingEffectModelNextTurn: {
    reason: 'compact',
    note: '移动端 Toast 窄屏省略「本引擎无会话级热切换」背景句',
    zh: '下次提问生效：下一条消息起换模型',
    en: 'Applies on your next message',
  },
  sessionLinkSettingsTitle: {
    reason: 'compact',
    note: '移动端中文省略英文括号后缀 (SessionLink)（契约 25）',
    zh: '跨对话互读与派发',
  },
};

export function extractMobileOverrides(lang: 'zh' | 'en'): Partial<Record<SharedI18nKey, string>> {
  const out: Partial<Record<SharedI18nKey, string>> = {};
  for (const [key, entry] of Object.entries(MOBILE_COPY_OVERRIDES) as Array<
    [SharedI18nKey, MobileCopyOverrideEntry | undefined]
  >) {
    const val = entry?.[lang];
    if (val !== undefined) out[key] = val;
  }
  return out;
}
