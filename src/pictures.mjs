import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linksIn } from './links.mjs';

// Pictures that an agent shows are files anywhere on this Mac. The page never names a path: it gets
// an ID for each picture of an answer, and only a file with such an ID that really holds a picture
// is handed out.

const NAME = /\.(?:png|jpe?g|webp|gif)$/i;
const MAX_BYTES = 30 * 1024 * 1024;
const MAX_KNOWN = 5000;
const MAX_LISTED = 200; // of one answer

/** The local pictures an answer shows or links to: { image, start, end, label, target }, with the target as written. */
export const pictureReferences = (text) => linksIn(String(text ?? '')).filter(({ target }) =>
  NAME.test(target) && (!/^[a-z][a-z\d+.-]*:/i.test(target) || /^file:\/\/\//i.test(target)));

/** Where a target points, or null. Relative ones start at the folder of the session. */
export function localFile(target, cwd) {
  let file = String(target ?? '').replace(/^file:\/\//i, '');
  if (file.includes('\0')) return null;
  if (file.startsWith('~/')) file = path.join(os.homedir(), file.slice(2));
  if (!path.isAbsolute(file)) {
    if (!cwd || !path.isAbsolute(cwd)) return null;
    file = path.join(cwd, file);
  }
  if (/%[\da-f]{2}/i.test(file) && !fs.existsSync(file)) {
    try { file = decodeURIComponent(file); } catch { /* the percent sign belongs to the name */ }
    if (file.includes('\0')) return null;
  }
  return path.normalize(file);
}

export function pictureFile(target, cwd) {
  const file = localFile(target, cwd);
  return file && NAME.test(file) ? file : null;
}

/** Gives files IDs that say nothing about them: only a file that got one can be asked for. */
export function fileIds() {
  const secret = crypto.randomBytes(32);
  const known = new Map(); // ID -> file, least recently shown first
  return {
    file: (id) => known.get(id),
    idOf(file) {
      const id = crypto.createHmac('sha256', secret).update(file).digest('base64url').slice(0, 32);
      known.delete(id);
      known.set(id, file);
      if (known.size > MAX_KNOWN) known.delete(known.keys().next().value);
      return id;
    },
  };
}

const ids = fileIds();

/** Changes whenever the file does, so that the page loads a picture again that was made anew. */
function versionOf(file) {
  try {
    const { mtimeMs, size } = fs.statSync(file);
    return `${Math.round(mtimeMs).toString(36)}-${size.toString(36)}`;
  } catch {
    return '';
  }
}

/**
 * What the page needs to show the pictures of one answer: [{ id, version, label, name, target }]. Those in
 * `sent` were handed over next to the text as { path, label } and have no target.
 */
export function listPictures(text, cwd, sent = []) {
  const list = [];
  const add = (file, rest) => {
    if (file && list.length < MAX_LISTED) list.push({ id: ids.idOf(file), version: versionOf(file), name: path.basename(file), ...rest });
  };
  const targets = new Set();
  for (const { target, label } of pictureReferences(text)) {
    if (!targets.has(target)) add(pictureFile(target, cwd), { label, target });
    targets.add(target);
  }
  for (const { path: file, label, cwd: from } of sent) add(pictureFile(file, from || cwd), { label });
  return list;
}

/** The kind of picture by its content. A file can have any name. */
export function pictureType(head) {
  const ascii = head.toString('latin1');
  if (ascii.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (ascii.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(ascii)) return 'image/gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Reads a listed picture: { type, data }, or { status } with the reason why there is none. */
export async function readPicture(id) {
  const file = ids.file(id);
  if (!file) return { status: 404 };
  let handle;
  try {
    // Without O_NONBLOCK, opening a named pipe would wait for a writer.
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: 415 };
    if (stat.size > MAX_BYTES) return { status: 413 };
    const head = Buffer.alloc(16);
    await handle.read(head, 0, 16, 0);
    const type = pictureType(head);
    if (!type) return { status: 415 };
    // Read from the file that was checked, also if its name now leads elsewhere.
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(data, 0, stat.size, 0);
    return { type, data: data.subarray(0, bytesRead) };
  } catch (err) {
    return { status: err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 410 : 403 };
  } finally {
    await handle?.close();
  }
}
