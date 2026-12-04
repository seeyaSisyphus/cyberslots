/**
 * skillProjector 单测：目标目录表、project（symlink 优先 / copy 回退 /
 * 不覆盖外来目录 / 自证后刷新）、unproject（removed / skipped-foreign /
 * gone）、projectionDrifted 与 verifyOrigin 两路自证。每用例独立 tmp
 * 目录，managedRoot/目标根都落在 tmp 内，不碰真实引擎目录。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ManagedSkillEntry, SkillProjectionRecord } from '@shared/types';

import {
  defaultSkillTargetDir,
  project,
  projectionDrifted,
  unproject,
  verifyOrigin,
} from './skillProjector';
import { computeContentHash, ORIGIN_MARKER } from './skillStore';
import { pathVolumeCaseInsensitive } from '../util/pathIdentity';

let dir: string;
let managedRoot: string;
let srcDir: string;
let entry: ManagedSkillEntry;

/** 目标 skills 根（模拟引擎目录，如 ~/.claude/skills）。 */
function targetRoot(): string {
  return join(dir, 'home', '.claude', 'skills');
}

function destDir(): string {
  return join(targetRoot(), entry.name);
}

/** 重建 src 内容并同步 entry.contentHash（模拟托管目录当前状态）。 */
async function syncHash(): Promise<void> {
  entry.contentHash = await computeContentHash(srcDir);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cs-projector-'));
  managedRoot = join(dir, 'userData', 'skills');
  srcDir = join(managedRoot, 'demo');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n');
  writeFileSync(join(srcDir, 'extra.txt'), 'v1');
  entry = {
    id: 'sk-demo-1',
    name: 'demo',
    description: 'd',
    engines: { claude: true },
    contentHash: '',
    installedAt: Date.now(),
    projections: [],
  };
  await syncHash();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('defaultSkillTargetDir', () => {
  it('五个目标严格按目录表解析，并支持自定义 claudeHome（CLAUDE_CONFIG_DIR）', () => {
    const r = defaultSkillTargetDir('/home/u', '/home/u/.codex', '/home/u/.kimi-code');
    expect(r('codex')).toBe(join('/home/u/.codex', 'skills'));
    expect(r('kimi')).toBe(join('/home/u/.kimi-code', 'skills'));
    expect(r('claude')).toBe(join('/home/u', '.claude', 'skills'));
    expect(r('opencode')).toBe(join('/home/u', '.config', 'opencode', 'skills'));
    expect(r('generic')).toBe(join('/home/u', '.agents', 'skills'));

    const custom = defaultSkillTargetDir('/home/u', '/home/u/.codex', '/home/u/.kimi-code', '/custom/claude-dir');
    expect(custom('claude')).toBe(join('/custom/claude-dir', 'skills'));
  });
});

describe('project', () => {
  it('copy 模式：建目录 + 拷文件 + 写 origin 标记，fallback=false', async () => {
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(out.status).toBe('projected');
    if (out.status !== 'projected') return;
    expect(out.fallback).toBe(false);
    expect(out.record).toEqual({
      target: 'claude',
      path: destDir(),
      method: 'copy',
      hash: entry.contentHash,
    } satisfies SkillProjectionRecord);
    expect(readFileSync(join(destDir(), 'extra.txt'), 'utf8')).toBe('v1');
    const marker = JSON.parse(readFileSync(join(destDir(), ORIGIN_MARKER), 'utf8')) as Record<string, unknown>;
    expect(marker.managedId).toBe(entry.id);
    expect(marker.contentHash).toBe(entry.contentHash);
    expect(marker.method).toBe('copy');
  });

  it('默认模式：symlink 优先；本机不允许时回退 copy 且 fallback=true', async () => {
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir() });
    expect(out.status).toBe('projected');
    if (out.status !== 'projected') return;
    if (out.record.method === 'symlink') {
      // junction 建成：lstat 视为 symbolic link，无需管理员权限。
      expect(out.fallback).toBe(false);
      expect(lstatSync(destDir()).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(destDir(), 'extra.txt'), 'utf8')).toBe('v1');
    } else {
      expect(out.record.method).toBe('copy');
      expect(out.fallback).toBe(true);
      expect(existsSync(join(destDir(), ORIGIN_MARKER))).toBe(true);
    }
  });

  it('不覆盖：dest 是外来真实目录（无 origin）→ conflict 且内容原封不动', async () => {
    mkdirSync(destDir(), { recursive: true });
    writeFileSync(join(destDir(), 'user-file.txt'), 'mine');
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir() });
    expect(out.status).toBe('conflict');
    expect(out).toEqual({ status: 'conflict', path: destDir() });
    expect(readFileSync(join(destDir(), 'user-file.txt'), 'utf8')).toBe('mine');
    expect(existsSync(join(destDir(), 'extra.txt'))).toBe(false);
  });

  it('他人 copy 投影（managedId 不同）也视为外来 → conflict', async () => {
    const other = { ...entry, id: 'sk-other', name: 'demo' };
    const first = await project(other, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(first.status).toBe('projected');
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(out.status).toBe('conflict');
  });

  it('自己的投影重复 project → 先删再建，src 变更后内容刷新', async () => {
    const first = await project(entry, { target: 'claude', srcDir, destDir: destDir() });
    expect(first.status).toBe('projected');
    writeFileSync(join(srcDir, 'extra.txt'), 'v2');
    writeFileSync(join(srcDir, 'new.txt'), 'added');
    await syncHash();
    const second = await project(entry, { target: 'claude', srcDir, destDir: destDir() });
    expect(second.status).toBe('projected');
    if (second.status !== 'projected') return;
    expect(second.record.hash).toBe(entry.contentHash);
    // symlink 实时反映 src；copy 则靠重建拷贝 —— 两者都应看到 v2。
    expect(readFileSync(join(destDir(), 'extra.txt'), 'utf8')).toBe('v2');
    expect(readFileSync(join(destDir(), 'new.txt'), 'utf8')).toBe('added');
  });

  it('目标根不存在时自动 mkdir recursive', async () => {
    expect(existsSync(targetRoot())).toBe(false);
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(out.status).toBe('projected');
    expect(existsSync(targetRoot())).toBe(true);
  });
});

describe('unproject', () => {
  it('删自己的 copy 投影（含 origin 标记整目录删）', async () => {
    await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(await unproject(destDir(), managedRoot, entry.id)).toBe('removed');
    expect(existsSync(destDir())).toBe(false);
  });

  it('外来目录 → skipped-foreign 且绝不删用户文件', async () => {
    mkdirSync(destDir(), { recursive: true });
    writeFileSync(join(destDir(), 'user-file.txt'), 'mine');
    expect(await unproject(destDir(), managedRoot, entry.id)).toBe('skipped-foreign');
    expect(readFileSync(join(destDir(), 'user-file.txt'), 'utf8')).toBe('mine');
  });

  it('他人 copy 投影 → skipped-foreign；目标不存在 → gone（幂等）', async () => {
    const other = { ...entry, id: 'sk-other' };
    await project(other, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(await unproject(destDir(), managedRoot, entry.id)).toBe('skipped-foreign');
    expect(existsSync(destDir())).toBe(true);
    expect(await unproject(join(targetRoot(), 'ghost'), managedRoot, entry.id)).toBe('gone');
  });
});

describe('projectionDrifted', () => {
  it('copy 投影：改 dest 文件 → true；重投影刷新后 → false', async () => {
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    if (out.status !== 'projected') throw new Error('unreachable');
    expect(await projectionDrifted(destDir(), 'copy', out.record.hash)).toBe(false);
    // 用户改了引擎目录侧副本
    writeFileSync(join(destDir(), 'extra.txt'), 'tampered');
    expect(await projectionDrifted(destDir(), 'copy', out.record.hash)).toBe(true);
    // 托管目录同步该改动并重投影 → 以新 hash 为基准不再漂移
    writeFileSync(join(srcDir, 'extra.txt'), 'tampered');
    await syncHash();
    const again = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    if (again.status !== 'projected') throw new Error('unreachable');
    expect(await projectionDrifted(destDir(), 'copy', again.record.hash)).toBe(false);
  });

  it('origin 标记不计入漂移；symlink 恒 false；dest 缺失 false', async () => {
    const out = await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    if (out.status !== 'projected') throw new Error('unreachable');
    // 标记文件存在于 dest 但不影响 hash 比较（skillStore 已排除）。
    expect(existsSync(join(destDir(), ORIGIN_MARKER))).toBe(true);
    expect(await projectionDrifted(destDir(), 'copy', out.record.hash)).toBe(false);
    // symlink 内容即托管目录，无漂移概念。
    expect(await projectionDrifted(srcDir, 'symlink', 'whatever')).toBe(false);
    expect(await projectionDrifted(join(targetRoot(), 'ghost'), 'copy', 'x')).toBe(false);
  });
});

describe('verifyOrigin', () => {
  it('symlink：realpath 解析进 managedRoot → true；指向别处 → false', async () => {
    const linkIn = join(dir, 'link-in');
    const linkOut = join(dir, 'link-out');
    let made = true;
    try {
      symlinkSync(srcDir, linkIn, 'junction');
      symlinkSync(dir, linkOut, 'junction');
    } catch {
      made = false; // 环境不允许 symlink，跳过本用例断言
    }
    if (made) {
      expect(await verifyOrigin(linkIn, managedRoot, entry.id)).toBe(true);
      expect(await verifyOrigin(linkOut, managedRoot, entry.id)).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32' || pathVolumeCaseInsensitive(tmpdir()))('POSIX：大小写不同的兄弟目录不算 managedRoot 内', async () => {
    const caseRoot = join(dir, 'Managed');
    const lowerRoot = join(dir, 'managed');
    const link = join(dir, 'link-case');
    mkdirSync(caseRoot);
    mkdirSync(lowerRoot);
    try {
      symlinkSync(lowerRoot, link, 'junction');
    } catch {
      return; // 环境不允许 symlink
    }
    expect(await verifyOrigin(link, caseRoot, entry.id)).toBe(false);
  });

  it('copy：origin 标记 managedId 匹配 → true；不匹配/缺失 → false', async () => {
    await project(entry, { target: 'claude', srcDir, destDir: destDir(), method: 'copy' });
    expect(await verifyOrigin(destDir(), managedRoot, entry.id)).toBe(true);
    expect(await verifyOrigin(destDir(), managedRoot, 'sk-other')).toBe(false);
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    expect(await verifyOrigin(plain, managedRoot, entry.id)).toBe(false);
    expect(await verifyOrigin(join(dir, 'ghost'), managedRoot, entry.id)).toBe(false);
  });
});
