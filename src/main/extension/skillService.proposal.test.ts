/**
 * skillService.saveProposal 定向用例：技能提案（Claude ProposeSkills）的主进程
 * 权威保存链路。
 *
 * 覆盖：
 *   · new：canonical SKILL.md → userData/skills/<name>/SKILL.md → 登记 settings
 *     → 按 targets 投影；同内容幂等（alreadySaved），同名不同内容明确拒绝；
 *   · improvement：target 必须是托管技能或发现技能（name 仅展示、可与 target
 *     不同）；托管目标原子替换 SKILL.md、发现技能就地替换，均保留附件；
 *   · 拒绝面：skillManager=off / 非法提案 / 不可见 target / stale-target；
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
import { setMainLang } from '../i18n';
import { getSharedSkillService, SkillService } from './skillService';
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
  extra: {
    cwd?: string;
    engine?: 'claude';
    extraRoots?: string[];
    sessionId?: string;
    messageId?: string;
  } = {},
) {
  const { sessionId = 'session-1', messageId = 'message-1', ...rest } = extra;
  return service.saveProposal({
    sessionId,
    messageId,
    index: 0,
    targets: targets as never,
    proposal,
    ...rest,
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

describe('proposalStatus — 主进程权威状态', () => {
  function status(
    proposal: SkillProposalItem,
    extra: {
      cwd?: string;
      engine?: 'claude';
      extraRoots?: string[];
      index?: number;
      sessionId?: string;
      messageId?: string;
    } = {},
  ) {
    const { cwd, engine, extraRoots, index = 0, sessionId = 'session-1', messageId = 'message-1' } = extra;
    return service.proposalStatus({
      sessionId,
      messageId,
      index,
      proposal,
      cwd,
      engine,
      extraRoots,
    });
  }

  it('new：无同名条目 ready；保存后 saved（带回执 savedAt）；同名不同内容 conflict-name', async () => {
    const ready = await status(makeProposal());
    expect(ready).toMatchObject({ state: 'ready', target: { kind: 'managed', name: 'review-loop' } });

    expect((await save(makeProposal())).ok).toBe(true);
    const saved = await status(makeProposal());
    expect(saved).toMatchObject({ state: 'saved', currentHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    if (saved.state === 'saved') expect(saved.savedAt).toBeTypeOf('number');

    const conflict = await status(makeProposal({ skillMd: '# Different\n' }));
    expect(conflict).toMatchObject({ state: 'conflict', code: 'conflict-name' });
  });

  it('托管 improvement：ready → saved → 外部改写后 drifted；canonical name 取 target', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const messageId = 'message-improvement';
    const improvement = makeProposal({
      kind: 'improvement',
      target: 'review-loop',
      name: 'Display Name',
      description: 'v2',
      skillMd: '# v2\n',
    });
    const ready = await status(improvement, { messageId });
    expect(ready.state).toBe('ready');
    if (ready.state !== 'ready') return;
    expect(ready.target).toMatchObject({ kind: 'managed', name: 'review-loop' });

    const res = await save(improvement, ['claude'], { messageId });
    expect(res.ok).toBe(true);
    const saved = await status(improvement, { messageId });
    expect(saved.state).toBe('saved');
    expect(readFileSync(join(managedDir('review-loop'), 'SKILL.md'), 'utf8')).toContain('name: review-loop');

    writeFileSync(
      join(managedDir('review-loop'), 'SKILL.md'),
      '---\nname: review-loop\ndescription: v2\n---\n\n# edited\n',
    );
    const drifted = await status(improvement, { messageId });
    expect(drifted).toMatchObject({ state: 'drifted', reason: 'content-changed' });
  });

  it('expectedHash 不一致 → stale-target，不覆盖外部修改', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const messageId = 'message-stale';
    const improvement = makeProposal({
      kind: 'improvement',
      target: 'review-loop',
      description: 'v2',
      skillMd: '# v2\n',
    });
    const ready = await status(improvement, { messageId });
    expect(ready.state).toBe('ready');
    if (ready.state !== 'ready') return;
    const oldHash = ready.currentHash;
    writeFileSync(
      join(managedDir('review-loop'), 'SKILL.md'),
      '---\nname: review-loop\ndescription: v2\n---\n\n# external\n',
    );

    const stale = await service.saveProposal({
      sessionId: 'session-1',
      messageId,
      index: 0,
      targets: ['claude'],
      proposal: improvement,
      expectedHash: oldHash,
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.code).toBe('stale-target');
  });

  it('发现技能 improvement：ready → saved → 外部改写后 drifted', async () => {
    const cwd = join(dir, 'project');
    const skillDir = join(cwd, '.claude', 'skills', 'doc-and-commit');
    mkdirSync(skillDir, { recursive: true });
    const file = join(skillDir, 'SKILL.md');
    writeFileSync(file, '---\nname: doc-and-commit\ndescription: old\n---\n\nold\n');
    state.slashItems = [
      { name: 'doc-and-commit', description: 'old', kind: 'skill', scope: 'project', engine: 'claude', path: file },
    ];
    const improvement = makeProposal({
      kind: 'improvement',
      target: 'doc-and-commit',
      name: 'doc-and-commit',
      description: 'new',
      skillMd: '# new\n',
    });
    const messageId = 'message-discovered';
    const ready = await status(improvement, { cwd, engine: 'claude', messageId });
    expect(ready).toMatchObject({
      state: 'ready',
      target: { kind: 'discovered', name: 'doc-and-commit', scope: 'project' },
    });

    const res = await save(improvement, ['claude'], { cwd, engine: 'claude', messageId });
    expect(res.ok).toBe(true);
    const saved = await status(improvement, { cwd, engine: 'claude', messageId });
    expect(saved.state).toBe('saved');

    writeFileSync(file, '---\nname: doc-and-commit\ndescription: new\n---\n\n# edited\n');
    const drifted = await status(improvement, { cwd, engine: 'claude', messageId });
    expect(drifted).toMatchObject({ state: 'drifted', reason: 'content-changed' });
  });

  it('批量查询：托管目标不扫目录；同根发现技能只扫一次；扫描失败只影响 discovered 项', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const cwd = join(dir, 'project');
    const skillDir = join(cwd, '.claude', 'skills', 'a');
    mkdirSync(skillDir, { recursive: true });
    const file = join(skillDir, 'SKILL.md');
    writeFileSync(file, '---\nname: a\ndescription: old\n---\n\nold\n');
    state.slashItems = [
      { name: 'a', description: 'old', kind: 'skill', scope: 'project', engine: 'claude', path: file },
    ];
    const managed = makeProposal({
      kind: 'improvement',
      target: 'review-loop',
      name: 'review-loop',
      description: 'x',
      skillMd: '# x\n',
    });
    const a = makeProposal({ kind: 'improvement', target: 'a', name: 'a', description: 'x', skillMd: '# x\n' });
    const b = makeProposal({ kind: 'improvement', target: 'b', name: 'b', description: 'x', skillMd: '# x\n' });
    const statuses = await service.proposalStatusBatch([
      { sessionId: 's', messageId: 'm', index: 0, proposal: managed, cwd, engine: 'claude' },
      { sessionId: 's', messageId: 'm', index: 1, proposal: a, cwd, engine: 'claude' },
      { sessionId: 's', messageId: 'm', index: 2, proposal: b, cwd, engine: 'claude' },
    ]);
    expect(statuses[0]).toMatchObject({ state: 'ready', target: { kind: 'managed', name: 'review-loop' } });
    expect(statuses[1]).toMatchObject({ state: 'ready' });
    expect(statuses[2]).toMatchObject({ state: 'conflict', code: 'not-found' });
    expect(listSlashItemsMock).toHaveBeenCalledTimes(1);

    listSlashItemsMock.mockRejectedValueOnce(new Error('scan failed'));
    const failed = await service.proposalStatusBatch([
      { sessionId: 's', messageId: 'm', index: 0, proposal: managed, cwd, engine: 'claude' },
      { sessionId: 's', messageId: 'm', index: 1, proposal: a, cwd, engine: 'claude' },
    ]);
    expect(failed[0]).toMatchObject({ state: 'ready', target: { kind: 'managed' } });
    expect(failed[1]).toMatchObject({ state: 'unknown' });
  });

  it('托管目录缺 SKILL.md：状态 conflict target-missing，保存 not-managed（不进入 ready→失败循环）', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    rmSync(join(managedDir('review-loop'), 'SKILL.md'));
    const improvement = makeProposal({
      kind: 'improvement',
      target: 'review-loop',
      description: 'v2',
      skillMd: '# v2\n',
    });
    const state = await status(improvement, { messageId: 'message-missing-skillmd' });
    expect(state).toMatchObject({ state: 'conflict', code: 'target-missing' });
    const res = await save(improvement, ['claude'], { messageId: 'message-missing-skillmd' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('not-managed');
  });

  it('new 同名孤儿目录：同内容状态 ready（卡片可触发 adopt），保存后 saved', async () => {
    const name = 'orphan-skill';
    const dir = managedDir(name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), rebuildSkillMd(name, 'Iterate until clean', makeProposal().skillMd));
    const proposal = makeProposal({ name });
    const state = await status(proposal, { messageId: 'message-orphan' });
    expect(state).toMatchObject({ state: 'ready' });
    const res = await save(proposal, ['claude'], { messageId: 'message-orphan' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.alreadySaved).toBe(true);
    expect(settings.get().skills.map((s) => s.name)).toContain(name);
    const after = await status(proposal, { messageId: 'message-orphan' });
    expect(after).toMatchObject({ state: 'saved' });
  });

  it('new 同名孤儿目录内容不同：状态 conflict-name，保存拒绝', async () => {
    const name = 'orphan-conflict';
    const dir = managedDir(name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: orphan-conflict\ndescription: old\n---\n\nold\n');
    const proposal = makeProposal({ name });
    const state = await status(proposal, { messageId: 'message-orphan-conflict' });
    expect(state).toMatchObject({ state: 'conflict', code: 'conflict-name' });
    const res = await save(proposal, ['claude'], { messageId: 'message-orphan-conflict' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('conflict-name');
  });

  it('并发保存同一提案：第二个 alreadySaved，不重复写', async () => {
    expect((await save(makeProposal())).ok).toBe(true);
    const improvement = makeProposal({
      kind: 'improvement',
      target: 'review-loop',
      description: 'v2',
      skillMd: '# v2\n',
    });
    const [first, second] = await Promise.all([save(improvement), save(improvement)]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alreadySaved).toBe(true);
  });

  it('getSharedSkillService 按 settings 实例复用；不同 settings 隔离', () => {
    const a = getSharedSkillService(settings as unknown as SettingsStore);
    const b = getSharedSkillService(settings as unknown as SettingsStore);
    expect(a).toBe(b);
    const other = new FakeSettings();
    expect(getSharedSkillService(other as unknown as SettingsStore)).not.toBe(a);
  });

  describe('SkillService proposal localization (mainLang=en)', () => {
    afterEach(() => {
      setMainLang('zh');
    });

    it('冲突、缺失目录与缺失 SKILL.md 在 en 下返回英文错误信息', async () => {
      setMainLang('en');
      expect((await save(makeProposal())).ok).toBe(true);

      // 1) 同名 new 冲突
      const dupSave = await save(makeProposal({ skillMd: '# Different\n\nBody.\n' }));
      expect(dupSave.ok).toBe(false);
      if (!dupSave.ok) {
        expect(dupSave.error).toBe(
          'A skill named "review-loop" already exists and v1 does not overwrite; please resolve it in Settings',
        );
      }

      // 2) 托管目录缺 SKILL.md：status 与 save 分别命中无/有重装提示的英文分支
      rmSync(join(managedDir('review-loop'), 'SKILL.md'));
      const imp = makeProposal({ kind: 'improvement', target: 'review-loop', description: 'v2', skillMd: '# v2\n' });
      const [missingMdStatus] = await service.proposalStatusBatch([
        { sessionId: 's', messageId: 'm-missing-md', index: 0, proposal: imp, cwd: dir, engine: 'claude' },
      ]);
      expect(missingMdStatus).toMatchObject({
        state: 'conflict',
        code: 'target-missing',
        message: 'Managed skill "review-loop" is missing a readable SKILL.md; please reinstall it in Settings',
      });
      const missingMdSave = await save(imp, ['claude'], { messageId: 'm-missing-md' });
      expect(missingMdSave.ok).toBe(false);
      if (!missingMdSave.ok) {
        expect(missingMdSave.error).toBe(
          'Managed skill "review-loop" is missing a readable SKILL.md; please reinstall it in Settings',
        );
      }

      // 3) 托管目录整个缺失
      rmSync(managedDir('review-loop'), { recursive: true, force: true });
      const [missingDirStatus] = await service.proposalStatusBatch([
        { sessionId: 's', messageId: 'm-missing-dir', index: 0, proposal: imp, cwd: dir, engine: 'claude' },
      ]);
      expect(missingDirStatus).toMatchObject({
        state: 'conflict',
        code: 'target-missing',
        message: 'Directory for managed skill "review-loop" is missing; please reinstall it in Settings',
      });

      // 4) 同名孤儿目录内容不同：状态 conflict-name，保存拒绝
      const orphan = 'orphan-conflict-en';
      mkdirSync(managedDir(orphan), { recursive: true });
      writeFileSync(join(managedDir(orphan), 'SKILL.md'), '---\nname: orphan-conflict-en\ndescription: old\n---\n\nold\n');
      const [orphanStatus] = await service.proposalStatusBatch([
        { sessionId: 's', messageId: 'm-orphan-en', index: 0, proposal: makeProposal({ name: orphan }), cwd: dir, engine: 'claude' },
      ]);
      expect(orphanStatus).toMatchObject({
        state: 'conflict',
        code: 'conflict-name',
        message: 'Directory "orphan-conflict-en" already exists with different content; please resolve it in Settings',
      });
      const orphanSave = await save(makeProposal({ name: orphan }), ['claude'], { messageId: 'm-orphan-en' });
      expect(orphanSave.ok).toBe(false);
    });
  });
});
