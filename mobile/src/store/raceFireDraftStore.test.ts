/**
 * @vitest-environment jsdom
 *
 * raceFireDraftStore 单元测试（契约 35 / 308）：
 * - 文本与配置写入独立 localStorage 键，附件（images/docs）仅存内存绝不落盘；
 * - 超出 DRAFT_PERSIST_MAX_CHARS（200k）整条跳过持久化、内存保留全量绝不裁剪；
 * - 按插入顺序最多持久化最近 10 个会话，重写既有键须挪到末尾；
 * - 空文本/空附件且未改配置时不保留草稿（并清理已有草稿）；
 * - 损坏 JSON 静默回空，不影响读写。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_PERSISTED_RACE_FIRE_DRAFTS,
  RACE_FIRE_DRAFTS_KEY,
  clearRaceFireDraft,
  getRaceFireDraft,
  resetRaceFireDrafts,
  saveRaceFireDraft,
  type PersistedRaceFireDraft,
} from './raceFireDraftStore';
import { DRAFT_PERSIST_MAX_CHARS } from './remotePersist';

function makeDraft(overrides: Partial<PersistedRaceFireDraft> = {}): PersistedRaceFireDraft {
  return {
    mode: 'full',
    prompt: '重构登录流程',
    sourcePlan: '',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
      racerB: { engine: 'kimi', modelId: 'k3', effort: '' },
      racerC: { engine: 'opencode', modelId: '', effort: '' },
      judge: { engine: 'codex', modelId: 'gpt-5', effort: '' },
      builder: { engine: 'codex', modelId: 'gpt-5', effort: '' },
      auditor: { engine: 'codex', modelId: 'gpt-5', effort: '' },
      auditor2: { engine: 'kimi', modelId: 'k3', effort: '' },
      auditor3: { engine: 'opencode', modelId: '', effort: '' },
      preJudge: { engine: 'codex', modelId: 'gpt-5', effort: '' },
    },
    racerC: false,
    preJudgeMode: 'off',
    designateStrategy: '',
    designateComment: '',
    maxRepairRounds: 2,
    auditorPresetIds: ['builtin:general'],
    auditorOverrides: {},
    configCustomized: false,
    savedAt: 1_700_000_000_000,
    ...overrides,
  };
}

beforeEach(() => {
  resetRaceFireDrafts();
});

afterEach(() => {
  resetRaceFireDrafts();
});

describe('raceFireDraftStore', () => {
  it('保存文本配置到 localStorage，图片与文档仅存内存绝不落盘', () => {
    const img = {
      mime: 'image/png',
      dataBase64: 'AAA_IMG_SECRET',
      previewUrl: 'data:image/png;base64,AAA_IMG_SECRET',
    };
    const doc = {
      key: 'doc-1',
      name: 'spec.pdf',
      mime: 'application/pdf',
      size: 123,
      dataBase64: 'BBB_DOC_SECRET',
      ready: true,
    };

    saveRaceFireDraft('s1', makeDraft({ prompt: '带附件的任务' }), { images: [img], docs: [doc] });

    const loaded = getRaceFireDraft('s1');
    expect(loaded?.persisted?.prompt).toBe('带附件的任务');
    expect(loaded?.media.images).toHaveLength(1);
    expect(loaded?.media.docs).toHaveLength(1);

    const raw = localStorage.getItem(RACE_FIRE_DRAFTS_KEY) ?? '';
    expect(raw).toContain('带附件的任务');
    expect(raw).not.toContain('AAA_IMG_SECRET');
    expect(raw).not.toContain('BBB_DOC_SECRET');
    expect(raw).not.toContain('spec.pdf');

    clearRaceFireDraft('s1');
    expect(getRaceFireDraft('s1')).toBeNull();
    expect(localStorage.getItem(RACE_FIRE_DRAFTS_KEY)).toBeNull();
  });

  it('超过 200000 字符整条跳过持久化且内存保留全量', () => {
    const okText = 'a'.repeat(DRAFT_PERSIST_MAX_CHARS);
    const hugeText = 'b'.repeat(DRAFT_PERSIST_MAX_CHARS + 1);

    saveRaceFireDraft('s-ok', makeDraft({ prompt: okText }), { images: [], docs: [] });
    saveRaceFireDraft('s-huge', makeDraft({ prompt: hugeText }), { images: [], docs: [] });

    expect(getRaceFireDraft('s-huge')?.persisted?.prompt).toHaveLength(DRAFT_PERSIST_MAX_CHARS + 1);
    const persisted = JSON.parse(localStorage.getItem(RACE_FIRE_DRAFTS_KEY) ?? '{}') as Record<string, PersistedRaceFireDraft>;
    expect(persisted['s-ok']?.prompt).toHaveLength(DRAFT_PERSIST_MAX_CHARS);
    expect(persisted['s-huge']).toBeUndefined();
  });

  it('LRU 最多持久化 10 个会话，重写既有键须挪到末尾', () => {
    for (let i = 0; i < MAX_PERSISTED_RACE_FIRE_DRAFTS + 2; i += 1) {
      saveRaceFireDraft(`s-${i}`, makeDraft({ prompt: `p-${i}` }), { images: [], docs: [] });
    }
    saveRaceFireDraft('s-0', makeDraft({ prompt: 'p-0-updated' }), { images: [], docs: [] });

    const persisted = JSON.parse(localStorage.getItem(RACE_FIRE_DRAFTS_KEY) ?? '{}') as Record<string, PersistedRaceFireDraft>;
    const keys = Object.keys(persisted);
    expect(keys).toHaveLength(MAX_PERSISTED_RACE_FIRE_DRAFTS);
    expect(persisted['s-0']?.prompt).toBe('p-0-updated');
    expect(persisted['s-1']).toBeUndefined();
    expect(persisted['s-2']).toBeUndefined();
  });

  it('无文本无附件且未改配置时自动清除草稿；仅改配置时保留草稿', () => {
    saveRaceFireDraft('s1', makeDraft({ prompt: '旧内容' }), { images: [], docs: [] });
    expect(getRaceFireDraft('s1')).not.toBeNull();

    saveRaceFireDraft('s1', makeDraft({ prompt: '   ', configCustomized: false }), { images: [], docs: [] });
    expect(getRaceFireDraft('s1')).toBeNull();

    saveRaceFireDraft('s2', makeDraft({ prompt: '', racerC: true, configCustomized: true }), { images: [], docs: [] });
    expect(getRaceFireDraft('s2')?.persisted?.racerC).toBe(true);
  });
});
