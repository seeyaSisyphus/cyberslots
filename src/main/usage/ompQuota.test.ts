import { describe, expect, it } from 'vitest';
import { normalizeCliResponse, queryOmpQuota } from './ompQuota';

describe('ompQuota - queryOmpQuota 合规短路', () => {
  it('queryOmpQuota 无论是否 force 均直接返回禁用空结果且不拉起子进程', async () => {
    const normal = await queryOmpQuota(false);
    const forced = await queryOmpQuota(true);
    expect(normal.ok).toBe(false);
    expect(normal.accounts).toEqual([]);
    expect(normal.error).toContain('ToS compliance');
    expect(forced.ok).toBe(false);
    expect(forced.accounts).toEqual([]);
  });
});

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

  /**
   * 真实 payload（omp 18.8.7 实测）：Gemini 4 Argon 走独立周桶
   * `gemini-argon-wtu-weekly`，与 `gemini-weekly` 分开计费（跑一次 argon 只扣前者）。
   * 二者 window.id 都是 'weekly'，唯一区分是 limit id 尾段 —— 必须按 channel 分开保留。
   */
  it('Gemini 4 Argon 独立周桶必须单列，不得并入 gemini 主桶', () => {
    const now = 1_000_000;
    const mockRaw = {
      reports: [
        {
          provider: 'google-antigravity',
          metadata: { email: 'argon@example.com' },
          limits: [
            {
              id: 'google-antigravity:google:default:gemini-weekly',
              window: { id: 'weekly', label: 'Weekly', resetsAt: 1_700_000 },
              amount: { remainingFraction: 0.8626711 },
            },
            {
              id: 'google-antigravity:google:default:gemini-argon-wtu-weekly',
              window: { id: 'weekly', label: 'Weekly', resetsAt: 1_700_001 },
              amount: { remainingFraction: 0.9584135 },
            },
            {
              id: 'google-antigravity:google:default:gemini-5h',
              window: { id: '5h', label: '5 Hour', resetsAt: 1_600_000 },
              amount: { remainingFraction: 0.99998945 },
            },
          ],
        },
      ],
    };

    const acc = normalizeCliResponse(mockRaw, now).accounts[0]!;
    expect(acc.windows.map((w) => `${w.channel}:${w.windowId}`)).toEqual([
      'gemini:5h',
      'gemini:weekly',
      'gemini-argon:weekly',
    ]);
    const argon = acc.windows.find((w) => w.channel === 'gemini-argon')!;
    expect(argon.family).toBe('gemini');
    expect(argon.remainingFraction).toBe(0.9584135);
    expect(argon.resetsAt).toBe(1_700_001);
    const main = acc.windows.find((w) => w.channel === 'gemini' && w.windowId === 'weekly')!;
    expect(main.remainingFraction).toBe(0.8626711);
  });

  /**
   * 真实事故回归（2026-10-23，`tuvantay111` 账号）：`openai` 的 3P 桶 id 也带
   * `google-antigravity:` 前缀，旧的整串子串匹配把每个 id 都判成 gemini，
   * 共享池（42%/71%）顶掉真 Gemini（100%），UI 上 Gemini 与 Claude 数字一模一样。
   */
  it('openai 3P 桶不得被 provider 前缀误判成 Gemini（共享池只出 claude 一条）', () => {
    const now = 1_000_000;
    const mockRaw = {
      reports: [
        {
          provider: 'google-antigravity',
          metadata: { email: 'tuvantay@example.com' },
          limits: [
            { id: 'google-antigravity:anthropic:default:3p-5h', window: { id: '5h' }, amount: { remainingFraction: 0.7149536 } },
            { id: 'google-antigravity:openai:default:3p-5h', window: { id: '5h' }, amount: { remainingFraction: 0.7149536 } },
            { id: 'google-antigravity:anthropic:default:3p-weekly', window: { id: 'weekly' }, amount: { remainingFraction: 0.8574768 } },
            { id: 'google-antigravity:openai:default:3p-weekly', window: { id: 'weekly' }, amount: { remainingFraction: 0.8574768 } },
            { id: 'google-antigravity:google:default:gemini-weekly', window: { id: 'weekly' }, amount: { remainingFraction: 1 } },
            { id: 'google-antigravity:google:default:gemini-5h', window: { id: '5h' }, amount: { remainingFraction: 1 } },
            { id: 'google-antigravity:google:default:gemini-argon-wtu-weekly', window: { id: 'weekly' }, amount: { remainingFraction: 1 } },
          ],
        },
      ],
    };

    const acc = normalizeCliResponse(mockRaw, now).accounts[0]!;
    expect(acc.windows.map((w) => `${w.channel}:${w.windowId}`)).toEqual([
      'claude:5h',
      'claude:weekly',
      'gemini:5h',
      'gemini:weekly',
      'gemini-argon:weekly',
    ]);
    // Gemini 主池必须是它自己的 100%，不能被共享池的 42% / 71% 顶掉。
    const gemini = acc.windows.filter((w) => w.channel === 'gemini');
    expect(gemini.map((w) => w.remainingFraction)).toEqual([1, 1]);
    const claude = acc.windows.filter((w) => w.channel === 'claude');
    expect(claude.map((w) => w.remainingFraction)).toEqual([0.7149536, 0.8574768]);
    // 共享池两条投影（anthropic / openai）只留一条。
    expect(acc.windows).toHaveLength(5);
  });

  /** 契约 203 出口覆盖：未知 scope / 短 id 必须被安静跳过（不抛错、不误收），
   *  已知通道照常保留；只有未知 id 的账号整条不收录。 */
  it('未知 scope 与短 id 被跳过，不影响已知通道', () => {
    const now = 1_000_000;
    const mockRaw = {
      reports: [
        {
          provider: 'google-antigravity',
          metadata: { email: 'mixed@example.com' },
          limits: [
            { id: 'google-antigravity:mystery:default:whatever-5h', window: { id: '5h' }, amount: { remainingFraction: 0.5 } },
            { id: 'weird', window: { id: '5h' }, amount: { remainingFraction: 0.5 } },
            { id: '', window: { id: '5h' }, amount: { remainingFraction: 0.5 } },
            { id: 'google-antigravity:google:default:gemini-5h', window: { id: '5h' }, amount: { remainingFraction: 0.42 } },
          ],
        },
        {
          provider: 'google-antigravity',
          metadata: { email: 'unknown-only@example.com' },
          limits: [{ id: 'google-antigravity:mystery:default:whatever-5h', window: { id: '5h' }, amount: { remainingFraction: 1 } }],
        },
      ],
    };

    const res = normalizeCliResponse(mockRaw, now);
    expect(res.accounts).toHaveLength(1);
    expect(res.accounts[0]!.email).toBe('mixed@example.com');
    expect(res.accounts[0]!.windows.map((w) => `${w.channel}:${w.windowId}`)).toEqual(['gemini:5h']);
    expect(res.accounts[0]!.windows[0]!.remainingFraction).toBe(0.42);
  });
});
