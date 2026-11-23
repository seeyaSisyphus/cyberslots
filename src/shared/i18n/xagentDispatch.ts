export const xagentDispatchZh = {
  xagentTitle: '跨引擎子代理',
  xagentFollowDefault: '跟随引擎默认',
  xagentModelEffortDefault: '模型与思考深度 · 默认',
  xagentClear: '清除',
  xagentApply: '应用',
  xagentApplyCount: '应用 ({n})',
  xagentAddTarget: '添加委派目标',
  xagentTargetCount: '{n} 个目标',
  xagentRemoveTarget: '移除委派目标',
  xagentRequested: '已请求跨引擎委派',
  xagentUnavailable: '跨引擎委派当前不可用，草稿已保留。请重新启用 XAgent 后重试。',
  xagentQueueUnavailable: '跨引擎委派当前不可用，排队消息已保留在队首。请重新启用 XAgent，或编辑该消息移除委派目标后重试。',
} as const;

export type XAgentDispatchI18nKey = keyof typeof xagentDispatchZh;

export const xagentDispatchEn: Record<XAgentDispatchI18nKey, string> = {
  xagentTitle: 'Cross-engine subagents',
  xagentFollowDefault: 'Follow engine default',
  xagentModelEffortDefault: 'Model & effort · Default',
  xagentClear: 'Clear',
  xagentApply: 'Apply',
  xagentApplyCount: 'Apply ({n})',
  xagentAddTarget: 'Add delegation target',
  xagentTargetCount: '{n} targets',
  xagentRemoveTarget: 'Remove delegation target',
  xagentRequested: 'Cross-engine delegation requested',
  xagentUnavailable: 'Cross-engine delegation is unavailable. Your draft is preserved. Re-enable XAgent and retry.',
  xagentQueueUnavailable: 'Cross-engine delegation is unavailable. The message remains at the queue head. Re-enable XAgent or edit it to remove the delegation target, then retry.',
};
