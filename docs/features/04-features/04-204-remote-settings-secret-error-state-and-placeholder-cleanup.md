# 4.204 桌面端远程连接设置凭据交互容错与状态透明化（Host Secret 读取/轮换显式错误反馈 · 未配置空态显式化 · 未展开前置重新生成 · 中继输入框无歧义纯净化）

## 1. 业务背景与用户诉求

在 CyberSlots 远程控制（Remote Service / 移动端 PWA）体系中，桌面端「设置 → 远程连接」承担着配置中继服务器地址、管理配对设备以及维护系统级认证凭据 **Host Secret** 的核心职能。Host Secret 是桌面端向中继服务器建立 WebSocket 出站连接时执行 `Authorization: Bearer <secret>` 鉴权的唯一凭据，由 Electron `safeStorage` 进行本地加密保护。

用户在桌面端设置页配置与维护远程控制时反馈两处核心交互痛点：
1. **点击「显示」密钥无反应**：用户在未配置密钥或系统安全存储异常时，点击 Host Secret 后的「显示」按钮，界面毫无反应，既没有展开明文也没有任何错误提示，用户误以为是界面按钮点击失效或程序无响应；
2. **中继地址输入框占位符歧义**：中继地址输入框带有预设示例占位符（`placeholder="wss://relay.example.com/ws"`），用户指出该输入框不需要 placeholder，避免与用户实际填写的真实连接配置产生视觉混淆。

---

## 2. 根因剖析与功能设计遗漏

经排查 `src/renderer/src/components/SettingsRemote.tsx` 及相关调用链路，确认上述问题属于**安全敏感凭据交互容错与状态展示透明度的功能设计遗漏与体验收口**：

### 2.1 异常捕获静默吞噬（缺少用户级错误感知）
原 `showSecret` 方法在调用 `window.cyberslots.remoteGetHostSecret()` 抛出异常（如系统 safeStorage 暂不可用、凭据损坏或未就绪）时，仅调用了 `rlog.warn('remote', 'host secret read failed')` 向日志系统写入告警，未在组件内部管理任何错误状态，界面没有任何红字或提示卡片，导致用户点击后处于「静默吞错」假死状态。

### 2.2 未配置状态虚假展示（掩码圆点造成认知偏差）
原逻辑下，当 Host Secret 尚未生成或不存在（`!status.hostSecretPresent`）时，只读输入框依然默认展示虚假的圆点掩码（`'••••••••••••••••••••••••'`），给用户造成「当前已存在有效凭据、只是没有显示出来」的虚假认知。

### 2.3 自愈入口被状态机过度隐藏
原界面在密钥未展开（`!secretShown`）时，右侧只提供单个「显示」按钮，将「重新生成」入口完全隐藏在展开明文的条件分支内。一旦系统安全存储因环境变化无法读取旧密钥，用户因无法成功「显示」便永远无法触达「重新生成」按钮，导致自愈路径被生硬切断。

### 2.4 占位符引发的配置认知混淆
中继地址输入框作为强配置项，其默认示例 `wss://relay.example.com/ws` 占位符在输入框为空时呈现浅灰色文字，容易使用户误以为系统已有默认配置在生效，且与用户手工输入或复制真实地址时的聚焦排版产生干扰。

---

## 3. 核心落地细节

针对上述设计遗漏与交互缺陷，在桌面端设置页（`SettingsRemote.tsx`）与多语言字典中实施了全链路容错收口与界面纯净化：

### 3.1 凭据读取与轮换的就地错误反馈状态机
在 `RemoteSection` 中引入 `secretError` 响应式状态：
- 在 `showSecret` 读取与 `regenerateSecret` 轮换执行前置，统一将 `setSecretError(null)` 重置清理历史错误；
- 当 IPC 调用抛出异常时，捕获错误并将其友好格式化为专属多语言错误文案（读取失败提示 `remoteSecretReadError`：「读取 Host Secret 失败，请检查系统安全存储是否可用，或尝试重新生成。」；轮换失败提示 `remoteSecretRegenerateError`：「重新生成 Host Secret 失败，请检查系统安全存储是否可用。」）；
- 在输入框与操作按钮下方常驻挂载错误提示行：
  ```tsx
  {secretError && <div className="mt-1 text-[11px] text-err">{secretError}</div>}
  ```
- 同步在 `rlog.warn` 中附带结构化错误上下文，保障排查链路留痕。

### 3.2 凭据未配置空态显式化
将输入框的展示值与 `status.hostSecretPresent` 权威状态严格绑定：
```tsx
value={status.hostSecretPresent ? (secretShown && secretValue ? secretValue : '••••••••••••••••••••••••') : t('remoteSecretEmpty')}
```
- 当未配置凭据时，输入框明确呈现中性「未配置」（`remoteSecretEmpty` / `'Not configured'`），彻底消除使用假掩码伪造凭据存在的体验漏洞。

### 3.3 未展开态前置暴露「重新生成」自愈入口
重构操作按钮条件分支：
- 未展开密钥时，并排呈现「显示」与「重新生成」两颗按钮（均绑定 `disabled={!status.hostId || !status.hostSecretPresent}` 守卫）；
- 用户无需先成功展开明文，即可直接发起二次确认并重新生成 Host Secret，即便旧凭据在安全存储中损坏也能一键重置恢复。

### 3.4 中继地址输入框去占位符纯净化
移除 `relayDraft` 输入框上的 `placeholder="wss://relay.example.com/ws"` 声明，保持输入框纯净空白，严格以用户实际填写的真实地址为准，彻底杜绝配置歧义。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/SettingsRemote.tsx`：引入 `secretError` 状态与就地错误展示，未配置展示 `remoteSecretEmpty`，未展开前置提供重新生成按钮，移除中继地址输入框 placeholder；
- `src/renderer/src/i18n/domains/settings.ts`（及主 `i18n.ts`）：新增 `remoteSecretEmpty`、`remoteSecretReadError`、`remoteSecretRegenerateError` 中英文对照词条；
- `docs/features/04-features/04-53-mobile-pwa-remote-control.md`：同步更新远程控制设置凭据容错小节；
- `docs/features/04-features/README.md`：注册 4.204 模块；
- `docs/features/index.md` / `docs/features/00-changelog.md`：追加功能更新与变更日志；
- `AGENTS.md`：沉淀第 132 条「安全敏感凭据交互反馈与空态显式化契约（强制）」。

---

## 5. 验证结果

1. **类型安全与代码守卫**：
   - 运行 `npm run typecheck`（Node + Web 双配置 + `hooks-guard` 静态守卫），全量编译通过零警告零错误。
2. **交互行为验证**：
   - 模拟读取凭据失败分支，输入框下方即时呈现红色错误文案，消除点击按钮假死无反馈现象；
   - 当 `hostSecretPresent` 为 false 时，输入框清晰呈现「未配置」；
   - 未展开密钥态下点击「重新生成」，正常触发二段确认并执行重置；
   - 中继地址输入框空白态不再呈现示例 placeholder。
