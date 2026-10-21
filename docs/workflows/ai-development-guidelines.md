# AI 协作开发工作流指南

## 目标

通过结构化门禁体系，**防止 AI 在开发新功能时破坏既有功能**,确保:
1. 共享层 (shared) 变化双端兼容
2. 引擎适配器接口变更无遗漏
3. 测试覆盖不降级
4. 改动范围符合预期

---

## 一、任务声明阶段

### 1.1 创建任务卡

```bash
# 运行命令自动生成任务声明文件
node scripts/scope-guard.mjs --init "Add dark mode toggle to settings"

# → 生成 .dev/scope-session-<uuid>.json
```

### 1.2 AI 行为规则

#### ✅ 允许操作
- 修改 `allowed` 数组中的文件
- 读取未声明的文件以理解上下文
- 提出 `allowed` 扩展请求 (需用户确认)

#### ❌ 禁止操作
- 直接修改超出 `allowed` 的文件
- 批量重构无关代码
- 删除「死代码」除非明确标记为清理任务

---

## 二、实施阶段

### 原则 1: Shared 为王

提取至 shared 层的函数必须双端复用:
```typescript
// src/shared/taskCardTitle.ts
export function buildTaskCardTitle(entry): string {
  return shellCommandTitle(entry.content.command) ?? entry.toolName;
}

// Desktop & Mobile both import from @shared
import { buildTaskCardTitle } from '@shared/taskCardTitle';
```

### 原则 2: 纯函数优先

Shared 层只包含纯函数 (无 React/DOM/Node.js 依赖)

### 原则 3: 显示层隔离

显示逻辑可在 shared 存在，但必须标注用途:
```typescript
/**
 * 转录呈现逻辑 (含显示层刀口).
 * ⚠️ 仅供渲染层 import: desktop/mobile
 */
export const SUBAGENT_TRANSCRIPT_WINDOW = 120;
```

---

## 三、验证阶段

### 自动化门禁链

```
① Pre-commit Gate
   - npm run lint
   - npm run typecheck (增量)
   - npm run scope:check

② CI Static Lane
   - full typecheck
   - engineParity matrix
   - hooks-guard

③ CI Behavior Lane
   - snapshot tests (replay)
   - smoke tests per adapter
   - coverage guard
```

### 验收检查清单

收尾前必跑:
```bash
npm run scope:check
npm run typecheck
npx vitest run <your-test-file>
git diff HEAD --name-only | grep -v '<your-change>'
```

---

## 四、风险场景与缓解

### 场景 1: Shared 层破坏移动端构建

**缓解:** pre-commit hook 检测 shared 修改并触发 mobile 构建验证

**AI 提示:** 
```
🔴 SHARED LAYER DETECTED

Changes detected in shared layer affect BOTH desktop and mobile!

Required: Run npm run build:mobile and verify success
```

### 场景 2: EngineAdapter 接口遗漏

**缓解措施:**
1. TypeScript 严格模式编译时校验
2. SessionManager 运行时探测所有能力面
3. AI review helper 分析接口变更并列出需要更新的适配器

### 场景 3: 测试覆盖率退化

**缓解:** 预检查覆盖率 delta，若低于 70% 则 AI 生成测试骨架

---

## 五、工具集

| 命令 | 用途 |
|------|------|
| `node scripts/scope-guard.mjs --init "msg"` | 创建任务声明 |
| `node scripts/ai-review-helper.mjs` | 分析差异与建议 |
| `npx cyber suggest-tests <file>` | 生成测试骨架 |
| `node scripts/check-cross-end-parity.sh` | 双端兼容性校验 |

---

*本文档同步 AGENTS.md → docs/agents/process.md*
