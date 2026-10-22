/**
 * skillProposalReceipts 单测：持久化、损坏文件忽略、上限裁剪、写失败不抛、
 * 危险键拒绝。回执只是 drifted 的提示，当前状态仍由目标文件 hash 判定。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const atomic = vi.hoisted(() => ({ fail: false }));

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../util/atomicFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomicFile')>();
  return {
    ...actual,
    writeJsonAtomicSync: (file: string, value: unknown) => {
      if (atomic.fail) throw new Error('disk full');
      actual.writeJsonAtomicSync(file, value);
    },
  };
});

import { skillProposalReceiptKey, SkillProposalReceipts } from './skillProposalReceipts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-skill-receipts-'));
  atomic.fail = false;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SkillProposalReceipts', () => {
  it('record 后持久化，新实例可读回；缺失文件返回 undefined', () => {
    const file = join(dir, 'skill-proposal-receipts.json');
    expect(existsSync(file)).toBe(false);
    const store = new SkillProposalReceipts(dir);
    expect(store.get('missing')).toBeUndefined();

    const key = skillProposalReceiptKey('s1', 'm1', 0);
    store.record(key, { targetPath: '/p/.claude/skills/x/SKILL.md', savedAt: 123 });
    expect(store.get(key)).toEqual({ targetPath: '/p/.claude/skills/x/SKILL.md', savedAt: 123 });
    expect(existsSync(file)).toBe(true);

    const reloaded = new SkillProposalReceipts(dir);
    expect(reloaded.get(key)).toEqual({ targetPath: '/p/.claude/skills/x/SKILL.md', savedAt: 123 });
  });

  it('损坏/非法文件忽略，留证后不阻塞后续记录', () => {
    const file = join(dir, 'skill-proposal-receipts.json');
    writeFileSync(file, '{not-json');
    const store = new SkillProposalReceipts(dir);
    expect(store.get('x')).toBeUndefined();
    expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true);

    const key = skillProposalReceiptKey('s1', 'm1', 1);
    store.record(key, { entryId: 'e1', savedAt: 1 });
    expect(store.get(key)).toEqual({ entryId: 'e1', savedAt: 1 });
  });

  it('未来版本 ledger 只读：record 不改写原文件', () => {
    const file = join(dir, 'skill-proposal-receipts.json');
    const content = JSON.stringify({ version: 2, receipts: { 's:m:0': { entryId: 'old', savedAt: 1 } } });
    writeFileSync(file, content);
    const store = new SkillProposalReceipts(dir);
    const key = skillProposalReceiptKey('s', 'm', 1);
    store.record(key, { entryId: 'new', savedAt: 2 });
    expect(readFileSync(file, 'utf8')).toBe(content);
    expect(store.get(key)).toEqual({ entryId: 'new', savedAt: 2 });
  });

  it('逐条校验：缺 savedAt / 空目标的条目丢弃', () => {
    const file = join(dir, 'skill-proposal-receipts.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        receipts: {
          's:m:0': { savedAt: 1 },
          's:m:1': { entryId: 'e1', savedAt: 'bad' },
          's:m:2': { entryId: 'e2', savedAt: 2 },
        },
      }),
    );
    const store = new SkillProposalReceipts(dir);
    expect(store.get('s:m:0')).toBeUndefined();
    expect(store.get('s:m:1')).toBeUndefined();
    expect(store.get('s:m:2')).toEqual({ entryId: 'e2', savedAt: 2 });
  });

  it('写失败只告警，内存值仍可读', () => {
    atomic.fail = true;
    const store = new SkillProposalReceipts(dir);
    const key = skillProposalReceiptKey('s1', 'm1', 2);
    expect(() => store.record(key, { entryId: 'e1', savedAt: 1 })).not.toThrow();
    expect(store.get(key)).toEqual({ entryId: 'e1', savedAt: 1 });
  });

  it('危险键拒绝写入', () => {
    const store = new SkillProposalReceipts(dir);
    store.record('__proto__', { entryId: 'e1', savedAt: 1 });
    store.record('constructor', { entryId: 'e2', savedAt: 2 });
    expect(store.get('__proto__')).toBeUndefined();
    expect(store.get('constructor')).toBeUndefined();
  });

  it('超过 2000 条按 savedAt 保留最新', () => {
    const store = new SkillProposalReceipts(dir);
    for (let i = 0; i < 2001; i++) {
      store.record(skillProposalReceiptKey('s1', 'm1', i), { entryId: `e${i}`, savedAt: i + 1 });
    }
    const parsed = JSON.parse(readFileSync(join(dir, 'skill-proposal-receipts.json'), 'utf8')) as {
      receipts: Record<string, unknown>;
    };
    const keys = Object.keys(parsed.receipts);
    expect(keys).toHaveLength(2000);
    expect(keys).not.toContain(skillProposalReceiptKey('s1', 'm1', 0));
    expect(keys).toContain(skillProposalReceiptKey('s1', 'm1', 2000));
  });
});
