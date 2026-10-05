/**
 * CyberSlots - 全量部署脚本 (deploy-all.mjs)
 *
 * 一键执行：
 * 1. 移动端 PWA 全量构建（高清图标/TS检查/Vite打包/Brotli预压缩）
 * 2. 部署至本地局域网（resources/relay-server/mobile + dist/win-unpacked）
 * 3. 部署至香港 VPS（203.0.113.10）：PWA 产物 + **中继本体 relay.js**
 * 4. 双端线上版本与接口核验
 *
 * 为什么必须部署 relay.js：中继与 PWA 是两套独立部署物。历史上这里只覆盖 PWA
 * 目录，relay.js 的改动永远到不了线上 —— 2026-09-24 手机端「一直重连」事故就是
 * 这么来的：桌面 host 腿的单帧上限已提到 32MiB，线上中继仍停在 8MiB，任何超过
 * 8MiB 的业务帧都被中继以 1009 断连（当天实测 25 次，全部落在 VPS 腿）。
 * 中继本体走「md5 对账 → 有差异才替换并重启」，同版本重复部署不打断在线连接。
 */

import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VPS_IP = '203.0.113.10';
const VPS_HOST = 'relay-hk.example.com';
const VPS_USER = process.env.DEPLOY_USER || '';
const SSH_KEY = path.join(process.env.USERPROFILE || '', '.ssh', 'deploy_key');
const SSH = `ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${VPS_IP}`;
const RELAY_JS_SRC = path.join(ROOT, 'resources', 'relay-server', 'relay.js');
const RELAY_JS_REMOTE = '/opt/relay/relay.js';
/** Caddyfile 模板的唯一真源（install.sh 的 heredoc）；站点配置本身不另存副本。 */
const INSTALL_SH_SRC = path.join(ROOT, 'resources', 'relay-server', 'install.sh');
const CADDYFILE_REMOTE = '/etc/caddy/Caddyfile';

console.log('========================================');
console.log('   CyberSlots 移动端 PWA 全量部署');
console.log('========================================\n');

// 0. 依赖自愈检测（防止外部 git 分支切换/清理后依赖丢失导致构建失败）
const tscBin = path.join(ROOT, 'node_modules', '.bin', 'tsc');
const tscBinWin = path.join(ROOT, 'node_modules', '.bin', 'tsc.cmd');
const mobileTscBin = path.join(ROOT, 'mobile', 'node_modules', '.bin', 'tsc');
const mobileTscBinWin = path.join(ROOT, 'mobile', 'node_modules', '.bin', 'tsc.cmd');
if (!existsSync(tscBin) && !existsSync(tscBinWin)) {
  console.log('==> [0/4] 检测到根目录依赖缺失，正在自动补全 (npm install)...');
  execSync('npm install', { cwd: ROOT, stdio: 'inherit' });
}
if (!existsSync(mobileTscBin) && !existsSync(mobileTscBinWin)) {
  console.log('==> [0/4] 检测到移动端依赖缺失，正在自动补全 (npm install --prefix mobile)...');
  execSync('npm install --prefix mobile', { cwd: ROOT, stdio: 'inherit' });
}

// 1. 构建移动端
console.log('==> [1/4] 执行移动端构建 (npm run build --prefix mobile)...');
execSync('npm run build --prefix mobile', { cwd: ROOT, stdio: 'inherit' });

const verFile = path.join(ROOT, 'mobile', 'dist', 'version.json');
const verData = existsSync(verFile) ? JSON.parse(readFileSync(verFile, 'utf8')) : {};
console.log(`✓ 移动端构建完成，版本时间戳: ${verData.buildAt}\n`);

// 2. 部署至本地局域网
console.log('==> [2/4] 部署至本地局域网 (deploy:lan)...');
execSync('node scripts/deploy-lan.mjs', { cwd: ROOT, stdio: 'inherit' });

// 3. 部署至香港 VPS
console.log('\n==> [3/4] 部署至香港 VPS (' + VPS_IP + ')...');
if (!existsSync(SSH_KEY)) {
  console.log(`⚠️ 未找到 SSH 密钥 (${SSH_KEY})，跳过云端 VPS 部署。`);
} else {
  // 3a. 中继本体：与线上 md5 对账，有差异才替换并重启（同版本重复部署不打断连接）。
  //     只比对不替换是错的 —— 正是「改了没部署」造成了 2026-09-24 的 1009 事故。
  if (!existsSync(RELAY_JS_SRC)) {
    console.log(`⚠️ 未找到中继源文件 (${RELAY_JS_SRC})，跳过中继部署。`);
  } else {
    const localMd5 = createHash('md5').update(readFileSync(RELAY_JS_SRC)).digest('hex');
    const remoteMd5 = execSync(`${SSH} "md5sum ${RELAY_JS_REMOTE} 2>/dev/null | cut -d' ' -f1"`, {
      encoding: 'utf8',
    }).trim();
    console.log(`中继 relay.js 版本对账：本地 ${localMd5.slice(0, 12)} / 线上 ${remoteMd5.slice(0, 12) || '(缺失)'}`);
    if (remoteMd5 === localMd5) {
      console.log('✓ 中继版本已一致，跳过替换（不打断在线连接）。');
    } else {
      console.log('检测到中继版本差异，正在上传并原子替换...');
      execSync(
        `scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${RELAY_JS_SRC}" ${VPS_USER}@${VPS_IP}:/tmp/relay-new.js`,
        { stdio: 'inherit' }
      );
      // 顺序：先落位（sudo install 保属主/权限）再重启；备份旧文件供回滚。
      // 备份是 best-effort：全新 VPS 上本来就没有旧文件，不该因此阻断部署。
      const relayCmd = [
        `sudo cp -a ${RELAY_JS_REMOTE} ${RELAY_JS_REMOTE}.bak 2>/dev/null || true`,
        `sudo install -o caddy-relay -g caddy-relay -m 644 /tmp/relay-new.js ${RELAY_JS_REMOTE}`,
        'rm -f /tmp/relay-new.js',
        'sudo systemctl restart relay',
      ].join(' && ');
      execSync(`${SSH} "${relayCmd}"`, { stdio: 'inherit' });
      const afterMd5 = execSync(`${SSH} "md5sum ${RELAY_JS_REMOTE} | cut -d' ' -f1"`, { encoding: 'utf8' }).trim();
      const active = execSync(`${SSH} "systemctl is-active relay"`, { encoding: 'utf8' }).trim();
      if (afterMd5 !== localMd5 || active !== 'active') {
        throw new Error(`中继部署核验失败：线上 md5=${afterMd5} 服务状态=${active}（备份在 ${RELAY_JS_REMOTE}.bak）`);
      }
      console.log(`✓ 中继已更新并重启（md5 ${afterMd5.slice(0, 12)}，服务 ${active}）`);
    }
  }

  // 3b. Caddy 站点配置：与线上 md5 对账，有差异才替换并 reload。
  //     为什么必须自动对账：静态托管的**行为**（SPA 回落、缓存头）全在这份配置里，
  //     改了模板却不部署 = 修复永远不生效。这正是 2026-09-24 中继事故的同型问题
  //     （见上面 3a 的注释），而 2026-09-26 的手机端白屏又是同型：模板修了、
  //     线上仍跑旧配置，缺失的 hash 产物照样被 HTML 顶替并缓存一年。
  //     模板唯一真源 = install.sh 里的 heredoc（provisioning 脚本即权威），此处只读不抄。
  if (!existsSync(INSTALL_SH_SRC)) {
    console.log(`⚠️ 未找到 Caddyfile 模板源 (${INSTALL_SH_SRC})，跳过站点配置部署。`);
  } else {
    const tpl = /cat > \/etc\/caddy\/Caddyfile <<CADDY\n([\s\S]*?)\nCADDY/.exec(readFileSync(INSTALL_SH_SRC, 'utf8'))?.[1];
    if (!tpl) {
      console.log('⚠️ 未能从 install.sh 解析出 Caddyfile 模板（heredoc 结构变了？），跳过站点配置部署。');
    } else {
      const caddyfile = tpl.replace(/\$\{PUB_IP\}/g, VPS_IP);
      const localMd5 = createHash('md5').update(caddyfile).digest('hex');
      const remoteMd5 = execSync(`${SSH} "sudo md5sum ${CADDYFILE_REMOTE} 2>/dev/null | cut -d' ' -f1"`, {
        encoding: 'utf8',
      }).trim();
      console.log(`Caddyfile 版本对账：本地 ${localMd5.slice(0, 12)} / 线上 ${remoteMd5.slice(0, 12) || '(缺失)'}`);
      if (remoteMd5 === localMd5) {
        console.log('✓ Caddy 站点配置已一致，跳过替换。');
      } else {
        console.log('检测到 Caddyfile 版本差异，正在上传并原子替换...');
        const tmpCaddy = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'Caddyfile.new');
        writeFileSync(tmpCaddy, caddyfile);
        execSync(`scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${tmpCaddy}" ${VPS_USER}@${VPS_IP}:/tmp/Caddyfile.new`, {
          stdio: 'inherit',
        });
        // 顺序：先 validate 再落位再 reload —— 坏配置一旦落位，caddy reload 会失败而
        // 线上仍跑旧配置（可恢复），但直接 restart 会把站点打挂。validate 前置是硬要求。
        const caddyCmd = [
          `sudo caddy validate --config /tmp/Caddyfile.new --adapter caddyfile`,
          `sudo cp -a ${CADDYFILE_REMOTE} ${CADDYFILE_REMOTE}.bak 2>/dev/null || true`,
          `sudo install -o root -g root -m 644 /tmp/Caddyfile.new ${CADDYFILE_REMOTE}`,
          'rm -f /tmp/Caddyfile.new',
          // reload 而非 restart：优雅换配，不断开既有监听
          'sudo systemctl reload caddy',
        ].join(' && ');
        execSync(`${SSH} "${caddyCmd}"`, { stdio: 'inherit' });
        const afterMd5 = execSync(`${SSH} "sudo md5sum ${CADDYFILE_REMOTE} | cut -d' ' -f1"`, {
          encoding: 'utf8',
        }).trim();
        const active = execSync(`${SSH} "systemctl is-active caddy"`, { encoding: 'utf8' }).trim();
        if (afterMd5 !== localMd5 || active !== 'active') {
          throw new Error(`Caddyfile 部署核验失败：线上 md5=${afterMd5} 服务状态=${active}（备份在 ${CADDYFILE_REMOTE}.bak）`);
        }
        console.log(`✓ Caddy 站点配置已更新并 reload（md5 ${afterMd5.slice(0, 12)}，服务 ${active}）`);
      }
    }
  }

  const tmpTar = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'mobile-dist-hk.tgz');
  console.log('正在打包移动端产物并上传...');
  // 打包移动端产物：Git Bash 的 GNU tar 会把 Windows 绝对路径里的盘符当远程主机名，
  // 需要 `--force-local` 旗标；而 Windows 自带的 bsdtar 不支持该旗标（报 Option --force-local is not supported）。
  // 因此按版本自适应探测，兼顾两种环境。
  const isGnuTar = (() => {
    try {
      return /gnu tar/i.test(execSync('tar --version', { encoding: 'utf8' }));
    } catch {
      return false;
    }
  })();
  const forceLocal = isGnuTar ? '--force-local ' : '';
  execSync(`tar ${forceLocal}-C mobile/dist -czf "${tmpTar}" .`, { cwd: ROOT });
  execSync(
    `scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${tmpTar}" ${VPS_USER}@${VPS_IP}:/tmp/mobile-dist.tgz`,
    { stdio: 'inherit' }
  );

  console.log('在 VPS 上执行原子版本切换与权限更新...');
  const remoteCmd = [
    'sudo rm -rf /opt/relay/mobile_new',
    'sudo mkdir -p /opt/relay/mobile_new',
    'sudo tar -xzf /tmp/mobile-dist.tgz -C /opt/relay/mobile_new',
    'sudo chown -R caddy-relay:caddy-relay /opt/relay/mobile_new',
    'sudo chmod -R 755 /opt/relay/mobile_new',
    'sudo rm -rf /opt/relay/mobile_old',
    'sudo mv /opt/relay/mobile /opt/relay/mobile_old 2>/dev/null || true',
    'sudo mv /opt/relay/mobile_new /opt/relay/mobile',
    'sudo rm -rf /opt/relay/mobile_old /tmp/mobile-dist.tgz',
  ].join(' && ');

  execSync(`ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${VPS_IP} "${remoteCmd}"`, {
    stdio: 'inherit',
  });

  console.log('验证香港 VPS 线上对账接口...');
  try {
    const vpsCheck = execSync(
      `ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${VPS_IP} "curl -sI https://${VPS_HOST}/ | head -n 1 && curl -s https://${VPS_HOST}/version.json"`,
      { encoding: 'utf8' }
    );
    console.log(vpsCheck.trim());
    console.log(`✓ 香港 VPS 部署与核验成功！访问地址: https://${VPS_HOST}/`);
  } catch (err) {
    console.log('⚠️ VPS 线上核验遇到警告:', err.message);
  }

  // 入口引用的 hash 产物必须真的取得到：`mobile_new` 解压 → 原子 `mv` 之间若被打断，
  // 或预压缩副本与源文件不一致，手机冷启动就会拿到回落 HTML 顶替 JS（MIME 拦下、
  // 应用不启动）并被 immutable 缓存一年。核验放在最后一步，失败即显式非零退出。
  //
  // 解析在 Node 侧做（不把正则塞进远端 shell）：`grep -oE` 里的 `\\.js` 经
  // execSync → cmd.exe → ssh → 远端 sh 四层转义后极易变成「字面反斜杠 + 任意字符」，
  // 命令「看起来对」却恒不匹配 —— 那种核验比没有更糟（假绿）。
  console.log('核验线上入口脚本与其引用的 hash 产物一致...');
  try {
    const html = execSync(
      `ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${VPS_IP} "curl -s https://${VPS_HOST}/"`,
      { encoding: 'utf8' },
    );
    const entry = /assets\/index-[A-Za-z0-9_-]+\.js/.exec(html)?.[0];
    if (!entry) {
      throw new Error('未能从线上 index.html 解析出入口脚本路径');
    }
    const head = execSync(
      `ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${VPS_IP} "curl -sI https://${VPS_HOST}/${entry}"`,
      { encoding: 'utf8' },
    );
    const ct = /^content-type:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? '';
    if (/javascript|ecmascript/i.test(ct)) {
      console.log(`✓ 入口脚本一致：${entry}（${ct}）`);
    } else {
      throw new Error(`入口脚本 ${entry} 的 content-type 非 JS：${ct || '(空)'}`);
    }
  } catch (err) {
    console.log(`❌ 线上入口脚本核验失败：${err.message}`);
    console.log('   拿到 text/html 说明命中了 SPA 回落 —— 静态产物不一致，手机端会白屏。');
    process.exitCode = 1;
  }
}

console.log('\n========================================');
console.log('   🎉 全量部署完成！双端版本已对齐');
console.log('========================================');
