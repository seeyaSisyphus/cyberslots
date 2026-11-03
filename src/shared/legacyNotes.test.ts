import { describe, expect, it } from 'vitest';
import { isLegacyFileLinkNote, isLegacyStrippedNote, isLegacyTransientNote } from './legacyNotes';

describe('isLegacyFileLinkNote（文件报错公告加载期剥离判据）', () => {
  it('精准命中用户截图中的「在工作区内找不到文件: ...」及全角冒号变体', () => {
    expect(isLegacyFileLinkNote('在工作区内找不到文件: ~/.config/opencode/opencode.json')).toBe(true);
    expect(isLegacyFileLinkNote('在工作区内找不到文件：~/.config/opencode/opencode.json')).toBe(true);
    expect(isLegacyFileLinkNote('  \n在工作区内找不到文件: src/missing.ts')).toBe(true);
  });

  it('命中其他文件链接错误历史前缀（工作区外、定位失败、浏览器调用失败等）', () => {
    expect(isLegacyFileLinkNote('文件不在当前工作区内：/etc/hosts')).toBe(true);
    expect(isLegacyFileLinkNote('该会话不是工作台模式，无法打开本地文件')).toBe(true);
    expect(isLegacyFileLinkNote('没有可用的会话，无法打开本地文件')).toBe(true);
    expect(isLegacyFileLinkNote('定位文件失败：invalid path')).toBe(true);
    expect(isLegacyFileLinkNote('用系统默认浏览器打开失败：IPC bridge unavailable')).toBe(true);
    // 真实历史形态（旧实现经 announceSystem 落盘过）：内置浏览器 / 文件管理器定位失败。
    expect(isLegacyFileLinkNote('在内置浏览器中打开失败：tab crashed')).toBe(true);
    expect(isLegacyFileLinkNote('在文件管理器中定位失败：not found')).toBe(true);
  });

  it('命中英文版历史前缀', () => {
    expect(isLegacyFileLinkNote('File not found in workspace: ~/.config/test.json')).toBe(true);
    expect(isLegacyFileLinkNote('File is outside the current workspace: D:/other')).toBe(true);
    expect(isLegacyFileLinkNote('This session is not in work mode; cannot open local files')).toBe(true);
    expect(isLegacyFileLinkNote('Failed to locate file: not found')).toBe(true);
    expect(isLegacyFileLinkNote('Could not open in system browser: error')).toBe(true);
    expect(isLegacyFileLinkNote('Could not open in built-in browser: tab crashed')).toBe(true);
    expect(isLegacyFileLinkNote('Could not reveal in file manager: not found')).toBe(true);
  });

  it('不误伤正常系统公告与非系统消息', () => {
    expect(isLegacyFileLinkNote('后台任务已完成：运行测试')).toBe(false);
    expect(isLegacyFileLinkNote('赛马成果已人工放行交付（最终方案 v1）。')).toBe(false);
    expect(isLegacyFileLinkNote('⚠️ 影子 git（改动回退底座）已对本工作区停用：x')).toBe(false);
    expect(isLegacyFileLinkNote('⚠ 当前上下文占用 571k 已超过新模型窗口 200k')).toBe(false);
    expect(isLegacyFileLinkNote('')).toBe(false);
  });

  it('只匹配开头：正文里包含该短语的正常消息不被误伤', () => {
    expect(isLegacyFileLinkNote('帮我排查为什么提示 在工作区内找不到文件：xxx 这句话')).toBe(false);
  });
});

describe('isLegacyTransientNote（瞬态操作反馈公告加载期剥离判据，契约 306）', () => {
  it('命中切引擎 / 压缩 / 中止 / 回退 / 切模型等历史前缀（含全角与半角冒号变体）', () => {
    expect(isLegacyTransientNote('⚠ 切换引擎失败：引擎未就绪')).toBe(true);
    expect(isLegacyTransientNote('⚠ 切换引擎预检失败，按全量交接继续\n引擎未就绪')).toBe(true);
    expect(isLegacyTransientNote('⚠️ 当前引擎不支持上下文压缩')).toBe(true);
    expect(isLegacyTransientNote('⚠ 中止失败：engine refused')).toBe(true);
    expect(isLegacyTransientNote('⚠ 已发停止，但 goal 暂停失败：引擎可能自动续跑；若再次运行请再点一次停止。')).toBe(true);
    expect(isLegacyTransientNote('⚠ 引擎长时间未确认停止（回合可能仍在运行）；按钮已恢复，可再次停止或检查引擎。')).toBe(true);
    expect(isLegacyTransientNote('⚠ 回退失败：disk exploded')).toBe(true);
    expect(isLegacyTransientNote('⚠ 跳过历史图片转写失败：vision busy')).toBe(true);
    expect(isLegacyTransientNote('⚠ 切换模型失败（gpt-5）：model not available')).toBe(true);
    expect(isLegacyTransientNote('⚠ 设置子代理模型失败（reviewer）：engine-scoped')).toBe(true);
    expect(isLegacyTransientNote('该引擎的子代理模型是引擎级设置，请在设置页「子代理角色」中修改')).toBe(true);
    expect(isLegacyTransientNote('⚠ 切换权限模式失败：mode rejected')).toBe(true);
    expect(isLegacyTransientNote('⚠ 切换计划模式失败：plan rejected')).toBe(true);
    expect(isLegacyTransientNote('⚠ Goal 操作失败：goal busy')).toBe(true);
  });

  it('命中导出回执前缀（成功与失败两条）', () => {
    expect(isLegacyTransientNote('已导出到：D:/tmp/chat.md')).toBe(true);
    expect(isLegacyTransientNote('日志包已导出到：D:/tmp/logs.zip')).toBe(true);
    expect(isLegacyTransientNote('导出失败：磁盘已满')).toBe(true);
  });

  it('命中英文版瞬态前缀', () => {
    expect(isLegacyTransientNote('⚠ Cancel failed: engine refused')).toBe(true);
    expect(isLegacyTransientNote('⚠ Undo failed: disk exploded')).toBe(true);
    expect(isLegacyTransientNote('⚠ Failed to skip history image transcription: vision busy')).toBe(true);
    expect(isLegacyTransientNote('⚠ Goal control failed: goal busy')).toBe(true);
    expect(isLegacyTransientNote('Exported to: /tmp/chat.md')).toBe(true);
    expect(isLegacyTransientNote('Log bundle exported to: /tmp/logs.zip')).toBe(true);
    expect(isLegacyTransientNote('Export failed: disk full')).toBe(true);
    expect(isLegacyTransientNote('⚠️ Context compaction is not supported by this engine')).toBe(true);
  });

  it('★ 压缩失败的「⚠️ + 主进程错误原文」历史形态一律剥离（引擎名与文案均可变）', () => {
    // 旧实现把 compact 的拒绝原文原样附在 `⚠️ ` 后，实际落盘过的形态：
    // 主进程自产两条（引擎名可变）+ dsh 的 preset 差异与引擎拒绝原文（全英文/中文不定）。
    expect(isLegacyTransientNote('⚠️ 引擎 omp 不支持上下文压缩')).toBe(true);
    expect(isLegacyTransientNote('⚠️ 引擎 kimi 不支持上下文压缩')).toBe(true);
    expect(isLegacyTransientNote('⚠️ 压缩已在进行中，请等它完成')).toBe(true);
    expect(isLegacyTransientNote('⚠️ 当前 dsh 模式未挂载 /compact（极简模式不含上下文压缩）')).toBe(true);
    expect(isLegacyTransientNote('⚠️ This dsh mode has no /compact mounted (minimal does not include compaction)')).toBe(true);
    expect(isLegacyTransientNote('⚠️ Compaction is unavailable because this process has an active compaction, or the agent is not idle.')).toBe(true);
    // 裸 VS16 前缀的边界：单码位 `⚠ `（会话事实公告的码位）绝不能被顺带命中。
    expect(isLegacyTransientNote('⚠ omp 未能恢复自己的会话记录，已按新会话继续')).toBe(false);
  });

  it('★ 保留面：会话事实类公告绝不可剥离（赛马交付 / 自动切号 / 上下文降级披露）', () => {
    expect(isLegacyTransientNote('赛马成果已人工放行交付（最终方案 v1）。')).toBe(false);
    expect(isLegacyTransientNote('Race results delivered via manual override (final plan v1).')).toBe(false);
    expect(isLegacyTransientNote('🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…')).toBe(false);
    expect(isLegacyTransientNote('🔀 额度将尽（剩余低于阈值 5小时10%/7天20%），已自动切换账号：a → b')).toBe(false);
    expect(isLegacyTransientNote('⚠ 自动切号频率过高，已暂停自动切号，请手动切换账号后重试。')).toBe(false);
    expect(isLegacyTransientNote('⚠ 导入池账号全部处于额度冷却期，已停止自动切号 —— 请等重置或手动选择账号。')).toBe(false);
    expect(isLegacyTransientNote('⚠ 上下文已满且自动压缩失败，排队消息未发送，请手动压缩后重试。')).toBe(false);
    expect(isLegacyTransientNote('⚠ omp 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：…')).toBe(false);
    expect(isLegacyTransientNote('后台任务已完成：运行测试')).toBe(false);
  });

  it('只匹配开头：用户正文引用这些句子不受影响', () => {
    expect(isLegacyTransientNote('帮我看看为什么显示 导出失败：磁盘已满 这条提示')).toBe(false);
    expect(isLegacyTransientNote('为什么会出现「切换模型失败」？')).toBe(false);
    expect(isLegacyTransientNote('')).toBe(false);
  });
});

describe('isLegacyStrippedNote（加载期剥离总判据）', () => {
  const MOUNTED =
    'xd://: mounted mcp__chrome_devtools_click, mcp__chrome_devtools_close_page, ' +
    'mcp__chrome_devtools_drag, mcp__chrome_devtools_emulate';

  it('★ 引擎内部工具面状态回显（omp xd://: mounted）纳入剥离 —— 历史 46 份残留自愈', () => {
    expect(isLegacyStrippedNote(MOUNTED)).toBe(true);
    expect(isLegacyStrippedNote('xd://: unmounted mcp__chrome_devtools_click')).toBe(true);
    // 三族合一：原有两族判据仍生效（防止 union 改动把旧族挤掉）。
    expect(isLegacyStrippedNote('在工作区内找不到文件: a.ts')).toBe(true);
    expect(isLegacyStrippedNote('⚠ 切换模型失败：model not available')).toBe(true);
  });

  it('保留面不变：会话事实类公告与普通系统公告不剥离', () => {
    expect(isLegacyStrippedNote('赛马成果已人工放行交付（最终方案 v1）。')).toBe(false);
    expect(isLegacyStrippedNote('🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…')).toBe(false);
    expect(isLegacyStrippedNote('⚠ 上下文已满且自动压缩失败，排队消息未发送，请手动压缩后重试。')).toBe(false);
    expect(isLegacyStrippedNote('后台任务已完成：运行测试')).toBe(false);
    // 用户正文引用这条公告（不在开头）不受影响。
    expect(isLegacyStrippedNote(`请解释 ${MOUNTED} 是什么意思`)).toBe(false);
    expect(isLegacyStrippedNote('')).toBe(false);
  });
});
