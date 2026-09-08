import { describe, expect, it, vi } from 'vitest';
import { explainScript } from './scriptExplain';
import type { DirectUsageRecorder } from './usage/directUsage';

describe('explainScript 脚本意图与风险解读', () => {
  const dummyUsage = {
    record: vi.fn(async () => {}),
  } as unknown as DirectUsageRecorder;

  it('未启用 AI 模式或缺少配置时直接返回 null', async () => {
    const res = await explainScript(
      { mode: 'program', baseUrl: '', apiKey: '', model: '' },
      { script: 'echo "hello"' },
      dummyUsage,
    );
    expect(res).toBeNull();
  });

  it('脚本为空时直接返回 null', async () => {
    const res = await explainScript(
      { mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-xxx', model: 'gpt-4o-mini' },
      { script: '   ' },
      dummyUsage,
    );
    expect(res).toBeNull();
  });

  it('成功调用并清洗格式（支持 JSON 解析与思考段过滤）', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: '<think>这是思考过程</think>```json\n{"summary": "检查并清理占用8080端口的进程", "riskLevel": "high", "risks": ["终止目标进程"]}\n```',
            },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 15 },
      }),
    })) as unknown as typeof fetch;

    try {
      const res = await explainScript(
        { mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-xxx', model: 'gpt-4o-mini' },
        { script: 'lsof -i :8080 | kill -9', title: '执行命令' },
        dummyUsage,
      );

      expect(res).not.toBeNull();
      expect(res?.summary).toBe('检查并清理占用8080端口的进程');
      expect(res?.riskLevel).toBe('high');
      expect(res?.risks).toEqual(['终止目标进程']);
      expect(dummyUsage.record).toHaveBeenCalledWith('titlegen', 'gpt-4o-mini', { prompt_tokens: 20, completion_tokens: 15 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('网络错误或非 200 时优雅降级返回 null', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
    })) as unknown as typeof fetch;

    try {
      const res = await explainScript(
        { mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-xxx', model: 'gpt-4o-mini' },
        { script: 'rm -rf /tmp/test' },
        dummyUsage,
      );
      expect(res).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
