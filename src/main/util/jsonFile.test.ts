/**
 * readJsonFile 单测 —— JSON 读取侧的「损坏留证」契约。
 *
 * 钉住的是本次修掉的真实数据丢失路径：损坏文件此前在 4 个 store 里各自只
 * `log.warn('… starting empty')`，下一次 persist 就用空库覆盖原文件 →
 * 书签 / URL 池 / Chrome 历史 / 已存密码永久丢失且无可抢救副本。
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { readJsonFile } from './jsonFile';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-jsonfile-'));
});

describe('readJsonFile', () => {
  it('文件不存在 → undefined（首次运行，调用方空库起步）', () => {
    expect(readJsonFile(join(dir, 'nope.json'), 'test')).toBeUndefined();
  });

  it('合法 JSON → 解析结果；带 BOM 前缀同样可解析', () => {
    const plain = join(dir, 'ok.json');
    writeFileSync(plain, JSON.stringify({ a: 1, b: [2, 3] }));
    expect(readJsonFile(plain, 'test')).toEqual({ a: 1, b: [2, 3] });

    const withBom = join(dir, 'bom.json');
    writeFileSync(withBom, String.fromCharCode(0xfeff) + JSON.stringify([1, 2]));
    expect(readJsonFile(withBom, 'test')).toEqual([1, 2]);
  });

  it('损坏 JSON → undefined 且留 .corrupt- 副本（本次修复的核心契约）', () => {
    const file = join(dir, 'corrupt.json');
    const broken = '{"a": 1,,,';
    writeFileSync(file, broken);

    expect(readJsonFile(file, 'test')).toBeUndefined();

    const kept = readdirSync(dir).filter((n) => n.startsWith('corrupt.json.corrupt-'));
    expect(kept).toHaveLength(1);
    // 副本内容 = 损坏前的原文（可人工捞回），这是「不再静默丢数据」的全部意义
    expect(readFileSync(join(dir, kept[0]!), 'utf8')).toBe(broken);
    // 原件仍在盘上：留证是复制而非改名
    expect(existsSync(file)).toBe(true);
  });

  it('合法 JSON 不产生 .corrupt- 副本（负对照）', () => {
    const file = join(dir, 'clean.json');
    writeFileSync(file, JSON.stringify({ ok: true }));
    expect(readJsonFile(file, 'test')).toEqual({ ok: true });
    expect(readdirSync(dir).filter((n) => n.includes('.corrupt-'))).toHaveLength(0);
  });
});
