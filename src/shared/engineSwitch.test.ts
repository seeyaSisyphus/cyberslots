import { describe, expect, it } from 'vitest';
import {
  formatEngineSwitchTitle,
  formatEngineSwitchDetail,
  parseEngineSwitchDivider,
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
        tokens: 654321,
      });
      expect(detail).toContain('本次为「全量交接」');
      expect(detail).toContain('完整交接 15 轮');
      expect(detail).toContain('654,321 tokens');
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
});
