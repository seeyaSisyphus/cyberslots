import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainScript } from './scriptExplain';
import { setMainLang } from './i18n';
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

  afterEach(() => {
    setMainLang('zh');
  });

  it('英文模式下使用纯英文 system prompt 与用户上下文提示', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"summary":"Clean temporary build directory","riskLevel":"low","risks":[]}' } }],
      }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    setMainLang('en');

    try {
      const res = await explainScript(
        { mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-xxx', model: 'gpt-4o-mini' },
        { script: 'rm -rf ./dist', title: 'Clean dist' },
        dummyUsage,
      );
      expect(res?.summary).toBe('Clean temporary build directory');
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const body = JSON.parse(String(init.body));
      expect(body.messages[0].content).toContain('script security audit assistant');
      expect(body.messages[0].content).not.toMatch(/[\u4e00-\u9fff]/);
      expect(body.messages[1].content).toContain('Operation context: Clean dist');
      expect(body.messages[1].content).toContain('Script/command to run:');
      expect(body.messages[1].content).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      setMainLang('zh');
      globalThis.fetch = originalFetch;
    }
  });
});
