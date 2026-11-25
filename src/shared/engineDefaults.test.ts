import { describe, expect, it } from 'vitest';

import {
  mergeEngineDefaultsPatch,
  registryHost,
  sanitizeCliSettings,
  sanitizeEngineUpdateRegistry,
} from './engineDefaults';

/**
 * 「手机端改引擎默认模型/思考深度设置失败」的根因回归：
 * 手机端曾用 `modelId: x || undefined` 表达「跟随引擎默认」，undefined 键在
 * JSON.stringify 时被丢弃，服务端把它当「未提供」保留旧值 → UI 乐观更新后回弹。
 */
describe('mergeEngineDefaultsPatch — 引擎默认配置的显式清空语义', () => {
  it('未提供的字段保持原值，且不影响其它引擎', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra' }, kimi: { modelId: 'k' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: { effort: 'high' } })).toEqual({
      codex: { modelId: 'x', effort: 'high' },
      kimi: { modelId: 'k' },
    });
  });

  it('空串 / null / 纯空白串 = 显式清空该字段', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra', systemPrompt: 'sys' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: { modelId: '' } })).toEqual({
      codex: { effort: 'ultra', systemPrompt: 'sys' },
    });
    expect(mergeEngineDefaultsPatch(cur, { codex: { effort: null } })).toEqual({
      codex: { modelId: 'x', systemPrompt: 'sys' },
    });
    expect(mergeEngineDefaultsPatch(cur, { codex: { systemPrompt: '   ' } })).toEqual({
      codex: { modelId: 'x', effort: 'ultra' },
    });
  });

  it('字段键整体缺失（JSON 丢弃 undefined 后的 wire 形态）不改任何东西', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: {} })).toEqual(cur);
  });

  it('条目清空后整条移除；全空回 undefined', () => {
    expect(mergeEngineDefaultsPatch({ codex: { modelId: 'x' } }, { codex: { modelId: '' } })).toBeUndefined();
    expect(
      mergeEngineDefaultsPatch({ codex: { modelId: 'x' }, kimi: { modelId: 'k' } }, { codex: { modelId: '' } }),
    ).toEqual({ kimi: { modelId: 'k' } });
  });

  it('非法引擎 id / 非对象条目被忽略，超长字段截断', () => {
    const cur = { codex: { modelId: 'x' } };
    expect(mergeEngineDefaultsPatch(cur, { gemini: { modelId: 'g' }, kimi: 'nope' })).toEqual(cur);
    expect(mergeEngineDefaultsPatch(undefined, { codex: { modelId: 'y'.repeat(300) } })).toEqual({
      codex: { modelId: 'y'.repeat(200) },
    });
  });

  it('非法 patch 保持原值（不整表清空）', () => {
    const cur = { codex: { modelId: 'x' } };
    expect(mergeEngineDefaultsPatch(cur, null)).toEqual(cur);
    expect(mergeEngineDefaultsPatch(cur, [])).toEqual(cur);
    expect(mergeEngineDefaultsPatch(cur, 'nope')).toEqual(cur);
    expect(mergeEngineDefaultsPatch(undefined, null)).toBeUndefined();
  });
});

describe('sanitizeEngineUpdateRegistry & registryHost — 更新源消毒', () => {
  it('只接受 http(s)://...，剥尾斜杠并保留子路径与端口', () => {
    expect(sanitizeEngineUpdateRegistry('https://registry.npmjs.org/')).toBe('https://registry.npmjs.org');
    expect(sanitizeEngineUpdateRegistry('  HTTPS://nexus.corp.local:8081/repository/npm-group///  ')).toBe(
      'https://nexus.corp.local:8081/repository/npm-group',
    );
    expect(sanitizeEngineUpdateRegistry('http://127.0.0.1:4873')).toBe('http://127.0.0.1:4873');
  });

  it('空白、非字符串与其他 scheme 一律收敛为空串', () => {
    for (const bad of ['', '   ', null, undefined, 123, 'registry.npmjs.org', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'https://']) {
      expect(sanitizeEngineUpdateRegistry(bad)).toBe('');
    }
  });

  it('拒绝含空格、引号、shell 元字符、控制字符、userinfo、query 或 hash 的参数注入载荷', () => {
    for (const bad of [
      'https://registry.npmjs.org --allow-scripts=evil',
      'https://registry.npmjs.org"evil',
      "https://registry.npmjs.org'evil",
      'https://registry.npmjs.org`id`',
      'https://registry.npmjs.org\\foo',
      'https://registry.npmjs.org&calc',
      'https://registry.npmjs.org|cat',
      'https://registry.npmjs.org;id',
      'https://registry.npmjs.org\nfoo',
      'https://user:pass@registry.npmjs.org',
      'https://registry.npmjs.org?foo=bar',
      'https://registry.npmjs.org#frag',
    ]) {
      expect(sanitizeEngineUpdateRegistry(bad)).toBe('');
    }
  });

  it('registryHost 提取 host（含非默认端口），非法输入返回 undefined', () => {
    expect(registryHost('https://registry.npmjs.org/')).toBe('registry.npmjs.org');
    expect(registryHost('http://nexus.corp.local:8081/repository/npm-group')).toBe('nexus.corp.local:8081');
    expect(registryHost('')).toBeUndefined();
    expect(registryHost('ftp://bad.local')).toBeUndefined();
  });

  it('sanitizeCliSettings 对 engineUpdateRegistry 走同一消毒', () => {
    const defaults = {
      claudeCliPath: '',
      dshCliPath: '',
      dshSourceDir: '',
      piCliPath: '',
      antigravityCliPath: '',
      antigravityAutoSwitch: false,
      engineUpdateRegistry: '',
    };
    expect(sanitizeCliSettings({ engineUpdateRegistry: 'https://registry.npmjs.org/' }, defaults).engineUpdateRegistry).toBe(
      'https://registry.npmjs.org',
    );
    expect(sanitizeCliSettings({ engineUpdateRegistry: 'https://a.com --bad' }, defaults).engineUpdateRegistry).toBe('');
    expect(sanitizeCliSettings({}, defaults).engineUpdateRegistry).toBe('');
  });
});
