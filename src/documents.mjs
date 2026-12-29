import fs from 'node:fs';
import path from 'node:path';
import { linksIn } from './links.mjs';
import { fileIds, listPictures, localFile } from './pictures.mjs';

// Documents that an agent wrote for the user next to its answer. The adapter names them and the folder
// they have to be in; as with pictures, the page only gets an ID.

const MAX_BYTES = 512 * 1024;
const ids = fileIds();
const folders = new Map(); // file -> the folder it has to be in

/** The real path of a file in `folder`, { missing } when it is gone, or null when it is somewhere else. */
export function insideFolder(file, folder) {
  const within = (child, parent) => child.startsWith(parent + path.sep);
  if (!within(path.resolve(file), path.resolve(folder))) return null;
  try {
    const real = fs.realpathSync(file);
    return within(real, fs.realpathSync(folder)) ? { file: real } : null;
  } catch {
    return { file: path.resolve(file), missing: true };
  }
}

/** The title of a document and its text without it. */
function splitTitle(text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split('\n');
  let title = /^#[ \t]/.test(lines[0]) ? lines[0].slice(1).trim() : '';
  while (/[ \t#]$/.test(title)) title = title.slice(0, -1);
  return title && title.length <= 300 ? { title: title.replace(/[*_`]/g, ''), text: lines.slice(1).join('\n').trim() } : { title: '', text: lines.join('\n') };
}

function titleOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return '';
    const head = Buffer.alloc(2048);
    return splitTitle(head.toString('utf8', 0, fs.readSync(fd, head, 0, head.length, 0))).title;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Adds the documents to each turn: [{ id, title, name, summary, asks, kind, targets, card }]. `targets` are
 * the links of the turn that lead to the document. One without `card` was handed over in another turn.
 */
export function withDocuments(turns) {
  const all = new Map(); // path as recorded -> what the page gets
  for (const { docs = [] } of turns) {
    for (const { path: file, folder, summary, asks } of docs) {
      const place = insideFolder(file, folder);
      if (!place) continue;
      const kind = place.missing ? 'missing' : /\.html?$/i.test(place.file) ? 'html' : 'text';
      if (kind === 'text') folders.set(place.file, folder);
      all.set(path.resolve(file), { name: path.basename(file), summary, asks, kind,
        title: (kind === 'text' && titleOf(place.file)) || '', ...(kind === 'text' && { id: ids.idOf(place.file) }) });
    }
  }
  return turns.map(({ docs = [], ...turn }) => {
    if (!all.size || turn.role !== 'assistant') return turn;
    const own = new Set(docs.map((doc) => path.resolve(doc.path)));
    const links = linksIn(turn.text).filter(({ image }) => !image)
      .map(({ label, target }) => ({ label, target, file: localFile(target.replace(/#.*$/, '')) }));
    const documents = [];
    for (const [file, doc] of all) {
      const mine = links.filter((link) => link.file === file);
      if (!own.has(file) && !mine.length) continue;
      documents.push({ ...doc, title: doc.title || mine[0]?.label || doc.name, targets: mine.map(({ target }) => target), card: own.has(file) });
    }
    return documents.length ? { ...turn, documents } : turn;
  });
}

/** Reads a listed document: { title, name, text, pictures }, or { status } with the reason why there is none. */
export async function readDocument(id) {
  const file = ids.file(id);
  if (!file) return { status: 404 };
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const stat = await handle.stat();
    // A link may have taken the place of a folder on the way since the document was listed.
    const place = insideFolder(file, folders.get(file));
    const now = place && !place.missing && fs.statSync(place.file);
    if (!now || now.ino !== stat.ino || now.dev !== stat.dev) return { status: 403 };
    if (!stat.isFile()) return { status: 415 };
    if (stat.size > MAX_BYTES) return { status: 413 };
    const { title, text } = splitTitle(await handle.readFile('utf8'));
    return { title, text, name: path.basename(file), pictures: listPictures(text, path.dirname(file)) };
  } catch (err) {
    return { status: err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 410 : 403 };
  } finally {
    await handle?.close();
  }
}
