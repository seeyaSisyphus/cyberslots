/**
 * skillService.saveProposal 定向用例：技能提案（Claude ProposeSkills）的主进程
 * 权威保存链路。
 *
 * 覆盖：
 *   · new：canonical SKILL.md → userData/skills/<name>/SKILL.md → 登记 settings
 *     → 按 targets 投影；同内容幂等（alreadySaved），同名不同内容明确拒绝；
 *   · improvement：target 必须已托管且 name===target，原子替换 SKILL.md、保留
 *     附件、更新 description 与目录 contentHash；
 *   · 拒绝面：skillManager=off / 非法提案 / 未托管 target / name≠target；
 *   · 投影冲突与部分成功必须结构化逐 target 回报（不把部分成功当成功）；
 *   · 默认目标 = claude，渲染层传入的 targets 只做白名单归一。
 *
 * 全部落盘都在临时目录（userData / HOME / CODEX_HOME / KIMI_CODE_HOME），不碰真实
 * 引擎目录。仅跑定向用例（契约 417）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedSkillEntry } from '@shared/types';
import type { SkillProposalItem } from '@shared/skillProposal';
import { rebuildSkillMd } from '@shared/skillProposal';

import type { SettingsStore } from '../config/settings';
import { SkillService } from './skillService';
import { managedSkillsRoot } from './skillStore';

const state = vi.hoisted(() => ({ dir: '', home: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../slash/slashService', () => ({ listAllGlobalSkills: async () => [] }));
// resolver 用 homedir() 拼 ~/.claude/skills 等目标目录；固定到临时 HOME。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => state.home };
});

/** 最小 SettingsStore 替身：只实现 skillService 用到的 get/set。 */
class FakeSettings {
  private value: { skillManager: boolean; skills: ManagedSkillEntry[] } = {
    skillManager: true,
    skills: [],
  };

  get(): { skillManager: boolean; skills: ManagedSkillEntry[] } {
    return this.value;
  }

  set(patch: { skillManager?: boolean; skills?: ManagedSkillEntry[] }): void {
    this.value = { ...this.value, ...patch };
  }
}

let dir: string;
let userData: string;
let settings: FakeSettings;
let service: SkillService;
let savedEnv: Record<string, string | undefined>;

function claudeSkillDir(name: string): string {
  return join(state.home, '.claude', 'skills', name);
}

function codexSkillDir(name: string): string {
  return join(state.home, '.codex', 'skills', name);
}

function managedDir(name: string): string {
  return join(managedSkillsRoot(userData), name);
}

function makeProposal(overrides: Partial<SkillProposalItem> = {}): SkillProposalItem {
  return {
    name: 'review-loop',
    kind: 'new',
    description: 'Iterate until clean',
    evidence: ['/notes/a.md', '/notes/b.md'],
    skillMd: '# Review loop\n\nRun the checks.\n',
    ...overrides,
  };
}

function save(proposal: SkillProposalItem, targets: string[] = ['claude']) {
  return service.saveProposal({
    sessionId: 'session-1',
    messageId: 'message-1',
    index: 0,
    targets: targets as never,
    proposal,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-skillproposal-'));
  state.dir = join(dir, 'userData');
  state.home = join(dir, 'home');
  mkdirSync(state.home, { recursive: true });
  userData = state.dir;
  savedEnv = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
  };
  process.env.HOME = state.home;
  process.env.CODEX_HOME = join(state.home, '.codex');
  process.env.KIMI_CODE_HOME = join(state.home, '.kimi-code');
  settings = new FakeSettings();
  service = new SkillService(settings as unknown as SettingsStore);
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('saveProposal — new', () => {
  it('写入 canonical SKILL.md、登记托管条目并默认投影到 claude', async () => {
    const res = await save(makeProposal());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.alreadySaved).toBe(false);
    expect(res.targets).toEqual([
      expect.objectContaining({ target: 'claude', status: 'projected' }),
    ]);

    const file = join(managedDir('review-loop'), 'SKILL.md');
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toBe(rebuildSkillMd('review-loop', 'Iterate until clean', makeProposal().skillMd));
    // canonical 只保留 name/description，正文完整保留（契约 225：不截断）。
    expect(text).toContain('name: review-loop');
    expect(text).toContain('description: "Iterate until clean"');
    expect(text).toContain('Run the checks.');

    const entries = settings.get().skills;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: 'review-loop',
      description: 'Iterate until clean',
      engines: { claude: true },
    });
    expect(entries[0]!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(claudeSkillDir('review-loop'))).toBe(true);
  });

  it('同一份 canonical SKILL.md 重复保存是幂等 already-saved（不重写正文）', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const before = readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8');
    // 附件会改变目录 contentHash：幂等判据必须只认 SKILL.md 文件 hash。
    writeFileSync(join(managedDir('review-loop'), 'helper.txt'), 'attachment');

    const again = await save(makeProposal());
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.alreadySaved).toBe(true);
    expect(readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8')).toBe(before);
    expect(settings.get().skills).toHaveLength(1);
  });

  it('目录已落盘但注册表缺失（上次登记前崩溃）：同内容补登记（adopt）而不是 conflict', async () => {
    const dir = managedDir('review-loop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), rebuildSkillMd('review-loop', 'Iterate until clean', makeProposal().skillMd));
    expect(settings.get().skills).toHaveLength(0);

    const res = await save(makeProposal());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.alreadySaved).toBe(true);
    expect(settings.get().skills).toHaveLength(1);
  });

  it('同名但内容不同：v1 明确拒绝（conflict-name），绝不覆盖既有技能', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const before = readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8');

    const res = await save(makeProposal({ skillMd: '# Different body\n' }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('conflict-name');
    expect(readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8')).toBe(before);
    expect(settings.get().skills).toHaveLength(1);
  });

  it('targets 白名单归一：未知目标被丢弃，空集默认 claude', async () => {
    const res = await save(makeProposal({ name: 'normalized-target' }), ['unknown', 'claude', 'claude']);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.targets.map((t) => t.target)).toEqual(['claude']);

    const empty = await save(makeProposal({ name: 'empty-target' }), []);
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.targets.map((t) => t.target)).toEqual(['claude']);
  });
});

describe('saveProposal — improvement', () => {
  beforeEach(async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    // 附件必须跨 improvement 保留。
    writeFileSync(join(managedDir('review-loop'), 'helper.txt'), 'attachment');
  });

  it('原子替换 SKILL.md、保留附件、更新 description 与目录 contentHash', async () => {
    const beforeEntry = settings.get().skills[0]!;
    const res = await save(
      makeProposal({
        kind: 'improvement',
        target: 'review-loop',
        description: 'Improved description',
        skillMd: '# Review loop v2\n\nNew body.\n',
      }),
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8');
    expect(text).toContain('Improved description');
    expect(text).toContain('New body.');
    expect(text).not.toContain('Run the checks.');
    expect(readFileSync(join(managedDir('review-loop'), 'helper.txt'), 'utf8')).toBe('attachment');

    const afterEntry = settings.get().skills[0]!;
    expect(afterEntry.description).toBe('Improved description');
    expect(afterEntry.contentHash).not.toBe(beforeEntry.contentHash);
    expect(afterEntry.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('target 未托管 → not-managed，且不创建新条目', async () => {
    const res = await save(
      makeProposal({
        name: 'ghost-skill',
        kind: 'improvement',
        target: 'ghost-skill',
        description: 'x',
        skillMd: '# ghost\n',
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('not-managed');
    expect(settings.get().skills.map((s) => s.name)).toEqual(['review-loop']);
  });

  it('name 仅展示：与 target 不一致也按 target 写入（canonical name = target）', async () => {
    const res = await save(
      makeProposal({
        name: 'Review Loop v2',
        kind: 'improvement',
        target: 'review-loop',
        description: 'x',
        skillMd: '# x\n',
      }),
    );
    expect(res.ok).toBe(true);
    const text = readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8');
    expect(text).toContain('name: review-loop');
    expect(text).not.toContain('Review Loop v2');
    // 不创建第二个技能目录：target 才是保存身份。
    expect(existsSync(managedDir('Review Loop v2'))).toBe(false);
  });
});

describe('saveProposal — 拒绝面与投影结果', () => {
  it('skillManager=off：拒绝保存（manager-off）', async () => {
    settings.set({ skillManager: false });
    const res = await save(makeProposal());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('manager-off');
    expect(existsSync(managedDir('review-loop'))).toBe(false);
  });

  it('非法提案（name 非 kebab-case / 含保留词）→ invalid-proposal', async () => {
    for (const name of ['Not_A_Skill', 'claude-helper']) {
      const res = await save(makeProposal({ name }));
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe('invalid-proposal');
    }
    expect(existsSync(managedDir('Not_A_Skill'))).toBe(false);
    expect(existsSync(managedDir('claude-helper'))).toBe(false);
  });

  it('skillMd 为空 → invalid-proposal', async () => {
    const res = await save(makeProposal({ skillMd: '   ' }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('invalid-proposal');
  });

  it('目标目录被外来真实目录占据：结构化 conflict，绝不覆盖用户文件', async () => {
    const foreign = claudeSkillDir('review-loop');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'user-file.txt'), 'mine');

    const res = await save(makeProposal());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('projection-conflict');
    expect(res.targets).toEqual([
      { target: 'claude', status: 'conflict', path: foreign },
    ]);
    expect(readFileSync(join(foreign, 'user-file.txt'), 'utf8')).toBe('mine');
    // 托管目录仍已落盘（用户可在设置页处理投影冲突），但引擎目录未被污染。
    expect(existsSync(join(managedDir('review-loop'), 'SKILL.md'))).toBe(true);
    expect(existsSync(join(foreign, 'SKILL.md'))).toBe(false);
  });

  it('多目标部分成功：ok=false + projection-partial，逐 target 如实回报', async () => {
    const foreign = codexSkillDir('review-loop');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'user-file.txt'), 'mine');

    const res = await save(makeProposal(), ['claude', 'codex']);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('projection-partial');
    expect(res.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'claude', status: 'projected' }),
        { target: 'codex', status: 'conflict', path: foreign },
      ]),
    );
    expect(existsSync(claudeSkillDir('review-loop'))).toBe(true);
    expect(readFileSync(join(foreign, 'user-file.txt'), 'utf8')).toBe('mine');
  });
});
