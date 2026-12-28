// Vercel only. The local dashboard always serves public/ as checked in.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');

export function buildDemo(output) {
  // Require a fresh directory: never publish stale files or erase a user's directory.
  mkdirSync(output);
  function assets(dir) {
    mkdirSync(join(output, dir), { recursive: true });
    for (const item of readdirSync(join(root, 'public', dir), { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const file = join(dir, item.name);
      if (item.isDirectory()) assets(file);
      if (item.isFile() && /\.(js|css|svg|mjs|png|webp|woff2)$/.test(file)) {
        copyFileSync(join(root, 'public', file), join(output, file));
      }
    }
  }
  assets('');
  for (const file of ['banner.css', 'demo-mock.js']) {
    copyFileSync(join(root, 'demo', file), join(output, file));
  }
  const html = read('public/index.html');
  const styles = html.match(/<link rel="stylesheet"[^>]+>/g);
  if (!styles || !html.includes('src="/app.js"') || !html.includes('<script')) {
    throw Error('Check the dashboard entry point and styles before publishing the demo');
  }
  const landing = read('demo/landing.html').replace('<!-- dashboard styles -->', styles.join('\n  '));
  writeFileSync(join(output, 'index.html'), landing);
  writeFileSync(join(output, 'demo.html'), html.replace('<script',
    '<link rel="stylesheet" href="/banner.css" />\n  <script type="module" src="/demo-mock.js"></script>\n  <script'));
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildDemo(join(root, '.vercel-static'));
}
