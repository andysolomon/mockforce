import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

/**
 * Pure-Node ZIP support for Metadata API deploy/retrieve.
 *
 * The reader walks the Central Directory (End of Central Directory record →
 * central file headers → local header offsets), so archives whose local
 * headers carry zero sizes and a trailing data descriptor (general-purpose
 * bit 3, as written by `sf`, Java `ZipOutputStream` and `archiver`) work.
 * Zip64 sizes/offsets are honoured. Stored (0) and Deflate (8) entries only.
 */

export interface ZipEntry {
  readonly name: string
  readonly data: Buffer
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipError'
  }
}

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const SIG_DATA_DESCRIPTOR = 0x08074b50

/** Reads every file entry (directories are skipped). Throws `ZipError` on malformed input. */
export function readZip(buf: Buffer): ZipEntry[] {
  const eocd = findEocd(buf)
  if (eocd === undefined) return readZipByLocalHeaders(buf)

  let entryCount = buf.readUInt16LE(eocd + 10)
  let cdSize = buf.readUInt32LE(eocd + 12)
  let cdOffset = buf.readUInt32LE(eocd + 16)

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20
    if (locator >= 0 && buf.readUInt32LE(locator) === SIG_ZIP64_LOCATOR) {
      const z64 = Number(buf.readBigUInt64LE(locator + 8))
      if (z64 + 56 <= buf.length && buf.readUInt32LE(z64) === SIG_ZIP64_EOCD) {
        entryCount = Number(buf.readBigUInt64LE(z64 + 32))
        cdSize = Number(buf.readBigUInt64LE(z64 + 40))
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48))
      }
    }
  }

  // Tolerate archives with a prefix (e.g. multipart preamble): central directory
  // ends right where the EOCD (or Zip64 records) begins.
  const shift = computeShift(buf, eocd, cdOffset, cdSize)

  const entries: ZipEntry[] = []
  let p = cdOffset + shift
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) {
      throw new ZipError(`Invalid central directory header at offset ${p}`)
    }
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    let compressedSize = buf.readUInt32LE(p + 20)
    let uncompressedSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    let localOffset = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    const extra = buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen)

    // Zip64 extended information extra field (header id 0x0001)
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      let q = 0
      while (q + 4 <= extra.length) {
        const id = extra.readUInt16LE(q)
        const size = extra.readUInt16LE(q + 2)
        if (id === 0x0001) {
          let r = q + 4
          if (uncompressedSize === 0xffffffff && r + 8 <= q + 4 + size) {
            uncompressedSize = Number(extra.readBigUInt64LE(r))
            r += 8
          }
          if (compressedSize === 0xffffffff && r + 8 <= q + 4 + size) {
            compressedSize = Number(extra.readBigUInt64LE(r))
            r += 8
          }
          if (localOffset === 0xffffffff && r + 8 <= q + 4 + size) {
            localOffset = Number(extra.readBigUInt64LE(r))
          }
          break
        }
        q += 4 + size
      }
    }
    p += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    if ((flags & 0x1) !== 0) throw new ZipError(`Encrypted ZIP entries are not supported: ${name}`)

    const lh = localOffset + shift
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== SIG_LOCAL) {
      throw new ZipError(`Invalid local file header for ${name}`)
    }
    const lhNameLen = buf.readUInt16LE(lh + 26)
    const lhExtraLen = buf.readUInt16LE(lh + 28)
    const dataStart = lh + 30 + lhNameLen + lhExtraLen
    if (dataStart + compressedSize > buf.length) throw new ZipError(`Truncated ZIP entry: ${name}`)
    const raw = buf.subarray(dataStart, dataStart + compressedSize)
    entries.push({ name, data: decompress(name, method, raw, uncompressedSize) })
  }
  return entries
}

function computeShift(buf: Buffer, eocd: number, cdOffset: number, cdSize: number): number {
  if (cdOffset + 4 <= buf.length && buf.readUInt32LE(cdOffset) === SIG_CENTRAL) return 0
  let cdEnd = eocd
  if (eocd - 20 >= 0 && buf.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) cdEnd = eocd - 20 - 56
  const shift = cdEnd - cdSize - cdOffset
  return shift > 0 ? shift : 0
}

function findEocd(buf: Buffer): number | undefined {
  const minPos = Math.max(0, buf.length - (22 + 0xffff + 4096))
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b || buf[i + 2] !== 0x05 || buf[i + 3] !== 0x06) continue
    const cdSize = buf.readUInt32LE(i + 12)
    const cdOffset = buf.readUInt32LE(i + 16)
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff) return i
    if (cdSize <= i) return i
  }
  return undefined
}

function decompress(name: string, method: number, raw: Buffer, expectedSize: number): Buffer {
  if (method === 0) return Buffer.from(raw)
  if (method === 8) {
    try {
      const out = inflateRawSync(raw)
      if (expectedSize !== 0xffffffff && out.length !== expectedSize) {
        throw new ZipError(`Size mismatch for ${name}: expected ${expectedSize}, got ${out.length}`)
      }
      return out
    } catch (err) {
      if (err instanceof ZipError) throw err
      throw new ZipError(`Corrupt deflate data in ${name}: ${(err as Error).message}`)
    }
  }
  throw new ZipError(`Unsupported ZIP compression method ${method} for ${name}`)
}

/**
 * Fallback for archives without a central directory (truncated uploads):
 * walks local headers, inflating streamed entries until their data descriptor.
 */
function readZipByLocalHeaders(buf: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = []
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === SIG_LOCAL) {
    const flags = buf.readUInt16LE(offset + 6)
    const method = buf.readUInt16LE(offset + 8)
    let compressedSize = buf.readUInt32LE(offset + 18)
    const uncompressedSize = buf.readUInt32LE(offset + 22)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
    const dataStart = offset + 30 + nameLen + extraLen
    let data: Buffer
    if ((flags & 0x8) !== 0 && compressedSize === 0) {
      if (method !== 8) throw new ZipError(`Cannot locate the end of streamed stored entry ${name} without a central directory`)
      // Find the data descriptor by searching for its signature and checking the size it records.
      let found = -1
      let search = dataStart
      while (search < buf.length) {
        const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), search)
        if (idx < 0) break
        if (idx + 16 <= buf.length && buf.readUInt32LE(idx + 8) === idx - dataStart) {
          found = idx
          break
        }
        search = idx + 1
      }
      if (found < 0) throw new ZipError(`Missing data descriptor for ${name}`)
      compressedSize = found - dataStart
      data = decompress(name, method, buf.subarray(dataStart, found), 0xffffffff)
      offset = found + 16
    } else {
      data = decompress(name, method, buf.subarray(dataStart, dataStart + compressedSize), (flags & 0x8) !== 0 ? 0xffffffff : uncompressedSize)
      offset = dataStart + compressedSize
      if ((flags & 0x8) !== 0) offset += buf.readUInt32LE(offset) === SIG_DATA_DESCRIPTOR ? 16 : 12
    }
    if (!name.endsWith('/')) entries.push({ name, data })
  }
  if (entries.length === 0 && buf.length > 0) throw new ZipError('Not a ZIP archive (no End of Central Directory record found)')
  return entries
}

export interface WriteZipOptions {
  /** Deflate entries (default true). Entries that do not shrink are stored. */
  readonly deflate?: boolean
}

/** Writes a ZIP archive with a central directory (UTF-8 names, no data descriptors). */
export function writeZip(entries: readonly ZipEntry[], options?: WriteZipOptions): Buffer {
  const deflate = options?.deflate ?? true
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  const { time, date } = dosDateTime(new Date())

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data) >>> 0
    let method = 0
    let payload = entry.data
    if (deflate && entry.data.length > 0) {
      const compressed = deflateRawSync(entry.data)
      if (compressed.length < entry.data.length) {
        method = 8
        payload = compressed
      }
    }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, nameBuf, payload)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(SIG_CENTRAL, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(date, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(payload.length, 20)
    header.writeUInt32LE(entry.data.length, 24)
    header.writeUInt16LE(nameBuf.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, nameBuf)

    offset += local.length + nameBuf.length + payload.length
  }

  const cdSize = central.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, eocd])
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { time, date }
}
