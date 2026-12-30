/**
 * 双端共享「运行期设置切换生效说明」文案基座（纯数据，遵守 check-reuse R2 / 契约 206）。
 *
 * 注意：`effort` 仅在实际热切成功时提示「下一次模型调用即用新思考深度」；其余情况精确限定在
 * 「当前回合（含引导）仍用旧档，下一条普通消息与自动重试起用新档」。
 */
export const settingEffectsZh = {
  settingEffectSubagents: '已生效：引擎已按新配置重启，下一条消息即用新的子代理模型。',
  settingEffectEffortHot: '已热切到引擎会话：下一次模型调用即用新思考深度（当前回合不中断）。',
  settingEffectEffortNextTurn: '已保存：当前回合（含引导）仍用旧档，下一条普通消息与自动重试起用新档。',
  settingEffectModelNextTurn: '下次提问生效：本引擎无会话级热切换，下一条消息起换模型。',
  settingEffectModelHot: '已热切到引擎会话：下一次模型调用即用新模型（当前回合不中断）。',
  settingEffectPermLive: '已立即生效：后续审批按新权限模式处理，挂起的授权卡自动放行。',
  settingEffectPermAcp: '已立即生效：仅对引擎上报且精确标记 allow_once 的审批自动放行（含在途卡片）；其余仍需手动确认，且不改变 CLI 自身免审策略。',
  settingEffectPermLivePending: '已立即生效：后续审批按新权限模式处理；已弹出的授权卡仍需手动确认。',
  settingEffectPermOmpYolo: '本回合后续审批已即时放行；回合结束后引擎按 YOLO 重启固化。',
  settingEffectPermTurnEnd: '本回合仍按旧档执行；引擎在本回合结束后重启，新权限模式届时生效。',
  settingEffectPermNextTurn: '本回合不变：下一条消息起生效。',
  settingEffectPermNone: '该引擎没有可切换的权限模式。',
} as const;

export type SettingEffectsI18nKey = keyof typeof settingEffectsZh;

export const settingEffectsEn: Record<SettingEffectsI18nKey, string> = {
  settingEffectSubagents: 'Applied - the engine restarted with the new config; the next message uses the new subagent models.',
  settingEffectEffortHot:
    'Hot-switched on the engine session - the next model call uses the new effort level (current turn keeps running).',
  settingEffectEffortNextTurn:
    'Saved: this turn (including steering) keeps the previous level; applies from your next regular message or auto-retry.',
  settingEffectModelNextTurn: 'Takes effect on your next message - this engine has no live session-level model switch.',
  settingEffectModelHot: 'Hot-switched on the engine session - the next model call uses the new model (current turn keeps running).',
  settingEffectPermLive:
    'Active immediately: later approvals follow the new permission mode, and pending approval cards are auto-approved.',
  settingEffectPermAcp:
    'Active immediately: only agent-reported approvals explicitly marked allow_once are auto-approved (including pending cards); others still require manual confirmation, and the CLI\'s own auto-allow policies are unchanged.',
  settingEffectPermLivePending:
    'Active immediately: later approvals follow the new permission mode; already-open approval cards still need manual confirmation.',
  settingEffectPermOmpYolo:
    'Remaining approvals in this turn are auto-approved immediately; the engine restarts in YOLO at the end of this turn.',
  settingEffectPermTurnEnd:
    'This turn keeps the previous mode; the engine restarts after this turn for the new mode to take effect.',
  settingEffectPermNextTurn: 'This turn is unchanged: applies from your next message.',
  settingEffectPermNone: 'This engine has no switchable permission modes.',
};
