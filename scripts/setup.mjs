#!/usr/bin/env node
// Adds the status tag rule to the global rule files of the installed agents.
//   --lang=en|ko|ja  language of the rule
//   --preview        show what would change, change nothing
//   --pending        only list the files that would change (used by install.sh)
//   --remove         take the rule out again
import { applyGlobalRules, getRuleBlock, previewGlobalRules, removeGlobalRules } from '../src/setup.mjs';

const has = (flag) => process.argv.includes(flag);
const langArg = process.argv.find((a) => a.startsWith('--lang='))?.split('=')[1];
const lang = ['en', 'ko', 'ja'].includes(langArg) ? langArg : 'en';

function list(title, items, note = () => '') {
  if (items.length === 0) return;
  console.log(`  ${title}`);
  for (const item of items) console.log(`     - ${item.agent}: ${item.rulePath}${note(item)}`);
}

function reportFailed(items) {
  list('⚠️ Could not read or write (left as is):', items, (item) => `\n       ${item.error}`);
  if (items.length > 0) process.exitCode = 1;
}

function preview() {
  const { pending, configured, failed } = previewGlobalRules();
  if (pending.length > 0) {
    list('These files would change:', pending, (item) => (item.exists ? '' : ' (new file)'));
    console.log('\n  This text would be added at the end:\n');
    console.log(getRuleBlock(lang).trimEnd().split('\n').map((line) => `     | ${line}`).join('\n'));
    console.log('');
  }
  list('ℹ️ Already configured (unchanged):', configured);
  reportFailed(failed);
  if (pending.length + configured.length + failed.length === 0) noAgents();
}

function noAgents() {
  console.log('  No local agents detected (~/.gemini/antigravity, ~/.codex, ~/.claude).');
}

function remove() {
  const { removed, kept, absent, failed } = removeGlobalRules();
  list('✅ Removed:', removed, (item) => (item.empty ? ' (the file is now empty; delete it if you do not need it)' : ''));
  list('✋ Not removed, because the text was edited, extended, or may be quoted in a code block. Edit it yourself:', kept,
    (item) => ` (line ${item.lines.join(', ')})`);
  list('ℹ️ No AgentClef rule here:', absent);
  reportFailed(failed);
  if (kept.length > 0) process.exitCode = 1;
}

function apply() {
  let result;
  try {
    result = applyGlobalRules({ lang });
  } catch (err) {
    if (!err.result) throw err;
    result = err.result;
  }
  list('✅ Added:', result.updated);
  list('ℹ️ Already configured (unchanged):', result.skipped);
  reportFailed(result.failed);
  if (result.updated.length + result.skipped.length + result.failed.length === 0) noAgents();
  if (result.updated.length > 0) console.log('\n  To undo: npm run setup:remove');
}

if (has('--pending')) {
  for (const item of previewGlobalRules().pending) console.log(item.rulePath);
} else {
  console.log(`\n  🎼 AgentClef Global Rules ${has('--remove') ? 'Removal' : `Setup (${lang.toUpperCase()})`}\n`);
  if (has('--remove')) remove();
  else if (has('--preview')) preview();
  else apply();
  console.log('');
}
