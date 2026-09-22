describe('toPublicSettings — 跨端设置补齐投影', () => {
  it('投影错误重试/自动信任/终端回滚/满窗降切，且不下发密钥类内部字段', () => {
    const s = {
      themeMode: 'dark',
      language: 'zh',
      closeBehavior: 'tray',
      defaultPermissionMode: 'default',
      defaultPlanMode: false,
      engineOrder: ['codex'],
      notifications: { taskComplete: true, question: true, error: true },
      vision: { enabled: true, apiKey: 'SECRET-KEY' },
      browserUse: { enabled: false, mode: 'managed' },
      computerUse: false,
      computerUseMode: 'foreground',
      autoCompactRatio: 80,
      engineTurnTimeoutMin: 30,
      errorRetry: { enabled: true, maxAttempts: 5, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
      workspaceAutoTrust: true,
      terminalScrollback: true,
      contextFallbackRules: [{ match: 'k3 256k', to: 'k3' }],
      displayCurrency: 'cny',
      cnyRate: 7.2,
      codeCollapseThreshold: 20,
      htmlPreviewEnabled: true,
      htmlPreviewExternalResources: false,
    } as unknown as AppSettings;
    const pub = toPublicSettings(s);
    expect(pub.errorRetry).toEqual({ enabled: true, maxAttempts: 5 });
    expect(pub.workspaceAutoTrust).toBe(true);
    expect(pub.terminalScrollback).toBe(true);
    expect(pub.contextFallbackRules).toEqual([{ match: 'k3 256k', to: 'k3' }]);
    expect(pub.htmlPreviewEnabled).toBe(true);
    expect(pub.htmlPreviewExternalResources).toBe(false);
    expect(JSON.stringify(pub)).not.toContain('SECRET-KEY');
  });
});


/** 旧存档最小夹具：只填 toPublicSettings 必须解引用的字段，用来验证新字段缺失时的默认投影。 */
function legacySettings(extra: Record<string, unknown> = {}): AppSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'foreground',
    contextFallbackRules: [],
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    remote: { enabled: false },
    ...extra,
  } as unknown as AppSettings;
}

describe('toPublicSettings — 引擎内置代理开关', () => {
  it('开关集原样投影；空/缺省不带键（手机端据此不渲染任何勾选）', () => {
    expect(toPublicSettings(legacySettings({ builtinAgentSwitches: ['claude:Explore'] })).builtinAgentSwitches).toEqual(['claude:Explore']);
    expect(toPublicSettings(legacySettings()).builtinAgentSwitches).toBeUndefined();
    expect(toPublicSettings(legacySettings({ builtinAgentSwitches: [] })).builtinAgentSwitches).toBeUndefined();
  });
});

describe('toPublicSettings — Kimi 子代理模型', () => {
  it('投影配置与默认 inherit，不泄漏额外字段', () => {
    expect(toPublicSettings(legacySettings()).kimiSubagentModel).toEqual({ model: 'inherit', force: false });
    expect(toPublicSettings(legacySettings({ kimiSubagentModel: { model: 'kimi-alias', force: true, secret: 'hidden' } })).kimiSubagentModel)
      .toEqual({ model: 'kimi-alias', force: true });
  });
});

describe('toPublicSettings — HTML 预览开关投影', () => {
  it('旧存档缺失字段时默认开启预览、默认阻止外部资源', () => {
    const pub = toPublicSettings(legacySettings());
    expect(pub.htmlPreviewEnabled).toBe(true);
    expect(pub.htmlPreviewExternalResources).toBe(false);
  });

  it('显式关闭预览 / 显式允许外部资源时如实下发', () => {
    const pub = toPublicSettings(legacySettings({ htmlPreviewEnabled: false, htmlPreviewExternalResources: true }));
    expect(pub.htmlPreviewEnabled).toBe(false);
    expect(pub.htmlPreviewExternalResources).toBe(true);
  });
});
/**
 * settingsProjection 子代理任务卡投影单测：UnifiedMessage(tool_call) →
 * RemoteMessage.task（桌面 TaskCard 同构视图）。回归锚点 ——
 * ① 仅 task 类调用投影（toolName 'task' / toolKind 'task' / 带 progress）；
 * ② 进度事件只留尾部 50 条且逐条截断、tail 尾截预算；
 * ③ 非 task 工具不带 task 视图；纯 Task 工具调用（无 content）也给卡壳。
 */
import { describe, expect, it } from 'vitest';
import type { AppSettings, ToolCallContent, UnifiedMessage } from '@shared/types';
import { captureTaskPrompt, TASK_PROMPT_MAX } from '@shared/subagentTranscript';
import { toPublicSettings, toRemoteMessages } from './settingsProjection';

function toolMsg(partial: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> & { content?: ToolCallContent }): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    toolCallId: 'tc-1',
    title: '审计代码',
    toolKind: 'task',
    status: 'in_progress',
    createdAt: 123,
    ...partial,
  } as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

describe('toRemoteMessages 子代理任务卡投影', () => {
  it('task 类调用携带 task 视图：进度/模型/统计/免审批标，摘要在 detail', () => {
    const msg = toolMsg({
      content: {
        text: '审计结论：无重大问题',
        autoApproved: true,
        progress: { line: '正在读源码…', tail: ['a', 'b'], events: [{ kind: 'text', title: '开始', ts: 1 }, { kind: 'tool_call', title: 'Read', detail: 'src/a.ts', ts: 2 }] },
        subagent: { model: 'haiku', modelSource: 'inherited', modelsUsed: ['sonnet', 'haiku'], stats: { totalTokens: 1234, totalDurationMs: 4567, totalToolUseCount: 3 } },
      },
    });
    const out = toRemoteMessages([msg])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBe('审计结论：无重大问题');
    expect(out.task?.autoApproved).toBe(true);
    expect(out.task?.progress?.line).toBe('正在读源码…');
    expect(out.task?.progress?.tail).toEqual(['a', 'b']);
    expect(out.task?.subagent?.model).toBe('haiku');
    expect(out.task?.subagent?.modelsUsed).toEqual(['sonnet', 'haiku']);
    // 来源标与模型同帧透传（手机端据此渲染 ≈ 推断前缀；漏传即把推断值当实测值）。
    expect(out.task?.subagent?.modelSource).toBe('inherited');
    expect(out.task?.subagent?.stats).toEqual({ totalTokens: 1234, totalDurationMs: 4567, totalToolUseCount: 3 });
  });

  it('captureTaskPrompt → 投影真实链路：正文与旗标两端一致（上限同源、幂等）', () => {
    // 两端同上限时，投影不会对捕获产物再截一刀（幂等）：短书原样、超长书原样且
    // 旗标一致 —— 任一侧改了上限而另一侧没跟上，这条会红。
    for (const len of [5228, TASK_PROMPT_MAX + 500]) {
      const captured = captureTaskPrompt('z'.repeat(len));
      if (!captured) throw new Error('capture failed');
      const out = toRemoteMessages([toolMsg({ content: { ...captured } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
      expect(out.task?.taskPrompt).toBe(captured.taskPrompt);
      expect(out.task?.taskPromptTruncated).toBe(captured.taskPromptTruncated);
    }
  });

  it('命令原文 command 投影透传（超长按尾截兜底，缺省不带键）', () => {
    const raw = '"C:\\pwsh.exe" -Command "cd D:\\x; npm test"';
    const kept = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'npm test', content: { command: raw, text: 'ok' } })])[0];
    if (!kept || kept.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(kept.command).toBe(raw);

    // 超长命令：truncateMiddle（保头 + 保尾）—— 命令开头（可执行名/前几个参数）识别性最强，
    // 不能像输出那样只留尾部。
    const long = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'x', content: { command: `npx vitest run ${'y'.repeat(5000)} --reporter=dot` } })])[0];
    if (!long || long.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(long.command?.length).toBe(4097); // 4096（头+尾）+ 省略号
    expect(long.command?.startsWith('npx vitest run ')).toBe(true); // 头部保留
    expect(long.command?.endsWith('--reporter=dot')).toBe(true); // 尾部保留
    expect(long.command).toContain('…');

    const none = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'x', content: { text: 'ok' } })])[0];
    if (!none || none.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(none.command).toBeUndefined();
  });

  it('receipt 派发回执标记原样透传', () => {
    const msg = toolMsg({
      content: { text: '子代理已派发，后台执行中', receipt: true },
    });
    const out = toRemoteMessages([msg])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.task?.receipt).toBe(true);
  });

  it('bgWait 等待卡标记投影为 wait（普通进度卡缺省不带键）', () => {
    const waited = toRemoteMessages([
      toolMsg({ toolName: 'TaskOutput', title: '等待后台任务：跑测试', content: { bgWait: true, progress: { line: 'Waiting 1m / 7m' } } }),
    ])[0];
    if (!waited || waited.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(waited.task?.wait).toBe(true);

    const plain = toRemoteMessages([toolMsg({ content: { progress: { line: '正在读源码…' } } })])[0];
    if (!plain || plain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(plain.task?.wait).toBeUndefined();
  });

  it('事件只留尾部 50 条，标题/详情逐条截断保行首', () => {
    const events = Array.from({ length: 60 }, (_, i) => ({ kind: 'text' as const, title: `ev-${i}`, detail: 'x'.repeat(300), ts: i }));
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', events } } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const evs = out.task?.progress?.events ?? [];
    expect(evs).toHaveLength(50);
    expect(evs[0]?.title).toBe('ev-10');
    expect(evs[0]?.detail?.endsWith('…')).toBe(true);
    expect(evs[0]?.detail?.length).toBe(201);
  });

  it('tail 从最新行往回装，总预算 4KB、单行截 512', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}-${'y'.repeat(600)}`);
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', tail: lines } } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const tail = out.task?.progress?.tail ?? [];
    expect(tail.length).toBeLessThan(100);
    for (const l of tail) expect(l.length).toBeLessThanOrEqual(513);
    // 最新行必须保留在尾部
    expect(tail[tail.length - 1]).toContain('line-99-');
  });

  it('taskPromptMissing 投影：无任务书时如实透传；有任务书时不带该键', () => {
    const missing = toRemoteMessages([toolMsg({ content: { taskPromptMissing: true } })])[0];
    if (!missing || missing.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(missing.task?.taskPromptMissing).toBe(true);
    const withPrompt = toRemoteMessages([toolMsg({ content: { taskPrompt: '派发书', taskPromptMissing: true } })])[0];
    if (!withPrompt || withPrompt.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(withPrompt.task?.taskPromptMissing).toBeUndefined();
  });
  it('background 后台标记投影：后台子代理带 background，同步子代理不带', () => {
    const bg = toRemoteMessages([toolMsg({ content: { background: true, progress: { line: 'Running' } } })])[0];
    if (!bg || bg.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(bg.task?.background).toBe(true);
    expect(bg.background).toBe(true);

    const sync = toRemoteMessages([toolMsg({ content: { progress: { line: 'Running' } } })])[0];
    if (!sync || sync.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(sync.task?.background).toBeUndefined();
    expect(sync.background).toBeUndefined();
    // 跟踪能力同帧透传（detached = 引擎无逐任务终态事件 → 手机端渲染中性
    // 「已派发 · 不再跟踪」微标；漏传会让手机回落成"没有标"，用户误以为会等到结果）。
    const detached = toRemoteMessages([toolMsg({ content: { receipt: true, bgTracking: 'detached' } })])[0];
    if (!detached || detached.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(detached.task?.bgTracking).toBe('detached');
    expect(detached.task?.background).toBeUndefined();

    // 兜底收尾标同帧透传（手机端渲染「可能仍在引擎侧继续」的中性说明）。
    const fallback = toRemoteMessages([toolMsg({ content: { progress: { line: 'x' }, bgFallbackSettled: true } })])[0];
    if (!fallback || fallback.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(fallback.task?.bgFallbackSettled).toBe(true);

    // 显式 false 的回归锚点：两条投影口径**不同**（历史沿革，对消费端等价 —— 消费点一律
    // truthy / `=== true` 判定）：任务视图按 truthy 折成 undefined，消息级原样保 false。
    // 改动任一侧前先看这里，别把 `=== false` 判定当成可用契约。
    const cleared = toRemoteMessages([toolMsg({ content: { background: false, receipt: false } })])[0];
    if (!cleared || cleared.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(cleared.task?.background).toBeUndefined();
    expect(cleared.background).toBe(false);
  });
  it('taskPrompt 投影：透传与截断标志、超长截断、无正文不带键', () => {
    const kept = toRemoteMessages([toolMsg({ content: { taskPrompt: '审计代码', taskPromptTruncated: false } })])[0];
      if (!kept || kept.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(kept.task?.taskPrompt).toBe('审计代码');
    expect(kept.task?.taskPromptTruncated).toBe(false);

    // 上限与捕获层同源（TASK_PROMPT_MAX = 64KB）：源未截断的 5.2KB 任务书**不再**
    // 被手机下行二次截断（实测回归锚点：派发任务书 5228 字曾被截成 4096 并打出
    // 「派发任务内容已截断」，而桌面读捕获旗标为 false —— 两端口径不一致）。
    const mid = toRemoteMessages([toolMsg({ content: { taskPrompt: 'x'.repeat(5228), taskPromptTruncated: false } })])[0];
      if (!mid || mid.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(mid.task?.taskPrompt?.length).toBe(5228);
    expect(mid.task?.taskPrompt?.includes('…')).toBe(false);
    expect(mid.task?.taskPromptTruncated).toBe(false);

    // 源真被截断（> 上限）时才在两端一致地标「已截断」。
    const long = toRemoteMessages([toolMsg({ content: { taskPrompt: 'x'.repeat(TASK_PROMPT_MAX + 100), taskPromptTruncated: true } })])[0];
      if (!long || long.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(long.task?.taskPrompt?.length).toBe(TASK_PROMPT_MAX + 1); // truncateMiddle：上限正文 + 省略号
    expect(long.task?.taskPrompt?.includes('…')).toBe(true);
    expect(long.task?.taskPromptTruncated).toBe(true);

    // 源旗标缺失 + 正文超限（异常数据，未经捕获层）：投影保留「如实标记截断」的
    // 兜底防御 —— 旗标由长度判定补齐，不靠源旗标单点。
    const fallback = toRemoteMessages([toolMsg({ content: { taskPrompt: 'y'.repeat(TASK_PROMPT_MAX + 100) } })])[0];
      if (!fallback || fallback.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(fallback.task?.taskPrompt?.length).toBe(TASK_PROMPT_MAX + 1); // 兜底截断：上限正文 + 省略号
    expect(fallback.task?.taskPromptTruncated).toBe(true);

    const none = toRemoteMessages([toolMsg({})])[0];
      if (!none || none.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(none.task?.taskPrompt).toBeUndefined();
    expect(none.task?.taskPromptTruncated).toBeUndefined();
  });

  it('agentType 类别投影：透传与缺省', () => {
    const withType = toRemoteMessages([toolMsg({ content: { subagent: { model: 'haiku', agentType: 'Explore' } } })])[0];
    if (!withType || withType.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(withType.task?.subagent?.agentType).toBe('Explore');

    const without = toRemoteMessages([toolMsg({ content: { subagent: { model: 'haiku' } } })])[0];
    if (!without || without.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(without.task?.subagent?.agentType).toBeUndefined();
  });

  it('非 task 工具不投影 task 视图；纯 Task 调用（无 content）仍给空卡壳', () => {
    const plain = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'npm test', content: { text: 'ok' } })])[0];
      if (!plain || plain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(plain.task).toBeUndefined();

    const bare = toRemoteMessages([{ ...toolMsg({}), content: undefined }])[0];
      if (!bare || bare.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(bare.task).toBeDefined();
    expect(bare.task?.progress).toBeUndefined();
    expect(bare.task?.subagent).toBeUndefined();
  });
});

describe('toRemoteMessages 编辑类工具投影', () => {
  it('edit 类调用携带 changeKind / additions / deletions / patch / diff', () => {
    const msg = toolMsg({
      toolKind: 'edit',
      toolName: 'edit',
      title: 'edit src/index.ts',
      locations: ['src/index.ts'],
      content: {
        changeKind: 'modify',
        additions: 10,
        deletions: 2,
        patch: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,2 +1,3 @@\n+line1\n-line2',
        diff: { path: 'src/index.ts', oldText: 'line2', newText: 'line1' },
        text: 'edited',
      },
    });
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.toolKind).toBe('edit');
    expect(out.changeKind).toBe('modify');
    expect(out.additions).toBe(10);
    expect(out.deletions).toBe(2);
    expect(out.patch).toContain('+line1');
    expect(out.diff?.path).toBe('src/index.ts');
    expect(out.locations).toEqual(['src/index.ts']);
  });
});

describe('toRemoteMessages 用户消息附件投影', () => {
  it('混合附件分类：图片只给 imageCount，文件引用路径进 fileAttachments', () => {
    const msg: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u1',
      turnId: 1,
      text: '看下\n\nmain.ts(D:/p/main.ts)',
      createdAt: 1,
      attachments: ['D:/p/shot.png', 'D:/p/main.ts', 'D:/p/photo.jpg', 'D:/p/docs'],
    };
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.imageCount).toBe(2);
    expect(out.fileAttachments).toEqual(['D:/p/main.ts', 'D:/p/docs']);
  });

  it('无附件 / 纯图片附件时两字段均为 undefined', () => {
    const plain = toRemoteMessages([{ kind: 'user', id: 'u2', turnId: 1, text: 'hi', createdAt: 1 }])[0];
    if (!plain || plain.kind !== 'user') throw new Error('kind mismatch');
    expect(plain.imageCount).toBeUndefined();
    expect(plain.fileAttachments).toBeUndefined();

    const imgOnly: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u3',
      turnId: 1,
      text: '图',
      createdAt: 1,
      attachments: ['D:/p/a.webp'],
    };
    const out = toRemoteMessages([imgOnly])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.imageCount).toBe(1);
    expect(out.fileAttachments).toBeUndefined();
  });

  it('选区投影：marker 按设置语言预计算（zh/en 分流），快照正文不下发', () => {
    const msg: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u4',
      turnId: 1,
      text: '看这个\nmain.ts#L10-20(D:/p/main.ts)\np 3 行(D:/p)',
      createdAt: 1,
      selections: [
        { id: 's1', path: 'D:/p/main.ts', fileName: 'main.ts', ext: 'ts', startLine: 10, endLine: 20, text: 'const a = 1;' },
        { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'l1\nl2\nl3' },
      ],
    };
    const zh = toRemoteMessages([msg])[0];
    if (!zh || zh.kind !== 'user') throw new Error('kind mismatch');
    expect(zh.selections?.map((s) => s.marker)).toEqual(['main.ts#L10-20(D:/p/main.ts)', 'p 3 行(D:/p)']);
    expect(zh.selections?.[0]).toMatchObject({ kind: 'code', name: 'main.ts', rangeLabel: '#L10-20', path: 'D:/p/main.ts' });
    // 快照正文不随投影下发（点击经 session.selectionSnapshot 按需拉取）
    expect(JSON.stringify(zh)).not.toContain('const a = 1;');
    expect(JSON.stringify(zh)).not.toContain('l1');

    const en = toRemoteMessages([msg], 'en')[0];
    if (!en || en.kind !== 'user') throw new Error('kind mismatch');
    expect(en.selections?.[1]?.marker).toBe('p 3 lines(D:/p)');
  });
});
