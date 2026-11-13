import { describe, expect, it, vi } from 'vitest';

import { dispatchAcpSessionUpdate, type AcpSessionUpdateHandlers } from './acpSession';

function handlers(overrides: Partial<AcpSessionUpdateHandlers> = {}): AcpSessionUpdateHandlers {
  return {
    onActivity: vi.fn(),
    onAgentText: vi.fn(),
    onAgentThought: vi.fn(),
    onToolCall: vi.fn(),
    onPlan: vi.fn(),
    onPlanUpdate: vi.fn(),
    onPlanRemoved: vi.fn(),
    onCommands: vi.fn(),
    onCurrentMode: vi.fn(),
    onConfigOptions: vi.fn(),
    onUsage: vi.fn(),
    onSessionInfo: vi.fn(),
    onUnknown: vi.fn(),
    ...overrides,
  };
}

describe('acpSession：session/update 分发骨架', () => {
  it('agent_message_chunk：非空文本走 onAgentText；空文本不回调', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }, h);
    expect(h.onAgentText).toHaveBeenCalledWith('hi');
    dispatchAcpSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }, h);
    expect(h.onAgentText).toHaveBeenCalledTimes(1);
  });

  it('agent_thought_chunk：思考文本走 onAgentThought', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } }, h);
    expect(h.onAgentThought).toHaveBeenCalledWith('think');
  });

  it('tool_call / tool_call_update：isUpdate 正确分流', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1' }, h);
    expect(h.onToolCall).toHaveBeenNthCalledWith(1, { sessionUpdate: 'tool_call', toolCallId: 't1' }, false);
    expect(h.onToolCall).toHaveBeenNthCalledWith(2, { sessionUpdate: 'tool_call_update', toolCallId: 't1' }, true);
  });

  it('plan 走 onPlan；plan_update 有 handler 才走 onPlanUpdate，否则落 onUnknown（qoder 既有行为）', () => {
    const h = handlers({ planWithPriority: true, onPlanUpdate: vi.fn() });
    dispatchAcpSessionUpdate(
      { sessionUpdate: 'plan', entries: [{ content: 'a', status: 'in_progress', priority: 'high' }] },
      h,
    );
    dispatchAcpSessionUpdate({ sessionUpdate: 'plan_update', entries: [] }, h);
    expect(h.onPlan).toHaveBeenNthCalledWith(1, [{ content: 'a', status: 'in_progress', priority: 'high' }]);
    expect(h.onPlanUpdate).toHaveBeenCalledWith([]);

    const legacy = handlers({ onPlanUpdate: undefined });
    dispatchAcpSessionUpdate({ sessionUpdate: 'plan_update', entries: [{ content: 'b', status: 'pending' }] }, legacy);
    expect(legacy.onPlan).not.toHaveBeenCalled();
    expect(legacy.onUnknown).toHaveBeenCalledWith('plan_update', {
      sessionUpdate: 'plan_update',
      entries: [{ content: 'b', status: 'pending' }],
    });
  });

  it('onActivity：内容类帧无论 payload 是否可解析都先回调（qoder 清排队公告）', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'agent_thought_chunk' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'usage_update' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'tool_call', toolCallId: 't' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'plan', entries: [] }, h);
    expect(h.onActivity).toHaveBeenNthCalledWith(1, 'agent_message_chunk');
    expect(h.onActivity).toHaveBeenNthCalledWith(2, 'agent_thought_chunk');
    expect(h.onActivity).toHaveBeenNthCalledWith(3, 'usage_update');
    expect(h.onActivity).toHaveBeenNthCalledWith(4, 'tool_call');
    expect(h.onActivity).toHaveBeenNthCalledWith(5, 'plan');
  });

  it('plan_removed：有 handler 走 handler，没有则落 onUnknown', () => {
    const withHandler = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'plan_removed' }, withHandler);
    expect(withHandler.onPlanRemoved).toHaveBeenCalledTimes(1);

    const withoutHandler = handlers({ onPlanRemoved: undefined });
    dispatchAcpSessionUpdate({ sessionUpdate: 'plan_removed' }, withoutHandler);
    expect(withoutHandler.onUnknown).toHaveBeenCalledWith('plan_removed', { sessionUpdate: 'plan_removed' });
  });

  it('available_commands_update / current_mode_update / config_option_update 分流', () => {
    const h = handlers();
    dispatchAcpSessionUpdate(
      { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] },
      h,
    );
    dispatchAcpSessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model' }] }, h);
    expect(h.onCommands).toHaveBeenCalledWith([{ name: 'compact' }]);
    expect(h.onCurrentMode).toHaveBeenCalledWith({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    expect(h.onConfigOptions).toHaveBeenCalledWith([{ id: 'model' }]);
  });

  it('usage_update：映射后才回调；无 used/size 不回调', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'usage_update', used: 12, size: 100 }, h);
    expect(h.onUsage).toHaveBeenCalledWith({ used: 12, size: 100 });
    dispatchAcpSessionUpdate({ sessionUpdate: 'usage_update' }, h);
    expect(h.onUsage).toHaveBeenCalledTimes(1);
  });

  it('session_info_update：title 可空，交给 handler 决定是否采纳', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'session_info_update', title: '标题' }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'session_info_update' }, h);
    expect(h.onSessionInfo).toHaveBeenNthCalledWith(1, '标题');
    expect(h.onSessionInfo).toHaveBeenNthCalledWith(2, undefined);
  });

  it('user_message_chunk 不回显；未知/缺 kind 落 onUnknown（不静默吞）', () => {
    const h = handlers();
    dispatchAcpSessionUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'u' } }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'brand_new_kind' }, h);
    dispatchAcpSessionUpdate({}, h);
    expect(h.onAgentText).not.toHaveBeenCalled();
    expect(h.onUnknown).toHaveBeenNthCalledWith(1, 'brand_new_kind', { sessionUpdate: 'brand_new_kind' });
    expect(h.onUnknown).toHaveBeenNthCalledWith(2, undefined, {});
  });

  it('user_message_chunk 可选 onUserText：非空文本才回调，不影响 onAgentText', () => {
    const onUserText = vi.fn();
    const h = handlers({ onUserText });
    dispatchAcpSessionUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'system message' } }, h);
    dispatchAcpSessionUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '' } }, h);
    expect(onUserText).toHaveBeenCalledWith('system message');
    expect(onUserText).toHaveBeenCalledTimes(1);
    expect(h.onAgentText).not.toHaveBeenCalled();
  });
});
