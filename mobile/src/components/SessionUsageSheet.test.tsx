/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { PublicSettings, RemoteMessage, SessionUsageCost } from '../rpc/protocol';
import { SessionUsageSheet } from './SessionUsageSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('SessionUsageSheet 手机端会话累计用量与费用抽屉', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 } as unknown as PublicSettings,
    });
  });

  it('正常渲染会话 Token 汇总、预估费用及 2x2 指标宫格', async () => {
    const mockUsageCost: SessionUsageCost = {
      costUsd: 0.052,
      costPartial: false,
      byModel: [
        { model: 'claude-3-7-sonnet', costUsd: 0.045, input: 12000, output: 1500, cached: 8000 },
        { model: 'deepseek-chat', costUsd: 0.007, input: 4000, output: 800, cached: 0 },
      ],
      ledger: { calls: 1, input: 1000, output: 200, cached: 0, genMs: 0, toolCalls: 0, wallMs: 1500 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };

    vi.spyOn(client, 'call').mockResolvedValue(mockUsageCost);

    const messages: RemoteMessage[] = [
      {
        kind: 'user',
        id: 'u1',
        turnId: 1,
        text: 'Hello',
        createdAt: 1000,
      },
      {
        kind: 'tool_call',
        id: 'tc1',
        turnId: 1,
        title: 'read_file',
        toolKind: 'read',
        status: 'completed',
        toolName: 'read_file',
        durationMs: 1200,
        createdAt: 2000,
      },
      {
        kind: 'turn_end',
        id: 'te1',
        turnId: 1,
        stopReason: 'stop',
        durationMs: 4500,
        apiDurationMs: 3300,
        usage: {
          inputTokens: 15000,
          outputTokens: 2100,
          cachedInputTokens: 8000,
        },
        createdAt: 5500,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <SessionUsageSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s1"
          messages={messages}
        />,
      );
    });

    // 验证标题与核心卡片
    expect(host.textContent).toContain('本对话累计用量');
    expect(host.textContent).toContain('预估费用');
    expect(host.textContent).toContain('总 Token');
    expect(host.textContent).toContain('$0.05');

    // 验证 Token 卡片采用方案 1A：行 1 为总上行与缓存率，行 2 为实际冷上行与下行
    expect(host.textContent).toContain('1.6 万');
    expect(host.textContent).toContain('50.0%');
    expect(host.textContent).toContain('实际 8k');
    expect(host.textContent).toContain('2.3k');
    // 验证 2x2 性能四元组
    expect(host.textContent).toContain('API 调用');
    expect(host.textContent).toContain('1 次提问');
    expect(host.textContent).toContain('首 Token 响应');
    expect(host.textContent).toContain('平均响应');
    expect(host.textContent).toContain('LLM 耗时');
    // 台账 200 未计时不拉高速率：仅算已计时 2100 / 3.3s ⇒ 636.4 t/s（覆盖率 91.3% >= 50%）。
    expect(host.textContent).toContain('636.4 t/s');
    expect(host.textContent).not.toContain('697.0 t/s');
    expect(host.textContent).toContain('生成速率');
    expect(host.textContent).not.toMatch(/总 \d+/);
    expect(host.textContent).toContain('工具调用');
    expect(host.textContent).toContain('1 次');
    expect(host.textContent).toContain('墙钟合计');
    expect(host.textContent).toContain('6s'); // 4.5s + 1.5s ledger.wallMs
    // 「LLM + 工具 ≤ 墙钟」hint 已删（fan-out 会话 genMs 按串行累加可超墙钟，
    // 不等号是伪约束 —— 契约 391；键已整体移除，复活即红）
    expect(host.textContent).not.toContain('≤');
    // 验证按模型明细
    expect(host.textContent).toContain('claude-3-7-sonnet');
    expect(host.textContent).toContain('deepseek-chat');

    await act(async () => root.unmount());
    host.remove();
  });

  it('空会话消息且无费用时展示空状态引导', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, toolCalls: 0 },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <SessionUsageSheet
          open={true}
          onClose={vi.fn()}
          sessionId="empty-s"
          messages={[]}
        />,
      );
    });

    expect(host.textContent).toContain('当前会话暂无 Token 消耗数据');

    await act(async () => root.unmount());
    host.remove();
  });
  it('当首 Token 有数据时展示平均响应耗时', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      costUsd: 0.01,
      costPartial: false,
      byModel: [],
    });

    const messages: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'Hi', createdAt: 1000 },
      { kind: 'text', id: 't1', turnId: 1, text: 'Hello', streaming: false, createdAt: 3500 },
      {
        kind: 'turn_end',
        id: 'te1',
        turnId: 1,
        stopReason: 'stop',
        durationMs: 4000,
        apiDurationMs: 2500,
        usage: { inputTokens: 100, outputTokens: 50 },
        createdAt: 5000,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <SessionUsageSheet
          open={true}
          onClose={vi.fn()}
          sessionId="s-ft"
          messages={messages}
        />,
      );
    });

    // 首 Token 平均延迟 = 3500 - 1000 = 2500ms -> 2.5s
    expect(host.textContent).toContain('首 Token 响应');
    expect(host.textContent).toContain('2.5s');
    expect(host.textContent).toContain('平均响应');

    await act(async () => root.unmount());
    host.remove();
  });

  it('2026-10-11 用户裁决：口径行 / 其中今日 / 台账补账与两条说明不再渲染', async () => {
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.usageCost') {
        return {
          costUsd: 1.5,
          costPartial: false,
          byModel: [],
          ledger: { calls: 3, input: 900_000, output: 500, cached: 0, genMs: 0, toolCalls: 0 },
          race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
        } satisfies SessionUsageCost;
      }
      return undefined;
    });

    const messages: RemoteMessage[] = [
      {
        kind: 'turn_end',
        id: 'te-today',
        turnId: 1,
        stopReason: 'stop',
        durationMs: 20_000,
        apiDurationMs: 20_000,
        usage: { inputTokens: 2_000, outputTokens: 1_000 },
        createdAt: 60_000,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <SessionUsageSheet open={true} onClose={vi.fn()} sessionId="s-rows" messages={messages} />,
      );
    });

    expect(host.textContent).not.toContain('不是「当天」窗口');
    expect(host.textContent).not.toContain('其中今日');
    expect(host.textContent).not.toContain('其中台账补账');
    expect(host.textContent).not.toContain('非引擎上报');
    expect(host.textContent).not.toContain('不计入该行');
    expect(host.textContent).toContain('生成速率');
    expect(host.textContent).not.toContain('↓ ÷ LLM 耗时');
    // 抽屉不再为「其中今日」算价
    const methods = callSpy.mock.calls.map((c) => String(c[0]));
    expect(methods).not.toContain('session.turnUsageCosts');
    // 台账仍并入合计（保留的行照旧）
    expect(host.textContent).toContain('API 调用');

    await act(async () => root.unmount());
    host.remove();
  });

  it('LLM 耗时与速率读统一三元组 (genMs, rateMs, rateOutput)（父级 + 派生流 + 台账）', async () => {
    // genMs = 本会话 3.3s + 派生流 4s + 台账 0.7s = 8s；
    // 已计时 output = 2100 + 200 = 2300 ⇒ 287.5 t/s。
    vi.spyOn(client, 'call').mockResolvedValue({
      costUsd: 0.01,
      costPartial: false,
      byModel: [],
      ledger: { calls: 1, input: 1000, output: 200, cached: 0, genMs: 700, rateMs: 700, rateOutput: 200, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    } satisfies SessionUsageCost);

    const messages: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'Hi', createdAt: 1000 },
      {
        kind: 'turn_end',
        id: 'te1',
        turnId: 1,
        stopReason: 'stop',
        durationMs: 4500,
        apiDurationMs: 3300,
        subagentDurationMs: 4000,
        usage: { inputTokens: 15000, outputTokens: 2100, cachedInputTokens: 8000 },
        createdAt: 5500,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionUsageSheet open={true} onClose={vi.fn()} sessionId="s-gen" messages={messages} />);
    });

    expect(host.textContent).toContain('LLM 耗时');
    expect(host.textContent).toContain('8s'); // LLM 耗时 = genMs（退回 llmMs 的 3s 即红）
    expect(host.textContent).toContain('287.5 t/s'); // 2300 / 8s（退回 llmMs 得 697.0 即红）
    expect(host.textContent).not.toContain('697.0 t/s');

    await act(async () => root.unmount());
    host.remove();
  });

  it('有效计时覆盖率 < 50% 时隐藏生成速率，保留 LLM 耗时与墙钟合计', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      costUsd: 1.5,
      costPartial: false,
      byModel: [],
      ledger: { calls: 3, input: 900_000, output: 90_000, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    } satisfies SessionUsageCost);

    const messages: RemoteMessage[] = [
      {
        kind: 'turn_end',
        id: 'te-low-cov',
        turnId: 1,
        stopReason: 'stop',
        durationMs: 20_000,
        apiDurationMs: 20_000,
        usage: { inputTokens: 2_000, outputTokens: 1_000 },
        createdAt: 60_000,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionUsageSheet open={true} onClose={vi.fn()} sessionId="s-lowcov" messages={messages} />);
    });

    expect(host.textContent).toContain('LLM 耗时');
    expect(host.textContent).toContain('墙钟合计');
    expect(host.textContent).not.toContain('生成速率');
    expect(host.textContent).not.toContain('t/s');

    await act(async () => root.unmount());
    host.remove();
  });
});
