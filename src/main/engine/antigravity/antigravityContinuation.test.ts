import { describe, expect, it, vi } from 'vitest';

import {
  SelfResumedQuietMonitor,
  parseAntigravitySubagentFailure,
  parseAntigravitySubagentMessage,
  parseAntigravitySubagentQuotaFailure,
  settleAntigravitySpontaneousTurnStop,
  type SelfResumedTranscriptPeek,
} from './antigravityContinuation';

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

describe('parseAntigravitySubagentFailure', () => {
  it('只认父转录原生 Swarm Worker 失败通知，保留 Worker 身份与完整错误', () => {
    const detail = 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';
    const text = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (opencode-agy-dsh-fixer) (worker) with id "${CHILD}" encountered an error and has either stopped or failed to start execution: ${detail}\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravitySubagentFailure(text)).toEqual({
      childId: CHILD,
      workerName: 'opencode-agy-dsh-fixer',
      detail,
    });
    expect(parseAntigravitySubagentMessage(text)).toBeUndefined();
    expect(parseAntigravitySubagentFailure(text.replaceAll('<SYSTEM_MESSAGE>', '').replaceAll('</SYSTEM_MESSAGE>', ''))).toBeUndefined();
    expect(parseAntigravitySubagentFailure(text.replace(' (worker)', ''))).toBeUndefined();
    expect(parseAntigravitySubagentFailure(text.replace('Swarm Worker', 'Assistant'))).toBeUndefined();
  });
});

describe('parseAntigravitySubagentQuotaFailure', () => {
  it('仅识别非 Swarm 原生 subagent 的确凿硬额度失败，且放过通用 429 与普通错误', () => {
    const hardQuota = 'Individual quota reached. Please upgrade your subscription. Resets in 3h10m.';
    const text = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Codebase Researcher with id "${CHILD}" encountered an error and has either stopped or failed to start execution: ${hardQuota}\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravitySubagentFailure(text)).toBeUndefined();
    expect(parseAntigravitySubagentQuotaFailure(text)).toEqual({
      childId: CHILD,
      workerName: 'Codebase Researcher',
      detail: hardQuota,
    });
    const thirdPartyQuota = 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.';
    expect(parseAntigravitySubagentQuotaFailure(text.replace(hardQuota, thirdPartyQuota))).toEqual({
      childId: CHILD,
      workerName: 'Codebase Researcher',
      detail: thirdPartyQuota,
    });

    // 通用 429 瞬时限流不得误归类为硬额度
    const generic429 = 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';
    expect(parseAntigravitySubagentQuotaFailure(text.replace(hardQuota, generic429))).toBeUndefined();
    // 业务/磁盘/第三方 API quota 字样不得误归类为平台账号硬额度
    expect(parseAntigravitySubagentQuotaFailure(text.replace(hardQuota, 'disk quota exceeded on /tmp'))).toBeUndefined();
    expect(parseAntigravitySubagentQuotaFailure(text.replace(hardQuota, 'GitHub API usage limit exceeded'))).toBeUndefined();
    // 正文夹带引用（非标准信封开头）、无 SYSTEM_MESSAGE 包裹、非 system 发送方均忽略
    expect(parseAntigravitySubagentQuotaFailure(`示例说明：\n${text}`)).toBeUndefined();
    expect(parseAntigravitySubagentFailure(`示例说明：\n<SYSTEM_MESSAGE>\n[Message] sender=system content=The subagent Swarm Worker (w) (worker) with id "${CHILD}" encountered an error and has either stopped or failed to start execution: ${hardQuota}\n</SYSTEM_MESSAGE>`)).toBeUndefined();
    expect(parseAntigravitySubagentQuotaFailure(text.replace(hardQuota, 'socket hang up'))).toBeUndefined();
    expect(parseAntigravitySubagentQuotaFailure(text.replaceAll('<SYSTEM_MESSAGE>', '').replaceAll('</SYSTEM_MESSAGE>', ''))).toBeUndefined();
    expect(parseAntigravitySubagentQuotaFailure(text.replace('sender=system', `sender=${CHILD}`))).toBeUndefined();
  });
});

describe('SelfResumedQuietMonitor', () => {
  it('转录 active 转短周期复检，Watermark 增长刷新停滞计时并在 completed 后留 2s 确认窗', () => {
    let clock = 1_000;
    let tx: SelfResumedTranscriptPeek = { phase: 'active', watermark: '100:1:1:0' };
    const onProgress = vi.fn();
    const onMaxWait = vi.fn();
    const monitor = new SelfResumedQuietMonitor(300_000, 2_000, 2_000, () => clock);

    monitor.start('50:0:-1:0');
    clock += 30_000;
    // watermark 相比初始值已变化 → 刷新 lastProgressAt 与 onProgress，转入 2_000ms 复检
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript: () => tx,
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
        onProgress,
        onMaxWaitExceeded: onMaxWait,
      }),
    ).toEqual({ waitMs: 2_000 });
    expect(onProgress).toHaveBeenCalledTimes(1);

    // 连续 310 秒跨越 5 分钟总墙钟：只要每步都有 watermark 推进，绝不腰斩
    for (let i = 2; i <= 10; i += 1) {
      clock += 35_000;
      tx = { phase: 'active', watermark: `${100 + i * 50}:${i}:${i}:0` };
      expect(
        monitor.evaluate({
          processAlive: true,
          acpBusy: false,
          quietMs: 30_000,
          peekTranscript: () => tx,
          pollExecutorFailure: () => undefined,
          onExecutorFailure: () => undefined,
          onProgress,
        }),
      ).toEqual({ waitMs: 2_000 });
    }
    expect(onMaxWait).not.toHaveBeenCalled();

    // 转录落盘 completed（PLANNER_RESPONSE toolCalls: []）：因曾因转录延期，留一次 2_000ms 确认窗
    clock += 2_000;
    tx = { phase: 'completed', watermark: '999:11:11:0' };
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript: () => tx,
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
        onProgress,
      }),
    ).toEqual({ waitMs: 2_000 });

    // 若确认窗内来了补充 ACP 帧 → 取消本次确认并等 ACP 静默期结束
    clock += 500;
    monitor.onAcpFrame();
    clock += 30_000;
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript: () => tx,
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
      }),
    ).toBe('settle');
  });

  it('无转录文件时立即 settle；静默期命中 executorFailure 时 abort 并上报；长期无进展达 maxWaitMs 兜底 settle', () => {
    let clock = 0;
    const monitor = new SelfResumedQuietMonitor(60_000, 2_000, 2_000, () => clock);

    monitor.start('none');
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 40,
        peekTranscript: () => ({ phase: 'no-transcript', watermark: 'none' }),
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
      }),
    ).toBe('settle');

    const onFail = vi.fn();
    monitor.start('100:1:1:0');
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript: () => ({ phase: 'active', watermark: '100:1:1:0' }),
        pollExecutorFailure: () => ({ kind: 'upstream', detail: 'crash' }),
        onExecutorFailure: onFail,
      }),
    ).toBe('abort');
    expect(onFail).toHaveBeenCalledTimes(1);

    const onMax = vi.fn();
    monitor.start('100:1:1:0');
    clock = 60_000;
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript: () => ({ phase: 'active', watermark: '100:1:1:0' }),
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
        onMaxWaitExceeded: onMax,
      }),
    ).toBe('settle');
    expect(onMax).toHaveBeenCalledWith(60_000);
  });

  it('未先 start 的回合收到 onAcpFrame 时自动激活监控，已激活时不再重复读取惰性水印', () => {
    let clock = 1_000;
    const monitor = new SelfResumedQuietMonitor(120, 40, 40, () => clock);
    const readWatermark = vi.fn(() => '200:2:2:0');

    // 例如由 CHECKPOINT / transcript 打开 selfResumed 回合后再收到 ACP 帧
    monitor.onAcpFrame(readWatermark);
    expect(readWatermark).toHaveBeenCalledTimes(1);

    clock += 40;
    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 40,
        peekTranscript: () => ({ phase: 'completed', watermark: '200:2:2:0' }),
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
      }),
    ).toBe('settle');

    // 已激活状态下再收到 ACP 帧：不重复触发惰性水印读取
    monitor.onAcpFrame(readWatermark);
    expect(readWatermark).toHaveBeenCalledTimes(1);
  });

  it('hasStopNotice 为真时，即使转录仍处 active 中间态也立即 settle 而不干等 maxWaitMs', () => {
    const monitor = new SelfResumedQuietMonitor(300_000, 2_000, 2_000, () => 1_000);
    monitor.start('100:2:0:1');
    const peekTranscript = vi.fn(() => ({ phase: 'active' as const, watermark: '150:3:0:1' }));

    expect(
      monitor.evaluate({
        processAlive: true,
        acpBusy: false,
        quietMs: 30_000,
        peekTranscript,
        pollExecutorFailure: () => undefined,
        onExecutorFailure: () => undefined,
        hasStopNotice: () => true,
      }),
    ).toBe('settle');
    expect(peekTranscript).not.toHaveBeenCalled();
  });
});

describe('settleAntigravitySpontaneousTurnStop', () => {
  it('无日志/stderr 时对末尾 ⚠ UNAUTHENTICATED (code 401) 兜底解析为 transient token-expired', () => {
    const setTurnError = vi.fn();
    const finishTurn = vi.fn();
    settleAntigravitySpontaneousTurnStop({
      tail: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token.',
      model: 'gemini-4-hydrogen',
      quota: { quotaNotice: () => undefined, classifyAccountError: () => 'unavailable' },
      classifyTurnError: () => ({ message: 'unused' }),
      setTurnError,
      finishTurn,
    });
    expect(setTurnError).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'antigravity-token-expired',
        transient: true,
      }),
    );
    expect(finishTurn).toHaveBeenCalledWith('error');
  });
});
