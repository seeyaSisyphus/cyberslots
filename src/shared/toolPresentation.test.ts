/**
 * toolPresentation 共享真源测试 —— 分派顺序、入组资格、类别与摘要。
 *
 * 每条用例都钉住一条会被「改回去」直接打红的规则；注释写明还原哪一行会红。
 */
import { describe, expect, it } from 'vitest';

import {
  activityCategoryOf,
  activityLeadKind,
  formatActivitySummary,
  formatActivityWindowMeta,
  hasActiveBackgroundWork,
  hasToolImages,
  isAgentToolName,
  isBackgroundTool,
  isResidentPresentation,
  isWaitToolEntry,
  joinsActivityGroup,
  readPathIdentity,
  resolveActivityWindowHeader,
  splitReadSelector,
  summarizeActivity,
  toolPresentationOf,
  type ActivityCategory,
  type ActivityCounts,
  type ActivityEntryView,
} from './toolPresentation';

const tool = (over: Record<string, unknown> = {}): Parameters<typeof toolPresentationOf>[0] => ({
  toolKind: 'other',
  toolName: 'mcp__x__y',
  title: 'MCP x y',
  status: 'completed',
  ...over,
});

describe('toolPresentationOf：固定分派顺序（顺序即优先级）', () => {
  it('monitor：桌面 content.monitor 与手机顶层 monitor 两形态都认', () => {
    // 删掉 `msg.monitor ?? msg.content?.monitor` 任一分支 → 对应用例红。
    expect(toolPresentationOf(tool({ content: { monitor: {} } }))).toBe('monitor');
    expect(toolPresentationOf(tool({ monitor: {} }))).toBe('monitor');
  });

  it('workflow：toolKind 或工具名命中', () => {
    // 删掉 `msg.toolKind === 'workflow' || name === 'workflow'` 的任一侧 → 对应断言红。
    expect(toolPresentationOf(tool({ toolKind: 'workflow', toolName: 'x' }))).toBe('workflow');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Workflow' }))).toBe('workflow');
  });

  it('review：toolKind=review', () => {
    // 删掉 review 分支 → 会落到 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'review' }))).toBe('review');
  });

  it('skillProposal：kind / 桌面 content.skillProposals / 手机顶层 skillProposals 三形态', () => {
    // 删掉任一数据载体分支 → 对应的数据驱动形态会退化成 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'skill_proposal' }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ content: { skillProposals: { items: [{}] } } }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ skillProposals: { items: [{}] } }))).toBe('skillProposal');
    // 空 items 不算提案卡（历史帧带空数组不得误判）。
    expect(toolPresentationOf(tool({ content: { skillProposals: { items: [] } } }))).toBe('line');
  });

  it('compact：toolKind 或压缩标题', () => {
    // 删掉 `isCompactionTitle(msg.title)` → 只有 title 的压缩卡会退化成 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'compact' }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: 'other', title: '已压缩上下文：932k (93.2%) → 10.4k (1.0%)' }))).toBe('compact');
  });

  it('★ 已知工具类型不被压缩标题启发式误判（搜索 pattern / 命令以压缩标记开头）', () => {
    // 把 title 启发式放回无条件分支 → 前两条断言红（搜索/命令卡被压缩卡吞掉）。
    expect(toolPresentationOf(tool({ toolKind: 'search', title: '正在压缩上下文 | CompactionCard' }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'execute', title: 'Compacting context' }))).toBe('shell');
    // 无类型 / 兜底类仍按标题识别（历史压缩卡兼容）。
    expect(toolPresentationOf(tool({ toolKind: 'other', title: 'Compacting context' }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: undefined, title: 'Context compacted' }))).toBe('compact');
  });

  it('task：kind / 工具名 / 结构化 progress / 手机顶层 task / bgWait', () => {
    // 删掉任一侧（kind、name、结构化 progress、顶层 progress、task、bgWait）→ 对应形态红。
    expect(toolPresentationOf(tool({ toolKind: 'task' }))).toBe('task');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Task' }))).toBe('task');
    expect(toolPresentationOf(tool({ content: { progress: { transcript: [{}] } } }))).toBe('task');
    // 外置侧车 / 桌面按需延迟下发标记同样必须保持 task 形态
    expect(
      toolPresentationOf(tool({ toolKind: 'other', content: { progress: { transcriptRef: '0123456789abcdef0123456789abcdef.json', transcriptCount: 12 } } })),
    ).toBe('task');
    // 双载体之一：手机投影若把 progress 平铺在顶层（与 monitor/task 同款）。
    expect(toolPresentationOf(tool({ toolKind: 'other', progress: { tail: ['x'] } }))).toBe('task');
    expect(toolPresentationOf(tool({ toolKind: 'other', task: {} }))).toBe('task');
    // 后台任务等待卡（kimi TaskOutput）：无 toolKind，靠 content.bgWait 认 task 形态。
    expect(toolPresentationOf(tool({ toolKind: undefined, toolName: 'TaskOutput', content: { bgWait: true } }))).toBe('task');
  });

  it('★ 裸 progress.line 不算 task（命令卡不得被流式进度行升级成任务卡）', () => {
    // 还原「携带 progress 即 task」的旧判据（`!!msg.progress || !!msg.content?.progress`）
    // → 以下断言全红。真实落库形态（2026-10-20 kimi 会话实测 17/17 张 Bash 卡）：
    // 输出以 \n 结尾 ⇒ 末行提取恒为 ''；空数组 tail 同样不得算结构化。
    expect(
      toolPresentationOf(tool({ toolKind: 'execute', toolName: 'Bash', content: { command: 'ps -eo pid | grep x', progress: { line: '' } } })),
    ).toBe('shell');
    expect(
      toolPresentationOf(tool({ toolKind: 'execute', toolName: 'Bash', content: { progress: { line: '', tail: [] } } })),
    ).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'execute', content: { progress: { line: '{"ok":true}' } } }))).toBe('shell');
    // 顶层平铺载体同口径（空 line / 空对象都不算）。
    expect(toolPresentationOf(tool({ toolKind: 'execute', progress: { line: '' } }))).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'other', progress: {} }))).toBe('line');
    // 空数组 / 空 transcript 不算；activity 在场才算结构化。
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { progress: { events: [], transcript: [] } } }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { progress: { activity: { at: 1 } } } }))).toBe('task');
  });

  it('edit / shell / line 收尾', () => {
    // 删掉 `if (msg.toolKind === 'execute') return 'shell'` → execute 断言红。
    // 注：toolKind 互斥，把 shell 判定挪到 edit 之前**不会**改变行为（实测），
    // 所以不以「挪顺序」作锚点，只以「删除分支」作锚点。
    expect(toolPresentationOf(tool({ toolKind: 'edit' }))).toBe('edit');
    // ★ 存量消息的 toolKind 已被落成 other（Qoder ACP kind=other）：diff 在场仍必须
    //   按编辑卡呈现，否则历史会话永久退化成活动组普通行。
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { diff: { path: '/tmp/a.ts' } } }))).toBe('edit');
    expect(toolPresentationOf(tool({ toolKind: 'other', diff: { path: '/tmp/a.ts' } }))).toBe('edit');
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { patch: '@@ -1 +1 @@\n-a\n+b' } }))).toBe('edit');
    expect(toolPresentationOf(tool({ toolKind: 'other', patch: '@@ -1 +1 @@\n-a\n+b' }))).toBe('edit');
    expect(toolPresentationOf(tool({ toolKind: 'execute' }))).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'read', toolName: 'read' }))).toBe('line');
  });

  it('Kimi delta 占位帧只有工具名 Edit 时也首屏分派编辑卡', () => {
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Edit', title: 'Edit', status: 'in_progress' }))).toBe('edit');
    expect(joinsActivityGroup(tool({ toolKind: 'other', toolName: 'Edit', title: 'Edit', status: 'in_progress' }))).toBe(false);
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Editor', title: 'Editor' }))).toBe('line');
  });

  it('★ ListAgents / SendMessage 必须是 line（不得 early-return 成卡片）', () => {
    // 给 listagents 加任何卡片分支（旧 TeamRosterCard 的 early-return）→ 断言红。
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'ListAgents' }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'SendMessage' }))).toBe('line');
    // 工具名大小写不敏感（真实帧两种写法都出现过）。
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'LISTAGENTS' }))).toBe('line');
  });

  it('顺序优先：monitor > workflow > review > skillProposal > compact > task', () => {
    // 打乱 toolPresentationOf 的分支顺序 → 以下每组断言红。
    expect(toolPresentationOf(tool({ monitor: {}, toolKind: 'workflow' }))).toBe('monitor');
    expect(toolPresentationOf(tool({ toolKind: 'workflow', content: { skillProposals: { items: [{}] } } }))).toBe('workflow');
    expect(toolPresentationOf(tool({ toolKind: 'review', content: { skillProposals: { items: [{}] } } }))).toBe('review');
    expect(toolPresentationOf(tool({ toolKind: 'skill_proposal', task: {} }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ toolKind: 'compact', task: {} }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: 'task', background: true }))).toBe('task');
  });
});

describe('isResidentPresentation：只有压缩卡与技能提案卡常驻', () => {
  it('compact / skillProposal 为 true，其余为 false', () => {
    // 把任一其它类别加入白名单 → 对应断言红。
    expect(isResidentPresentation('compact')).toBe(true);
    expect(isResidentPresentation('skillProposal')).toBe(true);
    for (const p of ['monitor', 'workflow', 'task', 'review', 'edit', 'shell', 'line'] as const) {
      expect(isResidentPresentation(p)).toBe(false);
    }
  });
});

describe('isAgentToolName：代理间消息工具的唯一集合', () => {
  it('SendMessage / ListAgents 命中（大小写不敏感），其余不命中', () => {
    // 删掉集合里的任一项 → 对应断言红（新增 agent 工具只改这一处）。
    expect(isAgentToolName('SendMessage')).toBe(true);
    expect(isAgentToolName('sendmessage')).toBe(true);
    expect(isAgentToolName('ListAgents')).toBe(true);
    expect(isAgentToolName('listagents')).toBe(true);
    // dsh 的 snake_case 控制面工具（0.2.2 起花名册改为纯文本，走同一人话化路径）。
    expect(isAgentToolName('send_message')).toBe(true);
    expect(isAgentToolName('list_agents')).toBe(true);
    expect(isAgentToolName('Task')).toBe(false);
    expect(isAgentToolName(undefined)).toBe(false);
  });
});

describe('isBackgroundTool / hasToolImages', () => {
  it('后台跨回合工具：顶层与 content.background 两形态', () => {
    // 删掉任一侧 → 对应断言红（后台 Bash 会重新入组，整组永不折叠）。
    expect(isBackgroundTool(tool({ background: true }))).toBe(true);
    expect(isBackgroundTool(tool({ content: { background: true } }))).toBe(true);
    expect(isBackgroundTool(tool({ background: false }))).toBe(false);
    expect(isBackgroundTool(tool())).toBe(false);
  });

  it('带图产物：content.images 非空才算', () => {
    // 把 `> 0` 写成 `>= 0`（空数组也算有图）→ 第二条断言红。
    expect(hasToolImages(tool({ content: { images: ['data:image/png;base64,xx'] } }))).toBe(true);
    expect(hasToolImages(tool({ content: { images: [] } }))).toBe(false);
    expect(hasToolImages(tool())).toBe(false);
  });
});

describe('joinsActivityGroup：唯一入组判定', () => {
  it('shell / line 入组；七类产物卡打断', () => {
    // 放宽成「所有 presentation 都入组」→ 七类断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'execute' }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'read' }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'other', toolName: 'ListAgents' }))).toBe(true);
    for (const over of [
      { monitor: {} },
      { toolKind: 'workflow' },
      { toolKind: 'task' },
      { toolKind: 'review' },
      { toolKind: 'skill_proposal' },
      { toolKind: 'compact' },
      { toolKind: 'edit' },
    ]) {
      expect(joinsActivityGroup(tool(over))).toBe(false);
    }
  });

  it('后台工具否决入组；带图工具照常入组（缩略图随行折叠）', () => {
    // 删掉 `!isBackgroundTool(msg)` → 后台 Bash 重新入组（整组永久 active），断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'execute', background: true }))).toBe(false);
    expect(joinsActivityGroup(tool({ toolKind: 'execute', content: { background: true } }))).toBe(false);
    // 带图工具入组（2026-11-03 用户裁决）：图片改为随工具行折叠，折叠态不露出，
    // 不再以正文兄弟块打断活动组。改回「带图不入组」→ 下面两条断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'read', content: { images: ['x'] } }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'other', content: { images: ['x'] } }))).toBe(true);
    // 非后台非带图的命令照常入组（防止把整条判定写成永远 false 的假绿）。
    expect(joinsActivityGroup(tool({ toolKind: 'execute' }))).toBe(true);
  });
});

describe('activityCategoryOf：类别判定', () => {
  it('execute→command 优先于工具名；read/search/fetch/agent/other', () => {
    // 把 execute 判定挪到 agent 判定之后 → 第一条（execute + listagents 名）断言红。
    expect(activityCategoryOf(tool({ toolKind: 'execute', toolName: 'ListAgents' }))).toBe('command');
    expect(activityCategoryOf(tool({ toolKind: 'read' }))).toBe('read');
    expect(activityCategoryOf(tool({ toolKind: 'search' }))).toBe('search');
    expect(activityCategoryOf(tool({ toolKind: 'fetch' }))).toBe('fetch');
    expect(activityCategoryOf(tool({ toolKind: 'other', toolName: 'SendMessage' }))).toBe('agent');
    expect(activityCategoryOf(tool({ toolKind: 'other', toolName: 'mcp__x__y' }))).toBe('other');
  });
});

const entry = (kind: string, over: Record<string, unknown> = {}): ActivityEntryView => ({
  kind,
  toolKind: 'read',
  toolName: 'read',
  status: 'completed',
  ...over,
});

describe('summarizeActivity：只统计 tool_call，thinking 不计入', () => {
  it('thinking 行不进入任何类别与 total', () => {
    // 删掉 `if (e.kind !== 'tool_call') continue` → thinking 被算进 others，断言红。
    const counts = summarizeActivity([entry('thinking', { toolKind: undefined, toolName: undefined }), entry('tool_call')]);
    expect(counts.total).toBe(1);
    expect(counts.others).toBe(0);
    expect(counts.reads).toBe(1);
  });

  it('各类别计数与 failed / total', () => {
    // 把某一类 switch 分支删掉 → 对应计数变 0，断言红。
    const counts = summarizeActivity([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash' }),
      entry('tool_call', { toolKind: 'read' }),
      entry('tool_call', { toolKind: 'read', status: 'failed' }),
      entry('tool_call', { toolKind: 'search' }),
      entry('tool_call', { toolKind: 'fetch' }),
      entry('tool_call', { toolKind: 'other', toolName: 'ListAgents' }),
      entry('tool_call', { toolKind: 'other', toolName: 'mcp__x__y' }),
    ]);
    expect(counts).toEqual({ commands: 1, reads: 2, searches: 1, fetches: 1, agents: 1, images: 0, others: 1, total: 7, failed: 1 });
  });

  it('★ 带图工具按图片张数单独计数（不并进 files / others）', () => {
    // 删掉 summarizeActivity 里的 hasToolImages 分支 → read_image 落回 reads，
    // 摘要变 `1 file`，本用例红（2026-11-03 用户裁决：图片不是文件）。
    const one = summarizeActivity([
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
    ]);
    expect(one).toMatchObject({ reads: 0, images: 1, total: 1 });

    // 一次结果多图按**张数**计；同图重复读两次 → 2 images（无路径身份，不误并）。
    const many = summarizeActivity([
      entry('tool_call', { toolKind: 'other', toolName: 'mcp_shot', content: { images: ['a', 'b', 'c'] } }),
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
    ]);
    expect(many).toMatchObject({ reads: 0, others: 0, images: 5, total: 3 });
  });

  it('★ files 按唯一文件计数：同一文件多次读取只算一次（全文 + 任意选择器）', () => {
    // 删掉 read 去重 → 第一条 reads 变 3，断言红。
    const counts = summarizeActivity([
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/b.ts'] }),
    ]);
    expect(counts.reads).toBe(2);
    expect(counts.total).toBe(3);

    // 完整 read 选择器语法（:raw / :N+K / :N- / 多区间 / 复合 / 视频）都归一到同一文件。
    const selectors = ['', ':raw', ':50+100', ':50-', ':1-10,20-30', ':raw:50-100', ':50-100:raw', ':1h5m42s'];
    const omp = summarizeActivity([
      ...selectors.map((sel) => entry('tool_call', { toolKind: 'read', title: `src/a.ts${sel}` })),
      entry('tool_call', { toolKind: 'read', title: '[src/a.ts#CF84]' }),
      entry('tool_call', { toolKind: 'read', title: '[src/a.ts#ABCD]' }),
    ]);
    expect(omp.reads).toBe(1);

    // 非路径标题（intent 短语 / 裸工具名）不是文件身份：不同文件不得误并。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: 'Reading the config' }),
        entry('tool_call', { toolKind: 'read', title: 'Reading the config' }),
      ]).reads,
    ).toBe(2);
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: 'Read' }),
        entry('tool_call', { toolKind: 'read', title: 'Read' }),
      ]).reads,
    ).toBe(2);

    // 路径归一：分隔符 / 盘符大小写 / ./ 前缀；不同目录的同名文件不并。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', locations: ['D:\\repo\\a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['d:/repo/a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['./src/b.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['src/b.ts'] }),
      ]).reads,
    ).toBe(2);
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['/q/a.ts'] }),
      ]).reads,
    ).toBe(2);

    // 路径本身含 `#`：信封按最后一个 `#` 切，不得把 `C#.md` 截成 `C`。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: '[docs/C#.md#CF84]' }),
        entry('tool_call', { toolKind: 'read', title: 'docs/C#.md' }),
      ]).reads,
    ).toBe(1);

    // 无身份（title/locations 缺失）→ 按调用计，绝不把不同文件误并。
    expect(summarizeActivity([entry('tool_call'), entry('tool_call')]).reads).toBe(2);
  });
});

const counts = (over: Partial<ActivityCounts>): ActivityCounts => ({
  commands: 0,
  reads: 0,
  searches: 0,
  fetches: 0,
  agents: 0,
  images: 0,
  others: 0,
  total: 0,
  failed: 0,
  ...over,
});

describe('formatActivitySummary：折叠头 / 展开态', () => {
  describe('collapsed（默认）：单类别保留具体短语，多类别只报真实调用数', () => {
    // 七个计数出口各自钉住：删掉任一分支 / 改单复数 / 换标签都会红。
    const cases: Array<[Partial<ActivityCounts>, string]> = [
      [{ commands: 1, total: 1 }, 'Ran 1 command'],
      [{ commands: 2, total: 2 }, 'Ran 2 commands'],
      [{ reads: 1, total: 1 }, 'Read 1 file'],
      [{ reads: 2, total: 2 }, 'Read 2 files'],
      [{ images: 1, total: 1 }, 'Explored 1 image'],
      [{ images: 2, total: 2 }, 'Explored 2 images'],
      [{ searches: 1, total: 1 }, 'Explored 1 search'],
      [{ searches: 2, total: 2 }, 'Explored 2 searches'],
      [{ fetches: 1, total: 1 }, 'Explored 1 fetch'],
      [{ fetches: 2, total: 2 }, 'Explored 2 fetches'],
      [{ agents: 1, total: 1 }, 'Queried 1 agent'],
      [{ agents: 2, total: 2 }, 'Queried 2 agents'],
      [{ others: 1, total: 1 }, 'Used 1 tool'],
      [{ others: 2, total: 2 }, 'Used 2 tools'],
      // 多类别出统一归纳动词 Used N tools。
      [{ commands: 18, reads: 3, searches: 1, total: 22 }, 'Used 22 tools'],
      [{ commands: 1, reads: 1, total: 2 }, 'Used 2 tools'],
      [{ commands: 3, agents: 1, total: 4 }, 'Used 4 tools'],
      [{ reads: 1, searches: 1, total: 2 }, 'Used 2 tools'],
      [{ reads: 1, others: 1, total: 2 }, 'Used 2 tools'],
      [{ commands: 2, reads: 1, images: 2, total: 5 }, 'Used 5 tools'],
      [{ agents: 1, others: 2, total: 3 }, 'Used 3 tools'],
      [
        { commands: 2, reads: 1, images: 2, searches: 1, fetches: 1, agents: 1, others: 1, total: 9 },
        'Used 9 tools',
      ],
      [{ commands: 1, others: 1, total: 1 }, 'Used 1 tool'],
    ];
    for (const [c, expected] of cases) {
      it(expected, () => {
        expect(formatActivitySummary(counts(c))).toBe(expected);
      });
    }

    it('mode 缺省即 collapsed', () => {
      // 把默认值改成 expanded（或删除默认值导致 undefined 走 expanded）→ 断言红。
      const c = counts({ commands: 1, reads: 1, total: 2 });
      expect(formatActivitySummary(c)).toBe(formatActivitySummary(c, 'collapsed'));
      expect(formatActivitySummary(c)).toBe('Used 2 tools');
    });

    it('零类别但 total > 0（手工构造）不产空头部', () => {
      expect(formatActivitySummary(counts({ total: 3 }))).toBe('Used 3 tools');
    });
  });

  describe('expanded：仅多类别输出完整非零分类（固定段序）', () => {
    it('全类别单数：标签与段序 commands → files read → images → searches → fetches → agent queries → other tools', () => {
      // 改任一段序 / 删掉 ` read` 后缀 / 把 images 并回 files / 把 others 改回 `tools` → 断言红。
      expect(
        formatActivitySummary(
          counts({ commands: 1, reads: 1, images: 1, searches: 1, fetches: 1, agents: 1, others: 1, total: 7 }),
          'expanded',
        ),
      ).toBe('1 command · 1 file read · 1 image · 1 search · 1 fetch · 1 agent query · 1 other tool');
    });

    it('全类别复数', () => {
      // 单复数退化成同一词 / 丢掉 ` read` / images 数量丢失 → 断言红。
      expect(
        formatActivitySummary(
          counts({ commands: 2, reads: 2, images: 2, searches: 2, fetches: 2, agents: 2, others: 2, total: 14 }),
          'expanded',
        ),
      ).toBe('2 commands · 2 files read · 2 images · 2 searches · 2 fetches · 2 agent queries · 2 other tools');
    });

    it('稀疏类别保持全局段序（不按入参顺序 / 类别出现顺序排）', () => {
      expect(formatActivitySummary(counts({ commands: 1, agents: 1, others: 1, total: 3 }), 'expanded')).toBe(
        '1 command · 1 agent query · 1 other tool',
      );
      expect(formatActivitySummary(counts({ fetches: 1, reads: 1, images: 1, total: 3 }), 'expanded')).toBe(
        '1 file read · 1 image · 1 fetch',
      );
    });

    it('单类别展开为空串（头部已给具体短语，不重复同义行）', () => {
      // 去掉 `categories > 1` 门控 → 以下七条各自多出一行，断言红。
      const singles: Array<Partial<ActivityCounts>> = [
        { commands: 1, total: 1 },
        { reads: 1, total: 1 },
        { images: 1, total: 1 },
        { searches: 1, total: 1 },
        { fetches: 1, total: 1 },
        { agents: 1, total: 1 },
        { others: 1, total: 1 },
      ];
      for (const c of singles) {
        expect(formatActivitySummary(counts(c), 'expanded')).toBe('');
      }
    });

    it('零类别展开为空串', () => {
      expect(formatActivitySummary(counts({}), 'expanded')).toBe('');
      expect(formatActivitySummary(counts({ total: 3 }), 'expanded')).toBe('');
    });
  });

  it('total=0 两种模式都返回空串（渲染端不得因此渲染空行）', () => {
    // 能红的变异：给 total=0 返回占位（`0 steps` / `' · '` / `Ran 0 commands`）→ 断言红。
    // 注：删掉 `if (counts.total === 0) return ''` 本身**不会**红（各段为 0，join 也是空串），
    // 故不把该早退当作锚点 —— 这里钉的是「零组不得产出占位文案」这条 API 契约。
    expect(formatActivitySummary(counts({}))).toBe('');
    expect(formatActivitySummary(counts({}), 'expanded')).toBe('');
    // 分类有数字但 total=0（病态输入）也以 total 为准，两种模式都空。
    expect(formatActivitySummary(counts({ commands: 2, reads: 2, total: 0 }))).toBe('');
    expect(formatActivitySummary(counts({ commands: 2, reads: 2, total: 0 }), 'expanded')).toBe('');
  });

  it('★ total 与分类数字之和解耦：重复读取同一文件', () => {
    // 把 collapsed 多类别改成分类求和（1 + 1）→ 第一条断言红（真实调用数是 3）。
    const c = summarizeActivity([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash' }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
    ]);
    // reads 按唯一文件去重后分类之和 = 2，而 total 按调用计 = 3（契约 453）。
    expect(c).toEqual({
      commands: 1,
      reads: 1,
      images: 0,
      searches: 0,
      fetches: 0,
      agents: 0,
      others: 0,
      total: 3,
      failed: 0,
    });
    expect(formatActivitySummary(c)).toBe('Used 3 tools');
    expect(formatActivitySummary(c, 'expanded')).toBe('1 command · 1 file read');

    // 单类别内重复读取仍走具体述职动词：files 口径是唯一文件，不因 total 变多。
    const dupReads = summarizeActivity([
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
    ]);
    expect(formatActivitySummary(dupReads)).toBe('Read 1 file');
    expect(formatActivitySummary(dupReads, 'expanded')).toBe('');
  });
});

describe('activityLeadKind：图标与进行态动词', () => {
  it('有命令走 shell，否则 explore（agent/others 组也走 explore）', () => {
    // 把返回条件反过来 → 对应断言红。
    expect(activityLeadKind(counts({ commands: 1, total: 1 }))).toBe('shell');
    expect(activityLeadKind(counts({ reads: 1, total: 1 }))).toBe('explore');
    expect(activityLeadKind(counts({ agents: 1, total: 1 }))).toBe('explore');
    expect(activityLeadKind(counts({ others: 2, total: 2 }))).toBe('explore');
  });
});

describe('resolveActivityWindowHeader：活动窗 4 态头部 + 停扫停表（时间保留冻结）', () => {
  it('进行中动词只看当前活跃条目：前一条 bash 已结束，此刻只有 read 在跑 → Exploring（不粘死 Running）', () => {
    // 若改回用全组 counts.commands 判断 → 此处误返回 Running，断言红。
    const hdr = resolveActivityWindowHeader([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'completed' }),
      entry('tool_call', { toolKind: 'read', toolName: 'read', status: 'in_progress' }),
    ]);
    expect(hdr).toEqual({
      mode: 'exploring',
      label: 'Exploring',
      spinning: true,
      shimmer: true,
      scanning: true,
      tickElapsed: true,
    });
  });

  it('当前活跃条目含命令 → Running + 扫描线 + 走表', () => {
    const hdr = resolveActivityWindowHeader([
      entry('tool_call', { toolKind: 'read', toolName: 'read', status: 'completed' }),
      entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'in_progress' }),
    ]);
    expect(hdr).toEqual({
      mode: 'running',
      label: 'Running',
      spinning: true,
      shimmer: true,
      scanning: true,
      tickElapsed: true,
    });
  });

  it('阻塞等待态：① 全部在途都是 wait 类工具 / ② holdOpen 间隙且有后台任务 → Waiting（停扫描、停表）', () => {
    // 删掉 isWaitToolEntry 分支 → wait_agent 误判 Exploring + tickElapsed: true，断言红。
    const waitToolHdr = resolveActivityWindowHeader([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'completed' }),
      entry('tool_call', { toolKind: 'other', toolName: 'wait_agent', status: 'in_progress' }),
    ]);
    expect(waitToolHdr).toEqual({
      mode: 'waiting',
      label: 'Waiting',
      spinning: true,
      shimmer: true,
      scanning: false,
      tickElapsed: false,
    });

    // 混合态：wait 与常规 read 并发 → 以真实在途 read 为准（Exploring），wait 单留后才切 Waiting。
    expect(
      resolveActivityWindowHeader([
        entry('tool_call', { toolKind: 'other', toolName: 'wait', status: 'in_progress' }),
        entry('tool_call', { toolKind: 'read', toolName: 'read', status: 'in_progress' }),
      ]).mode,
    ).toBe('exploring');

    // 工具已全部结束，仅靠后台任务未清驻留 → Waiting。
    const bgGapHdr = resolveActivityWindowHeader(
      [entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'completed' })],
      { bgActive: true },
    );
    expect(bgGapHdr).toEqual(waitToolHdr);
  });

  it('兜底工具卡不再被活动头判为 Running / Exploring', () => {
    const hdr = resolveActivityWindowHeader([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'in_progress', content: { bgFallbackSettled: true } }),
    ]);
    expect(hdr).toEqual({
      mode: 'working',
      label: 'Working',
      spinning: true,
      shimmer: true,
      scanning: false,
      tickElapsed: false,
    });
  });

  it('纯模型间隙（无在途、无后台、非审批）→ Working（停扫描、停表）', () => {
    // 删掉 active=0 回落 → 误显示 Running / Exploring，断言红。
    const hdr = resolveActivityWindowHeader([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'completed' }),
    ]);
    expect(hdr).toEqual({
      mode: 'working',
      label: 'Working',
      spinning: true,
      shimmer: true,
      scanning: false,
      tickElapsed: false,
    });
  });

  it('等待审批（awaiting）优先于一切运行/等待指示 → 静态琥珀点 + 无流光 + 停扫描 + 停表', () => {
    const hdr = resolveActivityWindowHeader(
      [entry('tool_call', { toolKind: 'execute', toolName: 'bash', status: 'pending' })],
      { awaiting: true, bgActive: true },
    );
    expect(hdr).toEqual({
      mode: 'awaiting',
      label: 'Waiting for approval',
      spinning: false,
      shimmer: false,
      scanning: false,
      tickElapsed: false,
    });
  });

  it('isWaitToolEntry：识别 wait / wait_agent / WaitForMcpServers / TaskOutput / bgWait，不误伤 execute 命令', () => {
    expect(isWaitToolEntry({ toolName: 'wait', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'wait_agent', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'WaitForMcpServers', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'TaskOutput', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'other', toolKind: 'other', content: { bgWait: true } })).toBe(true);
    // sleep 作为 bash execute 命令时仍是 Running，不是 wait tool；作为独立 toolName='sleep' 才算 wait。
    expect(isWaitToolEntry({ toolName: 'bash', toolKind: 'execute' })).toBe(false);
    expect(isWaitToolEntry({ toolName: 'sleep', toolKind: 'execute' })).toBe(false);
    expect(isWaitToolEntry({ toolName: 'sleep', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'read_file', toolKind: 'read' })).toBe(false);
  });

  it('cyberslots-agents（XAgent）工具识别为 agent 类别，且仅 agent_wait 切为 Waiting 窗头', () => {
    expect(isAgentToolName('mcp__cyberslots-agents__agent_spawn')).toBe(true);
    expect(isAgentToolName('mcp__cyberslots_agents__agent_wait')).toBe(true);
    expect(isAgentToolName('cyberslots-agents/agent_send')).toBe(true);
    expect(isAgentToolName('agent_cancel')).toBe(true);
    expect(isAgentToolName('agent_status')).toBe(true);
    expect(isAgentToolName('mcp__other_server__agent_spawn')).toBe(false);
    expect(isAgentToolName('mcp__cyberslots-browser__click')).toBe(false);

    expect(activityCategoryOf(tool({ toolKind: 'other', toolName: 'mcp__cyberslots-agents__agent_spawn' }))).toBe('agent');
    expect(isWaitToolEntry({ toolName: 'mcp__cyberslots-agents__agent_wait', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'agent_wait', toolKind: 'other' })).toBe(true);
    expect(isWaitToolEntry({ toolName: 'mcp__cyberslots-agents__agent_spawn', toolKind: 'other' })).toBe(false);

    const hdr = resolveActivityWindowHeader(
      [entry('tool_call', { toolKind: 'other', toolName: 'mcp__cyberslots-agents__agent_wait', status: 'in_progress' })],
      { awaiting: false, bgActive: false },
    );
    expect(hdr?.mode).toBe('waiting');
  });

  it('hasActiveBackgroundWork：认 bgPending（alive+pending>0）与非终态 tasks，忽略已终态任务', () => {
    expect(hasActiveBackgroundWork(undefined, undefined)).toBe(false);
    expect(hasActiveBackgroundWork({ alive: 0, pending: 0 }, [{ status: 'completed' }, { status: 'failed' }])).toBe(false);
    expect(hasActiveBackgroundWork({ alive: 1, pending: 0 }, undefined)).toBe(true);
    expect(hasActiveBackgroundWork({ alive: 0, pending: 1 }, undefined)).toBe(true);
    expect(hasActiveBackgroundWork({ alive: 0, pending: 0 }, [{ status: 'running' }])).toBe(true);
    expect(hasActiveBackgroundWork(null, [{ status: 'waiting' }])).toBe(true);
  });

  it('formatActivityWindowMeta：始终显示 steps · Xs（0 步仅 Xs，时间文本为空时只留 steps）', () => {
    expect(formatActivityWindowMeta(3, '12s')).toBe('3 steps · 12s');
    expect(formatActivityWindowMeta(1, '5s')).toBe('1 step · 5s');
    expect(formatActivityWindowMeta(0, '5s')).toBe('5s');
    expect(formatActivityWindowMeta(3, '')).toBe('3 steps');
    expect(formatActivityWindowMeta(1, '')).toBe('1 step');
    expect(formatActivityWindowMeta(0, '')).toBe('');
  });
});

describe('类别类型（编译期收口）', () => {
  it('ActivityCategory 覆盖六类', () => {
    const all: ActivityCategory[] = ['command', 'read', 'search', 'fetch', 'agent', 'other'];
    expect(all).toHaveLength(6);
  });
});

describe('splitReadSelector & readPathIdentity：omp 内部 URL 选择器剥离与去重', () => {
  it('剥离 local:// 与 artifact:// 尾部选择器，同时保留 http(s):// :port', () => {
    expect(splitReadSelector('local://1.log:1-50')).toEqual({ path: 'local://1.log', selector: '1-50' });
    expect(splitReadSelector('local://3.log:raw:-60')).toEqual({ path: 'local://3.log', selector: 'raw:-60' });
    expect(splitReadSelector('artifact://3:10-20')).toEqual({ path: 'artifact://3', selector: '10-20' });
    expect(splitReadSelector('http://localhost:8080')).toEqual({ path: 'http://localhost:8080' });
  });

  it('readPathIdentity 将 local://1.log 与 local://1.log:1-50 归一并在 summarizeActivity 中去重', () => {
    expect(readPathIdentity('local://1.log:1-50')).toBe('local://1.log');
    expect(readPathIdentity('local://1.log')).toBe('local://1.log');
    const counts = summarizeActivity([
      entry('tool_call', { toolKind: 'read', title: 'local://1.log' }),
      entry('tool_call', { toolKind: 'read', title: 'local://1.log:1-50' }),
    ]);
    expect(counts.reads).toBe(1);
    expect(counts.total).toBe(2);
  });
});
