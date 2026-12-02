#!/usr/bin/env node
/**
 * Artifact Verification Script - Verifies build output meets requirements
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveProfile } from './pack-target.mjs';

const ROOT = process.cwd();
const PROFILE = resolveProfile(process.argv.slice(2));

function main() {
  console.log(`Verifying ${PROFILE} build artifacts...`);
  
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
        console.error(`✗ Found remote-related code in ${file}`);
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
  
  console.log(`✓ ${PROFILE} artifact verification passed`);
}

main();
