/**
 * Minimal reader for NumPy .npz files (zip of .npy arrays) written by np.savez / np.savez_compressed.
 * Supports little-endian float64/float32/int32/int64 1-D arrays, stored or deflated. No dependencies.
 */
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

function parseNpy(buf: Buffer): Float64Array {
  if (buf.readUInt32BE(0) !== 0x934e554d || buf.toString('latin1', 1, 6) !== 'NUMPY') throw new Error('not an .npy array');
  const major = buf[6];
  const headerLen = major >= 2 ? buf.readUInt32LE(8) : buf.readUInt16LE(8);
  const start = (major >= 2 ? 12 : 10) + headerLen;
  const header = buf.toString('latin1', major >= 2 ? 12 : 10, start);
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  if (/'fortran_order':\s*True/.test(header)) throw new Error('fortran order not supported');
  const body = buf.subarray(start);
  const copy = (n: number) => body.buffer.slice(body.byteOffset, body.byteOffset + n);
  switch (descr) {
    case '<f8':
      return new Float64Array(copy(body.length - (body.length % 8)));
    case '<f4':
      return Float64Array.from(new Float32Array(copy(body.length - (body.length % 4))));
    case '<i4':
      return Float64Array.from(new Int32Array(copy(body.length - (body.length % 4))));
    case '<i8':
      return Float64Array.from(new BigInt64Array(copy(body.length - (body.length % 8))), Number);
    default:
      throw new Error(`unsupported dtype ${descr}`);
  }
}

export async function readNpz(path: string): Promise<Record<string, Float64Array>> {
  const zip = await readFile(path);
  // End of central directory record
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip file');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  const out: Record<string, Float64Array> = {};
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const method = zip.readUInt16LE(p + 10);
    let compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    let localOff = zip.readUInt32LE(p + 42);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
    // zip64 extra field (numpy writes it for large members)
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = zip.readUInt16LE(e);
      const size = zip.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (zip.readUInt32LE(p + 24) === 0xffffffff) q += 8; // uncompressed size
        if (compSize === 0xffffffff) {
          compSize = Number(zip.readBigUInt64LE(q));
          q += 8;
        }
        if (localOff === 0xffffffff) localOff = Number(zip.readBigUInt64LE(q));
      }
      e += 4 + size;
    }
    const lNameLen = zip.readUInt16LE(localOff + 26);
    const lExtraLen = zip.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : method === 0 ? raw : null;
    if (!data) throw new Error(`unsupported zip method ${method}`);
    out[name.replace(/\.npy$/, '')] = parseNpy(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
