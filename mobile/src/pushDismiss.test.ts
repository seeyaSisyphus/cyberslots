import { describe, expect, it } from 'vitest';

import { approvalPushTag, pushTagsForNotification } from './pushDismiss';

describe('pushDismiss tag rules', () => {
  it('taskComplete 使用与桌面 web push 一致的 notif tag', () => {
    expect(pushTagsForNotification({ kind: 'taskComplete', sessionId: 's1' })).toEqual(['notif:taskComplete:s1']);
  });

  it('question 同时覆盖 notif tag 与审批系统通知 tag', () => {
    expect(pushTagsForNotification({ kind: 'question', sessionId: 's1', requestId: 'r1' })).toEqual([
      'approval:r1',
      'notif:question:s1',
    ]);
  });

  it('无会话通知回退到 kind tag', () => {
    expect(pushTagsForNotification({ kind: 'error' })).toEqual(['notif:error']);
  });

  it('审批 tag 由 requestId 派生', () => {
    expect(approvalPushTag('browser:42')).toBe('approval:browser:42');
  });
});
