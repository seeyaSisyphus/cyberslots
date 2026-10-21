/**
 * mdFence 事故固件（形态 E：粘在正文行尾的开栏，唯一真源）。
 *
 * 事故现场：会话 `5a704743-8b5b-4822-8fbb-de3f4ef18562`（omp + gemini-3.8-flash，
 * 2026-10-18），手机端「历史对话的显示」截图。模型把 16 处开栏粘在叙述行尾
 * （`Let's verify git status after commit:```cmd`）。CommonMark 不认这种开栏，
 * 紧随的裸闭栏被当成新开栏 → 全文配对整体错位一格，最终把「提交报告」整段
 * 吞进代码块（`analyzeFences` 显示 1095–1157 成一个块）。
 *
 * 本固件是**结构等价的脱敏节选**（保留事故的粘尾开栏 / 裸闭栏 / 输出块 /
 * 报告标题与列表 / 列表内缩进代码块；不含真实提交 SHA、邮箱与仓库内容），
 * 用于钉死「拆分粘尾开栏后报告必须回到正文」这一行为。原消息的逐字节原文
 * 已在会话库复核，修复前后的 `analyzeFences` 结果记录于测试断言。
 *
 * 结构（与事故局部逐行同构）：
 *   粘尾开栏 → 命令 → 裸闭栏 → 裸开栏 → 输出 → 裸闭栏 → 报告 → 列表内代码块
 * 修复前：粘尾开栏不可见 → 第一个裸闭栏被当开栏，配对整体错位 → 报告被吞。
 * 修复后：粘尾开栏拆成两行 → 每个裸围栏回到原本的开/闭角色 → 报告回到正文。
 */

export const MD_FENCE_GLUED_INCIDENT_TEXT: string = [
  "Let's verify git status after commit:```cmd",
  'bash command="git status"',
  '```',
  '```',
  'On branch main',
  'Changes not staged for commit:',
  '\tmodified:   src/shared/types.ts',
  '',
  'Untracked files:',
  '\tsrc/shared/new.ts',
  '```',
  'The commit is clean, unaffected files are untouched.',
  '',
  'Now provide the final evidence-backed report to the user.',
  '',
  '---',
  '',
  '### 一、文档维护与规范沉淀',
  '',
  '1. **功能列表总文档**（`docs/features/index.md`）：',
  '   - 顶部追加本次条目。',
  '2. **变更记录**（`docs/features/00-changelog.md`）：',
  '   - 平行追加。',
  '',
  '### 三、Git 提交记录（并发安全）',
  '',
  '- **提交文件集（16 个）**：',
  '  ```text',
  '  AGENTS.md',
  '  docs/features/index.md',
  '  src/shared/types.ts',
  '  ```',
].join('\n');

/** 报告首行（修复前被吞进代码块，修复后必须回到正文）。 */
export const MD_FENCE_GLUED_INCIDENT_REPORT_LINE = 'The commit is clean, unaffected files are untouched.';
