import { describe, expect, it } from 'vitest';

import { parseAntigravitySubagentMessage } from './antigravityContinuation';

const CHILD = '41f7a528-f383-4340-bd5f-cab108c14233';

describe('parseAntigravitySubagentMessage', () => {
  it('识别真实 send_message：返回子会话 id 与完整结果正文', () => {
    const text = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-12T18:23:05Z sender=${CHILD} priority=MESSAGE_PRIORITY_HIGH content=Blocked on write_file\n\n第二行也要保留\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravitySubagentMessage(text)).toEqual({
      childId: CHILD,
      text: 'Blocked on write_file\n\n第二行也要保留',
    });
  });

  it('后台 task 通知与普通用户回声不触发子代理接续', () => {
    expect(parseAntigravitySubagentMessage(`[Message] timestamp=t sender=${CHILD}/task-23 priority=MESSAGE_PRIORITY_HIGH content=done`)).toBeUndefined();
    expect(parseAntigravitySubagentMessage('[Message] timestamp=t sender=system priority=MESSAGE_PRIORITY_LOW content=done')).toBeUndefined();
    expect(parseAntigravitySubagentMessage('用户消息：请继续')).toBeUndefined();
    expect(parseAntigravitySubagentMessage('普通聊天 sender=not-a-uuid content=done')).toBeUndefined();
  });

  it('空结果仍是有效完成通知，不伪造成普通用户消息', () => {
    expect(parseAntigravitySubagentMessage(`<SYSTEM_MESSAGE>\n[Message] sender=${CHILD} priority=MESSAGE_PRIORITY_HIGH content=`)).toEqual({
      childId: CHILD,
      text: '',
    });
  });
});
