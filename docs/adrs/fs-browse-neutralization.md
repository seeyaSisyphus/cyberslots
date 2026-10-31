# ADR: fsBrowse 中性化迁移

**状态**: 进行中  
**日期**: 2026-10-30  
**负责人**: [架构组]

## 背景

`src/main/remote/fsBrowse.ts` 当前被两个地方引用：
1. `src/main/ipc.ts` - 桌面文件夹选择器
2. `src/main/remote/rpcHandler.ts` - 手机 RPC `fs.browse` 方法

这违反了核心原则：**桌面专属能力不应依赖 remote 模块**。

## 决策

我们将 `fsBrowse` 逻辑中性化，移至 `src/main/fs/browse.ts`，成为桌面 IPC 与手机 RPC 共享的公共文件服务。

## 设计要点

### 错误处理模式

**返回 `{ data, error? }` 而非抛错**，原因：

1. 调用方决定如何映射错误码（桌面可保留 `RemoteError`，手机同理）
2. 避免在共享层污染 `RemoteError` 类型
3. 测试更灵活（可直接检查返回值而非 mock 异常）

```typescript
interface FsListingError {
  code: 'invalid_params' | 'dir_not_found' | 'dir_unavailable';
  message: string;
}

export interface FsListing {
  path: string;
  dirs: Array<{ name: string; path: string; mtime?: number }>;
  parent?: string;
  truncated?: boolean;
}

export async function listDirs(input: string): Promise<FsListing & { error?: FsListingError }>
```

### Adapter 层职责

- **IPC handler**: 将 `{ error }` 转为 `RemoteError` 抛错
- **RPC handler**: 将 `{ error }` 转为 RPC 错误响应码 `-32602`

### 行为保证

1. Windows 盘符枚举正确性
2. Symlink/junction 跟随判断
3. SCAN_CAP (1000) 截断标记
4. null 字符路径拒绝

## 实施进度

- [x] Phase 1a.1: 创建 `src/main/fs/browse.ts`
- [x] Phase 1a.2: 修改 `ipc.ts` 导入
- [x] Phase 1a.3: 修改 `rpcHandler.ts` 导入
- [x] Phase 1a.5: 删除旧文件 `src/main/remote/fsBrowse.ts`
- [ ] Phase 1a.5: 新增测试文件 + 黄金 fixture 验证

## 验收标准

1. `npm run typecheck` 全绿
2. `src/main/fs/browse.test.ts` 通过率 100%
3. `scope:check` 无越界改动
4. Golden fixture: Windows 盘符枚举 / POSIX 根目录 / 错误码映射

## 后续工作

- Phase 1b: Composition 入口抽象
- Phase 1c: RemoteHost 订阅生命周期管理
- Phase 1d: desktop-only 构建 Profile

---

**相关 PR**: #TBD  
**Blocker**: None
