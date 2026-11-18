import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  inspectSwarmMemberAccess,
  lookupSwarmBoardPostSync,
  readSwarmBoard,
  readSwarmSnapshot,
  readSwarmSnapshotSync,
  swarmMemberBelongsToSession,
} from './swarmSnapshot';

const HERE = fileURLToPath(new URL('.', import.meta.url));

describe('swarmSnapshot 只读安全边界与协议解析', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cs-swarm-snap-'));
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function writeSwarmFixture(sessionId: string, slot?: number): string {
    const base =
      slot && slot > 1
        ? join(root, 'userData', 'antigravity', 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli')
        : join(root, '.gemini', 'antigravity-cli');
    const dir = join(base, 'brain', sessionId, '.system_generated', 'swarm');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: sessionId, created_at: '2026-11-18T01:37:15Z' }),
    );
    writeFileSync(
      join(dir, 'members.json'),
      JSON.stringify({
        title: '移动端魔法贴全量同构实现',
        members: {
          coordinator: {
            conversation_id: sessionId,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            model: 'gemini-4-carbon',
          },
          monitor: {
            conversation_id: 'f492abac-1953-4ae5-a02b-0368221e4503',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            model: 'gemini-4-carbon',
          },
          'backend-rpc': {
            conversation_id: 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 3,
            killed: false,
            model: 'gemini-4-carbon',
          },
          'i18n-dict': {
            conversation_id: 'c1eb27f3-215e-4774-89dc-f228b467b37a',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            model: 'gemini-4-carbon',
          },
        },
      }),
    );
    writeFileSync(
      join(dir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@monitor Watch stalls', time: '2026-11-18 09:37:17' }),
        JSON.stringify({ seq: 2, agent: 'coordinator', kind: 'brief', text: '@backend-rpc Implement RPC', time: '2026-11-18 09:37:20' }),
        JSON.stringify({ seq: 3, agent: 'coordinator', kind: 'brief', text: '@i18n-dict Add keys', time: '2026-11-18 09:37:22' }),
        JSON.stringify({ seq: 4, agent: 'i18n-dict', text: '@coordinator [done] 36 keys added', time: '2026-11-18 09:40:45' }),
        '{"seq": 5, "half_written_line_ignored": ',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Unify mobile magic chips', line: 'RPC + UI + tests' },
        tasks: { 'backend-rpc': 'Shared & RPC', 'i18n-dict': 'Mobile i18n' },
        threads: [{ id: 't-core', title: 'Core RPC & i18n', tasks: ['backend-rpc', 'i18n-dict'] }],
      }),
    );
    return dir;
  }

  it('静态守卫：swarmPath.ts 与 swarmSnapshot.ts 零写文件 API 导入', () => {
    for (const file of ['swarmPath.ts', 'swarmSnapshot.ts']) {
      const src = readFileSync(join(HERE, file), 'utf8');
      expect(src).not.toMatch(/\b(?:writeFile|writeFileSync|appendFile|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|rm|rmSync)\b/);
    }
  });

  it('runtimeLive=true 时保留 working 态势，runtimeLive=false 时将死进程遗留 working 折算为 stopped', async () => {
    const sessionId = '13f5a28c-8011-4d08-9854-27ecaa0cd39a';
    writeSwarmFixture(sessionId, 2);

    const opts = {
      engineSessionId: sessionId,
      accountSlot: 2 as const,
      userDataDir: join(root, 'userData'),
      env: { HOME: root },
    };

    const liveSnap = await readSwarmSnapshot({ ...opts, runtimeLive: true });
    expect(liveSnap.status).toBe('ok');
    expect(liveSnap.title).toBe('移动端魔法贴全量同构实现');
    expect(liveSnap.headSeq).toBe(4);
    expect(liveSnap.postCount).toBe(4);
    expect(liveSnap.swarmDone).toBe(false);
    expect(liveSnap.plan?.goalTitle).toBe('Unify mobile magic chips');

    const backendLive = liveSnap.members.find((m) => m.name === 'backend-rpc');
    const i18nLive = liveSnap.members.find((m) => m.name === 'i18n-dict');
    const monitorLive = liveSnap.members.find((m) => m.name === 'monitor');
    expect(backendLive).toMatchObject({ state: 'working', completed: false, auxiliary: false });
    expect(i18nLive).toMatchObject({ state: 'waiting', completed: true, lastPostSeq: 4 });
    expect(monitorLive).toMatchObject({ state: 'waiting', auxiliary: true });

    const coldSnap = readSwarmSnapshotSync({ ...opts, runtimeLive: false });
    const backendCold = coldSnap.members.find((m) => m.name === 'backend-rpc');
    expect(backendCold?.state).toBe('stopped');

    const lookup = lookupSwarmBoardPostSync({
      ...opts,
      seq: 4,
      memberConversationId: 'c1eb27f3-215e-4774-89dc-f228b467b37a',
    });
    expect(lookup.post?.text).toBe('@coordinator [done] 36 keys added');
    expect(lookup.member?.name).toBe('i18n-dict');

    const board = await readSwarmBoard({ ...opts, limit: 2 });
    expect(board).toMatchObject({
      ok: true,
      title: '移动端魔法贴全量同构实现',
      headSeq: 4,
      omitted: 2,
    });
    expect(board.posts.map((p) => p.seq)).toEqual([3, 4]);

    expect(
      await swarmMemberBelongsToSession({
        ...opts,
        memberConversationId: 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4',
      }),
    ).toBe(true);
    expect(
      await swarmMemberBelongsToSession({
        ...opts,
        memberConversationId: '00000000-0000-4000-8000-000000000000',
      }),
    ).toBe(false);
  });

  it('拒绝路径穿越与符号链接越界读取', async () => {
    const traversal = await readSwarmSnapshot({
      engineSessionId: '../safe-id',
      env: { HOME: root },
    });
    expect(traversal.status).toBe('not-initialized');

    const outside = mkdtempSync(join(tmpdir(), 'cs-swarm-outside-'));
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      writeFileSync(join(outside, 'members.json'), JSON.stringify({ title: 'leaked', members: {} }));
      const sessionDir = join(root, '.gemini', 'antigravity-cli', 'brain', 'safe-id', '.system_generated');
      mkdirSync(sessionDir, { recursive: true });
      symlinkSync(outside, join(sessionDir, 'swarm'), dirLinkType);

      const snap = await readSwarmSnapshot({
        engineSessionId: 'safe-id',
        env: { HOME: root },
      });
      expect(snap.status).toBe('not-initialized');

      // brain/<sessionId> 本身是越界软链时拦截
      const escapedSessionRoot = join(outside, 'escaped-session');
      mkdirSync(join(escapedSessionRoot, '.system_generated', 'swarm'), { recursive: true });
      writeFileSync(
        join(escapedSessionRoot, '.system_generated', 'swarm', 'members.json'),
        JSON.stringify({ title: 'escaped', members: {} }),
      );
      symlinkSync(
        escapedSessionRoot,
        join(root, '.gemini', 'antigravity-cli', 'brain', 'escaped-id'),
        dirLinkType,
      );
      const escapedSnap = await readSwarmSnapshot({
        engineSessionId: 'escaped-id',
        env: { HOME: root },
      });
      expect(escapedSnap.status).toBe('not-initialized');

      // swarm 目录内单个文件是越界软链时拒绝读取该文件（Windows 非提权环境无文件软链权限时放行）
      const validDir = writeSwarmFixture('file-link-session');
      writeFileSync(join(outside, 'secret-board.jsonl'), JSON.stringify({ seq: 99, agent: 'spy', text: 'secret' }));
      rmSync(join(validDir, 'board.jsonl'));
      try {
        symlinkSync(join(outside, 'secret-board.jsonl'), join(validDir, 'board.jsonl'), 'file');
        const fileLinkSnap = await readSwarmSnapshot({
          engineSessionId: 'file-link-session',
          env: { HOME: root },
        });
        expect(fileLinkSnap.status).toBe('ok');
        expect(fileLinkSnap.postCount).toBe(0);
      } catch (err) {
        if (!(process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM')) {
          throw err;
        }
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('识别损坏 JSON（malformed）、成员无 seq 回退查帖与 inspectSwarmMemberAccess 权限及 brief 提取', async () => {
    const sessionId = '22222222-3333-4444-8555-666666666666';
    const dir = writeSwarmFixture(sessionId);
    const opts = { engineSessionId: sessionId, env: { HOME: root } };

    // 无 seq 时按 memberConversationId 倒序回退查找非 brief 结项帖
    const fallbackLookup = lookupSwarmBoardPostSync({
      ...opts,
      memberConversationId: 'c1eb27f3-215e-4774-89dc-f228b467b37a',
    });
    expect(fallbackLookup.post?.seq).toBe(4);
    expect(fallbackLookup.post?.text).toBe('@coordinator [done] 36 keys added');

    // inspectSwarmMemberAccess：允许非协调者成员并剥离 @name 前缀提取 brief，拒绝 coordinator 与非法 ID
    const workerAccess = await inspectSwarmMemberAccess({
      ...opts,
      memberConversationId: 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4',
    });
    expect(workerAccess).toMatchObject({
      allowed: true,
      brief: 'Implement RPC',
      sessionFile: expect.stringContaining('ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4'),
    });

    const coordAccess = await inspectSwarmMemberAccess({
      ...opts,
      memberConversationId: sessionId,
    });
    expect(coordAccess).toEqual({ allowed: false });

    const invalidAccess = await inspectSwarmMemberAccess({
      ...opts,
      memberConversationId: '../bad',
    });
    expect(invalidAccess).toEqual({ allowed: false });

    // members.json 损坏时返回 malformed（快照同步/异步 + 消息板），UTF-8 BOM 不影响解析
    writeFileSync(
      join(dir, 'board.jsonl'),
      `\uFEFF${JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-2 Second' })}\n` +
        `${JSON.stringify({ seq: 2, agent: 'coordinator', kind: 'brief', text: '@worker First' })}\n`,
    );
    writeFileSync(
      join(dir, 'members.json'),
      `\uFEFF${JSON.stringify({
        title: 'BOM Safe',
        members: {
          coordinator: { conversation_id: sessionId, role: 'coordinator', wake_mode: 'waiting' },
          worker: { conversation_id: '33333333-3333-4444-8555-666666666666', role: 'worker', wake_mode: 'waiting' },
          'worker-2': { conversation_id: '44444444-3333-4444-8555-666666666666', role: 'worker', wake_mode: 'waiting' },
        },
      })}`,
    );
    const bomSnap = await readSwarmSnapshot(opts);
    expect(bomSnap.status).toBe('ok');
    expect(bomSnap.postCount).toBe(2);
    // worker 绝不误命中前置的 @worker-2（避免剥出 '-2 Second' 残缺任务书）
    expect(
      await inspectSwarmMemberAccess({ ...opts, memberConversationId: '33333333-3333-4444-8555-666666666666' }),
    ).toMatchObject({
      allowed: true,
      brief: 'First',
      sessionFile: expect.stringContaining('33333333-3333-4444-8555-666666666666'),
    });

    // 空 members.json（0 字节）识别为 malformed 而非伪装成健康空看板
    writeFileSync(join(dir, 'members.json'), '');
    expect(readSwarmSnapshotSync(opts).status).toBe('malformed');
    expect((await readSwarmSnapshot(opts)).status).toBe('malformed');

    writeFileSync(join(dir, 'members.json'), '{not-valid-json');
    expect(readSwarmSnapshotSync(opts).status).toBe('malformed');
    expect((await readSwarmSnapshot(opts)).status).toBe('malformed');
    const badBoard = await readSwarmBoard(opts);
    expect(badBoard).toMatchObject({ ok: false, reason: 'malformed', posts: [] });
  });

  it('多波次续派复位 swarmDone 标记，并安全截断单条超 512KB 消息与 NaN limit', async () => {
    const waveId = '55555555-6666-4777-8888-999999999999';
    const dir = writeSwarmFixture(waveId);
    const opts = { engineSessionId: waveId, env: { HOME: root } };

    // Wave 1 协调者发 [done] 后追加 Wave 2 brief（worker-2 进入 waiting），swarmDone 必须复位为 false
    writeFileSync(
      join(dir, 'members.json'),
      JSON.stringify({
        title: 'Multi Wave',
        members: {
          coordinator: { conversation_id: waveId, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 3 },
          'worker-1': { conversation_id: '55555555-6666-4777-8888-000000000001', role: 'worker', wake_mode: 'waiting', last_read_seq: 2 },
          'worker-2': { conversation_id: '55555555-6666-4777-8888-000000000002', role: 'worker', wake_mode: 'waiting', last_read_seq: 3 },
        },
      }),
    );
    writeFileSync(
      join(dir, 'board.jsonl'),
      [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-1 Wave 1' },
        { seq: 2, agent: 'coordinator', text: '@all [done] Wave 1 complete' },
        { seq: 3, agent: 'coordinator', kind: 'brief', text: '@worker-2 Wave 2' },
      ]
        .map((p) => JSON.stringify(p))
        .join('\n') + '\n',
    );
    const midSnap = await readSwarmSnapshot(opts);
    expect(midSnap.status).toBe('ok');
    expect(midSnap.swarmDone).toBe(false);

    // Wave 2 再次由协调者结项，swarmDone 重新变为 true
    writeFileSync(
      join(dir, 'board.jsonl'),
      [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-1 Wave 1' },
        { seq: 2, agent: 'coordinator', text: '@all [done] Wave 1 complete' },
        { seq: 3, agent: 'coordinator', kind: 'brief', text: '@worker-2 Wave 2' },
        { seq: 4, agent: 'coordinator', text: '@all [done] Wave 2 complete' },
      ]
        .map((p) => JSON.stringify(p))
        .join('\n') + '\n',
    );
    const doneSnap = await readSwarmSnapshot(opts);
    expect(doneSnap.swarmDone).toBe(true);

    // 单条 > 512KB 消息仍能读取并在 UI 级安全截断；limit: NaN 回退默认值而不返回空列表
    writeFileSync(
      join(dir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'worker-1', text: 'x'.repeat(600_000) })}\n`,
    );
    const oversizedBoard = await readSwarmBoard({ ...opts, limit: Number.NaN });
    expect(oversizedBoard.ok).toBe(true);
    expect(oversizedBoard.posts).toHaveLength(1);
    expect(oversizedBoard.posts[0]!.text.length).toBeLessThan(600_000);
    expect(oversizedBoard.posts[0]!.text.length).toBeLessThanOrEqual(512 * 1024);
  });
});
