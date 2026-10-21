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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedSkillEntry } from '@shared/types';
import type { SlashItem } from '@shared/ipc';
import type { SkillProposalItem } from '@shared/skillProposal';
import { rebuildSkillMd } from '@shared/skillProposal';

import type { SettingsStore } from '../config/settings';
import { SkillService } from './skillService';
import { managedSkillsRoot } from './skillStore';

const state = vi.hoisted(() => ({ dir: '', home: '', slashItems: [] as SlashItem[] }));
const listSlashItemsMock = vi.hoisted(() => vi.fn(async () => [] as SlashItem[]));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../slash/slashService', () => ({
  listAllGlobalSkills: async () => [],
  listSlashItems: listSlashItemsMock,
}));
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

function save(
  proposal: SkillProposalItem,
  targets: string[] = ['claude'],
  extra: { cwd?: string; engine?: 'claude'; extraRoots?: string[] } = {},
) {
  return service.saveProposal({
    sessionId: 'session-1',
    messageId: 'message-1',
    index: 0,
    targets: targets as never,
    proposal,
    ...extra,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-skillproposal-'));
  state.dir = join(dir, 'userData');
  state.home = join(dir, 'home');
  state.slashItems = [];
  listSlashItemsMock.mockReset();
  listSlashItemsMock.mockImplementation(async () => state.slashItems);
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

  it('同名大小写变体：new 提案按小写判冲突，绝不建第二条目', async () => {
    // 托管条目可能来自本地目录安装（名字允许大写），而提案 name 必须是 kebab-case。
    const src = join(dir, 'case-src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), '---\nname: Case-Skill\ndescription: old\n---\n\nbody\n');
    const installed = await service.install(src);
    expect(installed.ok).toBe(true);
    expect(settings.get().skills).toHaveLength(1);

    const res = await save(makeProposal({ name: 'case-skill' }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('conflict-name');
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

describe('saveProposal — improvement (discovered)', () => {
  function projectSkill(name: string): { cwd: string; dir: string; file: string } {
    const cwd = join(dir, 'project');
    const skillDir = join(cwd, '.claude', 'skills', name);
    mkdirSync(skillDir, { recursive: true });
    const file = join(skillDir, 'SKILL.md');
    writeFileSync(file, `---\nname: ${name}\ndescription: old\n---\n\nold body\n`);
    state.slashItems = [
      { name, description: 'old', kind: 'skill', scope: 'project', engine: 'claude', path: file },
    ];
    return { cwd, dir: skillDir, file };
  }

  it('就地原子替换项目 SKILL.md、保留附件、不写托管注册表', async () => {
    const { cwd, dir: skillDir, file } = projectSkill('doc-and-commit');
    writeFileSync(join(skillDir, 'helper.txt'), 'attachment');

    const res = await save(
      makeProposal({
        name: 'doc-and-commit',
        kind: 'improvement',
        target: 'doc-and-commit',
        description: 'new desc',
        skillMd: '# new body\n',
      }),
      ['claude'],
      { cwd, engine: 'claude' },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // managedRoot 必须传给扫描器，否则 symlink 托管投影不会被标记 → 会被就地覆盖。
    expect(listSlashItemsMock).toHaveBeenCalledWith(
      cwd,
      'claude',
      undefined,
      managedSkillsRoot(userData),
      [],
    );
    expect(res.entry).toBeUndefined();
    expect(res.inPlace).toEqual({
      name: 'doc-and-commit',
      path: file,
      scope: 'project',
      engine: 'claude',
    });
    expect(res.targets).toEqual([]);
    expect(res.alreadySaved).toBe(false);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('name: doc-and-commit');
    expect(text).toContain('description: "new desc"');
    expect(text).toContain('new body');
    expect(text).not.toContain('old body');
    expect(readFileSync(join(skillDir, 'helper.txt'), 'utf8')).toBe('attachment');
    // 发现技能就地改进不产生托管条目。
    expect(settings.get().skills).toEqual([]);
  });

  it('同一份 canonical 内容重复保存 → alreadySaved，不重写正文', async () => {
    const { cwd, file } = projectSkill('repeatable');
    const proposal = makeProposal({
      name: 'repeatable',
      kind: 'improvement',
      target: 'repeatable',
      description: 'desc',
      skillMd: '# body\n',
    });
    const first = await save(proposal, ['claude'], { cwd, engine: 'claude' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.alreadySaved).toBe(false);
    const afterFirst = readFileSync(file, 'utf8');

    const second = await save(proposal, ['claude'], { cwd, engine: 'claude' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alreadySaved).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(afterFirst);
  });

  it('托管投影标记存在 → not-managed，绝不就地覆盖', async () => {
    const { cwd, dir: skillDir, file } = projectSkill('projected-copy');
    writeFileSync(join(skillDir, '.cyberslots-origin.json'), '{"managedId":"x"}');
    const before = readFileSync(file, 'utf8');

    const res = await save(
      makeProposal({
        name: 'projected-copy',
        kind: 'improvement',
        target: 'projected-copy',
        description: 'x',
        skillMd: '# x\n',
      }),
      ['claude'],
      { cwd, engine: 'claude' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('not-managed');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('flat .md 技能：就地替换同一文件，不新建 SKILL.md', async () => {
    const cwd = join(dir, 'project');
    const skillsDir = join(cwd, '.claude', 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const file = join(skillsDir, 'flat.md');
    writeFileSync(file, '---\nname: flat\ndescription: old\n---\n\nold\n');
    state.slashItems = [
      { name: 'flat', description: 'old', kind: 'skill', scope: 'project', engine: 'claude', path: file },
    ];

    const res = await save(
      makeProposal({
        name: 'flat',
        kind: 'improvement',
        target: 'flat',
        description: 'new',
        skillMd: '# new\n',
      }),
      ['claude'],
      { cwd, engine: 'claude' },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.inPlace?.path).toBe(file);
    expect(readFileSync(file, 'utf8')).toContain('new');
    expect(existsSync(join(skillsDir, 'SKILL.md'))).toBe(false);
  });

  it('托管 symlink 投影扫描项（managed=true）→ not-managed，不就地覆盖', async () => {
    const { cwd, file } = projectSkill('managed-link');
    state.slashItems = state.slashItems.map((it) => ({ ...it, managed: true }));
    const before = readFileSync(file, 'utf8');

    const res = await save(
      makeProposal({
        name: 'managed-link',
        kind: 'improvement',
        target: 'managed-link',
        description: 'x',
        skillMd: '# x\n',
      }),
      ['claude'],
      { cwd, engine: 'claude' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('not-managed');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('SKILL.md 是符号链接 → not-writable，不替换链接', async () => {
    const cwd = join(dir, 'project');
    const skillDir = join(cwd, '.claude', 'skills', 'linked');
    mkdirSync(skillDir, { recursive: true });
    const real = join(skillDir, 'real.md');
    const link = join(skillDir, 'SKILL.md');
    writeFileSync(real, '---\nname: linked\ndescription: old\n---\n\nold\n');
    symlinkSync(real, link);
    state.slashItems = [
      { name: 'linked', description: 'old', kind: 'skill', scope: 'project', engine: 'claude', path: link },
    ];

    const res = await save(
      makeProposal({
        name: 'linked',
        kind: 'improvement',
        target: 'linked',
        description: 'x',
        skillMd: '# x\n',
      }),
      ['claude'],
      { cwd, engine: 'claude' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('not-writable');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toContain('old');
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
