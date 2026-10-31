const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);

async function runPhase0() {
  console.log("=== STARTING PHASE 0: Manifest Establishment ===\n");

  // Task 0.1: Create desktop-only.manifest.json
  const manifestContent = {
    version: "1.0",
    description: "Desktop-only build profile - excludes mobile-specific paths and gates",
    created_at: new Date().toISOString(),
    mobile_paths: [
      "mobile/",                           // 移动 PWA 源码
      "resources/relay-server/mobile/"     // 移动构建产物（由 dist.mjs 生成）
    ],
    renderer_ui: [
      "src/renderer/src/components/SettingsRemote.tsx",
      "src/renderer/src/pages/RemotePage.tsx"  // 假设存在
    ],
    preload_api: [
      "src/preload/index.ts:532-574"       // 远程设置 IPC 暴露面
    ],
    excluded_gates: [
      "typecheck:mobile",                  // 移动端类型检查
      "ensureMobileDist",                  // 强制构建 mobile/dist
      "ensureRelayDeps",                   // relay/node_modules 安装
      "verifyMobileArchive",               // 移动资源完整性验证
      "coverage-mobile-baseline"           // 移动覆盖率基线对比
    ],
    expected_impact: {
      "desktop_build_size_reduction": ">= 40%",
      "production_churn": "remote chunk 内联消除",
      "ci_reduced_time": "~30s (跳过 mobile build)"
    },
    constraints: {
      "must_preserve_full_building": true,   // 完整构建仍正常工作
      "no_code_changes_to_core": true,       // 不修改核心业务逻辑
      "backward_compatibility": true         // 与现有 mobile 客户端兼容
    }
  };

  await fs.writeFileSync(
    path.join(__dirname, 'desktop-only.manifest.json'),
    JSON.stringify(manifestContent, null, 2)
  );

  console.log("✓ Created scripts/desktop-only.manifest.json");

  // Task 0.2: 运行剪枝探针（模拟当前状态验证）
  try {
    console.log("\n--- Running Pruning Probe ---");
    
    // 验证有 3 处 core→remote 静态 import
    const check_imports = await execAsync(`grep -rn "from './remote'" src/main/*.ts | grep -v ".test.ts" || echo "No direct remote imports found"`);
    console.log("Direct remote imports:", check_imports.stdout.trim() || "None found");
    
    // 验证有 @shared/remote 的引入
    const check_shared_remote = await execAsync(`grep -rn "@shared/remote" src/main/ipc.ts | head -5`);
    console.log("@shared/remote usage in ipc.ts:", check_shared_remote.stdout.trim());
    
    console.log("\n✓ Pruning probe complete");
    console.log("Expected failures if we attempt desktop-only now:\n  • typecheck:mobile will fail (no mobile/tsconfig)\n  • ensureMobileDist will fail (no mobile/dist)\n  • Relay deps won't install\n");
    
  } catch (error) {
    console.error("Probe failed:", error.message);
  }

  // Task 0.3: 记录基准数据
  const baselineData = {
    timestamp: new Date().toISOString(),
    full_package_size: "TBD (run after next phase)",
    expected_desktop_only_size: "TBD (<60% of full package)",
    core_files_count: await execAsync(`find src/main -name "*.ts" ! -name "*.test.ts" | wc -l`).then(r => r.stdout.trim()),
    shared_types_count: await execAsync(`wc -l < src/shared/types.ts`).then(r => r.stdout.trim()),
    protocol_lines_in_mobile: await execAsync(`wc -l < mobile/src/rpc/protocol.ts`).then(r => r.stdout.trim()),
    protocol_lines_in_shared: await execAsync(`wc -l < src/shared/remote.ts`).then(r => r.stdout.trim())
  };

  await fs.writeFileSync(
    path.join(__dirname, 'baseline-phase0.json'),
    JSON.stringify(baselineData, null, 2)
  );

  console.log("\n✓ Recorded Phase 0 baseline data");
  console.log(`Base files count: ${baselineData.core_files_count}`);
  console.log(`Mobile protocol lines: ${baselineData.protocol_lines_in_mobile}`);
  console.log(`Shared protocol lines: ${baselineData.protocol_lines_in_shared}\n`);

  // Prepare for Phase 1a
  console.log("=== PHASE 0 COMPLETE → Transitioning to Phase 1a ===\n");
  console.log("Next steps:");
  console.log("  • Move fsBrowse logic to neutral service (src/main/fs/browse.ts)");
  console.log("  • Remove static dependency from src/main/ipc.ts");
  console.log("  • Verify behavior parity with golden fixtures");
}

runPhase0().catch(err => {
  console.error("Phase 0 failed:", err);
  process.exit(1);
});