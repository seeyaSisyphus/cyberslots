import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const failCache = vi.hoisted(() => ({ shouldExtract: vi.fn(() => false) }));
vi.mock('electron', () => ({ app: { getPath: () => join(tmpdir(), 'cyberslots-policy-test') } }));
vi.mock('./documentFailureCache', () => ({ documentFailureCache: failCache }));

import type { DocumentAttachmentSettings, EngineId } from '@shared/types';
import { isDocumentNativeForced, matchesModelPattern, resolveNativeDocumentExtensions } from './documentPolicy';

const KAP_NATIVE = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx']);
const OPENCODE_NATIVE = new Set(['.pdf']);

function settings(overrides: DocumentAttachmentSettings['overrides'] = []): DocumentAttachmentSettings {
  return { kimiKap: 'auto', opencodePdf: 'auto', overrides };
}

function decision(engine: EngineId, ext: string, opts: Partial<Parameters<typeof resolveNativeDocumentExtensions>[0]> = {}) {
  const { engineNativeExtensions, ...rest } = opts;
  const set = resolveNativeDocumentExtensions({
    engine,
    modelId: opts.modelId ?? 'kimi-k3',
    engineNativeExtensions: engineNativeExtensions ?? (engine === 'kimi' ? KAP_NATIVE : OPENCODE_NATIVE),
    settings: opts.settings ?? settings(),
    ...rest,
  } as Parameters<typeof resolveNativeDocumentExtensions>[0]);
  return set.has(ext);
}

beforeEach(() => {
  failCache.shouldExtract.mockReset();
  failCache.shouldExtract.mockReturnValue(false);
});

describe('documentPolicy', () => {
  it('* 通配匹配大小写不敏感', () => {
    expect(matchesModelPattern('kimi-k3-256k', 'kimi-k3*')).toBe(true);
    expect(matchesModelPattern('provider/model-x', 'Provider/*')).toBe(true);
    expect(matchesModelPattern('other/model', 'kimi-k3*')).toBe(false);
  });

  it('KAP auto：无模型元数据时信任引擎原生通道', () => {
    expect(decision('kimi', '.pdf')).toBe(true);
    expect(decision('kimi', '.xlsx')).toBe(true);
  });

  it('opencode auto：模型元数据明确不支持 → PDF 改提取', () => {
    expect(decision('opencode', '.pdf', { modelId: 'p/m', modelDocumentExtensions: new Set() })).toBe(false);
  });

  it('opencode auto：模型元数据支持 PDF → 原生发送', () => {
    expect(decision('opencode', '.pdf', { modelId: 'p/m', modelDocumentExtensions: new Set(['.pdf']) })).toBe(true);
  });

  it('引擎原生集合之外的扩展名永远本地提取', () => {
    expect(resolveNativeDocumentExtensions({
      engine: 'opencode',
      modelId: 'p/m',
      engineNativeExtensions: OPENCODE_NATIVE,
      settings: settings(),
    }).has('.docx')).toBe(false);
  });

  it('模型级覆盖优先：extract 强制本地提取，extensions 限定生效', () => {
    const cfg = settings([
      { engine: 'kimi', modelPattern: 'kimi-k3*', mode: 'extract' },
      { engine: 'kimi', modelPattern: '*', mode: 'native', extensions: ['.pdf'] },
    ]);
    expect(decision('kimi', '.pdf', { modelId: 'kimi-k3', settings: cfg })).toBe(false);
    expect(decision('kimi', '.pdf', { modelId: 'other', settings: cfg })).toBe(true);
    expect(decision('kimi', '.docx', { modelId: 'other', settings: cfg })).toBe(true); // 未命中 ext 限定，走 auto
  });

  it('通道模式 extract/native 显式覆盖 auto 推断', () => {
    expect(decision('kimi', '.pdf', { settings: { ...settings(), kimiKap: 'extract' } })).toBe(false);
    expect(decision('opencode', '.pdf', {
      modelDocumentExtensions: new Set(),
      settings: { ...settings(), opencodePdf: 'native' },
    })).toBe(true);
  });

  it('失败负缓存命中 → 强制本地提取', () => {
    failCache.shouldExtract.mockReturnValue(true);
    expect(decision('kimi', '.pdf')).toBe(false);
  });
});

describe('isDocumentNativeForced（交接期保守规则的让位判据）', () => {
  it('通道默认档 = native → 用户显式强制', () => {
    expect(isDocumentNativeForced('opencode', 'qoder/Sonus 400K', { ...settings(), opencodePdf: 'native' })).toBe(true);
    expect(isDocumentNativeForced('kimi', 'kimi-k3', { ...settings(), kimiKap: 'native' })).toBe(true);
  });

  it('auto / extract 且无 override → false（交接期元数据缺失时走本地提取）', () => {
    expect(isDocumentNativeForced('opencode', 'qoder/Sonus 400K', settings())).toBe(false);
    expect(isDocumentNativeForced('opencode', 'qoder/Sonus 400K', { ...settings(), opencodePdf: 'extract' })).toBe(false);
  });

  it('模型级 override=native 命中（含通配）→ true；override=extract 不算强制', () => {
    const cfg = settings([
      { engine: 'opencode', modelPattern: 'qoder/*', mode: 'native', extensions: ['.pdf'] },
      { engine: 'opencode', modelPattern: 'other/*', mode: 'extract' },
    ]);
    expect(isDocumentNativeForced('opencode', 'qoder/Sonus 400K', cfg)).toBe(true);
    expect(isDocumentNativeForced('opencode', 'other/model', cfg)).toBe(false);
  });
});
