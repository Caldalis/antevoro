import { readFileSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

// 最小的 zip 读取器：办公文件（docx、xlsx、pptx）都是 zip 包着 XML。只读中央目录，认 stored 与 deflate，不新增依赖。

export interface ZipEntry { name: string; method: number; compressedSize: number; size: number; offset: number }

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
export const MAX_ZIP_BYTES = 200 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export class ZipFile {
  private buf: Buffer;
  private index = new Map<string, ZipEntry>();
  private totalRead = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
    const eocd = findEocd(buf);
    if (eocd < 0) throw new Error('不是 zip 文件（找不到目录结尾）');
    const total = buf.readUInt16LE(eocd + 10);
    const size = buf.readUInt32LE(eocd + 12);
    const start = buf.readUInt32LE(eocd + 16);
    if (total === 0xffff || size === 0xffffffff || start === 0xffffffff) throw new Error('zip64 不支持');
    let p = start;
    for (let i = 0; i < total; i++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new Error('zip 目录损坏');
      const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
      if (p + 46 + nameLen + extraLen + commentLen > buf.length) throw new Error('zip 目录损坏');
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      this.index.set(name, { name, method: buf.readUInt16LE(p + 10), compressedSize: buf.readUInt32LE(p + 20), size: buf.readUInt32LE(p + 24), offset: buf.readUInt32LE(p + 42) });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  static open(path: string): ZipFile {
    const mb = statSync(path).size / 1024 / 1024;
    if (mb > MAX_ZIP_BYTES / 1024 / 1024) throw new Error(`文件有 ${Math.round(mb)} MB，太大不读`);
    return new ZipFile(readFileSync(path));
  }

  names(): string[] { return [...this.index.keys()]; }

  has(name: string): boolean { return this.index.has(name); }

  read(name: string): Buffer | null {
    const e = this.index.get(name);
    if (!e) return null;
    if (e.size > MAX_ENTRY_BYTES || (e.method === 0 && e.compressedSize > MAX_ENTRY_BYTES)) {
      throw new Error(`${name} 解开有 ${Math.round(Math.max(e.size, e.compressedSize) / 1024 / 1024)} MB，不读`);
    }
    const remaining = MAX_TOTAL_BYTES - this.totalRead;
    if (remaining <= 0 || e.size > remaining || (e.method === 0 && e.compressedSize > remaining)) {
      throw new Error(`zip 累计解压超过 ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)} MB 上限`);
    }
    const b = this.buf;
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== LOCAL) throw new Error(`${name} 的本地头损坏`);
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    if (start < e.offset + 30 || start + e.compressedSize > b.length) throw new Error(`${name} 的数据越界`);
    const data = b.subarray(start, start + e.compressedSize);
    let out: Buffer;
    if (e.method === 0) out = data;
    else if (e.method === 8) out = inflateRawSync(data, { maxOutputLength: Math.min(MAX_ENTRY_BYTES, remaining) });
    else throw new Error(`${name} 用了不支持的压缩方式 ${e.method}`);
    this.totalRead += out.length;
    return out;
  }

  text(name: string): string | null { return this.read(name)?.toString('utf8') ?? null; }
}

function findEocd(buf: Buffer): number {
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) if (buf.readUInt32LE(i) === EOCD) return i;
  return -1;
}
