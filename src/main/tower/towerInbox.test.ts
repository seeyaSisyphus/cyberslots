/**
 * towerInbox 只读读取器回归锚点。
 *
 * 覆盖：frontmatter 解析 / 最新在前 / **截断如实标注** / **失败态区分**
 *（「没开过塔」与「读不动」绝不可混为一谈）/ **只读红线**（源码级）。
 *
 * 只读红线为什么要源码级断言：这是**协议正确性**边界，不是风格问题 ——
 * 代读若顺手写盘或标已读，会绕过引擎 worker 的「未读未清不得 completed」闸门。
 * 行为测试测不出「没做的事」，只有把「不许出现的 API」钉在源码上才守得住。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readTowerInbox } from './towerInbox';
import { towerInstancePath } from './towerPath';

const OWNER = 'session-test';
let root = '';

const inboxDir = (): string => towerInstancePath(root, OWNER, '.tower/comms/inbox');

async function writeMsg(name: string, fields: Record<string, string>, body: string): Promise<void> {
  const fm = Object.entries(fields)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  await writeFile(join(inboxDir(), name), `---\n${fm}\n---\n\n${body}\n`, 'utf8');
}

describe('towerInbox · 只读读取器', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tower-inbox-'));
    await mkdir(inboxDir(), { recursive: true });
    await writeFile(towerInstancePath(root, OWNER, '.tower/comms/state.json'), JSON.stringify({ version: 1, sessionId: OWNER }), 'utf8');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('解析 frontmatter 的 from / to / subject / sent_at，正文原样给出', async () => {
    await writeMsg(
      '20261009-tower-fix-ustf-scope-approved-m3.md',
      {
        type: 'inbox',
        from: 'tower',
        to: 'fix-ustf',
        subject: 'scope-approved M3',
        sent_at: '2026-10-09T14:23:05.322Z',
      },
      '追加申请已批。\n\n1. `src/shared/usageSummary*`',
    );

    const view = await readTowerInbox(root, OWNER);
    expect(view.ok).toBe(true);
    expect(view.omitted).toBe(0);
    expect(view.messages).toHaveLength(1);
    const m = view.messages[0]!;
    expect(m.from).toBe('tower');
    expect(m.to).toBe('fix-ustf');
    expect(m.subject).toBe('scope-approved M3');
    expect(m.sentAt).toBe('2026-10-09T14:23:05.322Z');
    expect(m.body).toContain('追加申请已批');
    // 正文必须**不含** frontmatter（否则 UI 会把元数据当内容重复展示）
    expect(m.body).not.toContain('sent_at');
  });

  it('★ 最新在前（按 sent_at 倒序，与文件名顺序无关）', async () => {
    await writeMsg('a.md', { from: 'x', to: 'tower', subject: '旧', sent_at: '2026-10-01T00:00:00.000Z' }, 'old');
    await writeMsg('b.md', { from: 'y', to: 'tower', subject: '新', sent_at: '2026-10-09T00:00:00.000Z' }, 'new');
    await writeMsg('c.md', { from: 'z', to: 'tower', subject: '中', sent_at: '2026-10-05T00:00:00.000Z' }, 'mid');

    const view = await readTowerInbox(root, OWNER);
    expect(view.messages.map((m) => m.subject)).toEqual(['新', '中', '旧']);
  });

  it('★ 超上限时如实标注 omitted（绝不静默截断，契约 345）', async () => {
    for (let i = 0; i < 5; i += 1) {
      await writeMsg(`m${String(i)}.md`, { from: 'x', to: 'tower', subject: `s${String(i)}`, sent_at: `2026-10-0${String(i + 1)}T00:00:00.000Z` }, 'b');
    }
    const view = await readTowerInbox(root, OWNER, 2);
    expect(view.messages).toHaveLength(2);
    expect(view.omitted).toBe(3);
    // 给足上限时全量返回、omitted 归零
    const full = await readTowerInbox(root, OWNER, 50);
    expect(full.messages).toHaveLength(5);
    expect(full.omitted).toBe(0);
  });

  it('★ 没开过塔（目录不存在）→ not-initialized，不谎报「空收件箱」', async () => {
    await rm(join(root, '.tower'), { recursive: true, force: true });
    const view = await readTowerInbox(root, OWNER);
    expect(view.ok).toBe(false);
    expect(view.reason).toBe('not-initialized');
    expect(view.messages).toEqual([]);
  });

  it('★ 目录读不动（非目录 / IO 错）→ unreadable，与「没有消息」区分', async () => {
    // 把 inbox 建成**文件**：readdir 会以 ENOTDIR 失败 —— 这不是「还没开塔」，
    // 必须归到 unreadable，否则用户会以为塔什么都没收到。
    await rm(inboxDir(), { recursive: true, force: true });
    await writeFile(inboxDir(), 'not a directory', 'utf8');

    const view = await readTowerInbox(root, OWNER);
    expect(view.ok).toBe(false);
    expect(view.reason).toBe('unreadable');
  });

  it('★ 其他对话读不到本实例，旧共享收件箱仅原主可读', async () => {
    await writeMsg('own.md', { from: 'a', to: 'tower', subject: '本对话', sent_at: '2026-10-01T00:00:00.000Z' }, 'own');
    expect((await readTowerInbox(root, 'session-other')).reason).toBe('not-initialized');

    const legacyInbox = join(root, '.tower', 'comms', 'inbox');
    await mkdir(legacyInbox, { recursive: true });
    await writeFile(join(root, '.tower', 'comms', 'state.json'), JSON.stringify({ version: 1, sessionId: 'legacy-owner' }), 'utf8');
    await writeFile(join(legacyInbox, 'legacy.md'), '---\nfrom: old\nto: tower\nsubject: 旧塔\n---\n\nlegacy\n', 'utf8');
    const legacy = await readTowerInbox(root, 'legacy-owner');
    expect(legacy.messages.map((m) => m.subject)).toEqual(['旧塔']);
    expect((await readTowerInbox(root, 'session-new')).reason).toBe('not-initialized');
  });

  it('★ state 错主时看板与收件箱都不泄露数据', async () => {
    await writeMsg('secret.md', { from: 'other', to: 'worker', subject: '不应展示', sent_at: '2026-10-01T00:00:00.000Z' }, 'secret');
    await writeFile(towerInstancePath(root, OWNER, '.tower/comms/state.json'), JSON.stringify({ version: 1, sessionId: 'session-other' }), 'utf8');
    const view = await readTowerInbox(root, OWNER);
    expect(view.ok).toBe(false);
    expect(view.reason).toBe('not-initialized');
    expect(view.messages).toEqual([]);
  });

  it('★ SessionManager 必须把引擎会话 id 传给收件箱读取器', () => {
    const managerSrc = readFileSync(join(__dirname, '..', 'engine', 'SessionManager.ts'), 'utf8');
    expect(managerSrc).toContain('this.towerOps.inboxFor(');
    const opsSrc = readFileSync(join(__dirname, '..', 'engine', 'session', 'sessionTowerOps.ts'), 'utf8');
    expect(opsSrc).toMatch(/readTowerInbox\(s\.meta\.cwd,\s*s\.meta\.engineSessionId\s*\|\|\s*undefined\)/);
  });

  it('★ 只读红线：源码（剥掉注释后）不含任何写盘 / 改目录 API', () => {
    // 必须先剥注释：本模块头注释里**正面写着**「绝不 write / rename / 删」，
    // 直接搜字符串会被自己的说明文字误伤（本轮实测踩过）。
    const src = readFileSync(join(__dirname, 'towerInbox.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    for (const forbidden of ['writeFile', 'appendFile', 'rename', 'unlink', 'mkdir', 'createWriteStream', 'rmSync']) {
      expect(src.includes(forbidden), `只读模块不得出现 ${forbidden}`).toBe(false);
    }
  });
});
