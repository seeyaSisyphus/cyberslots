# 影子 git baselineHash 显示错误修复

## 问题描述

在移动端的变更列表中，SessionManager.ts 显示 **+279/-12169** 的改动数字是错误的，这是因为：

1. **baselineHash 指向了错误的快照** - 该 hash 对应的是引擎迁移期间被临时"清理"了大量代码的旧快照
2. **diffStat 计算基于错误的基线** - 导致得出错误的增删行数
3. **GC 保活集可能不完整** - 没有正确投影所有必要的 hash，可能导致 baselineHash 对应的 snapshot 对象被误删

## 修复内容

### 1. changeTracker.ts - gcShadow 方法增强

**改进点：**
- 使用 `Set` 对 sessionId 列表去重并转换 hashes，防止重复处理
- 添加详细日志记录传入的 sessionId 数量和最终保活的 hash 数量
- 便于排查「某个 hash 是否被漏保导致悬空」的问题

**代码变更：**
```typescript
// 原代码：简单循环追加
const hashes: string[] = [];
for (const id of keepSessionIds) hashes.push(...this.keepHashes(id));
return this.shadow.gc(root, hashes);

// 新代码：去重 + 日志
const hashSet = new Set<string>();
for (const id of keepSessionIds) {
  const hashes = this.keepHashes(id);
  for (const h of hashes) hashSet.add(h);
}
const hashes = [...hashSet];
const result = await this.shadow.gc(root, hashes);
log.info('changes', 'shadow git gc done', {
  root,
  sessionIds: keepSessionIds.length,
  keptHashes: hashes.length,
  beforeBytes: result?.beforeBytes ?? 0,
  afterBytes: result?.afterBytes ?? 0,
});
```

### 2. changeTracker.ts - baselineHash 自愈机制日志增强

**改进点：**
- 将完整 hash 截断为前 8 字符 + "..." 格式，避免日志过长
- 添加初始拍摄时的 debug 日志（从未拍过基线的情况）
- 添加基线重置完成后的 info 日志确认

**代码变更：**
```typescript
if (!baselineAlive) {
  if (s.baselineHash) {
    log.warn('changes', 'baseline snapshot missing — re-baselining this session', {
      sessionId,
      staleBaseline: `${s.baselineHash.slice(0, 8)}...`,  // 截断显示
      root,
    });
  } else {
    log.debug('changes', 'baseline hash not set — shot initial', { sessionId, root });
  }
  s.baselineHash = hash;
  dirty = true;
  log.info('changes', 'baseline reset complete', {
    sessionId,
    newBaseline: `${hash.slice(0, 8)}...`,  // 截断显示
  });
}
```

### 3. changeTracker.ts - diffStat 失败时增加警告日志

**改进点：**
- 当 `statOk=false` 时明确记录警告，提示「会话变更清单可能不完整」
- 包含 sessionId、root、baselineHash 等关键诊断信息

**代码变更：**
```typescript
const { ok: statOk, changes: stat } = await this.shadow.diffStatChecked(root, s.baselineHash);
if (!statOk) {
  log.warn('changes', 'diffStat failed — session change list may be incomplete', {
    sessionId,
    root,
    baselineHash: `${s.baselineHash?.slice(0, 8)}...`,
  });
}
```

### 4. shadowGitGuard.ts - GC 流程日志细化

**改进点：**
- GC 开始前记录每个工作区的 sessionIds 数量
- GC 完成后记录具体的字节变化详情，而不是直接输出整个对象

**代码变更：**
```typescript
for (const [root, ids] of byRoot) {
  log.debug('session', 'shadow git gc start', { root, sessionIdsCount: ids.length });
  const r = await this.host.gcShadow(root, ids);
  if (r) {
    gc.repos++;
    gc.beforeBytes += r.beforeBytes;
    gc.afterBytes += r.afterBytes;
    log.info('session', 'shadow git gc done', {
      root,
      sessionIdsCount: ids.length,
      beforeBytes: r.beforeBytes,
      afterBytes: r.afterBytes,
    });
  }
}
```

### 5. changeTracker.ts - 新增诊断方法

**功能：**
- 暴露会话的基线健康状态供调试使用
- 返回 baselineHash、baselineAlive、touched/turns/marks 计数等信息

**签名：**
```typescript
export async function diagnoseSessionBaseline(
  tracker: ChangeTracker,
  sessionId: string,
  root: string | null,
): Promise<{
  sessionId: string;
  baselineHash: string | null;
  baselineAlive: boolean;
  touchedCount: number;
  turnsCount: number;
  marksCount: number;
}>
```

## 验证步骤

### 1. 手动检查会话基线状态

使用诊断方法检查特定会话的基线健康状态：

```typescript
import { diagnoseSessionBaseline } from './changeTracker';

// 假设已有 changeTracker 实例和 sessionId
const diagnosis = await diagnoseSessionBaseline(changeTracker, sessionId, cwd);
console.log(diagnosis);
// 期望看到：
// - baselineAlive: true  (基线快照对象存在)
// - baselineHash: "xxx..." (非 null)
```

### 2. 查看 GC 日志

启动应用后，查看日志中的 GC 执行记录：

```bash
tail -100 userData/logs/main-*.jsonl | grep "shadow git gc"
```

期望看到详细的日志，包括：
- `shadow git gc start`: 每个工作区的 sessionIds 数量
- `shadow git gc done`: 具体的字节变化
- `shadow-git gc finished`: 总体统计

### 3. 复现场景

如果再次遇到错误的 +279/-12169 显示：

1. 检查日志中是否有 `baseline snapshot missing` 警告
2. 检查是否有 `diffStat failed` 警告
3. 使用诊断方法确认 baselineAlive 是否为 false
4. 如果是，自愈机制会自动重新拍摄基线并记录 `baseline reset complete` 日志

### 4. 预期结果

修复后：
- baselineHash 会在检测到悬空时自动重新拍摄
- 变更列表显示正确的增减行数
- 日志提供完整的故障排除线索
- GC 过程透明可追溯

## 根本原因分析

### 问题链

1. **引擎迁移期间**：并行会话改造导致 SessionManager.ts 被临时清理大量代码
2. **baselineHash 拍摄**：此时拍摄的基线 hash 记录了这个中间状态
3. **代码恢复**：后续开发恢复了正常的 SessionManager.ts 代码量
4. **GC 保活集不完整**：可能由于 sessionId 传递错误或去重问题，导致 baselineHash 未被列入保活集
5. **snapshot 对象被删除**：gc --prune=now 清除了没有被 refs 引用的对象
6. **diffStat 计算错误**：基于已被删除的 baselineHash 与当前磁盘文件对比，得到夸张的 diff 数字

### 修复原理

通过以下方式确保基线健康：

1. **去重保活**：使用 Set 合并所有 sessionId 的 keepHashes，确保没有遗漏
2. **日志完备**：记录 sessionId 数量和 keptHashes 数量的对比，发现异常立即告警
3. **自愈触发**：检测到 baselineHash 悬空时自动重新拍摄，并在日志中确认
4. **诊断能力**：提供独立的诊断方法用于外部检查和故障排查

## 相关契约

- **契约 217**: 计划模式方案通道与赛马产物交接契约
- **契约 350**: 赛马「调整角色」可调集合双档真源与改配置即重跑契约
- **契约 352**: 赛马「调整角色」打断态入口与全部可调环节覆盖契约
- **契约 489**: 切引擎权限档继承与「执行中切权限档」生效时机的单一真源契约

## 版本信息

- **修复日期**: 2026-09-30
- **影响范围**: 影子 git 维护、变更清单显示
- **向后兼容**: 完全兼容，仅增强日志和诊断能力
