import { describe, expect, it } from 'vitest';
import {
  formatEngineSwitchTitle,
  formatEngineSwitchDetail,
  fullHandoverBlocked,
  parseEngineSwitchDivider,
  parseSystemNoteView,
  useNativeHandover,
} from './engineSwitch';

describe('engineSwitch', () => {
  describe('formatEngineSwitchTitle', () => {
    it('格式化中文紧凑标题', () => {
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'keep-prose', 'zh')).toBe(
        '⇄ 已切换引擎 Codex → Claude Code · 正文全留',
      );
      expect(formatEngineSwitchTitle('DeepSeek', 'Oh My Pi', 'full', 'zh')).toBe(
        '⇄ 已切换引擎 DeepSeek → Oh My Pi · 全量交接',
      );
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'native', 'zh')).toBe(
        '⇄ 已切换引擎 Codex → Claude Code · 原生交接',
      );
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'pending-inject', 'zh')).toBe(
        '⇄ 已切换引擎 Codex → Claude Code · 原生注入',
      );
    });

    it('格式化英文紧凑标题', () => {
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'keep-prose', 'en')).toBe(
        '⇄ Engine switched Codex → Claude Code · keep prose',
      );
      expect(formatEngineSwitchTitle('DeepSeek', 'Oh My Pi', 'full', 'en')).toBe(
        '⇄ Engine switched DeepSeek → Oh My Pi · full handover',
      );
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'native', 'en')).toBe(
        '⇄ Engine switched Codex → Claude Code · native handover',
      );
      expect(formatEngineSwitchTitle('Codex', 'Claude Code', 'pending-inject', 'en')).toBe(
        '⇄ Engine switched Codex → Claude Code · native injection',
      );
    });
  });

  describe('formatEngineSwitchDetail', () => {
    it('格式化 keep-prose 模式中文说明', () => {
      const detail = formatEngineSwitchDetail({
        mode: 'keep-prose',
        lang: 'zh',
        turns: 39,
        droppedToolOutputs: 13,
        keptToolOutputs: 417,
        keptSubagents: 2,
        truncated: false,
      });
      expect(detail).toContain('本次为「正文全留」交接');
      expect(detail).toContain('全部 39 轮的提问与回答都在场');
      expect(detail).toContain('较早的 13 条工具输出只保留了标题行与改动标记');
      expect(detail).toContain('最近 417 条完整保留');
      expect(detail).toContain('子代理/任务卡结论 2 条全留不受裁剪');
      expect(detail).toContain('原会话完整保留');
    });

    it('格式化 keep-prose 模式英文说明', () => {
      const detail = formatEngineSwitchDetail({
        mode: 'keep-prose',
        lang: 'en',
        turns: 39,
        droppedToolOutputs: 13,
        keptToolOutputs: 417,
      });
      expect(detail).toContain('Mode: Keep all prose');
      expect(detail).toContain('Every one of the 39 turns of questions and answers is present');
      expect(detail).toContain('the earliest 13 tool outputs kept only their headline and change marks');
      expect(detail).toContain('the latest 417 tool outputs were kept in full');
    });

    it('格式化 full 模式说明', () => {
      const detail = formatEngineSwitchDetail({
        mode: 'full',
        lang: 'zh',
        turns: 15,
        chars: 654321,
      });
      expect(detail).toContain('本次为「全量交接」');
      expect(detail).toContain('完整交接 15 轮');
      expect(detail).toContain('654,321 字符');
    });

    it('格式化 native 模式说明', () => {
      const detail = formatEngineSwitchDetail({
        mode: 'native',
        lang: 'zh',
        turns: 10,
        nativeDetail: '2 处工具输出格式差异已精简',
      });
      expect(detail).toContain('本次为「原生会话」交接');
      expect(detail).toContain('成功交接 10 轮（2 处工具输出格式差异已精简）');
      expect(detail).toContain('结构保真度最高');
    });

    it('pending-inject 两种时态：待注入 vs 已完成（真账回填同一字段）', () => {
      // 未结算：只能说「待注入」，且**不得**编造轮数（那一刻还不知道）。
      const pending = formatEngineSwitchDetail({ mode: 'pending-inject', lang: 'zh' });
      expect(pending).toContain('原生待注入');
      expect(pending).toContain('待目标引擎会话建立后执行原生注入接续');
      expect(pending).not.toContain('成功交接');

      // 已结算（协议级注入完成后回填分割线 detail）：报真账，且不再说「待」。
      const done = formatEngineSwitchDetail({
        mode: 'pending-inject',
        lang: 'zh',
        turns: 2,
        nativeDetail: '3 次工具调用、0 张图片',
        completed: true,
      });
      expect(done).toContain('本次为「原生注入」交接');
      expect(done).toContain('已完成原生注入：成功交接 2 轮（3 次工具调用、0 张图片）');
      expect(done).not.toContain('待目标引擎会话建立');
      expect(done).toContain('原会话完整保留');

      const doneEn = formatEngineSwitchDetail({
        mode: 'pending-inject',
        lang: 'en',
        turns: 2,
        nativeDetail: '3 tool calls, 0 images',
        completed: true,
      });
      expect(doneEn).toContain('Injection completed: carried 2 turns (3 tool calls, 0 images)');
      expect(doneEn).not.toContain('will run once');
    });

    it('轮内硬截断（truncated）与整轮省略分开披露 —— 尾部截断子句按语言产出', () => {
      // 2026-10-09 核实（原疑点「披露子句丢失」为误报）：该子句由本模块按
      // `truncated` 旗标产出，调用方（SessionManager 切换分割线）传 `seed?.truncated`。
      // 「整轮省略」（droppedTurns）与「轮内硬截断」是两层 —— 只报轮数会让
      // 「仅带最近 N 轮」看起来一字未少，故子句必须存在且随语言分流。
      const zh = formatEngineSwitchDetail({ mode: 'keep-prose', lang: 'zh', turns: 24, truncated: true });
      expect(zh).toContain('尾部还有硬截断');
      const en = formatEngineSwitchDetail({ mode: 'full', lang: 'en', turns: 24, truncated: true });
      expect(en).toContain('tail-truncated');
      // 旗标为假时不得出现（否则「无截断也报截断」是反向噪声）。
      expect(formatEngineSwitchDetail({ mode: 'full', lang: 'zh', turns: 24 })).not.toContain('截断');
      expect(formatEngineSwitchDetail({ mode: 'full', lang: 'en', turns: 24 })).not.toContain('truncated');
    });
  });

  describe('parseEngineSwitchDivider', () => {
    it('非切换消息直接放行', () => {
      const res = parseEngineSwitchDivider({ text: '这是一条普通的系统消息' });
      expect(res.isSwitch).toBe(false);
      expect(res.title).toBe('这是一条普通的系统消息');
      expect(res.detail).toBeUndefined();
    });

    it('新数据自带 detail 时原样保留', () => {
      const res = parseEngineSwitchDivider({
        text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留',
        detail: '全部 39 轮都在场，较早 13 条工具输出精简。',
      });
      expect(res.isSwitch).toBe(true);
      expect(res.title).toBe('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
      expect(res.detail).toBe('全部 39 轮都在场，较早 13 条工具输出精简。');
    });

    it('老数据长文本（正文全留）自愈拆分出精简标题与详情', () => {
      const legacyText =
        '⇄ 已切换引擎 Codex → Claude Code · 正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）';
      const res = parseEngineSwitchDivider({ text: legacyText });
      expect(res.isSwitch).toBe(true);
      expect(res.title).toBe('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
      expect(res.detail).toBe('正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）');
    });

    it('老数据长文本（全量交接）自愈拆分出精简标题与详情', () => {
      const legacyText = '⇄ 已切换引擎 codex → claude · 全量交接 3 轮 ≈123 tokens';
      const res = parseEngineSwitchDivider({ text: legacyText });
      expect(res.isSwitch).toBe(true);
      expect(res.title).toBe('⇄ 已切换引擎 codex → claude · 全量交接');
      expect(res.detail).toBe('全量交接 3 轮 ≈123 tokens');
    });

    it('老数据英文长文本自愈拆分', () => {
      const legacyText =
        '⇄ Engine switched Codex → Claude Code · all prose kept, 39 turns; last 417 tool outputs kept (13 dropped)';
      const res = parseEngineSwitchDivider({ text: legacyText });
      expect(res.isSwitch).toBe(true);
      expect(res.title).toBe('⇄ Engine switched Codex → Claude Code · keep prose');
      expect(res.detail).toBe('all prose kept, 39 turns; last 417 tool outputs kept (13 dropped)');
    });

    it('老数据短文本无多余统计时无 detail', () => {
      const shortText = '⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续';
      const res = parseEngineSwitchDivider({ text: shortText });
      expect(res.isSwitch).toBe(true);
      expect(res.title).toBe(shortText);
      expect(res.detail).toBeUndefined();
    });
  });

  describe('parseSystemNoteView', () => {
    it('显式带 detail 的系统公告原样透传 text 与 detail', () => {
      const res = parseSystemNoteView({
        text: '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。',
        detail: '  工作目录已切回源仓库，Oh My Pi 会话已在新目录原生接续。  ',
      });
      expect(res.text).toBe('✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。');
      expect(res.detail).toBe('工作目录已切回源仓库，Oh My Pi 会话已在新目录原生接续。');
    });

    it('无 detail 的普通系统消息原样返回且 detail 为空', () => {
      const res = parseSystemNoteView({ text: '🎯 Goal「修单测」执行完成 · 用时 12s' });
      expect(res).toEqual({ text: '🎯 Goal「修单测」执行完成 · 用时 12s' });
    });

    it('★ 历史遗留 7 行中文重播长文自动收敛为单行摘要 + detail（截图原样复现）', () => {
      const legacy =
        '⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：' +
        '2/2 轮完整带上（提问与回答原文、0 条子代理结论、最近 53 条工具输出原文）（预算 524288 字符）。' +
        '磁盘上的文件是当前真实状态、不受影响；若回答显得「失忆」，缺的是早期工具输出的原文，可在本机重新查看或让它重新读取文件。';
      const res = parseSystemNoteView({ text: legacy });
      expect(res.text).toBe('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（2/2 轮历史已重播）');
      expect(res.detail).toContain('最近 53 条工具输出原文');
      expect(res.detail).toContain('524288');
    });

    it('历史遗留英文重播长文（含裁剪标记）同样自愈拆分', () => {
      const legacyEn =
        '⚠ Oh My Pi could not restore its own session; continuing in a fresh one with local history replayed as context: ' +
        '5/5 turns carried in full (questions and answers verbatim, 0 subagent conclusions, the latest 10 tool outputs); ' +
        'the earlier 8 tool outputs kept only as headlines (budget 40000 chars). Files on disk are unaffected and current.';
      const res = parseSystemNoteView({ text: legacyEn });
      expect(res.text).toBe(
        '⚠ Oh My Pi could not restore its own session; continuing in a fresh one (5/5 turns replayed · early context trimmed)',
      );
      expect(res.detail).toContain('kept only as headlines');
    });
  });

  // 契约 469：fullHandoverBlocked 是「全量交接是否必须被拒」的唯一出口判据（主进程硬闸 /
  // 桌面预检 / 手机预检三端同源）；原生 over 只有估算 > 模型窗口本身才放行，切后由超窗
  // 行条按 used>size 兜底，(0.75W, W] 预留带仍拒绝。
  describe('fullHandoverBlocked（全量档唯一出口判据）', () => {
    const plan = (
      over: Partial<{
        tier: 'ok' | 'tight' | 'over' | 'unknown';
        nativeCapable: boolean;
        window: number;
        estTokens: number;
        overflowCompactable: boolean;
        maxModelWindow: number;
      }> = {},
    ) => ({
      tier: 'over' as const,
      estTokens: 300_000,
      window: 200_000,
      ...over,
    });

    it('null / keep-prose / 非 over 一律不拦', () => {
      expect(fullHandoverBlocked(null)).toBe(false);
      expect(fullHandoverBlocked(undefined)).toBe(false);
      expect(fullHandoverBlocked(plan(), 'keep-prose')).toBe(false);
      expect(fullHandoverBlocked(plan({ tier: 'ok' }))).toBe(false);
      expect(fullHandoverBlocked(plan({ tier: 'tight' }))).toBe(false);
      expect(fullHandoverBlocked(plan({ tier: 'unknown' }))).toBe(false);
    });

    it('非原生 over：仍拒绝（既有语义不变）', () => {
      expect(fullHandoverBlocked(plan())).toBe(true);
      expect(fullHandoverBlocked(plan({ nativeCapable: false }))).toBe(true);
    });

    it('★ 原生 over 且估算 > 模型窗口：须具备「超窗可压缩」或「目录存在 > estTokens 模型」之一才放行，否则拦截防死锁', () => {
      // 无超窗压缩且无更大模型（例如 dsh 1.8M > 1M）→ 切过去也无法续聊或 /compact，必须拦进决策框。
      expect(fullHandoverBlocked(plan({ nativeCapable: true }))).toBe(true);
      expect(fullHandoverBlocked(plan({ nativeCapable: true, maxModelWindow: 200_000 }))).toBe(true);
      // maxModelWindow 刚好等于 estTokens 没有预留任何下轮余量 → 同样拦。
      expect(fullHandoverBlocked(plan({ nativeCapable: true, maxModelWindow: 300_000 }))).toBe(true);
      expect(
        fullHandoverBlocked(
          plan({ nativeCapable: true, estTokens: 1_795_138, window: 1_000_000, maxModelWindow: 1_000_000 }),
        ),
      ).toBe(true);

      // 出路 1：存在更大可用模型（maxModelWindow > estTokens）→ 放行（切后由行条引导换模型）。
      expect(fullHandoverBlocked(plan({ nativeCapable: true, maxModelWindow: 1_000_000 }))).toBe(false);
      expect(
        fullHandoverBlocked(plan({ nativeCapable: true, estTokens: 200_001, maxModelWindow: 1_000_000 })),
      ).toBe(false);

      // 出路 2：目标引擎自身支持超窗分片压缩（如 omp）→ 即使无更大模型也放行。
      expect(fullHandoverBlocked(plan({ nativeCapable: true, overflowCompactable: true }))).toBe(false);
      expect(
        fullHandoverBlocked(
          plan({ nativeCapable: true, estTokens: 1_795_138, window: 1_000_000, overflowCompactable: true }),
        ),
      ).toBe(false);
    });

    it('原生 over 但估算落在 (0.75W, W] 预留带：仍拒绝（行条不会出现，交决策框）', () => {
      expect(fullHandoverBlocked(plan({ nativeCapable: true, estTokens: 180_000, overflowCompactable: true }))).toBe(true);
      expect(fullHandoverBlocked(plan({ nativeCapable: true, estTokens: 200_000, maxModelWindow: 1_000_000 }))).toBe(true);
    });

    it('原生 over 但窗口未知：保守拒绝（不猜）', () => {
      expect(fullHandoverBlocked({ tier: 'over', nativeCapable: true, estTokens: 300_000 })).toBe(true);
    });
  });

  describe('useNativeHandover（原生通道构造判据）', () => {
    const native = { nativeCapable: true };
    const opts = { mode: 'full' as const, hasHistory: true };

    it('full + 原生可用 + 有历史 → true', () => {
      expect(useNativeHandover(native, opts)).toBe(true);
    });

    it('keep-prose / 无历史 / 非原生 → false', () => {
      expect(useNativeHandover(native, { ...opts, mode: 'keep-prose' })).toBe(false);
      expect(useNativeHandover(native, { ...opts, hasHistory: false })).toBe(false);
      expect(useNativeHandover({}, opts)).toBe(false);
      expect(useNativeHandover({ nativeCapable: false }, opts)).toBe(false);
    });
  });
});
