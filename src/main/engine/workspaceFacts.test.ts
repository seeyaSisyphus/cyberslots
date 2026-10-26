/**
 * workspaceFacts 纯函数测试（spec §8.2 A / W1-W15）。
 *
 * 每个用例都钉一条「改坏实现真会红」的出口：事实块门控与截断、冻结引擎排除、旧 worktree
 * 防泄露、旧 seed 一次性去重、固定中文 header、路径身份去重、公告文案逐字兼容（冻结引擎）
 * 与非冻结增量语义、seed 拼接与告警注记。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';
import { FROZEN_ENGINES, isFrozenEngine } from '@shared/engineCapabilities';

import { mainLang, setMainLang } from '../i18n';
import {
  WORKSPACE_FACTS_MAX_CHARS,
  joinSeed,
  rebindNote,
  warningNote,
  withWorkspaceFacts,
  workspaceChangeNote,
  workspaceFactsText,
  worktreeMigrateNote,
} from './workspaceFacts';

type FactsMeta = Parameters<typeof workspaceFactsText>[0];

/** 默认：work + opencode + 双根（每个用例只覆盖自己关心的门控）。 */
function meta(over: Partial<FactsMeta> = {}): FactsMeta {
  return {
    cwd: '/home/u/proj',
    chatMode: 'work',
    engine: 'opencode',
    workspaceRoots: ['/home/u/proj', '/home/u/ref'],
    worktree: undefined,
    ...over,
  };
}

/** 临时切语言并恢复（主进程 L() 是模块级全局，测试之间不能泄漏）。 */
function inLang<T>(lang: 'zh' | 'en', fn: () => T): T {
  const prev = mainLang();
  setMainLang(lang);
  try {
    return fn();
  } finally {
    setMainLang(prev);
  }
}

const WT = {
  branch: 'task-1',
  entries: [
    {
      sourceRepo: '/src/project',
      repoRoot: '/src/project',
      branch: 'task-1',
      path: '/wt/task-1',
      managed: true,
      baseCommit: 'deadbeef',
    },
    {
      sourceRepo: '/src/ref',
      repoRoot: '/src/ref',
      branch: 'task-1',
      path: '/wt/ref',
      managed: true,
      baseCommit: 'deadbeef',
    },
  ],
} satisfies SessionMeta['worktree'];

afterEach(() => {
  setMainLang('zh');
});

describe('isFrozenEngine 表级钉板（契约 450：谓词单一真源 + 表级断言）', () => {
  it('键集 = 全引擎；仅 antigravity 为 true；undefined 恒 false', () => {
    const engines = Object.keys(FROZEN_ENGINES) as EngineId[];
    // 键集钉板：漏引擎 = 冻结语义靠默认值静默继承（契约 200）。
    expect([...engines].sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi']);
    for (const engine of engines) {
      // 值钉板：把 omp/kimi 之类改成 true（多根会话从此永不注入事实）必须红。
      expect(isFrozenEngine(engine), engine).toBe(engine === 'antigravity');
    }
    expect(isFrozenEngine(undefined)).toBe(false);
  });
});

describe('workspaceFactsText', () => {
  it('W1 双根 work：header/cwd/两根齐全、≤400、withWorkspaceFacts 幂等', () => {
    const facts = workspaceFactsText(meta(), ['/home/u/proj', '/home/u/ref']);
    expect(facts).toBeDefined();
    expect(facts!.startsWith('【会话工作区事实】')).toBe(true);
    expect(facts).toContain('本会话绑定 2 个工作区根目录');
    expect(facts).toContain('当前工作目录（相对路径基准）：/home/u/proj');
    expect(facts).toContain('- /home/u/proj');
    expect(facts).toContain('- /home/u/ref');
    expect(facts!.length).toBeLessThanOrEqual(WORKSPACE_FACTS_MAX_CHARS);

    const once = withWorkspaceFacts('用户消息', facts);
    expect(once).toBe(`${facts}\n\n用户消息`);
    expect(withWorkspaceFacts(once, facts)).toBe(once); // 幂等
    expect(withWorkspaceFacts('用户消息', undefined)).toBe('用户消息');
  });

  it('W2 去重后单根 → undefined（单根只是噪声）', () => {
    expect(workspaceFactsText(meta(), ['/home/u/proj'])).toBeUndefined();
    expect(workspaceFactsText(meta(), ['/home/u/proj', '/home/u/proj/'])).toBeUndefined();
  });

  it('W3 chat 会话（自管 scratch）→ undefined，绝不泄露 scratch 路径', () => {
    const scratch = '/home/u/.cyberslots/scratch/s1';
    const facts = workspaceFactsText(
      meta({ chatMode: 'chat', cwd: scratch, workspaceRoots: [scratch, '/home/u/ref'] }),
      [scratch, '/home/u/ref'],
    );
    expect(facts).toBeUndefined();
    expect(withWorkspaceFacts('hi', facts)).toBe('hi');
    expect(withWorkspaceFacts('hi', facts)).not.toContain(scratch);
  });

  it('W4 15 根：≤400、含首根与「另有」、两次调用逐字相同', () => {
    const roots = Array.from(
      { length: 15 },
      (_, i) => `/tmp/wsf-root-${String(i).padStart(2, '0')}/nested-folder-for-workspace`,
    );
    const m = meta({ cwd: '/w', workspaceRoots: roots });
    const facts = workspaceFactsText(m, roots);
    expect(WORKSPACE_FACTS_MAX_CHARS).toBe(400);
    expect(facts).toBeDefined();
    expect(facts!.length).toBeLessThanOrEqual(WORKSPACE_FACTS_MAX_CHARS);
    expect(facts).toContain(`- ${roots[0]}`);
    expect(facts).toContain('另有');
    // 截断真的发生：不能把 15 根全列出来（删掉截断 → 逐字变长且这里红）。
    expect(facts).not.toContain(roots[14]!);
    expect(workspaceFactsText(m, roots)).toBe(facts); // 确定性（无时间/随机/Map 序）
  });

  it('W5 长首根（>360 字符）仍必列：宁可超软上限，也不给无路径清单', () => {
    const longRoot = `/${'a'.repeat(369)}`; // 370 字符
    const facts = workspaceFactsText(meta({ cwd: '/w' }), [longRoot, '/short']);
    expect(facts).toBeDefined();
    expect(facts).toContain(longRoot);
    expect(facts).toContain('另有 1 个根目录');
    expect(facts).not.toContain('- /short');
    // 软上限例外：首根必列（删「首根必列」→ 这里红）。
    expect(facts!.length).toBeGreaterThan(WORKSPACE_FACTS_MAX_CHARS);
  });

  it('W6 旧 worktree 无 workspaceRoots 快照 → undefined（不泄露源路径）', () => {
    const legacy = meta({ cwd: '/src/project', workspaceRoots: undefined, worktree: WT });
    const facts = workspaceFactsText(legacy, ['/src/project', '/src/other']);
    expect(facts).toBeUndefined();
    expect(facts ?? '').not.toContain('/src/project');

    // 对照：有映射后快照的 worktree 会话照常注入。
    const mapped = workspaceFactsText(
      meta({ cwd: '/wt/task-1', workspaceRoots: ['/wt/task-1', '/wt/ref'], worktree: WT }),
      ['/wt/task-1', '/wt/ref'],
    );
    expect(mapped).toBeDefined();
    expect(mapped).toContain('- /wt/task-1');
  });

  it('W6b worktree 没有 entries（无法映射）→ undefined（宁可这条不注入，也不投源路径）', () => {
    const noEntries = { branch: 'task-1', entries: [] } satisfies SessionMeta['worktree'];
    const facts = workspaceFactsText(
      meta({ cwd: '/wt/task-1', workspaceRoots: ['/src/a', '/src/b'], worktree: noEntries }),
      ['/src/a', '/src/b'],
    );
    expect(facts).toBeUndefined();
    expect(facts ?? '').not.toContain('/src/a');
  });

  it('W7 旧 seed 含「本会话绑定多根工作区」→ 首条去重（undefined），普通 seed 不抑制', () => {
    const legacySeed = `本会话绑定多根工作区「WS」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\n/a\n/b`;
    expect(workspaceFactsText(meta(), ['/a', '/b'], legacySeed)).toBeUndefined();
    expect(workspaceFactsText(meta(), ['/a', '/b'], '历史交接摘要')).toBeDefined();
  });

  it('W7b 旧 workspaceUpdate 公告 seed（含「当前根目录列表」）→ 同样一次性去重（I2 单份）', () => {
    const legacyNote = `本会话工作区已更新为「WS」。\n当前工作目录（相对路径基准）：/a\n当前根目录列表（按 slot 顺序，均可用绝对路径访问）：\n/a\n/b`;
    expect(workspaceFactsText(meta(), ['/a', '/b'], legacyNote)).toBeUndefined();
    // 只有「当前工作目录」而无根清单的旧公告不抑制（它没有重复根清单）。
    expect(
      workspaceFactsText(meta(), ['/a', '/b'], '本会话当前工作目录已切换为：/a（其余根目录仍可用绝对路径访问）'),
    ).toBeDefined();
  });

  it('W8 主进程语言 en → header 仍固定中文（技能锚点不随 UI 语言漂移）', () => {
    const facts = inLang('en', () => workspaceFactsText(meta(), ['/a', '/b']));
    expect(facts).toBeDefined();
    expect(facts!.startsWith('【会话工作区事实】')).toBe(true);
    expect(facts).not.toContain('[Session workspace facts]');
    // 公告仍按界面语言双语（与固定中文 header 分工不同）。
    expect(
      inLang('en', () =>
        workspaceChangeNote({
          fallbackLabel: 'WS',
          activeCwd: '/a',
          roots: ['/a', '/b'],
          added: ['/b'],
          removed: [],
          activeChanged: false,
          includeRoots: false,
        }),
      ),
    ).toContain(`This conversation's workspace is now "WS"`);
  });

  it('W9 去重走 workspacePathKey（尾斜杠/`.` 归一）→ 只列一次', () => {
    const facts = workspaceFactsText(meta(), ['/tmp/wsf/a', '/tmp/wsf/a/', '/tmp/wsf/./a', '/tmp/wsf/b']);
    expect(facts).toBeDefined();
    const rootLines = facts!.split('\n').filter((line) => line.startsWith('- ') && !line.includes('另有'));
    expect(rootLines).toEqual(['- /tmp/wsf/a', '- /tmp/wsf/b']);
  });

  it('W9b 大小写键按 workspacePathKey 平台语义去重（不许另写路径比较）', () => {
    const facts = workspaceFactsText(meta(), ['/tmp/WSF/A', '/tmp/wsf/a', '/tmp/WSF/B']);
    expect(facts).toBeDefined();
    const rootLines = facts!.split('\n').filter((line) => line.startsWith('- ') && !line.includes('另有'));
    // win32 的 workspacePathKey 折叠大小写（2 根）；其余平台大小写敏感（3 根）。
    expect(rootLines).toHaveLength(process.platform === 'win32' ? 2 : 3);
  });

  it('W10 冻结引擎（antigravity）→ undefined（行为保持现状）', () => {
    expect(workspaceFactsText(meta({ engine: 'antigravity' }), ['/a', '/b'])).toBeUndefined();
    expect(workspaceFactsText(meta({ engine: 'antigravity' }), ['/a', '/b'], '任意 seed')).toBeUndefined();
  });
});

describe('workspaceChangeNote', () => {
  const base = {
    fallbackLabel: '工作区A',
    activeCwd: '/w/a',
    roots: ['/w/a', '/w/b'],
    activeChanged: false,
  } as const;

  it('W11 非冻结：不列当前根清单；removed 列路径；仅切 active 只写 cwd', () => {
    const added = workspaceChangeNote({ ...base, added: ['/w/b'], removed: [], includeRoots: false });
    expect(added).toBe('本会话工作区已更新为「工作区A」。\n当前工作目录（相对路径基准）：/w/a');
    expect(added).not.toContain('当前根目录列表');
    expect(added).not.toContain('/w/b'); // 新增路径由事实块逐发承载

    const removed = workspaceChangeNote({ ...base, added: [], removed: ['/w/c'], includeRoots: false });
    expect(removed).toBe('本会话工作区已更新为「工作区A」。\n当前工作目录（相对路径基准）：/w/a\n已从本会话移除：/w/c');

    const active = workspaceChangeNote({
      ...base,
      added: [],
      removed: [],
      activeChanged: true,
      includeRoots: false,
    });
    expect(active).toBe('本会话当前工作目录已切换为：/w/a');
    expect(
      workspaceChangeNote({ ...base, added: [], removed: [], activeChanged: false, includeRoots: false }),
    ).toBeUndefined();
  });

  it('W12 冻结：逐字旧文案（含根清单、removed、active 括号句），中英各自成形', () => {
    const zh = workspaceChangeNote({
      ...base,
      label: undefined,
      added: ['/w/b'],
      removed: ['/w/c'],
      includeRoots: true,
    });
    expect(zh).toBe(
      '本会话工作区已更新为「工作区A」。\n当前工作目录（相对路径基准）：/w/a' +
        '\n当前根目录列表（按 slot 顺序，均可用绝对路径访问）：\n/w/a\n/w/b' +
        '\n已从本会话移除：/w/c',
    );
    expect(
      workspaceChangeNote({ ...base, added: [], removed: [], activeChanged: true, includeRoots: true }),
    ).toBe('本会话当前工作目录已切换为：/w/a（其余根目录仍可用绝对路径访问）');

    const en = inLang('en', () =>
      workspaceChangeNote({ ...base, added: ['/w/b'], removed: ['/w/c'], includeRoots: true }),
    );
    expect(en).toBe(
      'This conversation\'s workspace is now "工作区A".\nCurrent working directory (base for relative paths): /w/a' +
        '\nCurrent roots in slot order (all accessible via absolute paths):\n/w/a\n/w/b' +
        '\nRemoved from this conversation:\n/w/c',
    );
    expect(en).not.toContain('当前根目录列表');
  });
});

describe('worktreeMigrateNote', () => {
  it('W13 冻结含「当前根目录列表」；非冻结不含；roots 缺省回落 cwd', () => {
    const frozen = worktreeMigrateNote('wt-1', '/w/a', ['/w/a', '/w/b'], true);
    expect(frozen).toBe(
      '本会话已迁移到隔离 worktree（分支 wt-1）继续工作，改动不再直接写入源目录。' +
        '当前工作目录（相对路径基准）：/w/a\n当前根目录列表：\n/w/a\n/w/b',
    );
    const plain = worktreeMigrateNote('wt-1', '/w/a', ['/w/a', '/w/b'], false);
    expect(plain).not.toContain('当前根目录列表');
    expect(plain).toContain('分支 wt-1');
    expect(plain).toContain('/w/a');
    // 冻结引擎旧文案的 `roots ?? [cwd]` 兜底。
    expect(worktreeMigrateNote('wt-1', '/w/a', undefined, true)).toContain('当前根目录列表：\n/w/a');
  });
});

describe('joinSeed / warningNote / rebindNote', () => {
  it('W14 joinSeed 空段跳过、多段 \\n\\n 分隔、全空 undefined；warningNote 空数组 undefined', () => {
    expect(joinSeed(undefined)).toBeUndefined();
    expect(joinSeed(undefined, undefined, '')).toBeUndefined();
    expect(joinSeed('a')).toBe('a');
    expect(joinSeed(undefined, 'b')).toBe('b');
    expect(joinSeed('a', undefined, 'b', '')).toBe('a\n\nb');
    expect(joinSeed('a', '', 'b', undefined, 'c')).toBe('a\n\nb\n\nc');
    expect(warningNote([])).toBeUndefined();
    expect(warningNote(['子目录不参与', '非 git 目录'])).toBe('⚠ 子目录不参与\n⚠ 非 git 目录');
  });

  it('W15 rebindNote 逐字旧文案（中/英）', () => {
    expect(rebindNote('/w/a')).toBe(
      '隔离区的改动已合并回源仓库，本会话已回到源目录继续工作。当前工作目录（相对路径基准）：/w/a',
    );
    expect(inLang('en', () => rebindNote('/w/a'))).toBe(
      'The isolated checkout was merged back; this conversation now works in the source folder. Current working directory: /w/a',
    );
  });
});
