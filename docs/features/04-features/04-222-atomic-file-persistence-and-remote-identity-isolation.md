# 4.222 全应用状态落盘原子化与远程身份独立存储（atomicFile · ENOSPC 防截断 · settings 与 remote-identity.json 分离 · 损坏留证与启动告警 · 心跳降频 · 多链路分腿状态可视化 · 契约 160）

## 1. 概述与事故背景

在 2026-09-15 的实际运行中，系统曾遭遇一起由磁盘空间耗尽（ENOSPC）引发的严重连环故障：
1. **文件截断为 0 字节**：主进程此前普遍使用 Node.js 原生的 `writeFileSync` 进行 JSON 配置写盘。该 API 的底层机制是「先清空/截断文件，再向磁盘写入新数据」。当磁盘空间写满（`ENOSPC`）或写入中途遭遇突发中断时，数据写入失败，但文件已被截断为 0 字节或留下残缺的半截 JSON；
2. **启动静默回退与身份抹除**：当 `settings.json` 被破坏后，下次启动时 `JSON.parse` 失败，主进程此前直接在 catch 块中打印错误日志，并**静默回退使用默认配置覆盖原文件**。由于历史设计中将远程控制身份凭据（`hostId`、`hostSecretEncrypted`）和已配对设备台账（`devices`）混存在 `settings.json` 中，默认配置的回退导致系统身份被重置、设备台账被全量清空，所有手机端 PWA 凭据失效，全端直接失联；
3. **高频心跳加剧写满风险**：远程设备注册表（`deviceRegistry.ts`）此前每 60 秒便向磁盘执行一次心跳持久化（`touchLastSeen`），在多设备长周期连接场景下产生持续密集的磁盘 IO；
4. **落盘失败静默吞没**：持久化落盘失败此前仅通过 `log.warn` 打印日志，在磁盘写满的 45 分钟内连续发生了 304 次写入错误，但用户端无任何显式告警提示；
5. **多中继状态掩盖单腿故障**：设置页远程连接状态仅有粗暴的「已连接」与「未连接」二元状态。当局域网中继正常而云端 VPS 中继由于 Secret 失配报错 4003 时，整卡仍亮绿灯显示「已连接」，用户完全无法感知哪条链路出错。

为彻底根除此类存储单点故障与数据丢失风险，本项工作落地了全应用状态落盘原子化体系与远程身份独立存储架构，并沉淀为底层容灾工程契约。

---

## 2. 根因剖析与黄金判据

### 2.1 根因剖析

1. **写盘机制缺乏原子性保证**：Node.js 原生 `writeFileSync` 不是原子操作。没有采用「临时文件写完再 rename 覆盖」的经典 POSIX/Win32 原子写范式，系统在磁盘耗尽或断电时无法保证「要么成功要么保持旧版本」的容灾底线；
2. **关键身份与易变偏好耦合存储**：`settings.json` 同时承载了高频更新的界面偏好（窗口位置、缩放、主题、语言、模型默认值）与低频不可变的核心身份凭据（`hostId`、`hostSecretEncrypted`、配对设备列表）。偏好设置损坏连坐破坏核心身份，架构权责混淆；
3. **容错策略本末倒置（静默回退）**：配置文件损坏时，残存的磁盘碎片往往包含 99% 的有效 JSON 内容。缺乏损坏留证机制直接用默认配置覆盖原文件，彻底扼杀了事后人工恢复的可能；同时缺乏面向用户的一等告警；
4. **状态可观测性粗糙**：多中继并发场景下缺乏细粒度的分腿状态追踪，导致单腿鉴权失败时排查无门。

### 2.2 判据结论：功能设计遗漏与状态容灾架构加固

本项重构属于**功能设计遗漏与状态容灾架构加固**：
- 系统最初规划持久化存储与远程控制身份时，遗漏了针对底层操作系统 `ENOSPC` 异常、非原子截断破坏的防御设计；
- 将身份数据与偏好配置同库混排属架构设计遗漏；
- 通过补齐原子写基础库、身份隔离存储、损坏留证告警与多中继分腿监控，系统在底层存储与通信层面建立了完备的容灾闭环。

---

## 3. 关键架构与实现细节

### 3.1 原子写入与跨平台退避重试（`src/main/util/atomicFile.ts`）

新建原子写入工具模块 `src/main/util/atomicFile.ts`，提供 `writeFileAtomicSync` 与 `writeJsonAtomicSync`：

```ts
export function writeFileAtomicSync(file: string, data: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  // 必须与目标文件在同一目录下，保证处于同一物理卷以支持原子 rename
  const tmp = join(dir, `.${basename(file)}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmp, data, 'utf8');
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err; // ENOSPC 等写入失败在此截断，目标原文件未被触碰，保持 100% 完好
  }

  // Windows 下 tmp → 目标 的原子 rename 偶发 EPERM/EACCES/EBUSY（杀软/索引器瞬态占用）
  // 采用同步退避重试自愈（60ms, 180ms, 450ms, 1000ms）
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) sleepSync(delay);
    }
  }
  try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  throw lastErr;
}
```

- **同物理卷临时文件**：临时文件 `.filename.tmp-*` 紧邻目标文件生成，避免跨卷移动导致 `renameSync` 退化为非原子拷贝；
- **Windows 瞬态占用退避自愈**：利用 `Atomics.wait` 在 Node.js 主线程安全执行同步休眠，逐级按 60ms、180ms、450ms、1000ms 退避重试，有效吸收杀毒软件与 Windows Search 索引器的毫秒级句柄锁定；
- **全应用核心存储全面收敛**：全面替换以下模块的原生 `writeFileSync`，统一接入原子写保护：
  - `src/main/config/settings.ts`（偏好设置与远程身份）
  - `src/main/notify/NotificationCenter.ts`（通知中心记录）
  - `src/main/cron/CronService.ts`（定时任务与运行历史双文件）
  - `src/main/race/RaceManager.ts`（赛马配置与对局状态）
  - `src/main/remote/webPushService.ts`（Web Push 订阅凭据）
  - `src/main/config/dataDir.ts`（数据目录指针与迁移标记）
  - `src/main/trust/trustService.ts`（工作区信任目录台账）
  - `src/main/webbrowser/`（书签、URL 池、Chrome 导入历史、密码管理）
  - `src/main/computer/` 与 `src/main/vision/`（MCP HTTP 通信端点 `endpoint.json`）
  - `src/main/engine/documentFailureCache.ts`（文档附件处理失败负缓存）

### 3.2 损坏文件现场留证与启动主动告警（`atomicFile.ts` & `index.ts`）

为了杜绝「静默回退默认配置将损坏现场直接覆盖抹平」：
1. **自动创建留证副本（`retainCorruptCopy`）**：
   ```ts
   export function retainCorruptCopy(file: string): string | undefined {
     if (!existsSync(file)) return undefined;
     const dir = dirname(file);
     const stamp = formatTimestamp(new Date()); // yyyyMMdd-HHmmss
     const corruptPath = `${file}.corrupt-${stamp}`;
     try {
       copyFileSync(file, corruptPath);
       // 轮转清理：同目录最多保留最近 5 份 .corrupt-* 副本，防磁盘耗尽加剧
       sweepOldCorruptCopies(dir, basename(file));
       return corruptPath;
     } catch {
       return undefined;
     }
   }
   ```
2. **启动自检与一等通知卡（`src/main/index.ts`）**：
   - `SettingsStore` 维护 `corruptLoadInfo(): { settings: boolean; identity: boolean }`；
   - 主进程启动完成通知中心初始化后，立即执行主动检测：
     - 若 `settings.json` 损坏：弹出错误通知「设置文件已损坏，已从默认配置启动」，正文说明「损坏副本已保留为 `settings.json.corrupt-*` 供人工恢复。远程控制身份与已配对设备保存在独立的 `remote-identity.json`，不受本次损坏影响」；
     - 若 `remote-identity.json` 损坏：弹出错误通知「远程控制身份数据损坏」，正文明确指引「损坏副本已保留为 `remote-identity.json.corrupt-*`。请在设置页重新配置并重新配对手机」。

### 3.3 远程身份与偏好设置解耦隔离（`src/main/config/settings.ts`）

彻底重构 `SettingsStore` 内部架构，实现偏好与身份的物理文件解耦：
1. **独立存储文件**：远程身份（`hostId`、`hostSecretEncrypted`、`devices` 台账）迁移至专属文件 `userData/remote-identity.json`；
2. **读时自动合并，写时自动拆分**：
   - `get()` 读取时：若 `settings.json` 与 `remote-identity.json` 任一存在则自动在内存中组装完整的 `settings.remote` 对象；旧版迁移逻辑在检测到 `settings.json` 仍含身份字段时，自动一次性迁移写入 `remote-identity.json`，并在下次写盘时彻底剥离；
   - `set()` 写入时：拆解 `patch.remote`，身份字段通过 `writeJsonAtomicSync` 原子写盘至 `remote-identity.json`；偏好设置经 `persist()` 写盘 `settings.json` 时，通过落盘投影恒定将 `remote` 中的 `hostId`、`hostSecretEncrypted` 置空，`devices` 置空数组；
3. **防误抹防御闸门**：
   ```ts
   if (!hostId && !hostSecretEncrypted && devices.length === 0) {
     // 空身份 = 补丁不携带身份（或 sanitize 剥掉了非法身份）：自动回填当前持久化身份
     // 绝不把空身份当「清空身份」落盘 —— 彻底防止局部偏好更新误抹配对台账
     clean.remote = { ...clean.remote, ...prevId };
   }
   ```

### 3.4 远程设备心跳写降频（`src/main/remote/deviceRegistry.ts`）

- 此前逻辑：每次收到手机请求时调用 `touchLastSeen(deviceId)`，内部通过 60 秒定时器节流写盘；
- 优化加固：由于系统设定的设备信任宽限窗口长达 168 小时（7 天），60 秒落盘极其冗余；将持久化写盘节流周期大幅提升至 **1 小时**（`PERSIST_THROTTLE_MS = 60 * 60_000`）；
- 内存态实时维护 `lastSeenAt`，确保认证校验逻辑不受任何影响，同时将磁盘 IO 写入频率降低 98.3%。

### 3.5 ENOSPC 落盘失败一等告警出口（`atomicFile.ts`）

实现统一的落盘失败上报机制 `reportPersistError(scope, file, err)`：
- **错误分类与日志留痕**：详细记录失败文件路径、错误代码（`ENOSPC`、`EPERM` 等）与堆栈；
- **10 分钟防抖节流告警**：通过注入的 `PersistErrorNotifier` 向应用内通知中心派发系统级错误卡片。区分磁盘已满（「磁盘空间不足，配置无法保存」）与其他异常，避免短时间内大量刷屏打扰；
- **不打断应用主流程**：写入失败后不向上抛出异常崩溃主进程，内存中最新状态继续服务，等待磁盘空间清理后下一次自动收敛。

### 3.6 多中继链路分腿状态可视化与指引（`SettingsRemote.tsx`）

在桌面设置页的「远程控制」配置卡中重构中继状态看板：
1. **聚合状态升级为三态指示**：
   - 全链路连通：绿点「已连接」；
   - 部分连通：琥珀点「部分连接 (up/total)」，例如 `部分连接 (1/2)`；
   - 全部离线：灰点「未连接」；
2. **新增中继分腿清单（Relay Legs List）**：
   - 逐条展示主中继（VPS）、局域网中继（LAN Relay）以及多归额外中继；
   - 展示每条腿的连通圆点（绿/红/灰）、中继地址、重连尝试次数（如 `#3`）；
   - 当单腿异常时，直接在其下方渲染具体的错误信息（如 `host secret rejected (4003)`），彻底打破「聚合已连接掩盖单腿故障」的信息黑盒；
3. **Host Secret 变更服务端同步指引**：
   - 在 Host Secret 区域下方常驻警示文案：明确指出「Secret 变更后必须同步到 VPS 的 `/etc/relay.env`（`RELAY_HOST_SECRET`）并执行 `sudo systemctl restart relay`，否则桌面会被 relay 持续拒绝（`host secret rejected / 4003`）」，杜绝用户误以为程序缺陷。

---

## 4. 研发契约强制固化（`AGENTS.md` 契约 160）

在根目录 `AGENTS.md` 中强制沉淀「状态落盘原子化与远程身份分离防截断契约」：

```markdown
160. **状态落盘原子化与远程身份分离防截断契约（强制）**：全应用关键状态与配置持久化必须通过 `writeJsonAtomicSync`（`atomicFile.ts`，tmp+rename 同步退避）执行原子写入，严禁裸用 `writeFileSync` 导致 ENOSPC 磁盘写满时原文件被截断为 0 字节；远程控制身份（`hostId` / `hostSecretEncrypted` / `devices` 设备台账）必须与偏好设置解耦独立存储于 `remote-identity.json`，`settings.json` 落盘投影恒剥离身份字段；空身份补丁一律回填当前身份防误抹台账；配置文件 JSON 解析失败必须通过 `retainCorruptCopy` 保留时间戳副本（保留最近 5 份）并向通知中心派发一等告警，严禁静默回退默认配置覆盖丢失现场。
```

---

## 5. 自动化回归测试与验证

1. **设置与身份持久化回归测试（`src/main/config/settings.test.ts`）**：
   - 编写 6 项专项自动化单测，全量覆盖：
     - `remote-identity.json` 独立持久化与 `settings.json` 字段剥离；
     - 旧版配置一次性平滑迁移验证；
     - 损坏文件 `retainCorruptCopy` 留证及 `corruptLoadInfo()` 告警标记；
     - 空身份补丁自动回填与配对台账防误抹保护；
     - `touchLastSeen` 小时级节流断言。
   - 测试全部 100% 绿灯通过（46/46 PASS）。
2. **设备注册表回归测试（`src/main/remote/deviceRegistry.test.ts`）**：
   - 适配小时级节流时间戳断言，4/4 单测通过。
3. **全套件与类型检查验证**：
   - 运行 `npm run typecheck`，Node 与 Web 双配置全部零错误通过；
   - 运行 `vitest run src/main/config/settings.test.ts src/main/remote`，相关模块测试 149 项全部通过。

---

> [← 返回总览](../index.md)
