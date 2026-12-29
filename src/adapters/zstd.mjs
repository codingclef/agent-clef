import fs from 'node:fs';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { tailRecords } from './utils.mjs';

const MAX_UNPACKED = 2 * 1024 * 1024 * 1024;

/**
 * Unpack a .zst transcript and return `read(options)`, which finds records at its end like
 * readTailRecords. Unpacking goes from the start to the end outside of the main thread. Only the
 * last `keep` bytes stay in memory, and nothing is written to disk.
 */
export async function unpackTail(filePath, keep, maxBytes = MAX_UNPACKED) {
  // Node.js has it since 22.15 and 23.8.
  if (!zlib.createZstdDecompress) throw Object.assign(new Error('no zstd'), { code: 'zstd: Node.js 22.15+' });
  const chunks = [];
  let kept = 0;
  let size = 0;
  await pipeline(fs.createReadStream(filePath), zlib.createZstdDecompress({ chunkSize: 256 * 1024 }), async (unpacked) => {
    for await (const chunk of unpacked) {
      size += chunk.length;
      if (size > maxBytes) throw Object.assign(new Error('too large'), { code: 'EFBIG' });
      chunks.push(chunk);
      kept += chunk.length;
      while (kept - chunks[0].length >= keep) kept -= chunks.shift().length;
    }
  });
  const tail = Buffer.concat(chunks);
  return (options) => tailRecords(size, (length) => tail.subarray(tail.length - length), options);
}

/** Will reading the file again fail in the same way, as long as neither it nor Node.js changes? */
export const isLasting = (code) => code === 'EFBIG' || /^(zstd|z_)/i.test(code);
