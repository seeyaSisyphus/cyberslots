/**
 * ShadowGit — 影子 git 快照（按 Snapshot）。
 *
 * 为每个 workspace root 建一个**独立的 GIT_DIR**（userData/shadow-git/<hash>），
 * 用 `--work-tree=<root>` 叠在真实工作树上，与用户自己的 `.git` 完全隔离
 * （不污染、也不依赖用户仓库是不是 git）。
 *   - snapshot()  = `git add -A` + `git write-tree` → 内容寻址的 tree hash；
 *   - show()      = `git cat-file -p <hash>:<file>` 取快照里该文件内容；
 *   - diffStat()  = `git diff --cached --numstat/--name-status <hash>` 拿全部变更（--ignore-cr-at-eol 内容口径：纯行尾翻转不计入）；
 *   - diffNames() = `git diff --name-only <from> <to>` 两快照树间的变更文件清单；
 *   - merge3()    = `git merge-file -p` 三方合并（会话级精准回退的核心原语）；
 *   - revertFile()= `git checkout <hash> -- <file>`（不在快照 = 删除）。
 * tree hash 不可变、内容寻址：多会话各自持有自己的快照 hash，回退互不干扰。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';

import { log } from '../log/logger';
import { dirSize } from '../fs/dirSize';

const execFileAsync = promisify(execFile);

type GitResult = { code: number; stdout: string; stderr: string };

export type FileStatus = 'modified' | 'added' | 'deleted';

/** 影子仓库忽略：用户真实 .git 与常见重目录，避免首次 add 卷入海量文件。 */
const SHADOW_EXCLUDE = ['.git/', 'node_modules/', '.venv/', 'venv/', 'dist/', 'out/', 'build/', 'target/', '.next/'];

/** 被打断的 pack 进程留下的 tmp_pack_* 残骸，超过该龄期即视为垃圾可删。 */
const TMP_PACK_STALE_MS = 24 * 60 * 60 * 1000;

export class ShadowGit {
  private readonly base = join(app.getPath('userData'), 'shadow-git');
  /** root → gitdir（已初始化）| null（不可用）。 */
  private readonly ready = new Map<string, Promise<string | null>>();
  /** root → 串行锁，避免并发 git 操作抢 index 锁。 */
  private readonly locks = new Map<string, Promise<unknown>>();

  /** root → 仓库目录名（sha1）；孤儿清扫按目录名反查活引用。 */
  static repoNameFor(root: string): string {
    return createHash('sha1').update(root).digest('hex');
  }

  private gitdirFor(root: string): string {
    return join(this.base, ShadowGit.repoNameFor(root));
  }

  private lock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(root) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(root, next.then(() => undefined, () => undefined));
    return next;
  }

  private async git(gitdir: string, root: string, args: string[]): Promise<GitResult> {
    try {
      const { stdout, stderr } = await execFileAsync('git', ['--git-dir', gitdir, '--work-tree', root, ...args], {
        cwd: root,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      return { code: 0, stdout, stderr };
    } catch (e) {
      const err = e as { code?: unknown; stdout?: string; stderr?: string };
      return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(e) };
    }
  }

  private ensure(root: string): Promise<string | null> {
    let p = this.ready.get(root);
    if (p) return p;
    p = (async () => {
      const gitdir = this.gitdirFor(root);
      try {
        if (!existsSync(join(gitdir, 'HEAD'))) {
          mkdirSync(gitdir, { recursive: true });
          const init = await this.git(gitdir, root, ['init', '-q']);
          if (init.code !== 0) {
            log.warn('changes', 'shadow git init failed — change tracking disabled for this root', {
              root,
              stderr: init.stderr.slice(0, 300),
            });
            return null;
          }
          const configs: Array<[string, string]> = [
            ['core.autocrlf', 'false'],
            ['core.longpaths', 'true'],
            ['core.symlinks', 'true'],
            ['core.fsmonitor', 'false'],
            ['feature.manyFiles', 'true'],
            ['index.version', '4'],
            ['core.untrackedCache', 'true'],
            ['gc.auto', '0'],
          ];
          for (const [k, v] of configs) {
            await this.git(gitdir, root, ['config', k, v]);
          }
          try {
            mkdirSync(join(gitdir, 'info'), { recursive: true });
            writeFileSync(join(gitdir, 'info', 'exclude'), SHADOW_EXCLUDE.join('\n') + '\n', 'utf8');
          } catch {
            /* ignore */
          }
        }
        return gitdir;
      } catch (err) {
        log.warn('changes', 'shadow git ensure failed — change tracking disabled for this root', { root }, err);
        return null;
      }
    })();
    this.ready.set(root, p);
    return p;
  }

  /** 快照当前工作树 → tree hash（尊重工作树 .gitignore + 影子 exclude）。 */
  async snapshot(root: string): Promise<string | null> {
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return null;
      if ((await this.git(gitdir, root, ['add', '-A'])).code !== 0) return null;
      const wt = await this.git(gitdir, root, ['write-tree']);
      return wt.code === 0 ? wt.stdout.trim() || null : null;
    });
  }

  /** 快照里某文件的内容（null = 快照中不存在，即当时为新建/缺失）。 */
  async show(root: string, hash: string, abs: string): Promise<string | null> {
    const rel = relative(root, abs).split('\\').join('/');
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return null;
      const r = await this.git(gitdir, root, ['cat-file', '-p', `${hash}:${rel}`]);
      return r.code === 0 ? r.stdout : null;
    });
  }

  /** 自快照以来的全部变更（相对路径 → 增删/类型）。 */
  async diffStat(root: string, hash: string): Promise<Map<string, { adds: number; dels: number; status: FileStatus }>> {
    return this.lock(root, async () => {
      const out = new Map<string, { adds: number; dels: number; status: FileStatus }>();
      const gitdir = await this.ensure(root);
      if (!gitdir) return out;
      await this.git(gitdir, root, ['add', '-A']); // 刷新 index=工作树，纳入新建/删除
      const nam = await this.git(gitdir, root, ['diff', '--cached', '--name-status', '--no-renames', hash, '--', '.']);
      const status = new Map<string, FileStatus>();
      if (nam.code === 0) {
        for (const line of nam.stdout.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          const tab = t.indexOf('\t');
          if (tab < 0) continue;
          const code = t.slice(0, tab);
          const file = t.slice(tab + 1).trim();
          if (!file) continue;
          status.set(file, code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified');
        }
      }
      // --ignore-cr-at-eol：用户仓库 autocrlf 的 stash/checkout 往返会翻转磁盘行尾，
      // 基线字节精确（core.autocrlf=false）时裸 numstat 把每行都记成增删。flag 后
      // 0/0 的 M 文件即纯行尾翻转。git 2.14+ 支持；不识别（usage 错误）时回退裸命令。
      let num = await this.git(gitdir, root, [
        'diff',
        '--cached',
        '--numstat',
        '--no-renames',
        '--ignore-cr-at-eol',
        hash,
        '--',
        '.',
      ]);
      if (num.code !== 0 && /unknown option|unrecogni[sz]ed option|usage:/i.test(num.stderr)) {
        num = await this.git(gitdir, root, ['diff', '--cached', '--numstat', '--no-renames', hash, '--', '.']);
      }
      for (const line of num.stdout.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        const parts = t.split('\t');
        if (parts.length < 3) continue;
        const [a, d] = parts;
        const file = parts.slice(2).join('\t');
        const binary = a === '-' || d === '-';
        const st = status.get(file) ?? 'modified';
        // M + 0/0（非二进制）= 纯行尾/文件末尾换行/mode 翻转，无内容变更 → 不进统计。
        // A/D + 0/0 = 空文件增删（真实文件级变更），二进制（-）照常 —— 都必须保留。
        // 注：T（typechange）在上方 name-status 解析处归并为 modified，极罕见；
        // T+0/0 随 M 一并滤除，接受。
        if (!binary && st === 'modified' && parseInt(a!, 10) === 0 && parseInt(d!, 10) === 0) continue;
        out.set(file, {
          adds: a === '-' ? 0 : parseInt(a!, 10) || 0,
          dels: d === '-' ? 0 : parseInt(d!, 10) || 0,
          status: st,
        });
      }
      // numstat 成功时：name-status 不受 --ignore-cr-at-eol 影响，仍列出 EOL 文件，
      // 照旧补回会以 +0/-0 混进面板 → 只补非 M 条目。
      // numstat 整体失败（基线 hash 损坏、spawn 错误等非 usage 失败，stdout 为空）时：
      // 若照旧收紧，真实 modified 文件会从面板静默消失 → 必须保持旧兜底（可见性优先）。
      const numstatOk = num.code === 0;
      if (!numstatOk)
        log.warn('changes', 'diffStat numstat failed — keep name-status fallback entries visible', {
          stderr: num.stderr.slice(0, 300),
        });
      for (const [file, st] of status)
        if (!out.has(file) && !(numstatOk && st === 'modified'))
          out.set(file, { adds: 0, dels: 0, status: st });
      return out;
    });
  }

  /** 两个快照树之间发生变化的文件（相对 posix 路径；纯 tree-to-tree，不碰 index/工作树）。 */
  async diffNames(root: string, from: string, to: string): Promise<string[]> {
    return this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return [];
      const r = await this.git(gitdir, root, ['diff', '--name-only', '--no-renames', from, to, '--', '.']);
      if (r.code !== 0) return [];
      return r.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    });
  }

  /**
   * 三方合并（git merge-file）：把 base→other 的改动应用到 current 上。
   * 会话级精准回退的用法：current=磁盘现状（含其他会话/手改）、base=本会话
   * 某回合后的内容、other=该回合前的内容 → base→other 即「撤销本会话该回合」，
   * 合并结果 = 撤销本会话改动、保留他人后续改动。
   * conflicts>0 时 content 带冲突标记，调用方**不得写盘**。不走仓库（无需 lock）。
   */
  async merge3(current: string, base: string, other: string): Promise<{ content: string; conflicts: number }> {
    const dir = mkdtempSync(join(tmpdir(), 'cs-merge-'));
    try {
      const cur = join(dir, 'cur');
      const bse = join(dir, 'base');
      const oth = join(dir, 'oth');
      writeFileSync(cur, current, 'utf8');
      writeFileSync(bse, base, 'utf8');
      writeFileSync(oth, other, 'utf8');
      try {
        const { stdout } = await execFileAsync('git', ['merge-file', '-p', cur, bse, oth], {
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        });
        return { content: stdout, conflicts: 0 };
      } catch (e) {
        // merge-file 退出码 = 冲突块数（>0）；负数/其他 = 真错误（git 不可用等）向上抛。
        const err = e as { code?: unknown; stdout?: string };
        const code = typeof err.code === 'number' ? err.code : -1;
        if (code > 0) return { content: err.stdout ?? '', conflicts: code };
        throw e;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** 回退单文件到快照（不在快照 = 删除该文件）。 */
  async revertFile(root: string, hash: string, abs: string): Promise<void> {
    const rel = relative(root, abs).split('\\').join('/');
    await this.lock(root, async () => {
      const gitdir = await this.ensure(root);
      if (!gitdir) return;
      const co = await this.git(gitdir, root, ['checkout', hash, '--', rel]);
      if (co.code === 0) return;
      // checkout 失败：文件在快照里存在则保守不动，否则=新建 → 删除。
      const ls = await this.git(gitdir, root, ['ls-tree', hash, '--', rel]);
      if (ls.code === 0 && ls.stdout.trim()) return;
      try {
        if (existsSync(abs)) rmSync(abs, { force: true });
      } catch {
        /* ignore */
      }
    });
  }

  /** 会话/工作区清理时删除影子仓库（可选，节省空间）。 */
  async destroy(root: string): Promise<void> {
    const gitdir = this.gitdirFor(root);
    this.ready.delete(root);
    try {
      rmSync(gitdir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------ maintenance

  /** 磁盘上现存的影子仓库目录名清单（sha1(root)；无 base 目录 = []）。 */
  async listRepos(): Promise<string[]> {
    try {
      const entries = await readdir(this.base, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() && /^[0-9a-f]{40}$/i.test(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  }

  /** 按目录名整仓删除（孤儿清扫用）。返回释放字节数；非法目录名拒绝。 */
  async destroyRepo(name: string): Promise<number> {
    if (!/^[0-9a-f]{40}$/i.test(name)) return 0;
    const gitdir = join(this.base, name);
    const freed = await dirSize(gitdir);
    try {
      rmSync(gitdir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return freed;
  }

  /** 清陈旧 tmp_pack_*（被打断的 pack 进程残骸；<1 天的视为在途不动）。
   *  返回 { removed, freedBytes }。 */
  async cleanStaleTmpPacks(name: string): Promise<{ removed: number; freedBytes: number }> {
    const packDir = join(this.base, name, 'objects', 'pack');
    let entries;
    try {
      entries = await readdir(packDir);
    } catch {
      return { removed: 0, freedBytes: 0 };
    }
    let removed = 0;
    let freedBytes = 0;
    for (const f of entries) {
      if (!f.startsWith('tmp_pack_')) continue;
      const full = join(packDir, f);
      try {
        const st = await stat(full);
        if (Date.now() - st.mtimeMs < TMP_PACK_STALE_MS) continue; // 在途 pack 保护
        freedBytes += st.size;
        await unlink(full);
        removed++;
      } catch {
        /* ignore */
      }
    }
    return { removed, freedBytes };
  }

  /**
   * 安全 gc：把台账引用的快照 tree hash 落成 refs/shadow/<hash>（内容寻址
   * 对象对 git 本不可达，裸 prune 会把活会话的回退能力一起删掉），再
   * `gc --prune=now` 打包压缩。refs/shadow 每次全量重建为当前投影 —— 已删
   * 会话的旧快照随本次 prune 清除。index 引用的当前工作树对象天然存活。
   * 全程持 root 锁，与快照互斥；仓库不存在返回 null（不为 gc 建仓）。
   */
  async gc(root: string, keepHashes: Iterable<string>): Promise<{ beforeBytes: number; afterBytes: number } | null> {
    return this.lock(root, async () => {
      const gitdir = this.gitdirFor(root);
      if (!existsSync(join(gitdir, 'HEAD'))) return null;
      const before = await dirSize(gitdir);
      // 台账 hash 落地为 refs（对象已缺失的跳过——台账损坏不阻断压缩）。
      const refs = await this.git(gitdir, root, ['for-each-ref', '--format=%(refname)', 'refs/shadow/']);
      for (const line of refs.stdout.split('\n')) {
        const r = line.trim();
        if (r) await this.git(gitdir, root, ['update-ref', '-d', r]);
      }
      let kept = 0;
      for (const h of new Set(keepHashes)) {
        if (!/^[0-9a-f]{40}$/i.test(h)) continue;
        if ((await this.git(gitdir, root, ['update-ref', `refs/shadow/${h}`, h])).code === 0) kept++;
      }
      const r = await this.git(gitdir, root, ['gc', '--prune=now', '--quiet']);
      if (r.code !== 0) {
        log.warn('changes', 'shadow git gc failed', { root, stderr: r.stderr.slice(0, 300) });
        return null;
      }
      const after = await dirSize(gitdir);
      log.info('changes', 'shadow git gc done', { root, keptRefs: kept, beforeBytes: before, afterBytes: after });
      return { beforeBytes: before, afterBytes: after };
    });
  }
}
