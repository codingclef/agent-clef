import fs from 'node:fs';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { tailRecords } from './utils.mjs';

const MAX_UNPACKED = 2 * 1024 * 1024 * 1024;

const failure = (code) => Object.assign(new Error(code), { code });

/** The unpacked size that a zstd frame states in its header, which Codex always writes. Null if it does not. */
function statedSize(header) {
  if (header.length < 6 || header.readUInt32LE(0) !== 0xFD2FB528) return null;
  const flags = header[4];
  const isSingleSegment = Boolean(flags & 0x20);
  const bytes = [isSingleSegment ? 1 : 0, 2, 4, 8][flags >> 6];
  const at = 5 + (isSingleSegment ? 0 : 1) + [0, 1, 2, 4][flags & 3];
  if (!bytes || header.length < at + bytes) return null;
  if (bytes === 8) return Number(header.readBigUInt64LE(at));
  return header.readUIntLE(at, bytes) + (bytes === 2 ? 256 : 0);
}

/**
 * Unpack a .zst transcript and return `read(options)`, which finds records at its end like
 * readTailRecords. Unpacking goes from the start to the end outside of the main thread. Only the
 * last `keep` bytes stay in memory, and nothing is written to disk.
 */
export async function unpackTail(filePath, keep, maxBytes = MAX_UNPACKED) {
  // Node.js has it since 22.15 and 23.8.
  if (!zlib.createZstdDecompress) throw failure('zstd: Node.js 22.15+');
  const chunks = [];
  let kept = 0;
  let size = 0;
  let header = Buffer.alloc(0);
  try {
    await pipeline(fs.createReadStream(filePath), async function* (packed) {
      for await (const chunk of packed) {
        if (header.length < 18) header = Buffer.concat([header, chunk.subarray(0, 18)]);
        yield chunk;
      }
    }, zlib.createZstdDecompress({ chunkSize: 256 * 1024 }), async (unpacked) => {
      for await (const chunk of unpacked) {
        size += chunk.length;
        if (size > maxBytes) throw failure('EFBIG');
        chunks.push(chunk);
        kept += chunk.length;
        while (kept - chunks[0].length >= keep) kept -= chunks.shift().length;
      }
    });
  } catch (err) {
    throw size > maxBytes ? failure('EFBIG') : err; // Node.js 22 reports that it was aborted instead
  }
  // Node.js 22 takes a file that was cut off for a complete one.
  if (!header.length || size < statedSize(header)) throw failure('Z_BUF_ERROR');
  const tail = Buffer.concat(chunks);
  return (options) => tailRecords(size, (length) => tail.subarray(tail.length - length), options);
}

/** Will reading the file again fail in the same way, as long as neither it nor Node.js changes? */
export const isLasting = (code) => code === 'EFBIG' || /^(zstd|z_)/i.test(code);
