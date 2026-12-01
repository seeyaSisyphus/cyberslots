import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanGeneratedTitle, generateTitle } from './titleGen';
import { setMainLang } from './i18n';
import type { DirectUsageRecorder } from './usage/directUsage';

describe('cleanGeneratedTitle', () => {
  it('正常名词短语原样保留并截断到 24 字符', () => {
    expect(cleanGeneratedTitle('压缩上下文样式设计')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十')).toBe('一二三四五六七八九十一二三四五六七八九十一二三四');
  });

  it('剥离 <think> 或 <thought> 推理块', () => {
    expect(cleanGeneratedTitle('<think>思考过程...\n分析用户需求</think>\n\n压缩上下文样式设计')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('<thought>thoughts</thought>Fix login timeout')).toBe('Fix login timeout');
  });

  it('解包 Markdown 代码块包装的 JSON 对象并提取 title 字段', () => {
    const raw = '```json\n{\n  "title": "压缩上下文样式设计"\n}\n```';
    expect(cleanGeneratedTitle(raw)).toBe('压缩上下文样式设计');
  });

  it('解包带额外字段或尾随逗号的宽松 JSON 结构', () => {
    const raw = '```json\n{\n  "title": "压缩上下文样式设计",\n  "explanation": "test"\n}\n```';
    expect(cleanGeneratedTitle(raw)).toBe('压缩上下文样式设计');
  });

  it('解包 Markdown 代码块包装的纯字符串或纯文本', () => {
    expect(cleanGeneratedTitle('```json\n"压缩上下文样式设计"\n```')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('```text\n压缩上下文样式设计\n```')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('```\n压缩上下文样式设计\n```')).toBe('压缩上下文样式设计');
  });

  it('过滤前置「标题：」「Title:」「# 」「- 」等标记', () => {
    expect(cleanGeneratedTitle('标题：压缩上下文样式设计')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('会话标题: 压缩上下文样式设计')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('Title: Context compression')).toBe('Context compression');
    expect(cleanGeneratedTitle('# 压缩上下文样式设计')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('- 压缩上下文样式设计')).toBe('压缩上下文样式设计');
  });

  it('剥离引号与书名号', () => {
    expect(cleanGeneratedTitle('“压缩上下文样式设计”')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('「压缩上下文样式设计」')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('《压缩上下文样式设计》')).toBe('压缩上下文样式设计');
    expect(cleanGeneratedTitle('`压缩上下文样式设计`')).toBe('压缩上下文样式设计');
  });

  it('拦截纯代码块标签、残余符号与关键字，回退 null', () => {
    expect(cleanGeneratedTitle('```json\n')).toBeNull();
    expect(cleanGeneratedTitle('```json')).toBeNull();
    expect(cleanGeneratedTitle('```')).toBeNull();
    expect(cleanGeneratedTitle('{}')).toBeNull();
    expect(cleanGeneratedTitle('[]')).toBeNull();
    expect(cleanGeneratedTitle('json')).toBeNull();
    expect(cleanGeneratedTitle('')).toBeNull();
    expect(cleanGeneratedTitle('   ')).toBeNull();
    expect(cleanGeneratedTitle(null)).toBeNull();
    expect(cleanGeneratedTitle(undefined)).toBeNull();
  });

  it('拦截回答式输出（ANSWER_STYLE_RE），回退 null', () => {
    expect(cleanGeneratedTitle('可以的，通过样式设计')).toBeNull();
    expect(cleanGeneratedTitle('好的，马上为您处理')).toBeNull();
    expect(cleanGeneratedTitle('Yes, you can do this')).toBeNull();
    expect(cleanGeneratedTitle('No problem, here is the fix')).toBeNull();
    expect(cleanGeneratedTitle('I can help with that')).toBeNull();
  });

  it('英文非 CJK 标题放宽至 48 字符并在词边界截断', () => {
    expect(cleanGeneratedTitle('Fix session timeout handling')).toBe('Fix session timeout handling');
    expect(cleanGeneratedTitle('Investigate intermittent WebSocket reconnection failures in daemon')).toBe(
      'Investigate intermittent WebSocket reconnection',
    );
    const midWord = cleanGeneratedTitle('Investigate intermittent WebSocket timeout failures in daemon');
    expect(midWord).not.toBeNull();
    expect(midWord!.length).toBeLessThanOrEqual(48);
    expect(midWord).toBe('Investigate intermittent WebSocket timeout');
  });
});

describe('generateTitle language selection', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  const dummyUsage = { record: vi.fn(async () => undefined) } as unknown as DirectUsageRecorder;

  it('uses pure English system prompt when mainLang is en', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Fix login timeout handling' } }] }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    setMainLang('en');

    try {
      const title = await generateTitle(
        { mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' },
        'Why does session login time out after 30s?',
        dummyUsage,
      );
      expect(title).toBe('Fix login timeout handling');
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const body = JSON.parse(String(init.body));
      expect(body.messages[0].content).toContain('session title generator');
      expect(body.messages[0].content).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
