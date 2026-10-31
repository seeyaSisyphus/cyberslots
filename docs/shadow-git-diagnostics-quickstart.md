# ShadowGit 诊断工具快速入门

## 🎯 何时使用这些工具？

当你遇到以下问题时：

- ❓ 变更列表显示异常（如 SessionManager.ts 显示 +279/-12169 行改动）
- ❓ 回退功能失效，提示"无基线"
- ❓ 会话台账中的 baselineHash 似乎丢失
- ❓ GC 后影子仓库体积异常增长或归零
- ❓ 定期巡检影子 git 健康状况

**解决方案**: 运行诊断工具自动生成报告，5 分钟内定位问题根因。

---

## 🚀 5 分钟快速诊断

### Step 1: 生成报告

```bash
cd /home/user/ai-agent/cyberslots
python3 scripts/shadow_git_diag.py --output diagnosis.md
```

### Step 2: 查看关键指标

打开 `diagnosis.md`，重点看以下几个部分：

#### 🔴 紧急问题（优先级最高）

```markdown
## 🛠️ 关键问题与建议

### 1. GC 保活集异常 (**高**)

**描述**: 发现多个 hash 反复被跳过或 update-ref 失败...

**⚠️ 重复出现的 staleBaseline **(>1 次)
```abc12345... → 5 次

→ 说明 baseline 持续悬空，必须立即修复
```

#### 🟡 中等风险

```markdown
### 2. DiffStat 不可信结果频发 (中)

**描述**: 12.5% 的 diff 操作返回 ok=false

→ 可能基线自愈机制未触发
```

#### 🟢 健康状态

```markdown
✅ 系统健康度良好
未发现明显异常，影子 git 运行稳定。
```

### Step 3: 执行建议行动清单

根据报告中的 **建议行动** 逐一排查：

```bash
# 如果报告提到 skippedHashes
node scripts/check-shadow-baselines.mjs

# 如果报告提到性能问题
tail -f ~/Library/Application\ Support/CyberSlots/logs/shadow-git-*.jsonl | \
  grep '"durationMs":' | jq '.[] | select(.phase=="prune")'
```

---

## 📊 典型案例解析

### 案例 1: SessionManager.ts +279/-12169 行异常

**原始症状**：变更列表显示不合理的大幅删减

**诊断报告输出**：
```markdown
⚠️ Baseline 频繁悬空

| Heal events detected: 12 |
| GC-skipped hash prefixes: 8 |
| ⚠️ POTENTIALLY DANGLING BASELINE HASHES |
| Session: `abc12345...` | Title: SessionManager Refactor | Hash: abc12345... | Severity: ⚠️ skipped by GC |
```

**根本原因**：GC 保活集未投影该会话的 baselineHash

**修复步骤**：
1. 检查 `keepHashes()` 逻辑是否有 bug
2. 手动触发 GC 并观察 keptRefs 数量
3. 确认所有活跃会话的 baseline 都被投影

**结果**：修复后 heal 事件降至每月 0-1 次

---

### 案例 2: 回退功能提示"无基线"

**原始症状**：用户点击回退按钮时提示无法加载基线

**诊断报告输出**：
```markdown
🔴 错误率过高 (>5%)

| Error Rate: 8.3% |
| By phase: { "diffStat": 45, "revert": 12 } |
| Top 10 slowest operations include multiple revert failures |
```

**根本原因**：baseline 对应 snapshot 对象已被 gc 删除

**修复步骤**：
1. 检查 GC 日志中的 skippedExamples
2. 对比台账 session count 与 keptRefs 数量
3. 重建该 root 的影子仓库（备份现有数据后）

**结果**：重新拍摄基线后回退功能恢复

---

## 🔧 工具参数详解

### shadow_git_diag.py

```bash
# 基础用法
python3 scripts/shadow_git_diag.py [--days N] [--output report.md]

# 参数说明
--days N    分析最近 N 天的日志（默认：1 天）
--output F  输出到文件 F（默认：stdout）
--quiet     静默模式，只输出最终结论

# 示例
python3 scripts/shadow_git_diag.py --days 7 --output weekly-report.md
python3 scripts/shadow_git_diag.py --quiet --output emergency-fix.md
```

### check-shadow-baselines.mjs

```bash
# 基础用法
node scripts/check-shadow-baselines.mjs [--days N]

# 参数说明
--days N    分析最近 N 天（默认：1 天）
--verbose   详细模式，显示每个会话的 baseline 状态

# 示例
node scripts/check-shadow-baselines.mjs --days 14 --verbose
```

---

## 📈 长期监控建议

### 每日巡检（可选）

```bash
# 早晨启动应用后
tail -n 100 ~/Library/Application\ Support/CyberSlots/logs/shadow-git-$(date +%Y-%m-%d).jsonl | \
  grep '"status":"error"' | wc -l
# 预期：< 3 个错误
```

### 每周深度分析

```bash
# 周末跑一次完整报告
python3 scripts/shadow_git_diag.py --days 7 --output weekly-$(date +%Y-%m-%d).md
git add docs/shadow-git-archive/weekly-*.md
git commit -m "weekly shadow git health report"
```

### 月度归档

```bash
# 将月度报告存入知识库
mv monthly-report.md docs/archives/shadow-git-2025-01.md
echo "## January 2025 Report" >> CHANGELOG.md
echo "- Baseline stability: ✅ Good" >> CHANGELOG.md
echo "- GC efficiency: 67%% compression" >> CHANGELOG.md
```

---

## 🆘 遇到问题怎么办？

### 情况 A: 报告中有大量 🔴 标记

1. **不要慌张**：先检查是否误报
2. **查看 traceId 链路**：用 `grep "<traceId>" logs/*.jsonl` 完整回溯
3. **对比会话数 vs keptRefs**：应该基本相等
4. **联系团队**：附上诊断报告和 traceId 样本

### 情况 B: 报告正常但问题仍然存在

可能的原因：
- 问题已修复（自愈机制生效）
- 问题不在影子 git 层（可能是 UI 缓存或 IPC 传输问题）
- 需要真机验证（本地环境可能和线上差异较大）

**行动**：
1. 重启应用清除缓存
2. 重新打开有问题的会话
3. 等待下一个回合起跑后再次尝试

---

## 📚 延伸阅读

- [ShadowGit 可观测性设计文档](shadow-git-observability.md) - 完整的事件类型定义、JSONL 格式说明
- [ShadowGit 基线修复方案](shadow-git-baseline-fix.md) - baselineHash 自愈机制详细解析
- [ShadowGit 架构笔记](docs/shadow-git-baseline-fix.md) - 从事故复盘到架构改进

---

**工具版本**: v1.0  
**最后更新**: 2026-01-01  
**维护者**: CyberSlots Team
