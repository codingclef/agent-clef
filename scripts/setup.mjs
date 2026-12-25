#!/usr/bin/env node
import { applyGlobalRules } from '../src/setup.mjs';

const result = applyGlobalRules();

console.log('\n  🎼 AgentClef 글로벌 규칙 자동 설정\n');
if (result.updated.length > 0) {
  console.log('  ✅ 새로 등록됨:');
  for (const item of result.updated) {
    console.log(`     - ${item.agent}: ${item.rulePath}`);
  }
}
if (result.skipped.length > 0) {
  console.log('  ℹ️ 이미 등록됨 (변경 없음):');
  for (const item of result.skipped) {
    console.log(`     - ${item.agent}: ${item.rulePath}`);
  }
}
if (result.updated.length === 0 && result.skipped.length === 0) {
  console.log('  감지된 로컬 에이전트(~/.gemini/antigravity, ~/.codex, ~/.claude)가 없습니다.');
}
console.log('');
