# agy 未登录时为什么会「每 30 秒弹一次 Google 登录」：停后台探测，而不是关浏览器

## 背景

用户报障（2026-11-12，Windows）：在终端里 `agy` 已退出登录，CyberSlots 仍**每隔约 30 秒**
拉起一次 Google 登录页。症状与「账号池在后台查额度」高度相关，但代码里没有任何 30s 定时器。

复现与定位（本机 Linux，`agy` 1.5.3）：

1. 用一个干净的 `HOME` / `GEMINI_HOME` / 断掉的 dbus 跑真实 CLI：
   `agy -p /usage --output-format stream-json`。stderr 立刻出现
   `Authentication required. Please visit the URL to log in:` +
   `Waiting for authentication (timeout 60s)...`，并且**系统浏览器被拉起**
   （PATH 里放一个记录用的 `xdg-open` 假实现，实测被调用，参数就是
   `https://accounts.google.com/o/oauth2/auth?...`）。
2. 也就是说：`/usage` 这条只读探测在登录态失效时会进入**交互式 OAuth 流程**并干等 60s。
3. CyberSlots 的 `fetchUsage()` 在 20s 时 `withDeadline` 杀掉进程；随后
   `accountPool.queryAccount` 把失败结果缓存 30s（`lastAttemptAt` 节流）。
4. 端上（桌面 `useAntigravityAccountPool` / `AntigravityAccountsCard`、手机
   `UsageStatsTab` / `AntigravityAccounts`）在 `refreshing === true` 期间每 1.5s 轮询
   `antigravity.accounts`。`queryAll(false)` 在上一轮收尾后**立刻**开下一轮，
   `refreshing` 永远是 true → 轮询永不停止。
   「1.5s 轮询」× 「30s 失败节流」= **每 30 秒一次 `agy /usage` → 每 30 秒一个登录页**。

关键事实：**浏览器是 CLI 自己拉起来的**，`BROWSER=/bin/true` 对它无效（实测仍调用
`xdg-open`），命令行也没有 `--no-browser` 之类的开关（`--non-interactive` 不是合法 flag）。

## Alternatives considered

### 1. 继续用 `BROWSER` / dbus 环境变量挡住浏览器

`accountEnvironment` 给隔离槽注入 `BROWSER=/bin/true` 的初衷是别碰系统钥匙串。
实测这条对「打开浏览器」无效（CLI 直接调 `xdg-open`，不看 `BROWSER`），而且 Windows 上
`/bin/true` 根本不存在、也管不了 `ShellExecute`。**不成立。**

### 2. 给 `/usage` 调用加 `--non-interactive` 或类似 flag

`agy --help` 与实测都不存在这样的 flag（`flags provided but not defined: -non-interactive`，
退出码 2）。**不成立。**

### 3. 用 `agy models` 先探登录态，通过再查 `/usage`

`agy models` 未登录时会快速失败（exit 1，不拉浏览器），语义上正确。但实测**已登录**时也要
6.6s（要拉模型清单），等于把每个账号的额度探测翻倍。对一个每 30s 级的后台动作，
这纯属为了让 CLI 别弹窗而多打一次网络请求。**否决。**

### 4. 只把 30s 节流调大（例如 10 分钟）

能降频，但把「弹窗」变成**定时任务**：登录态一直失效就一直按周期弹，等得越久弹得越多。
用户报的就是「周期性弹窗」，用一个更长的周期并不能把语义修对。**否决。**

## 结论

**后台探测不该在「已知需要登录」时继续 spawn；顺手把客户端的刷新自激环断掉。**

1. `runAntigravityHeadless`：stderr 命中 `authentication required` /
   `waiting for authentication` 就**立刻杀掉 CLI**，并以
   `{ status: 'ERROR', error: 'authentication required' }` 收尾。
   —— 不再等 20s 超时，也不再让 CLI 把 60s 授权窗口挂在那里。
2. `accountPool`：`auth-required` 现在是**粘性状态**（`accounts.json` 里的
   `authRequiredAt`，会落盘），只要它在，非 `force` 的查询直接返回缓存视图、**不 spawn**。
   解除条件只有三个：
   - 用户在本应用里登录成功（`onSuccess` 清除）；
   - 隔离槽的 token 文件 mtime 比标记新（用户用 CLI 在应用外登录）→ 本次强制真查一次；
   - 用户显式刷新 / 点「登录」（`force=true`）→ 立即重试，失败则重新落标记。
3. `queryAll(false)` 增加 **60s 自动刷新地板**：一轮收尾后，紧接着的非强制调用只返回快照，
   不再自动续命。端上「refreshing 轮询」因此必然收敛（拿到的快照 `refreshing=false` 就停）。

可观察影响：登录态失效时账号卡显示「agy 需要重新登录（后台额度查询已暂停…）」，
**不再有周期性浏览器弹窗**；用户点一次刷新即可重新探测。

## 验证

- `antigravityHeadless.test.ts`：stderr 报 authentication required → 5s 内收尾并返回 auth 错误；
  普通失败（无 auth 字样）仍按退出码报错，不被误判。
- `accountPool.test.ts`：
  - `auth-required` 后一小时内的非强制查询**一次都不 spawn**（`calls` 恒为 1）；
    `force` 立即重试；失败后仍回到粘性暂停；
  - 隔离槽 token mtime 变新 → 自动恢复（且这一次跳过 30s 失败节流）；
  - 查询成功清除标记，自动查询恢复；
  - `queryAll(false)` 在 60s 内只刷一次，`force` 不受地板限制。
- `npx vitest run src/main/engine/antigravity` → 194 passed；`tsc -p tsconfig.node.json` 干净。
