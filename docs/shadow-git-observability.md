# ShadowGit Observability Guide

影子 git 可观测性系统设计文档 — **精准诊断 / 性能分析 / 故障回溯** 的完整指南。

## 一、架构概览

```
┌─────────────────────────────────────────────────┐
│  Core Domain (shadowGit.ts)                      │
│  - snapshot()                                    │
│  - diffStat()                                    │
│  - gc()                                          │
│  ↓ emitEvent                                      │
├─────────────────────────────────────────────────┤
│  Observability Layer (shadowGitObserver.ts)      │
│  ├─ EventHub (EventEmitter)                      │
│  ├─ JsonlLogger (JSONL file writer)             │
│  └─ PerformanceMonitor (periodic summary)        │
│         ↓ subscribe                               │
├─────────────────────────────────────────────────┤
│  Export Channels                                 │
│  ├─ userData/logs/shadow-git-YYYY-MM-DD.jsonl   │
│  └─ Console log.info/warn/error                 │
└─────────────────────────────────────────────────┘
```

### 核心原则

1. **零侵入**：核心层只 `emitEvent`，不写日志
2. **Trace 贯穿**：每个操作都有 `traceId`，可跨方法追踪
3. **结构化数据**：所有日志都是 JSON 对象，便于 grep/查询
4. **高内聚**：所有 observability 逻辑集中在 `shadowGitObserver.ts`

---

## 二、事件类型定义

### 2.1 SnapshotEvent（快照）

```typescript
{
  scope: 'snapshot';
  phase: 'init' | 'assess' | 'add' | 'writeTree' | 'checkSize';
  hash?: string;          // writeTree 成功后产出
  files?: number;         // assess 阶段统计的文件数
  bytes?: number;         // assess 阶段统计的字节数
  error?: string;         // 失败原因
}
```

**典型场景**：
- `init→assess→add→writeTree` → 成功完成一次快照
- `assess→error` → 规模超限拒绝

### 2.2 DiffEvent（差异计算）

```typescript
{
  scope: 'diff';
  phase: 'diffStat' | 'diffNames' | 'merge3' | 'revert';
  baselineHash?: string;  // 基线 hash（前 8 字符）
  paths?: number;         // 路径限制数量
  resultsCount?: number;  // 返回的差异文件数
  ok?: boolean;           // 是否可信
  durationMs?: number;    // 耗时
}
```**：
- `diffStat(ok=false)` → 基线悬空或 git 失败
- `revert(durationMs > 5000)` → 慢查询预警

### 2.3 GcEvent（垃圾回收）

```typescript
{
  scope: 'gc';
  phase: 'projectRefs' | 'createRefs' | 'prune' | 'finish';
  keptRefs?: number;              // 保活的 ref 数量
  beforeBytes?: number;           // GC 前大小
  afterBytes?: number;            // GC 后大小
  skippedHashes?: string[];       // 跳过的 hash（格式错误/悬空）
  error?: string;                 // 失败详情
}
```

**典型场景**：
- `projectRefs→createRefs(skippedHashes=[...])` → 检查哪些 hash 被跳过
- `prune(error="fatal: cannot lock ref")` → GC 失败

### 2.4 RefuseEvent（容量闸门）

```typescript
{
  scope: 'refuse';
  phase: 'ensure' | 'assess';
  reason: 'drive-root' | 'too-large' | 'repo-too-large' | 'scan-timeout';
  files?: number;
  bytes?: number;
  destroyed?: boolean;    // true = destructive refusal（destroy repo）
}
```

**典型场景**：
- `refuse(reason="drive-root", destroyed=true)` → 整盘 cwd 销毁仓库
- `refuse(reason="scan-timeout", destroyed=false)` → 超时保库

### 2.5 HealEvent（基线自愈）

```typescript
{
  scope: 'heal';
  phase: 'detect' | 'reset';
  staleBaseline?: string;   // 旧基线 hash（前 8 字符）
  newBaseline?: string;     // 新基线 hash
  error?: string;
}
```

**典型场景**：
- `heal(detect→staleBaseline!=null)` → 发现悬空
- `heal(reset→newBaseline!=null)` → 重拍成功

### 2.6 MaintainEvent（周期性维护）

```typescript
{
  scope: 'maintain';
  phase: 'startup' | 'clean' | 'gc';
  sessionIdsCount?: number;     // 处理的会话数
  reposProcessed?: number;      // GC 处理的仓库数
  freedBytes?: number;          // 释放字节数
  durationMs?: number;          // 总耗时
}
```

**典型场景**：
- `startup(durationMs > 30000)` → 启动 GC 超 30 秒，需要优化
- `clean(freedBytes > 100MB)` → 孤儿清扫释放大量空间

---

## 三、日志文件格式

### 3.1 JSONL 输出

**路径**：`userData/logs/shadow-git-YYYY-MM-DD.jsonl`

**示例**：
```json
{"ts":1735689600000,"traceId":"a1b2c3d4e5f6g7h8","root":"proj","scope":"gc","phase":"projectRefs","status":"start"}
{"ts":1735689600100,"traceId":"a1b2c3d4e5f6g7h8","root":"proj","scope":"gc","phase":"createRefs","status":"warn","keptRefs":15,"skippedCount":2,"skippedHashes":["abc12345... (invalid format)","def67890... (non-existent)"]}
{"ts":1735689600500,"traceId":"a1b2c3d4e5f6g7h8","root":"proj","scope":"gc","phase":"finish","status":"success","keptRefs":15,"beforeBytes":104857600,"afterBytes":52428800}
{"ts":1735689602000,"traceId":"h9i0j1k2l3m4n5o6","root":"proj","scope":"heal","phase":"reset","status":"success","staleBaseline":"abcd1234...","newBaseline":"efgh5678..."}
```

**字段说明**：
- `ts`: Unix 毫秒时间戳
- `traceId`: 16 字符短 ID（MD5 截取），用于关联同一操作的所有事件（`withTracing` 把本次 traceId 传给回调，内部分段事件共用同一 ID）
- `root`: 工作区 basename（脱敏处理）
- `scope`: `snapshot/diff/gc/refuse/heal/maintain`
- `phase`: 子阶段标识
- `status`: `start/success/error/warn`
- 明细字段走**显式白名单**（`durationMs / hash / files / bytes / baselineHash / paths / resultsCount / ok / keptRefs / beforeBytes / afterBytes / skippedHashes / skippedCount / reason / destroyed / staleBaseline / newBaseline / sessionIdsCount / reposProcessed / freedBytes / error`）；缺席/空值/空数组**整键省略**；`skippedHashes` 只留前 20 条样本（总数看 `skippedCount`）。

> **采样闸（重要）**：`scope=diff` 是高频轮询路径。**只落**「失败（`ok=false` / `status=error`）或耗时 ≥ 2000ms」的样本；`start` 与快速成功只进内存指标（每 5 分钟一条 `performance summary`）。所以「日志里没有 diff 事件」是正常现象，不等于 diffStat 没跑。

---

## 四、使用姿势

### 4.1 实时查日志

```bash
# 查看今天所有 shadow git 日志
tail -f ~/Library/Application\ Support/CyberSlots/logs/shadow-git-*.jsonl

# 只看 GC 相关事件
grep '"scope":"gc"' ~/Library/Application\ Support/CyberSlots/logs/shadow-git-*.jsonl

# 只看错误事件
grep '"status":"error"' ~/Library/Application\ Support/CyberSlots/logs/shadow-git-*.jsonl
```

### 4.2 Trace 链路追踪

**场景**：发现 SessionManager.ts 显示 +279/-12169 行改动异常，需要追溯整个生命周期。

```bash
# Step 1: 找到最近的 baseline reset 事件
grep '"scope":"heal"' logs/shadow-git-2025-01-01.jsonl | jq '.[] | select(.phase=="reset")'

# 输出：
# {"ts":1735689600000,"traceId":"abc123","root":"proj","scope":"heal","phase":"reset","staleBaseline":"abcd1234","newBaseline":"efgh5678"}
# traceId = abc123

# Step 2: 用 traceId 查找该次操作的所有事件
grep "abc123" logs/shadow-git-2025-01-01.jsonl

# 输出完整链路：
# 1. snapshot start (10:00:00)
# 2. assess success, files=10115, bytes=210MB
# 3. add success
# 4. writeTree success, hash=abcd1234...
# 5. ... (其他中间事件)
# 6. heal detect staleBaseline=abcd1234
# 7. heal reset newBaseline=efgh5678
```

### 4.3 性能分析

```bash
# 查看 GC 各阶段的耗时分布
cat logs/shadow-git-*.jsonl | \
  jq -s '[.[] | select(.scope=="gc" and .durationMs)] | group_by(.phase) | map({phase: .[0].phase, avg: (map(.durationMs) | add / length), max: (map(.durationMs) | max)})'

# 输出示例：
# [
#   {"phase":"projectRefs","avg":15.2,"max":45.3},
#   {"phase":"createRefs","avg":120.5,"max":350.2},
#   {"phase":"prune","avg":5200.1,"max":15000.8}  ← prune 是瓶颈
# ]
```

### 4.4 故障诊断

**问题**：baselineHash 频繁悬空，猜测是 GC 误删。

```bash
# Step 1: 统计所有 skippedHashes
cat logs/shadow-git-*.jsonl | \
  jq -s '[.[] | select(.scope=="gc" and .skippedCount>0)] | map({traceId, skippedCount, skippedExamples})'

# Step 2: 检查是否有相同的 hash 反复被 skip
cat logs/shadow-git-*.jsonl | \
  jq -r '.[] | select(.scope=="gc" and .skippedExamples) | .skippedExamples[]' | \
  sort | uniq -c | sort -rn | head -20

# 如果发现某个 hash 多次出现在 skippedExamples 中，说明它一直被误判为"非存在"
```

**解决方案**：检查 `keepHashes()` 逻辑是否正确投影了该 hash，或者 cat-file 验证是否因权限问题失败。

### 4.5 Metrics 汇总

Node.js 脚本获取实时指标：

```javascript
// check-shadow-metrics.mjs
import { readFileSync } from 'fs';
import { join } from 'path';

const userDataDir = process.env.APPDATA || '~/.config/CyberSlots';
const logFiles = await glob(join(userDataDir, 'logs/shadow-git-*.jsonl'));

let totalOps = 0, errorsByPhase = {}, durationsByPhase = {};

for (const file of logFiles) {
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  for (const line of lines) {
    const event = JSON.parse(line);
    totalOps++;
    
    if (event.status === 'error') {
      errorsByPhase[event.phase] = (errorsByPhase[event.phase] || 0) + 1;
    }
    
    if (event.durationMs !== undefined) {
      durationsByPhase[event.phase] = (durationsByPhase[event.phase] || [])
        .push(event.durationMs);
    }
  }
}

console.log('=== Shadow Git Summary ===');
console.log(`Total operations: ${totalOps}`);
console.log(`Errors by phase:`, errorsByPhase);
console.log(`Avg durations:`, Object.fromEntries(
  Object.entries(durationsByPhase).map(([k, v]) => [k, (v.reduce((a,b)=>a+b)/v.length).toFixed(2)])
));
```

---

## 五、关键观察点

### 5.1 Baseline 健康度

**正常**：
- `heal` 事件偶尔出现（几个月一次，对应误删恢复）
- `gc finish.keptRefs` ≥ `session count`

**异常信号**：
- `heal detect` 频繁出现（每天多次）→ baseline 持续悬空
- `gc skippedHashes` 中有活跃会话的 baseline → 保活集不完整
- `diffStat ok=false` 持续 → 基线彻底损坏

### 5.2 GC 有效性

**正常**：
- `gc.beforeBytes - gc.afterBytes` ≈ 10-50% 压缩率
- `gc keptRefs` = 请求的 hash 数（无 skip）

**异常信号**：
- `freedBytes ≈ 0` → GC 无效（可能 repo 已经很小）
- `skippedCount > 0` 且不是格式错误 → 可能有 hash 未被正确投影

### 5.3 性能基线

**典型耗时**（基于 200KB repo）：
- `snapshot.assess`: 100-500ms
- `snapshot.writeTree`: <10ms
- `diffStat`: 200-2000ms（取决于 touched 文件数）
- `gc.createRefs`: 50-200ms
- `gc.prune`: 500-5000ms

**阈值告警**：
- 任何 `phase.durationMs > 10000` → 关注
- `maintain.durationMs > 30000` → 启动过慢

---

## 六、问题排查清单

### 6.1 变更列表显示异常（如 +279/-12169）

**排查步骤**：

1. **检查 heal 事件**
   ```bash
   grep '"scope":"heal"' logs/shadow-git-*.jsonl | \
     jq '.[] | select(.staleBaseline)' 
   ```
   - 如果没有输出 → baseline 从未悬空，可能是 diff 口径问题
   - 如果有输出 → 记录 `staleBaseline` 和 `newBaseline`

2. **用 traceId 追溯该次 reset**
   ```bash
   TRACE_ID=<from-step-1>
   grep "$TRACE_ID" logs/shadow-git-*.jsonl | jq '.'
   ```
   - 检查是否有 `gc skippedHashes` 中包含原 baseline
   - 检查是否有 `diffStat ok=false`

3. **检查 keepHashes 完整性**
   ```bash
   # 在代码中临时添加日志输出：
   console.log('gcShadow keepSessionIds:', ids);
   console.log('all hashes:', ids.flatMap(id => keepHashes(id)));
   ```
   - 对比 `keptRefs` 数量 vs 会话数

### 6.2 影子仓库被误删

**排查步骤**：

1. **检查 refuse 事件中的 destroyed 标志**
   ```bash
   grep '"scope":"refuse".*"destroyed":true' logs/shadow-git-*.jsonl
   ```
   - 如果频繁出现 → 容量设置过低或存在异常大工作区

2. **检查 scan-timeout 冷却期**
   ```bash
   grep '"reason":"scan-timeout"' logs/shadow-git-*.jsonl | \
     jq -s 'group_by(.root) | map({root: .[0].root, count: length, avgTs: (map(.ts) | add / length)})'
   ```
   - 某个 root 频繁超时 → 可能需要提高 ASSESS_TIMEOUT_MS

### 6.3 GC 压缩无效

**排查步骤**：

1. **检查 keptRefs 与请求量**
   ```bash
   grep '"phase":"createRefs"' logs/shadow-git-*.jsonl | \
     jq '{kept: .keptRefs, skipped: .skippedCount}' | \
     group_by(null) | map({total: length, avgKept: (map(.kept) | add / length)})
   ```
   - `avgKept << total` → 大量 hash 被跳过

2. **检查 repo 状态**
   ```bash
   # 手动检查 shadow git repo 大小
   du -sh ~/Library/Application\ Support/CyberSlots/shadow-git/*
   ```
   - 如果 repo 本来就很小的 (<50MB)，GC 效果会不明显

---

## 七、扩展建议

### 7.1 远程监控集成

可以扩展 `JsonlLogger` 支持同时写入远程服务：

```typescript
class RemoteLogger extends EventEmitter {
  async write(event: ShadowGitAllEvent): Promise<void> {
    // 发送到 SLS / CloudWatch / ELK
    await fetch('https://your-logging-service.com/log', {
      method: 'POST',
      body: JSON.stringify(event),
    });
  }
}

// 注册多个观察者
shadowEventBus.on('shadow-git-event', (event) => {
  jsonlLogger.write(event);
  remoteLogger.write(event);
});
```

### 7.2 Prometheus 指标导出

```typescript
class PrometheusExporter {
  private counter = new PrometheusCounter({
    name: 'shadow_git_operations_total',
    help: 'Total shadow git operations',
    labelNames: ['scope', 'phase', 'status'],
  });

  onEvent(event: ShadowGitAllEvent): void {
    this.counter.inc({
      scope: event.scope,
      phase: event.phase,
      status: event.status,
    });
  }
}
```

### 7.3 可视化 Dashboards

配合 Grafana 做实时监控：
- 操作量 QPS
- 错误率趋势
- GC 压缩效率
- baseline 自愈频率

---

## 八、注意事项

1. **traceId 生成策略**：当前使用 `generateTraceId()`，生产环境建议使用 UUID v4 或 ULID
2. **日志轮转**：JSONL 文件每天一个，长期运行需配置 logrotate
3. **隐私保护**：root 字段已做 basename 脱敏，避免泄露完整路径
4. **性能开销**：observer 层异步写入，对主流程影响可忽略

---

## 九、附录：事件流程图

```mermaid
sequenceDiagram
    participant SM as SessionManager
    participant CT as ChangeTracker
    participant SG as ShadowGit
    participant OH as ObserverHub

    SM->>CT: onTurnStart(sessionId)
    CT->>SG: snapshot(root)
    SG->>OH: emitEvent(scope='snapshot', phase='init')
    SG->>OH: emitEvent(scope='snapshot', phase='assess')
    SG->>OH: emitEvent(scope='snapshot', phase='writeTree', hash=xxx)
    
    CT->>SG: diffStat(root, baselineHash)
    SG->>OH: emitEvent(scope='diff', phase='diffStat', ok=true/false)
    
    alt baseline 悬空
      SG->>OH: emitEvent(scope='heal', phase='detect', staleBaseline=yyy)
      CT->>SG: snapshot(root)  # 重拍
      SG->>OH: emitEvent(scope='heal', phase='reset', newBaseline=zzz)
    end
    
    SM->>SGC: ShadowGitGuard.run(mode='gc')
    SGC->>CT: gcShadow(root, sessionIds[])
    CT->>SG: gc(root, allKeepHashes[])
    SG->>OH: emitEvent(scope='gc', phase='projectRefs')
    SG->>OH: emitEvent(scope='gc', phase='createRefs', keptRefs=15, skippedCount=2)
    SG->>OH: emitEvent(scope='gc', phase='prune')
    SG->>OH: emitEvent(scope='gc', phase='finish', beforeBytes=100MB, afterBytes=50MB)
```

---

**最后更新**: 2026-01-01  
**维护者**: CyberSlots Team  
**版本**: v1.0
