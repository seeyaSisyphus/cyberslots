/**
 * ShadowGit 的 raw/numstat/详细统计原语。
 *
 * 归因精度依赖「两侧 blob hash」而不只是行数：回退闸门要判断快照之间某文件是否
 * 真的被换过内容（hash 相等 = 无需回退），纯行尾翻转要能和真实内容变更区分开。
 * 这里锁住四条语义：
 *  1. diffRawBetween 的 added/deleted/modified 与两侧 hash 空值口径；
 *  2. diffStatDetailed 沿用 diffStat 的 M+0/0（纯 EOL）过滤；
 *  3. diffNumstatBetween 的 ignoreWhitespace 只抹掉纯空白差异；
 *  4. diffStatDetailed 的 newHash 就是当前工作树内容的 blob hash。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  // 回退到系统临时目录而不是 process.cwd()：TEMP/TMP 未设置时（CI/Linux），
  // cwd 回退会把测试目录建在仓库根，进程被强杀时留下未跟踪垃圾。
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-raw-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ShadowGit } from './shadowGit';

// 顶层清理：第二个 describe（showBytes）在第一个 describe 结束后仍会使用
// 同一个 userData；清理挂在第一个 describe 内会导致第二次创建后无人回收。
afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('ShadowGit 快照间 diff 原语', () => {
  const rootFor = (name: string): string => {
    const root = join(userData, name);
    mkdirSync(root, { recursive: true });
    return root;
  };

  /** 固定被验证的 git 配置（契约 203）：宿主可能把 core.quotePath 设为 false，
   *  那样退化实现（不带 -z、不做 unquote）也能输出原样路径而假绿。在影子库
   *  里钉成 true 后，只有命令行 -c core.quotePath=false + -z 的实现才过。 */
  const forceQuotePath = (root: string): void => {
    execFileSync('git', [
      '--git-dir',
      join(userData, 'shadow-git', ShadowGit.repoNameFor(root)),
      'config',
      'core.quotePath',
      'true',
    ]);
  };

  it('modified：两侧 hash 均非空且不同', async () => {
    const git = new ShadowGit();
    const root = rootFor('modify');
    writeFileSync(join(root, 'a.txt'), 'one\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    writeFileSync(join(root, 'a.txt'), 'one\ntwo\n');
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    const entry = (await git.diffRawBetween(root, t1!, t2!)).get('a.txt');
    expect(entry?.status).toBe('modified');
    expect(entry?.oldHash).toBeTruthy();
    expect(entry?.newHash).toBeTruthy();
    expect(entry?.oldHash).not.toBe(entry?.newHash);
  });

  it('added：oldHash 为 null、newHash 非空', async () => {
    const git = new ShadowGit();
    const root = rootFor('add');
    writeFileSync(join(root, 'keep.txt'), 'keep\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    writeFileSync(join(root, 'new.txt'), 'brand new\n');
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    const entry = (await git.diffRawBetween(root, t1!, t2!)).get('new.txt');
    expect(entry?.status).toBe('added');
    expect(entry?.oldHash).toBeNull();
    expect(entry?.newHash).toBeTruthy();
  });

  it('deleted：oldHash 非空、newHash 为 null', async () => {
    const git = new ShadowGit();
    const root = rootFor('delete');
    writeFileSync(join(root, 'gone.txt'), 'bye\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    rmSync(join(root, 'gone.txt'));
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    const entry = (await git.diffRawBetween(root, t1!, t2!)).get('gone.txt');
    expect(entry?.status).toBe('deleted');
    expect(entry?.oldHash).toBeTruthy();
    expect(entry?.newHash).toBeNull();
  });

  it('diffStatDetailed 滤除纯行尾翻转（M + 0/0）', async () => {
    const git = new ShadowGit();
    const root = rootFor('crlf');
    writeFileSync(join(root, 'eol.txt'), 'aa\nbb\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    // 内容逐字节不同（CR 插入），但 --ignore-cr-at-eol 下无内容变更。
    writeFileSync(join(root, 'eol.txt'), 'aa\r\nbb\r\n');
    const detailed = await git.diffStatDetailed(root, t1!);
    expect(detailed.has('eol.txt')).toBe(false);
  });

  it('diffNumstatBetween：ignoreWhitespace 让纯缩进变更归零，非 -w 仍非零', async () => {
    const git = new ShadowGit();
    const root = rootFor('whitespace');
    writeFileSync(join(root, 'w.txt'), 'line one\nline two\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    writeFileSync(join(root, 'w.txt'), '  line one\n  line two\n');
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    const plain = (await git.diffNumstatBetween(root, t1!, t2!)).get('w.txt');
    expect(plain).toBeTruthy();
    expect((plain?.adds ?? 0) + (plain?.dels ?? 0)).toBeGreaterThan(0);

    // git 对「纯空白差异」的文件在 `--numstat -w` 下可能整条省略 —— 省略即零变更，
    // 故按 {0,0} 语义断言（缺省视作 0），非 -w 口径非零才是这条用例的失败点。
    const ignored = (await git.diffNumstatBetween(root, t1!, t2!, undefined, { ignoreWhitespace: true })).get('w.txt');
    expect(ignored?.adds ?? 0).toBe(0);
    expect(ignored?.dels ?? 0).toBe(0);
  });

  it('raw diff 的 blob hash 固定为全长 40 字符（不受 core.abbrev 升位影响）', async () => {
    const git = new ShadowGit();
    const root = rootFor('fullhash');
    writeFileSync(join(root, 'f.txt'), 'one\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    writeFileSync(join(root, 'f.txt'), 'one\ntwo\n');
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    // 落账 hash 会被跨进程/跨回合全等比较；缩写长度随对象数增长而变，
    // 一旦升位，同一 blob 的新旧缩写就永远对不上（回退被永久误拦）。
    const between = (await git.diffRawBetween(root, t1!, t2!)).get('f.txt');
    expect(between?.oldHash).toHaveLength(40);
    expect(between?.newHash).toHaveLength(40);

    const detailed = (await git.diffStatDetailed(root, t1!)).get('f.txt');
    expect(detailed?.oldHash).toHaveLength(40);
    expect(detailed?.newHash).toHaveLength(40);
  });

  it('diffStatDetailed 的 newHash 等于当前内容在后续快照中的 hash', async () => {
    const git = new ShadowGit();
    const root = rootFor('newhash');
    writeFileSync(join(root, 'f.txt'), 'v1\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    writeFileSync(join(root, 'f.txt'), 'v1\nv2\n');
    const detailed = (await git.diffStatDetailed(root, t1!)).get('f.txt');
    expect(detailed?.status).toBe('modified');
    expect(detailed?.newHash).toBeTruthy();

    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();
    const raw = (await git.diffRawBetween(root, t1!, t2!)).get('f.txt');
    expect(detailed?.newHash).toBe(raw?.newHash);
  });

  it('非 ASCII 路径：raw diff 的键是原样 UTF-8（-z 不做 C-style 引号）', async () => {
    const git = new ShadowGit();
    const root = rootFor('unicode-raw');
    const rel = '中文.txt';
    writeFileSync(join(root, rel), 'one\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();
    // 退化实现（无 -z）在 core.quotePath=true 下输出 `"\344\270\255..."`：
    // 如果不钉这个配置，宿主恰好 quotePath=false 时旧实现会假绿。
    forceQuotePath(root);

    writeFileSync(join(root, rel), 'one\ntwo\n');
    const t2 = await git.snapshot(root);
    expect(t2).toBeTruthy();

    const entry = (await git.diffRawBetween(root, t1!, t2!)).get(rel);
    expect(entry?.status).toBe('modified');
    expect(entry?.oldHash).toBeTruthy();
    expect(entry?.newHash).toBeTruthy();
    expect(entry?.oldHash).not.toBe(entry?.newHash);
  });

  it('非 ASCII 路径：diffStatDetailed 的键是原样 UTF-8 且 newHash 为全长', async () => {
    const git = new ShadowGit();
    const root = rootFor('unicode-detailed');
    const rel = '中文.txt';
    writeFileSync(join(root, rel), 'v1\n');
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();
    forceQuotePath(root);

    writeFileSync(join(root, rel), 'v1\nv2\n');
    const detailed = await git.diffStatDetailed(root, t1!);
    expect([...detailed.keys()]).toContain(rel);
    const entry = detailed.get(rel);
    expect(entry?.status).toBe('modified');
    expect(entry?.newHash).toHaveLength(40);
  });

  it('不继承 GIT_* 重定向：GIT_INDEX_FILE 不会把影子 index 挪走', async () => {
    const git = new ShadowGit();
    const root = rootFor('env-redirect');
    writeFileSync(join(root, 'a.txt'), 'one\n');
    const poison = join(userData, 'poison-index');
    vi.stubEnv('GIT_INDEX_FILE', poison);
    try {
      const t1 = await git.snapshot(root);
      // 三条一起断言：只断言 poison 不存在会假绿（快照自己失败也不会创建它）。
      expect(t1).toBeTruthy();
      expect(existsSync(poison)).toBe(false);
      expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(root), 'index'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ShadowGit showBytes（原始字节通道）', () => {
  it('★ 非法 UTF-8 文件返回与快照完全一致的 Buffer', async () => {
    const git = new ShadowGit();
    const root = join(userData, 'show-bytes');
    mkdirSync(root, { recursive: true });
    const path = join(root, 'bin.dat');
    const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x0a]);
    writeFileSync(path, bytes);
    const t1 = await git.snapshot(root);
    expect(t1).toBeTruthy();

    const back = await git.showBytes(root, t1!, path);
    expect(back).not.toBeNull();
    expect(Buffer.compare(back!, bytes)).toBe(0);
    // 退化实现（只剩 utf8 字符串接口）在这里必然失真（U+FFFD 替换）。
    const lossy = await git.show(root, t1!, path);
    expect(Buffer.from(lossy ?? '', 'utf8').equals(bytes)).toBe(false);
  });
});
