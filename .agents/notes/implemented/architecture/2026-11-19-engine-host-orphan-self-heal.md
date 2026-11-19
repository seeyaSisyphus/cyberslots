# 引擎共享宿主孤儿自愈：看门狗 + pgid 首领已死清扫

## 背景

kimi/opencode 的共享宿主（`kimi web` / `opencode serve`）由主进程 spawn；正常退出经
`before-quit` 清理，但崩溃 / SIGKILL / 开发态硬重启会跳过清理，留下孤儿。kimi 的引擎
实例注册表会在下次启动被 `tryAdopt` 采纳为 `external`，导致升级被永久挡住——用户重启
应用也无法解除，只能手工结束进程。

约束：用户自己启动的 `kimi web` 必须继续被复用且**绝不杀**；升级闸门的语义不能被
削弱；dsh 既有台账/看门狗不能改语义（本次只搬移）。

## Alternatives considered

- **cgroup / `app-cyberslots-*.scope` 清扫**（初稿）：依赖 systemd scope 命名，而实测
  scope 单元在 leader 死亡 21 小时后仍 `active`（成员进程让它常活），必须解析
  `/proc/<pid>/cgroup` + leader 判活 + 僵尸排除 + self-cgroup 保护，代码量约为 pgid
  判据的 4-5 倍，且不覆盖 dev/终端启动。**否决**。
- **通用宿主台账**（复用 `DshHostRegistry`）：跨平台、归属最强，但 kimi 端口要等 ready
  才知道，需新增登记窗口/注销全出口，并泛化一个已验证子系统；对没有台账的存量残留
  仍需另一套判据。**本次不做**，登记为后续单。
- **`detached: true` + 组杀**：会让新宿主的 pgid 变成自身，使「pgid 首领已死」这条存量/
  兜底判据对新孤儿失效，并改变信号/终端语义。**否决**（保持现状，看门狗对非组长自动
  回退单杀）。
- **只清扫不加看门狗**：治标不治本，运行期崩溃仍持续制造孤儿。**否决**。
- **看门狗用每宿主一个**（而非单进程共享）：沿用 dsh 已验证范式；实测每只约 20MB PSS，
  两个新宿主约 +40MB。共享看门狗需要新控制协议与重启维护，收益不足以抵消风险。
  作为后续可选优化登记。

## 结论

- 新增 `platform/parentWatchdog.ts`：dsh 看门狗原样下沉；不传身份参数时与旧实现逐字
  等价（含 3s 后无条件整组 SIGKILL），传身份时杀前及 3s 补刀前复核 `alive + starttime`。
- kimi/opencode spawn 后各起一只看门狗；任何看门狗失败 **fail-open**（不杀健康 server）。
- 新增 `platform/hostOrphanSweep.ts`：POSIX「pgid 首领已死 + tty=0 + uid + cwd + 白名单
  + 身份复核」正向证明，只单杀、绝不组杀；启动期在 host 构造之前执行，4s 外层上限，
  失败/超时只 log，不接单例锁决策。
- kimi 采纳补 `externalPid` + `alive` 存活期，并拒绝自家 child；`waitHealthy` 失败统一
  dispose，堵死「自采纳成 external」的第二条复发路。
- 不做：Windows 存量 kimi 残留、opencode pty daemon、升级窗口内重 spawn、死端口清理；
  文档旧路径与 `scripts/test-platform.mjs` 清单由后续任务处理。
