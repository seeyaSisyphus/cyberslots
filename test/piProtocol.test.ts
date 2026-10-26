/**
 * piProtocol 单测 —— wire 帧解析与**纯归一**（不含进程/事件）。
 *
 * 这些断言是 Pi 协议事实的**可执行锚点**：字段名、三桶语义、思考档映射、
 * delta-only 消息形状一旦漂移，适配器的事件投影会静默错，故在此逐条钉死。
 */

import { describe, expect, it } from 'vitest';

import {
  PI_THINKING_LEVELS,
  clampPiThinkingLevel,
  parsePiFrame,
  parsePiModelSlug,
  piAssistantText,
  piAssistantThinking,
  piDefaultThinkingLevel,
  piModelSlug,
  piThinkingLevels,
  piToolCalls,
  piToolDiff,
  piToolKind,
  piToolLocations,
  piToolResultText,
  piToolStatus,
  piToolTitle,
  piToolWriteContent,
  piUsageBuckets,
  piUsageCost,
  piUsageTotals,
  type PiModel,
} from '../src/main/engine/pi/piProtocol';

describe('piProtocol · 帧解析（严格 LF）', () => {
  it('接受 LF 记录，剥掉 CRLF 的 CR；空行跳过', () => {
    expect(parsePiFrame('{"type":"agent_start"}').frame).toEqual({ type: 'agent_start' });
    expect(parsePiFrame('{"type":"agent_start"}\r').frame).toEqual({ type: 'agent_start' });
    expect(parsePiFrame('   ').skip).toBe(true);
  });

  it('畸形 JSON / 缺 type 返回 error（不吞）', () => {
    expect(parsePiFrame('{oops').error).toMatch(/json-parse/);
    expect(parsePiFrame('{"foo":1}').error).toBe('frame-missing-type');
    expect(parsePiFrame('[1,2]').error).toBe('frame-missing-type');
  });

  it('U+2028 在 JSON 字符串里是合法字符（不得当行边界）', () => {
    const frame = parsePiFrame('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"a\u2028b"}}');
    expect(frame.frame?.type).toBe('message_update');
  });
});

describe('piProtocol · 用量三桶', () => {
  it('三桶互斥映射（input 不含缓存）', () => {
    expect(piUsageBuckets({ input: 100, cacheRead: 40, cacheWrite: 10, output: 20 })).toEqual({
      input: 100,
      cacheRead: 40,
      cacheWrite: 10,
      output: 20,
    });
  });

  it('缺失字段按 0 补齐；全缺返回 undefined', () => {
    expect(piUsageBuckets({ output: 5 })).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 5 });
    expect(piUsageBuckets(undefined)).toBeUndefined();
    expect(piUsageBuckets({})).toBeUndefined();
  });

  it('计费输入 = 三桶之和；总 token 含 output；费用取 cost.total', () => {
    expect(piUsageTotals({ input: 100, cacheRead: 40, cacheWrite: 10, output: 20 })).toEqual({ billedInput: 150, total: 170 });
    expect(piUsageCost({ cost: { total: 0.25 } })).toBe(0.25);
    expect(piUsageCost({})).toBeUndefined();
  });
});

describe('piProtocol · 模型与思考档', () => {
  const base: PiModel = { id: 'm', provider: 'p', reasoning: true };

  it('slug = provider/id；modelId 可含斜杠（只按第一个 / 切）', () => {
    expect(piModelSlug({ provider: 'openrouter', id: 'anthropic/claude' })).toBe('openrouter/anthropic/claude');
    expect(parsePiModelSlug('openrouter/anthropic/claude')).toEqual({ provider: 'openrouter', modelId: 'anthropic/claude' });
    expect(parsePiModelSlug('noslash')).toBeUndefined();
    expect(parsePiModelSlug('/leading')).toBeUndefined();
  });

  it('非 reasoning 模型只有 off', () => {
    expect(piThinkingLevels({ ...base, reasoning: false })).toEqual(['off']);
    expect(piDefaultThinkingLevel({ ...base, reasoning: false })).toBe('off');
  });

  it('xhigh / max 只有显式映射时才支持；null 标记不支持', () => {
    expect(piThinkingLevels(base)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(piThinkingLevels({ ...base, thinkingLevelMap: { max: 'max' } })).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'max',
    ]);
    expect(piThinkingLevels({ ...base, thinkingLevelMap: { xhigh: null, max: 'max' } })).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'max',
    ]);
    expect(piThinkingLevels({ ...base, thinkingLevelMap: { xhigh: 'xhigh', max: null } })).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
  });

  it('默认档 = max（可用时），否则按全序向下取最高可用档', () => {
    expect(piDefaultThinkingLevel({ ...base, thinkingLevelMap: { max: 'max' } })).toBe('max');
    expect(piDefaultThinkingLevel({ ...base, thinkingLevelMap: { xhigh: 'xhigh' } })).toBe('xhigh');
    expect(piDefaultThinkingLevel(base)).toBe('high');
    // 只到 minimal：仍向下取 minimal（不硬发 high 让引擎静默 clamp）。
    expect(piDefaultThinkingLevel({ ...base, thinkingLevelMap: { low: null, medium: null, high: null } })).toBe('minimal');
  });

  it('clamp：逐字复刻官方「先向上、再向下」（显式档不可用时取最近可用档）', () => {
    // 官方 packages/ai/src/models.ts clampThinkingLevel：indexOf 之后先向后（更高）
    // 找，再向前（更低）找。只有 off/minimal/high 可用时，显式 low → high（向上），
    // 显式 max → high（向下）。
    const sparse: PiModel = { ...base, thinkingLevelMap: { low: null, medium: null } };
    expect(piThinkingLevels(sparse)).toEqual(['off', 'minimal', 'high']);
    expect(clampPiThinkingLevel(sparse, 'low')).toBe('high');
    expect(clampPiThinkingLevel(sparse, 'max')).toBe('high');
    // 只有 off/minimal 可用：显式 max 向下取 minimal。
    const lowOnly: PiModel = { ...base, thinkingLevelMap: { low: null, medium: null, high: null } };
    expect(clampPiThinkingLevel(lowOnly, 'max')).toBe('minimal');
    // 已可用原样返回；未知档回落首档（官方 requestedIndex === -1 分支）。
    expect(clampPiThinkingLevel(base, 'low')).toBe('low');
    expect(clampPiThinkingLevel(base, 'bogus')).toBe('off');
    // 未显式给档才走「默认 max」链（与 clamp 分离）。
    expect(clampPiThinkingLevel(base, undefined)).toBe('high');
    expect(clampPiThinkingLevel({ ...base, thinkingLevelMap: { max: 'max' } }, undefined)).toBe('max');
  });

  it('档位全序与 Pi EXTENDED_THINKING_LEVELS 一致（含 max）', () => {
    expect(PI_THINKING_LEVELS).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('piProtocol · 消息内容', () => {
  it('assistant 正文/思考拼接；toolCall 块抽取', () => {
    const message = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'text', text: 'hello ' },
        { type: 'text', text: 'world' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
      ],
    };
    expect(piAssistantText(message)).toBe('hello world');
    expect(piAssistantThinking(message)).toBe('plan');
    expect(piToolCalls(message)).toEqual([{ id: 'c1', name: 'bash', args: { command: 'ls' } }]);
  });

  it('工具结果：文本 + 图片占位；纯图片也给 [image]', () => {
    expect(piToolResultText({ content: [{ type: 'text', text: 'ok' }] })).toBe('ok');
    expect(piToolResultText({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] })).toBe('[image]');
    expect(
      piToolResultText({ content: [{ type: 'text', text: 'see' }, { type: 'image', data: 'x', mimeType: 'image/png' }] }),
    ).toBe('see\n[image]');
    expect(piToolResultText({})).toBeUndefined();
  });

  it('工具卡状态：isError → failed（渲染层词表里没有 error）', () => {
    expect(piToolStatus(false)).toBe('completed');
    expect(piToolStatus(true)).toBe('failed');
  });
});

describe('piProtocol · 工具归一', () => {
  it('toolKind 词表（read/edit/search/execute/fetch/other）', () => {
    expect(piToolKind('bash')).toBe('execute');
    expect(piToolKind('read')).toBe('read');
    expect(piToolKind('ls')).toBe('read');
    expect(piToolKind('edit')).toBe('edit');
    expect(piToolKind('write')).toBe('edit');
    expect(piToolKind('grep')).toBe('search');
    expect(piToolKind('find')).toBe('search');
    expect(piToolKind('web_fetch')).toBe('fetch');
    expect(piToolKind('mcp__srv__tool')).toBe('other');
    expect(piToolKind('mystery')).toBe('other');
  });

  it('标题：命令 > 路径(+pattern) > pattern > url > 工具名', () => {
    expect(piToolTitle('bash', { command: 'ls -la' })).toBe('ls -la');
    expect(piToolTitle('grep', { pattern: 'TODO', path: 'src' })).toBe('TODO · src');
    expect(piToolTitle('read', { path: 'a.ts' })).toBe('a.ts');
    expect(piToolTitle('grep', { pattern: 'TODO' })).toBe('TODO');
    expect(piToolTitle('web_fetch', { url: 'https://x' })).toBe('https://x');
    expect(piToolTitle('mystery', {})).toBe('mystery');
  });

  it('locations 取路径类参数；diff 取 edits[0]；write 取 content', () => {
    expect(piToolLocations({ path: 'a.ts' })).toEqual(['a.ts']);
    expect(piToolLocations({})).toEqual([]);
    expect(piToolDiff({ path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] })).toEqual({
      path: 'a.ts',
      oldText: 'a',
      newText: 'b',
    });
    expect(piToolDiff({ path: 'a.ts' })).toBeUndefined();
    expect(piToolWriteContent({ path: 'a.ts', content: 'hi' })).toBe('hi');
  });
});
