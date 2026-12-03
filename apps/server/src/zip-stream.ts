import { constants, crc32, createDeflateRaw } from "node:zlib";

/**
 * Writes a zip archive piece by piece, so an archive of any size never has to fit in
 * memory: each entry's content is compressed as it arrives, and its size and checksum
 * follow it in a data descriptor. The archive may grow past 4 GiB (the directory then
 * uses the zip64 records); a single entry must stay under 4 GiB.
 *
 * Use: `yield* zip.entry(name, content)` for each file, then `yield* zip.end()`.
 */
export class ZipWriter {
  private offset = 0;
  private readonly directory: Buffer[] = [];
  private count = 0;
  private readonly dosTime: number;
  private readonly dosDate: number;

  /** `forceZip64` writes the large-archive records even for a small archive (for tests). */
  constructor(private readonly options: { modified?: Date; forceZip64?: boolean } = {}) {
    const at = options.modified ?? new Date();
    // UTC on purpose: the same instant gives the same bytes on every machine.
    this.dosTime = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
    this.dosDate = ((Math.max(at.getUTCFullYear(), 1980) - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  }

  private out(part: Buffer): Buffer {
    this.offset += part.length;
    return part;
  }

  async *entry(name: string, content: AsyncIterable<Buffer> | Iterable<Buffer>): AsyncGenerator<Buffer> {
    const fileName = Buffer.from(name);
    const start = this.offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6); // sizes follow the data; names are UTF-8
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(this.dosTime, 10);
    local.writeUInt16LE(this.dosDate, 12);
    local.writeUInt16LE(fileName.length, 26);
    yield this.out(Buffer.concat([local, fileName]));

    const deflate = createDeflateRaw();
    let pending: Buffer[] = [];
    let failed: Error | null = null;
    deflate.on("data", (chunk: Buffer) => pending.push(chunk));
    deflate.on("error", (error) => (failed = error));
    const drain = () => {
      const ready = pending;
      pending = [];
      return ready;
    };
    let checksum = 0;
    let size = 0;
    let packed = 0;
    for await (const chunk of content) {
      if (chunk.length === 0) continue;
      checksum = crc32(chunk, checksum);
      size += chunk.length;
      // Flushing after each chunk hands back everything compressed so far, so nothing piles up inside zlib.
      await new Promise<void>((resolve) => {
        deflate.write(chunk);
        deflate.flush(constants.Z_SYNC_FLUSH, resolve);
      });
      if (failed) throw failed;
      for (const part of drain()) {
        packed += part.length;
        yield this.out(part);
      }
    }
    await new Promise<void>((resolve) => {
      deflate.once("end", resolve);
      deflate.once("error", () => resolve());
      deflate.end();
    });
    if (failed) throw failed;
    for (const part of drain()) {
      packed += part.length;
      yield this.out(part);
    }
    if (size > 0xffffffff || packed > 0xffffffff) throw new Error(`Zip entry ${name} is larger than 4 GiB; split it into parts`);

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    descriptor.writeUInt32LE(packed, 8);
    descriptor.writeUInt32LE(size, 12);
    yield this.out(descriptor);

    const far = start >= 0xffffffff || this.options.forceZip64 === true;
    const extra = far ? Buffer.alloc(12) : Buffer.alloc(0);
    if (far) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(start), 4);
    }
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(far ? 45 : 20, 4);
    header.writeUInt16LE(far ? 45 : 20, 6);
    header.writeUInt16LE(0x0808, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(this.dosTime, 12);
    header.writeUInt16LE(this.dosDate, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(packed, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(fileName.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt32LE(far ? 0xffffffff : start, 42);
    this.directory.push(header, fileName, extra);
    this.count++;
  }

  /** The directory of all entries; nothing may be written after it. */
  *end(): Generator<Buffer> {
    const directoryStart = this.offset;
    const directory = Buffer.concat(this.directory);
    yield this.out(directory);
    const large = this.options.forceZip64 === true || this.count > 0xfffe || directoryStart >= 0xffffffff || directory.length >= 0xffffffff;
    if (large) {
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(this.count), 24);
      record.writeBigUInt64LE(BigInt(this.count), 32);
      record.writeBigUInt64LE(BigInt(directory.length), 40);
      record.writeBigUInt64LE(BigInt(directoryStart), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(directoryStart + directory.length), 8);
      locator.writeUInt32LE(1, 16);
      yield this.out(Buffer.concat([record, locator]));
    }
    const last = Buffer.alloc(22);
    last.writeUInt32LE(0x06054b50, 0);
    last.writeUInt16LE(Math.min(this.count, 0xffff), 8);
    last.writeUInt16LE(Math.min(this.count, 0xffff), 10);
    last.writeUInt32LE(Math.min(directory.length, 0xffffffff), 12);
    last.writeUInt32LE(Math.min(directoryStart, 0xffffffff), 16);
    yield this.out(last);
  }
}
