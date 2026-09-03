import { describe, expect, it } from 'vitest';
import { normalizeCliResponse } from './ompQuota';

describe('ompQuota - normalizeCliResponse', () => {
  it('正确解析并区分 Claude 与 Gemini 系列配额，且 Claude 在前、Gemini 在后', () => {
    const now = 1_000_000;
    const mockRaw = {
      reports: [
        {
          provider: 'google-antigravity',
          metadata: { email: 'user@example.com' },
          limits: [
            {
              id: 'google-antigravity:google:default:daily',
              label: 'Usage (Google)',
              window: { id: 'daily', label: 'Daily', resetsAt: 1_200_000 },
              amount: { remainingFraction: 0.75, remaining: 75 },
              status: 'ok',
            },
            {
              id: 'google-antigravity:openai:default:daily',
              label: 'Usage (OpenAI)',
              window: { id: 'daily', label: 'Daily', resetsAt: 1_200_000 },
              amount: { remainingFraction: 1, remaining: 100 },
              status: 'ok',
            },
            {
              id: 'google-antigravity:anthropic:default:daily',
              label: 'Usage (Anthropic)',
              window: { id: 'daily', label: 'Daily', resetsAt: 1_300_000 },
              amount: { remainingFraction: 0.9, remaining: 90 },
              status: 'ok',
            },
          ],
        },
      ],
    };

    const res = normalizeCliResponse(mockRaw, now);
    expect(res.ok).toBe(true);
    expect(res.accounts).toHaveLength(1);

    const acc = res.accounts[0]!;
    expect(acc.email).toBe('user@example.com');
    // 包含 Claude 和 Gemini 两项（过滤掉 openai）
    expect(acc.windows).toHaveLength(2);

    const claudeWin = acc.windows[0]!;
    const geminiWin = acc.windows[1]!;
    expect(claudeWin.family).toBe('claude');
    expect(claudeWin.windowId).toBe('daily');
    expect(claudeWin.remainingFraction).toBe(0.9);
    expect(claudeWin.resetsAt).toBe(1_300_000);

    expect(geminiWin.family).toBe('gemini');
    expect(geminiWin.windowId).toBe('daily');
    expect(geminiWin.remainingFraction).toBe(0.75);
    expect(geminiWin.resetsAt).toBe(1_200_000);
  });

  it('同系列同 windowId 正确去重，不同系列同 windowId 均保留', () => {
    const now = 1_000_000;
    const mockRaw = {
      reports: [
        {
          provider: 'google-antigravity',
          metadata: { email: 'multi@example.com' },
          limits: [
            {
              id: 'google-antigravity:anthropic:default:daily',
              window: { id: 'daily' },
              amount: { remainingFraction: 1 },
            },
            {
              id: 'google-antigravity:anthropic:another:daily',
              window: { id: 'daily' },
              amount: { remainingFraction: 0.5 },
            },
            {
              id: 'google-antigravity:google:default:daily',
              window: { id: 'daily' },
              amount: { remainingFraction: 0.8 },
            },
          ],
        },
      ],
    };

    const res = normalizeCliResponse(mockRaw, now);
    const acc = res.accounts[0]!;
    expect(acc.windows).toHaveLength(2);
    expect(acc.windows.map((w) => `${w.family}:${w.windowId}`)).toEqual([
      'claude:daily',
      'gemini:daily',
    ]);
  });
});
