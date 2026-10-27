/**
 * CyberSlots - 全量部署脚本 (deploy-all.mjs)
 *
 * 一键执行：
 * 1. 移动端 PWA 全量构建（高清图标/TS检查/Vite打包/Brotli预压缩）
 * 2. 部署至本地局域网（resources/relay-server/mobile + dist/win-unpacked）
 * 3. 部署至配置的云端中继 VPS（节点、地址与凭据来自 .dev/deploy-targets.local.json，已忽略）：
 *    PWA 产物 + **中继本体 relay.js**
 * 4. 各端线上版本与接口核验
 *
 * 为什么必须部署 relay.js：中继与 PWA 是两套独立部署物。历史上这里只覆盖 PWA
 * 目录，relay.js 的改动永远到不了线上 —— 2026-09-24 手机端「一直重连」事故就是
 * 这么来的：桌面 host 腿的单帧上限已提到 32MiB，线上中继仍停在 8MiB，任何超过
 * 8MiB 的业务帧都被中继以 1009 断连（当天实测 25 次，全部落在 VPS 腿）。
 * 中继本体走「md5 对账 → 有差异才替换并重启」，同版本重复部署不打断在线连接。
 */

import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 部署目标与凭据**不入库**：默认从 .dev/deploy-targets.local.json 读取
 *  （.dev/ 已在 .gitignore 中），可用 DEPLOY_TARGETS_FILE 指向别的本地文件。
 *  仓库内脚本只保留通用逻辑；真实 IP、用户名与密钥路径不得写回源码。 */
const TARGETS_FILE = process.env.DEPLOY_TARGETS_FILE || path.join(ROOT, '.dev', 'deploy-targets.local.json');

function expandHome(p) {
  if (!p) return '';
  if (p === '~') return process.env.HOME || process.env.USERPROFILE || '';
  if (p.startsWith('~/')) return path.join(process.env.HOME || process.env.USERPROFILE || '', p.slice(2));
  return p;
}

function loadDeployConfig() {
  if (!existsSync(TARGETS_FILE)) {
    console.error(`❌ 未找到部署目标配置：${TARGETS_FILE}`);
    console.error('   请创建 .dev/deploy-targets.local.json（该目录已被忽略），格式：');
    console.error('   { "user": "<ssh-user>", "sshKey": "~/.ssh/<key>", "targets": [{ "name": "...", "ip": "...", "host": "..." }] }');
    process.exit(1);
  }
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(TARGETS_FILE, 'utf8'));
  } catch (err) {
    console.error(`❌ 部署目标配置解析失败：${TARGETS_FILE}：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const targets = (Array.isArray(cfg?.targets) ? cfg.targets : []).filter(
    (t) => t && typeof t.name === 'string' && t.name && typeof t.ip === 'string' && t.ip,
  );
  if (targets.length === 0) {
    console.error(`❌ 部署目标配置里没有有效 targets（需要 name/ip，host 可选）：${TARGETS_FILE}`);
    process.exit(1);
  }
  return {
    user: typeof cfg?.user === 'string' ? cfg.user : process.env.DEPLOY_USER || '',
    sshKey: typeof cfg?.sshKey === 'string' ? cfg.sshKey : '',
    targets,
  };
}

const DEPLOY = loadDeployConfig();
const VPS_TARGETS = DEPLOY.targets;
const VPS_USER = DEPLOY.user;

const cliArgs = process.argv.slice(2);
const ipArgIdx = cliArgs.indexOf('--ip');
const filterIp = ipArgIdx !== -1 ? cliArgs[ipArgIdx + 1] : undefined;
const activeTargets = filterIp ? VPS_TARGETS.filter((t) => t.ip === filterIp) : VPS_TARGETS;
if (activeTargets.length === 0) {
  console.error(`❌ 未找到匹配的 VPS 目标: ${filterIp}`);
  process.exit(1);
}

// Windows 有 USERPROFILE，Linux/macOS 只有 HOME —— 双端都取到再拼接，缺一即空串兜底。
// 未配置 sshKey 时回落 ~/.ssh/deploy_key；文件不存在则跳过云端部署（不阻断局域网/构建）。
const SSH_KEY =
  expandHome(DEPLOY.sshKey) || path.join(process.env.HOME || process.env.USERPROFILE || '', '.ssh', 'deploy_key');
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

// 3. 部署至各个云端中继 VPS
console.log('\n==> [3/4] 部署至云端中继 VPS...');
if (!existsSync(SSH_KEY)) {
  console.log(`⚠️ 未找到 SSH 密钥 (${SSH_KEY})，跳过云端 VPS 部署。`);
} else {
  // 打包移动端产物（全量中继共用同一份 bundle）
  const tmpTar = path.join(os.tmpdir(), 'mobile-dist-all.tgz');
  console.log('正在打包移动端产物...');
  const isGnuTar = (() => {
    try {
      return /gnu tar/i.test(execSync('tar --version', { encoding: 'utf8' }));
    } catch {
      return false;
    }
  })();
  const forceLocal = isGnuTar ? '--force-local ' : '';
  execSync(`tar ${forceLocal}-C mobile/dist -czf "${tmpTar}" .`, { cwd: ROOT });

  let hasVerificationError = false;

  for (const [idx, vps] of activeTargets.entries()) {
    const stepLabel = `[3.${idx + 1}/${activeTargets.length}]`;
    console.log(`\n========================================`);
    console.log(`==> ${stepLabel} 目标中继: ${vps.name} (${vps.ip})`);
    console.log(`========================================`);
    // host 可选：未配置时沿用 sslip.io 约定（公共 DNS 服务，不含个人资产）。
    const host = vps.host || `${vps.ip}.sslip.io`;
    const SSH = `ssh -o ConnectTimeout=15 -i "${SSH_KEY}" ${VPS_USER}@${vps.ip}`;

    try {
      execSync(`${SSH} "true"`, { stdio: 'ignore' });
    } catch (connErr) {
      console.log(`❌ 无法通过 SSH 连接至 ${vps.name} (${vps.ip})，跳过该节点部署: ${connErr.message}`);
      hasVerificationError = true;
      continue;
    }

    // 3a. 中继本体：与线上 md5 对账，有差异才替换并重启（同版本重复部署不打断连接）。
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
          `scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${RELAY_JS_SRC}" ${VPS_USER}@${vps.ip}:/tmp/relay-new.js`,
          { stdio: 'inherit' }
        );
        const relayCmd = [
          `sudo cp -a ${RELAY_JS_REMOTE} ${RELAY_JS_REMOTE}.bak 2>/dev/null || true`,
          `sudo install -o caddy-relay -g caddy-relay -m 644 /tmp/relay-new.js ${RELAY_JS_REMOTE}`,
          'rm -f /tmp/relay-new.js',
          'sudo systemctl restart relay',
          '(sudo systemctl restart relay2 2>/dev/null || true)',
        ].join(' && ');
        execSync(`${SSH} "${relayCmd}"`, { stdio: 'inherit' });
        const afterMd5 = execSync(`${SSH} "md5sum ${RELAY_JS_REMOTE} | cut -d' ' -f1"`, { encoding: 'utf8' }).trim();
        const active = execSync(`${SSH} "systemctl is-active relay"`, { encoding: 'utf8' }).trim();
        if (afterMd5 !== localMd5 || active !== 'active') {
          throw new Error(`中继部署核验失败：线上 md5=${afterMd5} 服务状态=${active}（备份在 ${RELAY_JS_REMOTE}.bak）`);
        }
        console.log(`✓ 中继已更新并重启（md5 ${afterMd5.slice(0, 12)}，服务 ${active}）`);
      }

      // 确保第二台中继实例（relay2）在 VPS 上就绪（缺失时自愈）
      const ensureRelay2Cmd = [
        'if [ ! -f /etc/relay2.env ] && [ -f /etc/relay.env ]; then sudo install -o root -g root -m 600 /etc/relay.env /etc/relay2.env; fi',
        'if [ ! -f /etc/systemd/system/relay2.service ]; then ' +
          'sudo bash -c \'cat > /etc/systemd/system/relay2.service << "UNIT2"\n' +
          '[Unit]\nDescription=CyberSlots Relay (2nd instance, /ws2 -> 9091)\nAfter=network.target\n\n' +
          '[Service]\nExecStart=/usr/bin/node /opt/relay/relay.js\nWorkingDirectory=/opt/relay\nRestart=always\nRestartSec=3\n' +
          'User=caddy-relay\nGroup=caddy-relay\nEnvironment=RELAY_PORT=9091\nEnvironmentFile=/etc/relay2.env\n\n' +
          '[Install]\nWantedBy=multi-user.target\nUNIT2\' && ' +
          'sudo systemctl daemon-reload && sudo systemctl enable --now relay2 && echo "✓ relay2 服务已新建并启动"; ' +
          'fi',
      ].join(' && ');
      execSync(`${SSH} "${ensureRelay2Cmd}"`, { stdio: 'inherit' });
    }

    // 3b. Caddy 站点配置：与线上 md5 对账，有差异才替换并 reload。
    if (!existsSync(INSTALL_SH_SRC)) {
      console.log(`⚠️ 未找到 Caddyfile 模板源 (${INSTALL_SH_SRC})，跳过站点配置部署。`);
    } else {
      const tpl = /cat > \/etc\/caddy\/Caddyfile <<CADDY\n([\s\S]*?)\nCADDY/.exec(readFileSync(INSTALL_SH_SRC, 'utf8'))?.[1];
      if (!tpl) {
        console.log('⚠️ 未能从 install.sh 解析出 Caddyfile 模板（heredoc 结构变了？），跳过站点配置部署。');
      } else {
        const caddyfile = tpl.replace(/\$\{PUB_IP\}/g, vps.ip);
        const localMd5 = createHash('md5').update(caddyfile).digest('hex');
        const remoteMd5 = execSync(`${SSH} "sudo md5sum ${CADDYFILE_REMOTE} 2>/dev/null | cut -d' ' -f1"`, {
          encoding: 'utf8',
        }).trim();
        console.log(`Caddyfile 版本对账：本地 ${localMd5.slice(0, 12)} / 线上 ${remoteMd5.slice(0, 12) || '(缺失)'}`);
        if (remoteMd5 === localMd5) {
          console.log('✓ Caddy 站点配置已一致，跳过替换。');
        } else {
          console.log('检测到 Caddyfile 版本差异，正在上传并原子替换...');
          const tmpCaddy = path.join(os.tmpdir(), `Caddyfile.${vps.ip}.new`);
          writeFileSync(tmpCaddy, caddyfile);
          execSync(`scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${tmpCaddy}" ${VPS_USER}@${vps.ip}:/tmp/Caddyfile.new`, {
            stdio: 'inherit',
          });
          const caddyCmd = [
            `sudo caddy validate --config /tmp/Caddyfile.new --adapter caddyfile`,
            `sudo cp -a ${CADDYFILE_REMOTE} ${CADDYFILE_REMOTE}.bak 2>/dev/null || true`,
            `sudo install -o root -g root -m 644 /tmp/Caddyfile.new ${CADDYFILE_REMOTE}`,
            'rm -f /tmp/Caddyfile.new',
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

    // 3c. 移动端 PWA 产物上传与原子替换
    console.log(`正在上传移动端产物至 ${vps.name}...`);
    execSync(
      `scp -o ConnectTimeout=15 -i "${SSH_KEY}" "${tmpTar}" ${VPS_USER}@${vps.ip}:/tmp/mobile-dist.tgz`,
      { stdio: 'inherit' }
    );

    console.log(`在 ${vps.name} 上执行原子版本切换与权限更新...`);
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

    execSync(`${SSH} "${remoteCmd}"`, {
      stdio: 'inherit',
    });

    console.log(`验证 ${vps.name} 线上对账接口...`);
    try {
      const vpsCheck = execSync(
        `${SSH} "curl -sI https://${host}/ | head -n 1 && curl -s https://${host}/version.json"`,
        { encoding: 'utf8' }
      );
      console.log(vpsCheck.trim());
      console.log(`✓ ${vps.name} 部署与核验成功！访问地址: https://${host}/`);
    } catch (err) {
      console.log(`⚠️ ${vps.name} 线上核验遇到警告:`, err.message);
    }

    console.log(`核验 ${vps.name} 线上入口脚本与其引用的 hash 产物一致...`);
    try {
      const html = execSync(
        `${SSH} "curl -s https://${host}/"`,
        { encoding: 'utf8' },
      );
      const entry = /assets\/index-[A-Za-z0-9_-]+\.js/.exec(html)?.[0];
      if (!entry) {
        throw new Error('未能从线上 index.html 解析出入口脚本路径');
      }
      const head = execSync(
        `${SSH} "curl -sI https://${host}/${entry}"`,
        { encoding: 'utf8' },
      );
      const ct = /^content-type:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? '';
      if (/javascript|ecmascript/i.test(ct)) {
        console.log(`✓ 入口脚本一致：${entry}（${ct}）`);
      } else {
        throw new Error(`入口脚本 ${entry} 的 content-type 非 JS：${ct || '(空)'}`);
      }
    } catch (err) {
      console.log(`❌ ${vps.name} 线上入口脚本核验失败：${err.message}`);
      console.log('   拿到 text/html 说明命中了 SPA 回落 —— 静态产物不一致，手机端会白屏。');
      hasVerificationError = true;
    }
  }

  try {
    if (existsSync(tmpTar)) rmSync(tmpTar, { force: true });
  } catch {}

  if (hasVerificationError) {
    process.exitCode = 1;
  }
}

console.log('\n========================================');
console.log('   🎉 全量部署完成！双端版本已对齐');
console.log('========================================');
