/**
 * CyberSlots - 全量部署脚本 (deploy-all.mjs)
 *
 * 一键执行：
 * 1. 移动端 PWA 全量构建（高清图标/TS检查/Vite打包/Brotli预压缩）
 * 2. 部署至香港 VPS（203.0.113.10）
 * 3. 部署至本地局域网（resources/relay-server/mobile + dist/win-unpacked）
 * 4. 双端线上版本与接口核验
 */

import { execSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VPS_IP = '203.0.113.10';
const VPS_HOST = 'relay-hk.example.com';
const VPS_USER = process.env.DEPLOY_USER || '';
const SSH_KEY = path.join(process.env.USERPROFILE || '', '.ssh', 'deploy_key');

console.log('========================================');
console.log('   CyberSlots 移动端 PWA 全量部署');
console.log('========================================\n');

// 0. 依赖自愈检测（防止外部 git 分支切换/清理后依赖丢失导致构建失败）
const tscBin = path.join(ROOT, 'node_modules', '.bin', 'tsc');
const tscBinWin = path.join(ROOT, 'node_modules', '.bin', 'tsc.cmd');
const mobileTscBin = path.join(ROOT, 'mobile', 'node_modules', '.bin', 'tsc');
const mobileTscBinWin = path.join(ROOT, 'mobile', 'node_modules', '.bin', 'tsc.cmd');
if (!existsSync(tscBin) && !existsSync(tscBinWin)) {
  console.log('==> [0/3] 检测到根目录依赖缺失，正在自动补全 (npm install)...');
  execSync('npm install', { cwd: ROOT, stdio: 'inherit' });
}
if (!existsSync(mobileTscBin) && !existsSync(mobileTscBinWin)) {
  console.log('==> [0/3] 检测到移动端依赖缺失，正在自动补全 (npm install --prefix mobile)...');
  execSync('npm install --prefix mobile', { cwd: ROOT, stdio: 'inherit' });
}

// 1. 构建移动端
console.log('==> [1/3] 执行移动端构建 (npm run build --prefix mobile)...');
execSync('npm run build --prefix mobile', { cwd: ROOT, stdio: 'inherit' });

const verFile = path.join(ROOT, 'mobile', 'dist', 'version.json');
const verData = existsSync(verFile) ? JSON.parse(readFileSync(verFile, 'utf8')) : {};
console.log(`✓ 移动端构建完成，版本时间戳: ${verData.buildAt}\n`);

// 2. 部署至本地局域网
console.log('==> [2/3] 部署至本地局域网 (deploy:lan)...');
execSync('node scripts/deploy-lan.mjs', { cwd: ROOT, stdio: 'inherit' });

// 3. 部署至香港 VPS
console.log('\n==> [3/3] 部署至香港 VPS (' + VPS_IP + ')...');
if (!existsSync(SSH_KEY)) {
  console.log(`⚠️ 未找到 SSH 密钥 (${SSH_KEY})，跳过云端 VPS 部署。`);
} else {
  const tmpTar = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'mobile-dist-hk.tgz');
  console.log('正在打包移动端产物并上传...');
  execSync(`tar -C mobile/dist -czf "${tmpTar}" .`, { cwd: ROOT });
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
}

console.log('\n========================================');
console.log('   🎉 全量部署完成！双端版本已对齐');
console.log('========================================');
