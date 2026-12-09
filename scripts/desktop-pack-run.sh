#!/usr/bin/env bash
# CyberSlots 桌面快捷方式：重建 Linux 免安装目录（dist/linux-unpacked）并启动。
#
# 由 ~/桌面/cyberslots-pack-run.desktop（Terminal=true）双击调用，流程：
#   0) 预检：已有实例在跑时先问是否结束它 —— 单实例锁会把新进程顶掉，旧实例不退
#      就等于白构建一次（预检放在构建前，别让用户等完几分钟才被告知）；
#   1) 构建：npm run pack:dir:linux
#      （占用闸口 → typecheck + 测试基建自检 → electron-vite build → Electron 运行时补齐 /
#        移动端新鲜度 / 侧车预编译 / 中继依赖 → electron-builder --linux --dir → 产物完整性校验）；
#   2) 启动：setsid 脱离本终端运行 dist/linux-unpacked/cyberslots
#      （否则关窗时 SIGHUP 会把应用一起带走）；默认附加 --proxy-server 指向本机 FlClash
#      混合端口（XFCE 下 Electron 不读系统代理），CS_PROXY_SERVER 可覆盖、空串则禁用；
#   3) 收尾：启动成功脚本即退出 → 终端窗口自动关闭；任一步失败则留窗显示原因。
#
# 边界说明：
#   · 只重建桌面端（out/ + dist/linux-unpacked）；移动端静态页 mobile/dist 由打包链按 mtime 校验
#     新鲜度（落后于 mobile/src、src/shared 等输入时自动重跑 build:mobile，失败即阻断）。
#   · 启动期 stdout/stderr 落在 ~/.cache/cyberslots-desktop-launch.log，便于启动失败时排查。
#   · Windows 版构建仍走 `npm run pack:dir` / `npm run dist`（本脚本只服务本机 Linux 桌面）。
#   · `--no-sandbox` 与既有桌面入口（AppImage）一致：chrome-sandbox 非 SUID 时
#     Ubuntu 24.04 的非特权 userns 限制会让 Electron 直接起不来。

set -uo pipefail

REPO="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
APP_BIN="$REPO/dist/linux-unpacked/cyberslots"
LINUX_CONFIG="$REPO/electron-builder-linux.yml"
LAUNCH_LOG="${XDG_CACHE_HOME:-$HOME/.cache}/cyberslots-desktop-launch.log"

# 桌面双击拉起的终端 PATH 很干净，把常用位置补齐（node/npm 在 /usr/local/bin）。
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.npm-global/bin:${PATH:-}"

# 本应用给 MCP 侧车注入过 ELECTRON_RUN_AS_NODE=1；若本脚本是从应用内嵌终端拉起的，
# 这个变量会继承下来、把 Electron 二进制退化成 Node 模式（bad option: --no-sandbox）。
# 桌面会话环境本来干净，这里显式清掉，保证「从哪跑都能起」。
unset ELECTRON_RUN_AS_NODE

say() { printf '%s\n' "$*"; }
hold() { # 失败/取消时留住窗口，别让用户来不及看原因；$1=消息 $2=退出码
  say ""
  say "$1"
  say ""
  read -r -p "按回车键关闭窗口…" _ || true
  exit "${2:-1}"
}

# 本应用进程（comm 精确为 cyberslots：AppImage 挂载版 / 免安装目录版，及其引擎、
# 中继、渲染等子进程）；用 /proc/<pid>/exe 反查真实来源，避免 pgrep -f 误伤脚本自身。
list_instances() {
  local pid exe
  for pid in $(pgrep -x cyberslots 2>/dev/null || true); do
    exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)"
    [ -n "$exe" ] && printf '%s\t%s\n' "$pid" "$exe"
  done | sort -u -k2,2
}

# 是否已有进程正从本次构建的产物目录运行（重建会替换它的文件）。
running_from_build_dir() {
  local pid exe
  for pid in $(pgrep -x cyberslots 2>/dev/null || true); do
    exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)"
    [ "$exe" = "$APP_BIN" ] && return 0
  done
  return 1
}

instances="$(list_instances)"
if [ -n "$instances" ]; then
  say "检测到 CyberSlots 正在运行："
  while IFS=$'\t' read -r pid exe; do say "  · PID $pid → $exe"; done <<<"$instances"
  say ""
  say "新实例启动前旧实例必须先退出（单实例锁），否则这次构建只能白跑。"
  if [ ! -t 0 ]; then
    hold "⚠ 当前不是交互终端，无法询问；请先手动退出 CyberSlots 后重试。" 1
  fi
  read -r -p "输入 y 回车 = 结束旧实例并继续；直接回车 = 取消：" answer || answer=""
  case "$answer" in
    y|Y|yes|YES|Yes)
      say "正在结束旧实例…"
      for pid in $(pgrep -x cyberslots 2>/dev/null || true); do kill -TERM "$pid" 2>/dev/null || true; done
      for _ in $(seq 1 40); do
        pgrep -x cyberslots >/dev/null 2>&1 || break
        sleep 0.5
      done
      if pgrep -x cyberslots >/dev/null 2>&1; then
        say "20 秒内没有全部退出，强制结束…"
        for pid in $(pgrep -x cyberslots 2>/dev/null || true); do kill -KILL "$pid" 2>/dev/null || true; done
        sleep 1
      fi
      if running_from_build_dir; then
        hold "❌ 仍有进程从 $APP_BIN 运行，为保护产物不再重建；请先手动退出。" 1
      fi
      ;;
    *)
      hold "已取消（未做任何改动）。" 0
      ;;
  esac
fi

cd "$REPO" || hold "❌ 进不去项目目录：$REPO" 1
[ -f "$LINUX_CONFIG" ] || hold "❌ 缺少 Linux 打包配置 electron-builder-linux.yml，无法构建。" 1

say ""
say "▶ 开始构建：npm run pack:dir:linux"
say "  typecheck → electron-vite build → electron-builder --linux --dir，约 2~4 分钟"
say ""
if ! npm run pack:dir:linux; then
  hold "❌ 构建失败：请按上方日志修复后重试。" 1
fi
[ -x "$APP_BIN" ] || hold "❌ 构建结束但找不到可执行文件：$APP_BIN" 1

say ""
say "▶ 启动：$APP_BIN"
mkdir -p "$(dirname "$LAUNCH_LOG")"
: > "$LAUNCH_LOG"
# Chromium 网络栈代理：默认本机 FlClash 混合端口。CS_PROXY_SERVER 可覆盖，空串则禁用。
PROXY_SERVER="${CS_PROXY_SERVER-http://127.0.0.1:7890}"
launch_args=(--no-sandbox)
[ -n "$PROXY_SERVER" ] && launch_args+=("--proxy-server=$PROXY_SERVER")
# 脚本参数原样透传给应用（Chromium 开关），例如 --remote-debugging-port=9333
# 供 CDP 抓取 app 自身界面的高清截图；不带参数时行为与原来一致。
launch_args+=("$@")
setsid "$APP_BIN" "${launch_args[@]}" >>"$LAUNCH_LOG" 2>&1 </dev/null &
disown 2>/dev/null || true
sleep 4

if running_from_build_dir; then
  say "✅ 已启动（新窗口可能稍后出现）。本窗口自动关闭。"
  sleep 1
  exit 0
fi

say ""
say "❌ 应用启动后立刻退出，日志尾部（$LAUNCH_LOG）："
tail -n 20 "$LAUNCH_LOG" 2>/dev/null | sed 's/^/    /' || true
hold "若提示已有实例在运行，请先完全退出 CyberSlots，再重新双击本图标。" 1
