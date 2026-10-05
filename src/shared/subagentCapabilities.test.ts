/**
 * 子代理模型准入谓词回归 —— 手机端「统一子代理模型」保存失败（2026-10-04）：
 *
 * kimi 统一子代理模型的值是**用户自定义别名**（`~/.kimi-code/config.toml` 里
 * `[models.<alias>]` 的键），不是引擎模型 id。实测真别名含空格与斜杠
 * （`GLM 5.3` / `wb/deepseek-flash` / `wb/g:deepseek-flash`）。
 *
 * 事故形态：手机端设置页把引擎目录里的别名原样铺进下拉（`wb/deepseek-flash`），
 * 用户一点 → `settings.update` → 主进程 `sanitizeKimiSubagentModel` 手写的第二份
 * 正则（`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`，不收空格/斜杠）判非法 → 返回 null →
 * `updateSettings` 抛 `-32602 invalid_params` → 用户看到「设置保存失败」。
 *
 * 本用例锁死：真别名必须**收**，控制字符/空白必须**拒**，且两套语法（kimi 别名
 * vs 逐角色模型 id）不得再被混用。
 */
import { describe, expect, it } from 'vitest';

import { isValidSubagentModel } from './subagentCapabilities';

describe('isValidSubagentModel — kimi 统一子代理模型按「别名」语法准入', () => {
  /** 用户机器上 config.toml 的**真实**别名（含空格/斜杠/冒号分段）。 */
  const REAL_ALIASES = ['k3', 'k3-256k', 'm3', 'wb/deepseek-flash', 'wb/g:deepseek-flash', 'GLM 5.3', 'Kimi K3'];

  it('真别名全部放行（含空格与斜杠 —— 旧正则正是在这里判非法的）', () => {
    for (const alias of REAL_ALIASES) {
      expect(isValidSubagentModel('kimi', alias), `kimi alias ${JSON.stringify(alias)} must be accepted`).toBe(true);
    }
  });

  it('inherit / custom 是语义槽位，任何引擎都放行', () => {
    expect(isValidSubagentModel('kimi', 'inherit')).toBe(true);
    expect(isValidSubagentModel('kimi', 'custom')).toBe(true);
  });

  it('真会出事的形态仍拒：控制字符（换行/制表/NUL）与纯空白', () => {
    for (const bad of ['bad\nmodel', 'bad\tmodel', 'x\u0000y', '   ']) {
      expect(isValidSubagentModel('kimi', bad), `must reject ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('空串是「未指定」哨位（全引擎既有语义，非本谓词判非法），由调用方各自兜底', () => {
    // 谓词对空串恒 true 是**既有**跨引擎契约（!model 短路）：语义是「没给值」，
    // 不是「给了个非法值」。真正的空值拦截在写入入口（sanitizeKimiSubagentModel
    // 的 `!model` 分支，见 settings.test.ts 的用例）。
    expect(isValidSubagentModel('kimi', '')).toBe(true);
  });

  it('长度上限 128 仍生效（防超长键落进 config.toml）', () => {
    expect(isValidSubagentModel('kimi', 'a'.repeat(128))).toBe(true);
    expect(isValidSubagentModel('kimi', 'a'.repeat(129))).toBe(false);
  });

  it('两套语法不得混用：逐角色引擎的 id 正则仍拒空格，kimi 别名收空格', () => {
    // 同一字符串在两个引擎下结论不同 —— 这正是「kimi 走别名语法」的证据。
    expect(isValidSubagentModel('claude', 'GLM 5.3')).toBe(false);
    expect(isValidSubagentModel('kimi', 'GLM 5.3')).toBe(true);
  });

  it('claude 的 default 槽位仍被拒（AgentDefinition 不接受主模型专有槽位）', () => {
    expect(isValidSubagentModel('claude', 'default')).toBe(false);
  });
});
