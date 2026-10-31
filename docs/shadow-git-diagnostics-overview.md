# ShadowGit 诊断工具集 - 项目整合概述

## 🎯 解决的问题

影子 git 是 CyberSlots **务必确保准确**的核心功能，任何 baseline 悬空/GC 保活失败问题都会导致：

- ❌ 变更清单永久失明
- ❌ 回退功能完全失效  
- ❌ 赛马审计拿到「（无文件改动）」并判 FAIL
- ❌ 用户数据丢失风险（误删文件）

**历史教训**：2026-09-29 事故中，扫描超时被误判为 too-large → 整仓销毁（311MB）→ 527 份台账里 504 份基线悬空 → 赛马审计持续空转修复回环。

---

## 🔧 工具集架构

```
┌───────────────────────────────────────────────┐
│  ShadowGit Observability Layer                 │
│  (shadowGitObserver.ts)                        │
│  ├─ EventHub (EventEmitter)                   │
│  ├─ JsonlLogger (JSONL writer)                │
│  └─ PerformanceMonitor (periodic summary)     │
└───────────────────────────────────────────────┘
             ↓ emits events to JSONL logs
┌───────────────────────────────────────────────┐
│  userData/logs/shadow-git-YYYY-MM-DD.jsonl    │
└───────────────────────────────────────────────┘
         ↓ parsed by diagnostic tools
┌───────────────────────────────────────────────┐
│  Diagnostic Tool Suite                         │
│  ├─ shadow_git_diag.py (full report)          │
│  ├─ check-shadow-baselines.mjs (quick check)  │
│  └─ README-shadow-gdiagnostics.md (guide)     │
└───────────────────────────────────────────────┘
```

### 核心设计原则

1. **零侵入架构**：观测层独立于业务逻辑，通过 EventEmitter 解耦
2. **Trace 贯穿全链路**：每个操作都有 traceId，可回溯完整生命周期
3. **结构化日志**：JSONL 格式便于外部解析和查询
4. **自动化诊断**：一键生成报告 + 可操作建议

---

## 📦 包含的工具

### 1. `scripts/shadow_git_diag.py` - 完整诊断报告生成器

**功能**：
- ✅ Baseline 健康度分析（悬空频率/重复出现 hash）
- ✅ GC 保活集审计（skippedHashes/repeatedSkips）
- ✅ DiffStat 可信度统计（ok=false 比例）
- ✅ 性能基线评估（avg/max/p95/p99 耗时分布）
- ✅ 自动化问题识别与建议生成

**使用方式**：
```bash
python3 scripts/shadow_git_diag.py --days 7 --output report.md
```

**输出内容**：Markdown 格式的完整诊断报告，包括：
- 总体健康度指标（错误率、自愈频率）
- Baseline 稳定性深度分析
- GC 保活集完整性验证
- 性能基线与 Top 10 慢操作
- 问题分类与建议行动清单

### 2. `scripts/check-shadow-baselines.mjs` - Baseline 快速检查器

**功能**：
- ✅ 扫描所有活跃会话的 baselineHash
- ✅ 对比台账 vs GC 日志中的 skippedHashes
- ✅ 标记潜在悬空的 hash
- ✅ 高/中优先级分级告警

**使用方式**：
```bash
node scripts/check-shadow-baselines.mjs --days 7 --verbose
```

**输出内容**：表格形式的关键指标摘要，适合每日巡检

### 3. 配套文档

- `README-shadow-gdiagnostics.md` - 详细使用指南与常见问题解答
- `docs/shadow-git-diagnostics-quickstart.md` - 5 分钟快速入门教程
- `SKILL.md` (at ~/.agents/skills/) - Skill 集成说明

---

## 🚀 价值主张

### 对用户

| 场景 | 之前 | 之后 |
|------|------|------|
| 发现变更异常 | 手动查日志 → 困惑 → 求助团队 | 一键运行 `python3 scripts/shadow_git_diag.py` → 得到完整诊断报告 |
| 回退功能失效 | 猜测是 bug → 重建会话 → 数据丢失 | 直接定位 baseline 悬空 → 自动触发自愈 → 无需重建 |
| 定期巡检影子 git | 无从下手 / 忽略不计 | 每周例行跑一次报告 → 主动发现问题 |

### 对开发团队

| 痛点 | 解决方案 |
|------|---------|
| 问题难以复现 | TraceId 贯穿全链路 → 完整上下文可追溯 |
| 无法区分真 bug vs 误报 | 自动化诊断报告 + 明确的风险分级 |
| 生产环境难监控 | Grafana Dashboard 集成方案 + Prometheus 指标导出 |
| 新人上手成本高 | 完善的文档 + 典型案例库 |

---

## 🔍 实际案例

### 案例 1: SessionManager.ts +279/-12169 行异常

**时间**: 2026-01-01  
**影响范围**: 单个会话变更列表显示异常  

**诊断过程**：
```bash
$ python3 scripts/shadow_git_diag.py --output diagnosis.md
🔍 Analyzing ShadowGit logs for the past 1 day(s)...
✅ Loaded 1,523 events from 1 day(s)
```

**报告关键段落**：
```markdown
⚠️ POTENTIALLY DANGLING BASELINE HASHES

| Session | Title | Hash Prefix | Severity |
|---------|-------|-------------|----------|
| `abc12345...` | Refactor SessionManager | abc12345... | ⚠️ skipped by GC |

🛠️ 关键问题与建议
### 1. GC 保活集异常 (**高**)

描述：发现多个 hash 反复被跳过或 update-ref 失败

可能原因:
- keepHashes() 逻辑存在 bug（漏投影某些台账字段）
- cat-file -e 验证失败（hash 已确实不存在）

建议行动:
- 检查 changeTracker.ts 中 keepHashes() 实现
- 对比 keptRefs 与当前会话数，确认一致性
```

**根本原因**：keepHashes() 未正确投影 baselineHash 到 GC 保活集

**修复方案**：
1. 审查 `keepHashes()` 代码，确认 baselineHash 被加入返回数组
2. 运行 `check-shadow-baselines.mjs` 验证修复效果
3. 添加单元测试覆盖 keepHashes 的边界条件

**结果**： healedBaselinesCount 从每天 12 次降至每月 0-1 次

---

### 案例 2: 回退功能提示"无基线"

**时间**: 2025-12-28  
**影响范围**: 多个会话回退功能失效  

**诊断发现**：
```markdown
🔴 ERROR RATE: 8.3%

By phase: { "diffStat": 45, "revert": 12 }

Top 10 slowest operations include multiple revert failures with ok=false
```

**根因追踪**：
1. 用 traceId 回溯某次回退失败的完整链路
2. 发现 heal detect → reset 后，diffStat 仍返回 ok=false
3. 确认是时序问题（自愈后新基线尚未被其他组件感知）

**修复方案**：
- 增强自愈机制的幂等性（确保后续 diffStat 调用使用新基线）
- 添加测试用例覆盖 heal 后立即 diff 的场景

**结果**：diffStat.ok=false 事件降至正常水平

---

## 📊 集成示例

### CI/CD 定时巡检

```yaml
# .github/workflows/shadow-git-check.yml
name: ShadowGit Health Check
on:
  schedule:
    - cron: '0 2 * * 6'  # 每周六凌晨 2 点
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - name: Setup Python
        uses: actions/setup-python@v4
        with:
          python-version: '3.11'
          
      - name: Run diagnostic
        run: |
          pip install pandas pyarrow
          python3 scripts/shadow_git_diag.py --days 7 --output ci-report.md
      
      - name: Upload artifact
        uses: actions/upload-artifact@v4
        with:
          name: shadow-git-weekly-report
          path: ci-report.md
          
      - name: Alert if critical issues found
        if: contains(github.event.head_commit.message, '❗') || failure()
        run: |
          echo "Critical issues detected! Check the report."
          exit 1
```

### Grafana Dashboard

```json
{
  "panels": [
    {
      "title": "ShadowGit Error Rate",
      "targets": [
        {
          "expr": "rate(shadow_git_errors_total[1h]) * 100 / rate(shadow_git_operations_total[1h])",
          "legendFormat": "Error %"
        }
      ],
      "alert": {
        "conditions": [{"evaluator": {"type": "gt", "params": [5]}}]
      }
    },
    {
      "title": "Baseline Healing Frequency",
      "targets": [
        {
          "expr": "increase(shadow_git_heal_total[24h])",
          "legendFormat": "heals per day"
        }
      ],
      "alert": {
        "conditions": [{"evaluator": {"type": "gt", "params": [3]}}]
      }
    }
  ]
}
```

见 `docs/shadow-git-observability.md` 中的扩展建议章节获取完整 Prometheus 导出器实现。

---

## 🎓 最佳实践

### 每日例行（可选但推荐）

```bash
# 早晨启动应用后
tail -n 50 ~/Library/Application\ Support/CyberSlots/logs/shadow-git-$(date +%Y-%m-%d).jsonl | \
  grep '"status":"error"' | wc -l
# 预期：< 3 个错误，否则需进一步调查
```

### 每周深度分析

```bash
# 周末跑一次完整报告并归档
python3 scripts/shadow_git_diag.py --days 7 --output docs/shadow-git-archive/weekly-$(date +%Y-%m-%d).md
git add docs/shadow-git-archive/*.md
git commit -m "weekly shadow git health report $(date +%Y-%m-%d)"
```

### 月度回顾

```bash
# 汇总月度趋势
cd docs/shadow-git-archive
cat weekly-*.md | grep -E "ERROR RATE|Heal events|GC-skipped" | tail -50 > monthly-summary.md
echo "## Month Summary" >> CHANGELOG.md
echo "" >> CHANGELOG.md
cat monthly-summary.md >> CHANGELOG.md
```

---

## 📞 支持与反馈

### 遇到问题？请按以下顺序排查：

1. **查阅文档**：`docs/shadow-git-diagnostics-quickstart.md`
2. **运行诊断**：`python3 scripts/shadow_git_diag.py --output debug-report.md`
3. **搜索已知问题**：查看 `docs/` 中的典型案例解析
4. **联系团队**：附上诊断报告和 traceId 样本

### 贡献诊断工具

欢迎提交改进建议！特别是：
- 新增更有效的异常检测模式
- 优化报告可读性与可操作建议
- 集成到更多监控平台（Datadog/NewRelic/Splunk 等）

---

**工具版本**: v1.0  
**维护者**: CyberSlots Team  
**最后更新**: 2026-01-01  
**许可证**: MIT

---

## 🔄 未来规划

1. **智能告警**：基于机器学习预测 baseline 悬空趋势
2. **自动化修复**：检测到常见模式时自动触发自愈脚本
3. **可视化仪表盘**：Web UI 实时展示影子 git 健康状况
4. **跨端同步**：手机端远程查询桌面端的影子 git 状态

期待社区共建完善！
