/**
 * towerSnapshot 只读读取器回归锚点。
 *
 * 这些用例钉住三件**安全相关**的事（比功能本身更重要）：
 *   ① **只读**：模块绝不 import 任何写 API（红线 R1 —— 塔协议零来源校验，
 *      伪造一个 `status: clean` 的 review 文件即可让 merge 闸门放行，
 *      故「不写」是安全边界而非风格）。
 *   ② **不崩**：畸形 JSON / 版本不符 / 归属他会话 / 0 字节文件 / 悬空字段
 *      一律降级为 `status`，绝不抛错、绝不显示半张表。
 *   ③ **不造假**：「被用户停止」只认 `deathReason` 字符串（不是 deathStatus）；
 *      inbox 只给总数（不编造「未读」）；缺字段不猜。
 *
 * 「能红」自检：
 *   · 把 `readTowerSnapshot` 的 `version !== 1` 判断删掉 → 用例 ③ 必红；
 *   · 把 `stoppedByUser` 改成读 `deathStatus === 'killed'` → 用例 ⑤ 必红；
 *   · 把 `reviews` 的 frontmatter target 二次校验删掉 → 用例 ⑦ 必红。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';

import { parseFrontmatter, readTowerSnapshot, resolveTowerRepoRoot } from './towerSnapshot';
import { towerInstancePath } from './towerPath';

const roots: string[] = [];

function testComms(root: string, ...parts: string[]): string {
  return join(towerInstancePath(root, 'me', '.tower/comms'), ...parts);
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'tower-snap-'));
  roots.push(root);
  mkdirSync(testComms(root, 'inbox'), { recursive: true });
  mkdirSync(testComms(root, 'reviews'), { recursive: true });
  mkdirSync(testComms(root, 'findings'), { recursive: true });
  return root;
}

function writeState(root: string, state: unknown, owner = 'me'): void {
  const comms = towerInstancePath(root, owner, '.tower/comms');
  mkdirSync(comms, { recursive: true });
  writeFileSync(join(comms, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

function writeLegacyState(root: string, state: unknown): void {
  const comms = join(root, '.tower', 'comms');
  mkdirSync(comms, { recursive: true });
  writeFileSync(join(comms, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

function writeReview(root: string, file: string, fm: Record<string, string>, owner = 'me'): void {
  const lines = Object.entries(fm).map(([k, v]) => `${k}: ${v}`);
  const reviews = towerInstancePath(root, owner, '.tower/comms/reviews');
  mkdirSync(reviews, { recursive: true });
  writeFileSync(join(reviews, file), `---\n${lines.join('\n')}\n---\n\nbody\n`, 'utf8');
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('towerSnapshot · 只读红线', () => {
  it('快照与路径模块都不 import 任何写 API（红线 R1：写 = 可绕过 merge 闸门）', () => {
    for (const file of ['towerSnapshot.ts', 'towerPath.ts']) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      const imports = src
        .split(/\r?\n/)
        .filter((l) => /^\s*import\b/.test(l))
        .join('\n');
      for (const forbidden of ['writeFile', 'unlink', 'rm(', 'rmdir', 'rename', 'mkdir', 'appendFile', 'createWriteStream']) {
        expect(imports, `${file} 不得写塔协议`).not.toContain(forbidden);
      }
      expect(imports).toContain('readFile');
    }
    const snapshot = readFileSync(join(__dirname, 'towerSnapshot.ts'), 'utf8');
    expect(snapshot).toContain('readdir');
  });

  it('★调用方接线锚点：SessionManager 必须传 **engineSessionId**（F1 就死在这一行）', () => {
    // 读取器自己的用例证明不了接线正确 —— F1 正是「读取器对、调用方传错 id」：
    // 传 `s.meta.id`（应用裸 uuid）会让每次读取恒返 owned-by-other-session，
    // 而读取器单测两边都用同一虚构 id 命名空间，永远绿。
    const managerSrc = readFileSync(join(__dirname, '..', 'engine', 'SessionManager.ts'), 'utf8');
    expect(managerSrc).toContain('this.towerOps.refreshSnapshot(');
    const src = readFileSync(join(__dirname, '..', 'engine', 'session', 'sessionTowerOps.ts'), 'utf8');
    // 取**第二个实参**（第一个是 cwd）—— 中间变量名可变，故断言「该实参绑定的表达式
    // 最终来自 meta.engineSessionId」，而不是绑死某个变量名。
    const call = /readTowerSnapshot\(\s*s\.meta\.cwd\s*,\s*([^)]+?)\s*\)/.exec(src);
    expect(call, '未找到 readTowerSnapshot 的调用点（接线被改写？）').not.toBeNull();
    const arg = call![1]!;
    // 两种情况都接受：直接传 `s.meta.engineSessionId`，或传一个在**紧邻上文**定义为
    // `s.meta.engineSessionId || undefined` 的中间变量（当前实现）。
    const boundDirectly = arg.includes('meta.engineSessionId');
    const boundVar = new RegExp(`\\b${arg}\\s*=\\s*s\\.meta\\.engineSessionId\\b`).test(src);
    expect(
      boundDirectly || boundVar,
      `第二实参「${arg}」没有绑定到 meta.engineSessionId —— F1 会复发（塔恒显示「属于另一个会话」）`,
    ).toBe(true);
    // 反向：绝不能绑定到应用会话 id（meta.id）—— 那是 F1 的原样回退。
    expect(src).not.toMatch(new RegExp(`\\b${arg}\\s*=\\s*s\\.meta\\.id\\b`));
  });
});

describe('towerSnapshot · 降级不崩', () => {
  it('① 未初始化：state.json 不存在 → not-initialized（不抛错）', async () => {
    const root = makeRepo();
    const snap = await readTowerSnapshot(root, 's1');
    expect(snap.status).toBe('not-initialized');
    expect(snap.missions).toEqual([]);
  });

  it('② 畸形 JSON → malformed（绝不显示半张表）', async () => {
    const root = makeRepo();
    writeFileSync(testComms(root, 'state.json'), '{ not json', 'utf8');
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.status).toBe('malformed');
    expect(snap.missions).toEqual([]);
  });

  it('③ version 不是 1 → version-mismatch（拒绝盲读）', async () => {
    const root = makeRepo();
    writeState(root, { version: 2, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.status).toBe('version-mismatch');
  });

  it('④ 实例状态被错写成别人 → owned-by-other-session 且不展示数据', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: '2026-10-04T00:00:00.000Z',
      sessionId: 'session_other',
      roster: { agents: [{ name: 'w1', agentId: 'a1', kind: 'worker', spawnedAt: 'x' }] },
      missions: [{ id: 'M1', title: 'T', slug: 't', kind: 'build', scope: [], branch: 'feat/t', worktree: 'wt-1', deps: [], status: 'active', tasks: [], notes: [], blockers: [] }],
    }, 'session_me');
    const snap = await readTowerSnapshot(root, 'session_me');
    expect(snap.status).toBe('owned-by-other-session');
    expect(snap.missions).toEqual([]);
    expect(snap.roster).toEqual([]);
  });

  it('④b 不同引擎会话各自读实例，应用会话 id 不会落到父塔', async () => {
    const root = makeRepo();
    const engineId = 'session_361b3804-dd9a-4075-949d-a9a6884d1ef1';
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      sessionId: engineId,
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', kind: 'build', status: 'active', tasks: [] }],
    }, engineId);
    await expect(readTowerSnapshot(root, engineId)).resolves.toMatchObject({ status: 'ok' });
    const appId = '6af8211c-88d7-4e37-83c3-46925859ef7e';
    const other = await readTowerSnapshot(root, appId);
    expect(other.status).toBe('not-initialized');
    expect(other.missions).toEqual([]);
  });

  it('④c ownerSessionId 为 undefined → 不回落共享塔', async () => {
    const root = makeRepo();
    writeLegacyState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      sessionId: 'session_someone',
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', kind: 'build', status: 'active', tasks: [] }],
    });
    const snap = await readTowerSnapshot(root, undefined);
    expect(snap.status).toBe('not-initialized');
    expect(snap.missions).toEqual([]);
  });

  it('④d 旧共享塔仅原持有者可读，其他对话与无主旧塔均不自动认领', async () => {
    const root = makeRepo();
    const state = {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      sessionId: 'session_old',
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', kind: 'build', status: 'merged', tasks: [] }],
    };
    writeLegacyState(root, state);
    await expect(readTowerSnapshot(root, 'session_old')).resolves.toMatchObject({ status: 'ok' });
    expect((await readTowerSnapshot(root, 'session_new')).status).toBe('not-initialized');
    writeLegacyState(root, { ...state, sessionId: undefined });
    const unowned = await readTowerSnapshot(root, 'session_old');
    expect(unowned.status).toBe('unowned-legacy');
    expect(unowned.missions).toEqual([]);
    writeState(root, { version: 1, base: 'main', roster: { agents: [] }, missions: [] }, 'session_old');
    expect((await readTowerSnapshot(root, 'session_old')).status).toBe('ok');
  });

  it('④e 两个对话各自读写实例，missions 与计数互不影响', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', roster: { agents: [] }, missions: [{ id: 'M1', title: 'A', status: 'active', tasks: [] }] }, 'session_a');
    expect((await readTowerSnapshot(root, 'session_b')).status).toBe('not-initialized');
    writeState(root, { version: 1, base: 'main', roster: { agents: [] }, missions: [{ id: 'M1', title: 'B1', status: 'planned', tasks: [] }, { id: 'M2', title: 'B2', status: 'planned', tasks: [] }] }, 'session_b');
    const a = await readTowerSnapshot(root, 'session_a');
    const b = await readTowerSnapshot(root, 'session_b');
    expect(a.missions.map((m) => m.title)).toEqual(['A']);
    expect(b.missions.map((m) => m.title)).toEqual(['B1', 'B2']);
  });

  it('⑤ sessionId 键缺失（JSON.stringify 丢 undefined）→ 视为自己的塔，正常读', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: '2026-10-04T00:00:00.000Z',
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', slug: 't', kind: 'build', scope: [], branch: 'feat/t', worktree: 'wt-1', deps: [], status: 'active', tasks: [], notes: [], blockers: [] }],
    });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.status).toBe('ok');
    expect(snap.missions).toHaveLength(1);
  });

  it('⑥ 未知 status / kind / 缺字段 → 原样透出，不报错不丢条目', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'weird-mode',
      createdAt: 'x',
      roster: { agents: [] },
      missions: [
        { id: 'M9', title: '未来形态', status: 'brand-new-status', kind: 'brand-new-kind', tasks: [] },
        { title: '无 id 的条目' },
      ],
    });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.status).toBe('ok');
    expect(snap.mode).toBe('weird-mode');
    // 无 id 的条目被丢弃（无法在任何 UI 里定位），有 id 的原样保留。
    expect(snap.missions.map((m) => m.id)).toEqual(['M9']);
    expect(snap.missions[0]!.status).toBe('brand-new-status');
    expect(snap.missions[0]!.kind).toBe('brand-new-kind');
  });
});

describe('towerSnapshot · 不造假', () => {
  it('⑦ 「被用户停止」只认 deathReason 字符串，不认 deathStatus=killed', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      roster: {
        agents: [
          // killed 但 reason 是「用户取消」→ 用户停止
          { name: 'byUser', agentId: 'a1', kind: 'worker', spawnedAt: 'x', diedAt: 'y', deathStatus: 'killed', deathReason: 'Aborted by the user' },
          // killed 但 reason 是「会话关闭」→ **不是**用户停止（要提示先诊断）
          { name: 'bySession', agentId: 'a2', kind: 'worker', spawnedAt: 'x', diedAt: 'y', deathStatus: 'killed', deathReason: 'Session closed' },
          // 存活
          { name: 'alive', agentId: 'a3', kind: 'worker', spawnedAt: 'x' },
        ],
      },
      missions: [],
    });
    const snap = await readTowerSnapshot(root, 'me');
    const byUser = snap.roster.find((r) => r.name === 'byUser')!;
    const bySession = snap.roster.find((r) => r.name === 'bySession')!;
    expect(byUser.died).toBe(true);
    expect(byUser.stoppedByUser).toBe(true);
    expect(bySession.died).toBe(true);
    expect(bySession.stoppedByUser).toBe(false); // ← 关键：不能靠 deathStatus 判
    expect(snap.roster.find((r) => r.name === 'alive')!.died).toBe(false);
  });

  it('⑧ inbox 只给总数（塔的已读水位线引擎侧不可得，不得编造「未读」）', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    for (const n of ['a', 'b', 'c']) {
      writeFileSync(testComms(root, 'inbox', `${n}.md`), `---\ntype: inbox\nsent_at: 2026-10-0${n === 'a' ? 1 : n === 'b' ? 2 : 3}T00:00:00.000Z\n---\n\nhi\n`, 'utf8');
    }
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.inboxCount).toBe(3);
    // 类型层面就没有 unread 字段 —— 用运行期断言钉住不外泄。
    expect('unreadCount' in snap).toBe(false);
  });

  it('⑨ mission 任务完成比：dropped 单列，不计入 done', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      roster: { agents: [] },
      missions: [
        {
          id: 'M1',
          title: 'T',
          kind: 'build',
          status: 'active',
          tasks: [{ text: 'a', done: true }, { text: 'b', done: false }, { text: 'c', done: false, dropped: true }],
          blockers: ['缺接口', '等评审'],
        },
      ],
    });
    const snap = await readTowerSnapshot(root, 'me');
    const m = snap.missions[0]!;
    expect(m.tasksTotal).toBe(3);
    expect(m.tasksDone).toBe(1);
    expect(m.tasksDropped).toBe(1);
    expect(m.blockerCount).toBe(2);
    expect(m.blocker).toBe('缺接口');
  });
});

describe('towerSnapshot · 评审闸门', () => {
  it('⑩ 同一 target 取轮次最新的一条', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    writeReview(root, 'review-feat-x-rev-a-r1.md', { target: 'feat/x', round: '1', status: 'p1-2items', merge: 'fix-then-merge' });
    writeReview(root, 'review-feat-x-rev-a-r2.md', { target: 'feat/x', round: '2', status: 'clean', merge: 'merge' });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.reviewGate).toHaveLength(1);
    expect(snap.reviewGate[0]).toMatchObject({ target: 'feat/x', round: 2, status: 'clean', merge: 'merge' });
  });

  it('⑪ 文件名 slug 撞车时用 frontmatter 的 target 二次校验（防跨分支串评审）', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    // 引擎的 targetSlug 会把 / 与 # 都换成 -，故这两个文件前缀相同，
    // 但 frontmatter 的 target 不同 —— 必须按 target 分组，不能按文件名。
    writeReview(root, 'review-feat-a-b-rev-r1.md', { target: 'feat/a/b', round: '1', status: 'clean', merge: 'merge' });
    writeReview(root, 'review-feat-a-b-rev2-r1.md', { target: 'feat/a-b', round: '1', status: 'p2-1items', merge: 'hold' });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.reviewGate.map((g) => g.target).sort()).toEqual(['feat/a-b', 'feat/a/b']);
  });

  it('⑫ 0 字节文件与 round 非整数一律跳过（复刻引擎的写窗口容错）', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    writeFileSync(testComms(root, 'reviews', 'review-empty-r1.md'), '', 'utf8');
    writeReview(root, 'review-badround-r1.md', { target: 'feat/bad', round: 'not-a-number', status: 'clean', merge: 'merge' });
    writeReview(root, 'review-good-r1.md', { target: 'feat/good', round: '1', status: 'clean', merge: 'merge' });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.reviewGate.map((g) => g.target)).toEqual(['feat/good']);
  });

  it('⑬ 无 target 字段的 review 被跳过（无法归组 = 不能猜）', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    writeReview(root, 'review-notarget-r1.md', { round: '1', status: 'clean', merge: 'merge' });
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.reviewGate).toEqual([]);
  });
});

describe('towerSnapshot · 路径与协议细节', () => {
  it('⑭ resolveTowerRepoRoot：隔离检出 cwd 回落到源仓库根（两版引擎同款）', () => {
    expect(resolveTowerRepoRoot('/repo/.tower/worktrees/wt-1')).toBe('/repo');
    expect(resolveTowerRepoRoot('/repo/.tower/worktrees/wt-12/src')).toBe('/repo');
    expect(resolveTowerRepoRoot('C:\\repo\\.tower\\worktrees\\wt-1')).toBe('C:\\repo');
    // 无尾斜杠 / 前缀相似的目录**不剥离**（引擎 repoRoot.test.ts 同口径）。
    expect(resolveTowerRepoRoot('/repo/.tower/worktrees')).toBe('/repo/.tower/worktrees');
    expect(resolveTowerRepoRoot('/repo/.tower/worktreesmith/x')).toBe('/repo/.tower/worktreesmith/x');
    expect(resolveTowerRepoRoot('/plain/repo')).toBe('/plain/repo');
  });

  it('⑮ 隔离检出内读快照：自动回落到源仓库的 .tower/', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', kind: 'build', status: 'active', tasks: [] }],
    });
    const wt = join(root, '.tower', 'worktrees', 'wt-1');
    mkdirSync(wt, { recursive: true });
    const snap = await readTowerSnapshot(wt, 'me');
    expect(snap.status).toBe('ok');
    expect(snap.missions.map((m) => m.id)).toEqual(['M1']);
  });

  it('⑯ state.json.tmp / .lock 等瞬态文件不影响读取（两版命名都忽略）', async () => {
    const root = makeRepo();
    writeState(root, { version: 1, base: 'main', mode: 'branch', createdAt: 'x', roster: { agents: [] }, missions: [] });
    // 2.1.1 固定名 + main 带 pid/uuid 名 + 锁文件，全都存在时读取仍正常。
    writeFileSync(testComms(root, 'state.json.tmp'), '{"version":99}', 'utf8');
    writeFileSync(testComms(root, 'state.json.tmp-1234-abcd'), '{"version":99}', 'utf8');
    writeFileSync(testComms(root, 'state.json.lock'), 'pid=1 since=x token=y', 'utf8');
    const snap = await readTowerSnapshot(root, 'me');
    expect(snap.status).toBe('ok');
    expect(snap.base).toBe('main');
  });

  it('⑰ parseFrontmatter：首行非 --- 即无 frontmatter（findings 的粗体键值形态）', () => {
    const f = parseFrontmatter('# Finding: x\n\n**Date**: 20261004\n');
    expect(f.fields).toEqual({});
    const g = parseFrontmatter('---\ntype: inbox\nsubject: a: b\n---\n\nbody\n');
    expect(g.fields['type']).toBe('inbox');
    // 值里含 `:` 只切第一个（引擎同口径）。
    expect(g.fields['subject']).toBe('a: b');
    expect(g.body).toBe('body');
  });

  it('⑱ 只给相对 worktree 名，不外泄绝对路径', async () => {
    const root = makeRepo();
    writeState(root, {
      version: 1,
      base: 'main',
      mode: 'branch',
      createdAt: 'x',
      roster: { agents: [] },
      missions: [{ id: 'M1', title: 'T', kind: 'build', status: 'active', tasks: [], worktree: 'wt-1', branch: 'feat/t' }],
    });
    const snap = await readTowerSnapshot(root, 'me');
    const serialized = JSON.stringify(snap);
    expect(snap.missions[0]!.worktree).toBe('wt-1');
    // 整份投影里不得出现仓库绝对路径（防内部路径进 RPC）。
    expect(serialized).not.toContain(root);
  });
});
