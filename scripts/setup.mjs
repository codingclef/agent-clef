#!/usr/bin/env node
import { applyGlobalRules } from '../src/setup.mjs';

const langArg = process.argv.find((a) => a.startsWith('--lang='))?.split('=')[1];
const lang = ['en', 'ko', 'ja'].includes(langArg) ? langArg : 'en';
const result = applyGlobalRules({ lang });

console.log(`\n  🎼 AgentClef Global Rules Setup (${lang.toUpperCase()})\n`);
if (result.updated.length > 0) {
  console.log('  ✅ Added:');
  for (const item of result.updated) {
    console.log(`     - ${item.agent}: ${item.rulePath}`);
  }
}
if (result.skipped.length > 0) {
  console.log('  ℹ️ Already configured (unchanged):');
  for (const item of result.skipped) {
    console.log(`     - ${item.agent}: ${item.rulePath}`);
  }
}
if (result.updated.length === 0 && result.skipped.length === 0) {
  console.log('  No local agents detected (~/.gemini/antigravity, ~/.codex, ~/.claude).');
}
console.log('');
