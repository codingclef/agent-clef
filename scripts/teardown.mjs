#!/usr/bin/env node
// Undoes what setup and autostart:install changed outside this folder. The app folder and
// its data are never deleted, and login autostart of another copy of the app is left alone.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (script, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { stdio: 'inherit' }).status === 0;

const rules = run('setup.mjs', '--remove');
const autostart = process.platform !== 'darwin' || run('autostart.mjs', 'uninstall', '--own');

if (!rules) console.log('  ⚠️ Some rules are still in place. See the files listed above.');
if (!autostart) console.log('  ⚠️ Login autostart could not be removed. See the message above.');
console.log('  Your data was not deleted. Remove these yourself if you no longer need them:');
console.log(`     - App:  ${root}`);
console.log(`     - Data: ${path.join(root, 'data')}\n`);
if (!rules || !autostart) process.exitCode = 1;
