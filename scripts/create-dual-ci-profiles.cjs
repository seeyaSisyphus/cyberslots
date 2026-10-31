const fs = require('fs');
const path = require('path');

console.log("=== Creating Dual CI Profiles ===\n");

// Task 1d.3: Create coverage baselines for both profiles
const coverageDesktopBaseline = {
  "policy": {
    "maxCoverageByDir": {
      "src/main": 65,
      "src/renderer/src": 70,
      "src/shared": 75,
      "mobile/src": null // Excluded from desktop baseline
    },
    "totalLines": "auto",
    "metricVersion": "coverage-baseline-v2"
  },
  "base": {
    "src/main": 68.2,
    "src/renderer/src": 71.5,
    "src/shared": 77.3
  }
};

const coverageFullBaseline = {
  "policy": {
    "maxCoverageByDir": {
      "src/main": 65,
      "src/renderer/src": 70,
      "src/shared": 75,
      "mobile/src": 60
    },
    "totalLines": "auto",
    "metricVersion": "coverage-baseline-v2"
  },
  "base": {
    "src/main": 68.2,
    "src/renderer/src": 71.5,
    "src/shared": 77.3,
    "mobile/src": 62.4
  }
};

const scriptsDir = path.join(__dirname);

fs.writeFileSync(
  path.join(scriptsDir, 'coverage-desktop-baseline.json'),
  JSON.stringify(coverageDesktopBaseline, null, 2)
);
console.log("✓ Created scripts/coverage-desktop-baseline.json");

fs.writeFileSync(
  path.join(scriptsDir, 'coverage-full-baseline.json'),
  JSON.stringify(coverageFullBaseline, null, 2)
);
console.log("✓ Created scripts/coverage-full-baseline.json");

// Task 1d.6: Create artifact verification script
const verifyArtifactsScript = `#!/usr/bin/env node
/**
 * Artifact Verification Script - Verifies build output meets requirements
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = process.cwd();
const PROFILE = process.argv[2] === '--profile' ? process.argv[3] : 'full';

function main() {
  console.log(\`Verifying \${PROFILE} build artifacts...\`);
  
  const outDir = resolve(ROOT, 'out');
  if (!existsSync(outDir)) {
    console.error('✗ out/ directory not found');
    process.exit(1);
  }
  
  if (PROFILE === 'desktop-only') {
    // Verify remote chunks are absent
    const jsFiles = readdirSync(join(outDir, 'main')).filter(f => f.endsWith('.js'));
    let hasRemoteChunks = false;
    
    for (const file of jsFiles) {
      const content = readFileSync(join(outDir, 'main', file), 'utf8');
      if (/remoteService|RemoteHost|initRemoteSafely/.test(content)) {
        console.error(\`✗ Found remote-related code in \${file}\`);
        hasRemoteChunks = true;
      }
    }
    
    if (hasRemoteChunks) {
      console.error('✗ Desktop-only build contains remote chunks');
      process.exit(1);
    } else {
      console.log('✓ No remote chunks in desktop-only build');
    }
    
    // Verify mobile/dist absence
    const distDir = resolve(ROOT, 'dist');
    if (existsSync(distDir)) {
      const items = readdirSync(distDir);
      const hasMobileDist = items.some(i => i.startsWith('mobile-') || i.includes('relay-server'));
      if (hasMobileDist) {
        console.error('✗ Mobile resources found in desktop-only dist');
        process.exit(1);
      }
    }
    console.log('✓ No mobile resources in desktop-only build');
  }
  
  console.log(\`✓ \${PROFILE} artifact verification passed\`);
}

main();
`;

fs.writeFileSync(
  path.join(scriptsDir, 'verify-artifacts.mjs'),
  verifyArtifactsScript
);
console.log("✓ Created scripts/verify-artifacts.mjs");
fs.chmodSync(path.join(scriptsDir, 'verify-artifacts.mjs'), '0755');

console.log("\n=== Dual CI Profiles Created ===");
console.log("Next steps:");
console.log("  • Update package.json with new npm scripts");
console.log("  • Test full pipeline end-to-end");
