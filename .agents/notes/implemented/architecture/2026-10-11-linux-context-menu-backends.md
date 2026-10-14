# 系统右键菜单的跨平台后端架构（Linux 文件管理器 + Windows 注册表）

## 背景

「通过 CyberSlots 打开」此前只有 Windows 一种实现：直接调 `reg.exe` 写
`HKCU\Software\Classes` 三处键位（契约 301）。Linux 桌面端（AppImage 打包版）
完全没有这条链路 —— 用户在 Thunar/Dolphin/Nemo/GNOME 文件管理器里右键文件夹，
没有任何入口能把该目录交给 CyberSlots 当工作区打开。

需要解决三个层次的约束：

1. **平台差异不在「写什么」而在「写到哪、用什么语法」**：Windows 是注册表 + `%1`/`%V`；
   Linux 是四类互不兼容的用户级配置（Thunar 的 uca.xml、Dolphin 的 servicemenu、
   Nemo 的 `.nemo_action`、GNOME/GIO 的 `[Desktop Action]`）。
2. **共享真源不能踩**：uca.xml 与 `.desktop` 都是用户/安装器同时在写的文件
   （本机 `~/.local/share/applications/cyberslots.desktop` 是用户精心写过的启动器，
   `Exec=env PATH=… AppImage --no-sandbox`），程序只能摘自己那一条。
3. **只能真机验收**：格式对不对在假 home 里能证明，**菜单会不会出现**只有真实
   文件管理器说了算（本机实测：配置写对了，但 15:10 启动的 Thunar 守护进程一直用
   旧配置 —— 不重启 Thunar 就是「看不到」）。

## Alternatives considered

- **在 `contextMenu.ts` 里继续堆 if/else（Windows 分支 + 每个 DE 一个分支）**：
  否。历史 Windows 实现加 Linux 四类配置，单文件会同时承担「注册表知识 +
  四种文件语法 + 桌面环境探测」，任何一处改动都要读完整文件；且新接一个文件管理器
  必须动门面，违反开闭。
- **只做 Thunar（本机可验收），其余 DE 先不做**：否。用户明确要求「全都处理好」；
  且跨桌面缺失会在「换了 DE 就静默失效」，是最难被发现的形态。
- **抽公共基类 / 用一个通用 `xdg-registrar` 参数化四类后端**：否。四类配置的
  **语义**差异远大于语法差异（uca.xml 要按标记插拔、servicemenu 是独占整文件、
  `.desktop` 要增量编辑 `Actions=`、Nemo 是私有 INI 方言且 `%F` 要单独续行）。
  强行用参数抹平会把「怎么写」和「怎么摘」的分支塞进一个函数，回到 if/else 堆。
- **用第三方库解析/生成 desktop entry 与 uca.xml**：否。仓库无该类依赖（只有
  `xml2js` 被其它链路占用）；uca.xml 需要「保留用户手写条目字节」的插拔语义，
  通用 XML 库反而会重排/改写用户文件。自写纯函数语法层（`xdgDesktopEntry.ts`）
  可测、可注释、无新依赖。
- **Linux 侧照抄 Windows 的「三处注册」思路，给每个 DE 都写一遍**：否。Linux 的
  「注册」本质是「往已有用户配置文件里加一条」，共享真源的反面是**破坏用户配置**，
  必须以「只摘自己那条」为第一约束设计。
- **判定「我们创建的骨架文件可以删」只看键名白名单**：否 —— 这是本次唯一一次
  真机造成破坏的选择（见结论第 3 条）。用户/安装器写的启动器用的键恰好也在白名单内。

## 结论

采用**驱动式后端架构**（高内聚低耦合），落地为：

```
contextMenu.ts（门面：装配 + 选一个后端 + 投影 IPC 状态；不认识任何具体格式）
├── contextMenu/core.ts            统一契约 ContextMenuBackend + 后端注册表 + 选后端策略
├── contextMenu/launchCommand.ts   「当前程序在哪、要不要加参数」→ 可写进配置的命令
├── contextMenu/backend-win32.ts   Windows：HKCU 三处键位（历史实现原样搬家，行为未变）
└── contextMenu/backends/
    ├── linux.ts                   组合根：注册全部 Linux 后端（新增一行 = 接一个新 DE）
    ├── thunar.ts                  XFCE/Thunar：~/.config/Thunar/uca.xml 按标记插拔
    ├── kde.ts                     KDE/Dolphin：~/.local/share/kio/servicemenus/*.desktop
    ├── nemo.ts                    Cinnamon/Nemo：~/.local/share/nemo/actions/*.nemo_action
    └── desktopAction.ts           GNOME/GIO：应用的 [Desktop Action] 增量编辑
xdgDesktopEntry.ts                 唯一 XDG 语法层（Exec 两层转义 / GKeyFile 反解 / 文档模型）
```

三个可观察影响：

1. **选后端三段式**：`XDG_CURRENT_DESKTOP` 精确命中 → 回落「上次注册过的那个」
   → 首个候选。用户换到无提示环境（SSH / 自启）时，开关不会突然指向另一个文件管理器。
2. **共享真源只摘自己**：uca.xml 与 `.desktop` 都是增量编辑；`.desktop` 的
   `Exec` 用 `$APPIMAGE` 变量（AppImage 升级改名后天然不需要重写），动作 id 由
   **稳定身份**（AppImage 路径）派生而**不是** `process.execPath`（后者是
   `/tmp/.mount_XXXXXX/…`，每次启动都变，会在 `.desktop` 里堆一串孤儿动作段）。
3. **删除自己创建的骨架必须叠「来源签名」**：真机探针实测踩到 —— 只按「键都在
   白名单内」判定骨架，会把用户/安装器写的启动器条目 `rmSync` 掉（本机
   `~/.local/share/applications/cyberslots.desktop` 曾被误删）。现在要求
   `Exec` 与我们生成的那条逐字一致（`$APPIMAGE` 形或字面路径形，含 `--no-sandbox`）
   **且** `StartupWMClass=CyberSlots` 同时成立才允许删，并有专门回归用例钉住
   （去掉该判据 → 用例转红，已实跑验证）。

配套纪律：dev（未打包）默认**不写**真实用户配置（对齐 Windows「开发模式不写注册表」），
状态以 `readOnly` 如实下发、开关禁用并提示；仅在显式
`CS_CTXMENU_ALLOW_DEV_WRITE=1` 时放行（右键菜单只能在真实文件管理器里验收，
留一个不必改代码的逃生口）。

四次真机迭代换来的两条硬约定（都写进了 `thunar.ts` 文件头与用例）：

- **字段码必须是 `%F`，不能是 `%f`**（2026-10-12 实测）：在同一个文件夹上逐个占位符对照
  真实 argv —— `%f` 展开成**空字符串**（命令变成 `cyberslots ""`，被 argv 目录解析**正确地**
  忽略，表现就是「菜单在、点了没反应」且不报任何错）；`%F` 正确展开为选中目录绝对路径；
  `%d` 展开为**父目录**（同样错）。这与 Xfce 侧已知缺陷一致（`%f` 在目录选中场景不展开，
  https://bugs.launchpad.net/ubuntu/+source/thunar/+bug/1761545 ）。
- **对账必须连尾部占位符一起比**：`launchCommandAligned` 原先只比「可执行路径 + 固有参数」，
  于是把 `%f` 写成 `%F` 这种「命令结构完全一样、只有占位符不同」的历史坏条目判成「已对齐」
  → **老用户永远不自愈**。现在三个后端各自把自己的尾部字段码传进对账，写错即判漂移并重写。

真机证据（2026-10-11，本机 Xubuntu/Xfce + Thunar 4.18.8）：写入 uca.xml 后重启
Thunar，右键文件夹 →「通过 CyberSlots 打开」出现且点击成功以该目录打开；验收后
uca.xml 逐字节还原（`990b3ca3edc399d024a925e1dcbad16f`）。
