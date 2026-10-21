/**
 * skillStore 单测：computeContentHash 确定性与 origin 标记排除、
 * readSkillMeta frontmatter 解析（BOM/缺文件）、installFromDir 安装
 * （SKILL.md 必需 / name 优先级 / 重名拒绝 / symlink 条目跳过）与
 * 托管目录删除、重命名。每用例独立 tmp 目录。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  computeContentHash,
  installFromDir,
  managedSkillsRoot,
  ORIGIN_MARKER,
  readSkillMeta,
  removeManagedDir,
  renameManagedDir,
  replaceFileAtomic,
} from './skillStore';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-skillstore-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 造一个最小 skill 源目录（SKILL.md + 附属文件）。 */
function makeSrc(name: string, files: Record<string, string> = {}): string {
  const src = join(dir, name);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'SKILL.md'), `---\nname: ${name}\ndescription: 演示 ${name}\n---\n# body\n`);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(src, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return src;
}

describe('computeContentHash', () => {
  it('确定性：与文件创建顺序无关，同内容同 hash', async () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(join(a, 'sub'), { recursive: true });
    mkdirSync(join(b, 'sub'), { recursive: true });
    // a 先建根文件，b 先建子目录文件（创建顺序相反）。
    writeFileSync(join(a, 'x.txt'), 'hello');
    writeFileSync(join(b, 'sub', 'y.txt'), 'world');
    writeFileSync(join(a, 'sub', 'y.txt'), 'world');
    writeFileSync(join(b, 'x.txt'), 'hello');
    const ha = await computeContentHash(a);
    const hb = await computeContentHash(b);
    expect(ha).toBe(hb);
    expect(ha).toMatch(/^[0-9a-f]{64}$/);
  });

  it('内容或路径不同 → hash 不同', async () => {
    const a = makeSrc('h1', { 'f.txt': 'v1' });
    const b = makeSrc('h2', { 'f.txt': 'v2' });
    const c = makeSrc('h3', { 'g.txt': 'v1' });
    const ha = await computeContentHash(a);
    expect(await computeContentHash(b)).not.toBe(ha);
    expect(await computeContentHash(c)).not.toBe(ha);
  });

  it('排除 .cyberslots-origin.json：有无标记 hash 不变', async () => {
    const src = makeSrc('origin-excl', { 'f.txt': 'v' });
    const before = await computeContentHash(src);
    writeFileSync(join(src, ORIGIN_MARKER), '{"managedId":"x"}');
    mkdirSync(join(src, 'nested'), { recursive: true });
    writeFileSync(join(src, 'nested', ORIGIN_MARKER), '{}');
    expect(await computeContentHash(src)).toBe(before);
  });

  it('空目录给空输入 hash；不存在目录返回空串', async () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    expect(await computeContentHash(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await computeContentHash(join(dir, 'ghost'))).toBe('');
  });
});

describe('readSkillMeta', () => {
  it('解析 frontmatter 的 name/description，去引号压一行', async () => {
    const src = join(dir, 'meta');
    mkdirSync(src);
    writeFileSync(join(src, 'SKILL.md'), '---\nname: "my-skill"\ndescription: \'带  多空格   的描述\'\n---\n正文\n');
    expect(await readSkillMeta(src)).toEqual({ name: 'my-skill', description: '带 多空格 的描述' });
  });

  it('文件名大小写不敏感 + 容忍 UTF-8 BOM', async () => {
    const src = join(dir, 'bom');
    mkdirSync(src);
    writeFileSync(join(src, 'skill.md'), `\uFEFF---\nname: bom-skill\ndescription: bom ok\n---\n`);
    expect(await readSkillMeta(src)).toEqual({ name: 'bom-skill', description: 'bom ok' });
  });

  it('缺文件 / 无 frontmatter → { description: \'\' }', async () => {
    expect(await readSkillMeta(join(dir, 'ghost'))).toEqual({ description: '' });
    const src = join(dir, 'nofm');
    mkdirSync(src);
    writeFileSync(join(src, 'SKILL.md'), '# 没有 frontmatter\n');
    expect(await readSkillMeta(src)).toEqual({ description: '' });
  });
});

describe('installFromDir', () => {
  it('安装含附属文件的 skill；symlink 条目被跳过不拷', async () => {
    const src = makeSrc('demo', { 'scripts/run.sh': 'echo hi', 'refs/doc.md': 'doc' });
    // dir junction 在 Windows 不需管理员权限；若环境仍拒绝则跳过该断言。
    let linked = false;
    try {
      symlinkSync(src, join(src, 'self-link'), 'junction');
      linked = true;
    } catch {
      /* 环境不允许 symlink，仅验证常规文件拷贝 */
    }
    const userData = join(dir, 'userData');
    const out = await installFromDir(userData, src);
    expect(out.name).toBe('demo');
    expect(out.description).toBe('演示 demo');
    expect(out.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.dir).toBe(join(managedSkillsRoot(userData), 'demo'));
    expect(readdirSync(out.dir).sort()).toEqual(['SKILL.md', 'refs', 'scripts']);
    if (linked) expect(existsSync(join(out.dir, 'self-link'))).toBe(false);
    // 安装后的 hash 与托管目录实测一致。
    expect(await computeContentHash(out.dir)).toBe(out.contentHash);
  });

  it('name 优先级：opts.name > frontmatter name > basename(srcDir)', async () => {
    const src = makeSrc('fm-name');
    const userData = join(dir, 'userData');
    // frontmatter name 优先于目录名
    expect((await installFromDir(userData, src)).name).toBe('fm-name');
    // opts.name 覆盖 frontmatter
    expect((await installFromDir(userData, src, { name: 'opt-name' })).name).toBe('opt-name');
    // 无 frontmatter name 时退回目录名
    const bare = join(dir, 'bare-dir');
    mkdirSync(bare);
    writeFileSync(join(bare, 'SKILL.md'), '---\ndescription: no name\n---\n');
    expect((await installFromDir(userData, bare)).name).toBe('bare-dir');
  });

  it('重名抛错（消息含 name）；非法名抛错；缺 SKILL.md 抛错', async () => {
    const src = makeSrc('dup');
    const userData = join(dir, 'userData');
    await installFromDir(userData, src);
    await expect(installFromDir(userData, src)).rejects.toThrow(/dup/);
    await expect(installFromDir(userData, src, { name: 'bad/../evil' })).rejects.toThrow(/非法/);
    const noSkill = join(dir, 'no-skill');
    mkdirSync(noSkill);
    writeFileSync(join(noSkill, 'README.md'), 'x');
    await expect(installFromDir(userData, noSkill)).rejects.toThrow(/SKILL\.md/);
  });
});

describe('removeManagedDir / renameManagedDir', () => {
  it('删除幂等；重命名后旧目录消失、新目录在；目标已存在抛错', async () => {
    const userData = join(dir, 'userData');
    await installFromDir(userData, makeSrc('ren'));
    await removeManagedDir(userData, 'ren');
    expect(existsSync(join(managedSkillsRoot(userData), 'ren'))).toBe(false);
    await removeManagedDir(userData, 'ren'); // 幂等不抛

    await installFromDir(userData, makeSrc('old'));
    await installFromDir(userData, makeSrc('taken'));
    await expect(renameManagedDir(userData, 'old', 'taken')).rejects.toThrow(/taken/);
    await renameManagedDir(userData, 'old', 'new');
    expect(existsSync(join(managedSkillsRoot(userData), 'old'))).toBe(false);
    expect(lstatSync(join(managedSkillsRoot(userData), 'new')).isDirectory()).toBe(true);
    await expect(renameManagedDir(userData, 'new', 'bad name!')).rejects.toThrow(/非法/);
  });
});

describe('replaceFileAtomic', () => {
  it.skipIf(process.platform === 'win32')('保留原权限位、原子替换且不留 tmp', async () => {
    const file = join(dir, 'skill.md');
    writeFileSync(file, 'old', { mode: 0o600 });
    await replaceFileAtomic(file, 'new', statSync(file).mode);
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});
