import { constants as zlibConstants, inflateRawSync, inflateSync } from "node:zlib";

export type PdfTextResult =
  | { kind: "text"; text: string }
  | { kind: "unreadable"; reason: string };

/** Safety guards against PDF/zlib decompression bombs and pathological files. */
export const MAX_PDF_STREAM_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_PDF_STREAMS = 2_000;

const MAX_HEADER_SCAN = 1024;
const MAX_CMAP_RANGE = 65_536;
const MAX_CMAP_ENTRIES = 65_536;
const MAX_CTM_DEPTH = 64;
const MAX_XOBJECT_DEPTH = 16;
const MAX_OPERANDS = 4096;
const KERNING_SPACE_THRESHOLD = -120;

const STREAM_BYTES = Buffer.from("stream");
const ENDSTREAM_BYTES = Buffer.from("endstream");

class PdfLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfLimitError";
  }
}

/** Windows-1252 (PDF WinAnsiEncoding) mapping for 0x80..0x9F. */
const WIN_ANSI_EXTRA: Readonly<Record<number, string>> = {
  0x80: "\u20ac", 0x82: "\u201a", 0x83: "\u0192", 0x84: "\u201e", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02c6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017d", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201c", 0x94: "\u201d", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02dc", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203a", 0x9c: "\u0153",
  0x9e: "\u017e", 0x9f: "\u0178",
};

/** MacRomanEncoding mapping for 0x80..0xFF. */
const MAC_ROMAN_HIGH =
  "\u00c4\u00c5\u00c7\u00c9\u00d1\u00d6\u00dc\u00e1\u00e0\u00e2\u00e4\u00e3\u00e5\u00e7\u00e9\u00e8" +
  "\u00ea\u00eb\u00ed\u00ec\u00ee\u00ef\u00f1\u00f3\u00f2\u00f4\u00f6\u00f5\u00fa\u00f9\u00fb\u00fc" +
  "\u2020\u00b0\u00a2\u00a3\u00a7\u2022\u00b6\u00df\u00ae\u00a9\u2122\u00b4\u00a8\u2260\u00c6\u00d8" +
  "\u221e\u00b1\u2264\u2265\u00a5\u00b5\u2202\u2211\u220f\u03c0\u222b\u00aa\u00ba\u03a9\u00e6\u00f8" +
  "\u00bf\u00a1\u00ac\u221a\u0192\u2248\u2206\u00ab\u00bb\u2026\u00a0\u00c0\u00c3\u00d5\u0152\u0153" +
  "\u2013\u2014\u201c\u201d\u2018\u2019\u00f7\u25ca\u00ff\u0178\u2044\u20ac\u2039\u203a\ufb01\ufb02" +
  "\u2021\u00b7\u201a\u201e\u2030\u00c2\u00ca\u00c1\u00cb\u00c8\u00cd\u00ce\u00cf\u00cc\u00d3\u00d4" +
  "\uf8ff\u00d2\u00da\u00db\u00d9\u0131\u02c6\u02dc\u00af\u02d8\u02d9\u02da\u00b8\u02dd\u02db\u02c7";

function isPdfWhitespace(byte: number): boolean {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28 || byte === 0x29 || // ( )
    byte === 0x3c || byte === 0x3e || // < >
    byte === 0x5b || byte === 0x5d || // [ ]
    byte === 0x7b || byte === 0x7d || // { }
    byte === 0x2f || byte === 0x25    // / %
  );
}

/** Whether the bytes contain a `%PDF-` header within the first 1024 bytes. */
export function hasPdfHeader(data: Buffer): boolean {
  if (data.length < 5) return false;
  return data.subarray(0, Math.min(data.length, MAX_HEADER_SCAN)).indexOf("%PDF-") >= 0;
}

// ---------------------------------------------------------------------------------------------
// Raw PDF object and stream scanner
// ---------------------------------------------------------------------------------------------

interface RawStream {
  objNum: number | null;
  dict: string;
  rawData: Buffer;
}

interface ScannedPdf {
  encrypted: boolean;
  streams: RawStream[];
  objects: Map<number, string>;
}

const ENCRYPT_PATTERN = /\/Encrypt(?:\s+\d+\s+\d+\s+R|\s*<<)/;

/** Finds the top-level `<< ... >>` dictionary immediately preceding `streamIdx`, or null if none. */
function findPrecedingDict(data: Buffer, segStart: number, streamIdx: number): { dictStart: number; dictEnd: number } | null {
  let p = streamIdx - 1;
  while (p >= segStart && isPdfWhitespace(data[p]!)) p -= 1;
  if (p < segStart + 1 || data[p] !== 0x3e || data[p - 1] !== 0x3e) return null;
  const dictEnd = p + 1;

  // Locate the enclosing `N G obj` near the end of this segment and lex forward for exact nesting.
  const searchFrom = Math.max(segStart, dictEnd - 65_536);
  const tail = data.toString("latin1", searchFrom, dictEnd);
  let scanStart = searchFrom;
  const objMatches = tail.matchAll(/(?:^|[\s\r\n])(\d+)\s+\d+\s+obj(?=[\s\r\n<[/%(])/g);
  let lastObjEnd = -1;
  for (const match of objMatches) {
    lastObjEnd = (match.index ?? 0) + match[0].length;
  }
  if (lastObjEnd >= 0) scanStart = searchFrom + lastObjEnd;

  let depth = 0;
  let candidateStart = -1;
  let matchedStart = -1;
  let i = scanStart;
  while (i < dictEnd) {
    const b = data[i]!;
    if (b === 0x25) {
      // Comment until end of line
      while (i < dictEnd && data[i] !== 0x0a && data[i] !== 0x0d) i += 1;
      continue;
    }
    if (b === 0x28) {
      // Literal string (...)
      let paren = 1;
      i += 1;
      while (i < dictEnd && paren > 0) {
        const c = data[i]!;
        if (c === 0x5c) {
          i += 2;
          continue;
        }
        if (c === 0x28) paren += 1;
        else if (c === 0x29) paren -= 1;
        i += 1;
      }
      continue;
    }
    if (b === 0x3c && i + 1 < dictEnd && data[i + 1] === 0x3c) {
      if (depth === 0) candidateStart = i;
      depth += 1;
      i += 2;
      continue;
    }
    if (b === 0x3e && i + 1 < dictEnd && data[i + 1] === 0x3e) {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && i + 2 === dictEnd) matchedStart = candidateStart;
      }
      i += 2;
      continue;
    }
    if (b === 0x3c) {
      // Hex string <...>
      i += 1;
      while (i < dictEnd && data[i] !== 0x3e) i += 1;
      if (i < dictEnd) i += 1;
      continue;
    }
    i += 1;
  }

  if (matchedStart >= 0) return { dictStart: matchedStart, dictEnd };

  // Fallback for fragments without clean leading structure: simple backward << / >> scan.
  depth = 1;
  let k = dictEnd - 3;
  while (k >= searchFrom) {
    if (data[k] === 0x3e && k > searchFrom && data[k - 1] === 0x3e) {
      depth += 1;
      k -= 2;
      continue;
    }
    if (data[k] === 0x3c && k > searchFrom && data[k - 1] === 0x3c) {
      depth -= 1;
      if (depth === 0) return { dictStart: k - 1, dictEnd };
      k -= 2;
      continue;
    }
    k -= 1;
  }
  return null;
}

function parseLeadingObjNum(data: Buffer, segStart: number, dictStart: number): number | null {
  const from = Math.max(segStart, dictStart - 64);
  const head = data.toString("latin1", from, dictStart);
  const match = /(?:^|[\s\r\n])(\d+)\s+\d+\s+obj\s*$/.exec(head);
  return match ? Number(match[1]) : null;
}

function parseDirectLength(dict: string): number | null {
  const match = /\/Length\s+(\d+)(?!\s+\d+\s+R)\b/.exec(dict);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function indexNonStreamObjects(text: string, objects: Map<number, string>): void {
  const re = /(?:^|[\s\r\n])(\d+)\s+\d+\s+obj(?=[\s\r\n<[/%(])([\s\S]*?)endobj\b/g;
  for (const match of text.matchAll(re)) {
    const objNum = Number(match[1]);
    if (Number.isSafeInteger(objNum) && !objects.has(objNum)) {
      objects.set(objNum, match[2]!);
    }
  }
}

function scanPdf(data: Buffer): ScannedPdf {
  const streams: RawStream[] = [];
  const objects = new Map<number, string>();
  let encrypted = false;
  let pos = 0;
  let segStart = 0;

  while (pos < data.length) {
    const idx = data.indexOf(STREAM_BYTES, pos);
    if (idx < 0) break;

    // Must not be part of `endstream` or another identifier.
    if (idx > 0 && !isPdfWhitespace(data[idx - 1]!) && !isPdfDelimiter(data[idx - 1]!)) {
      pos = idx + STREAM_BYTES.length;
      continue;
    }

    // `stream` must be immediately followed by CRLF, LF, or CR.
    const after = idx + STREAM_BYTES.length;
    let streamStart = -1;
    if (after + 1 < data.length && data[after] === 0x0d && data[after + 1] === 0x0a) {
      streamStart = after + 2;
    } else if (after < data.length && (data[after] === 0x0a || data[after] === 0x0d)) {
      streamStart = after + 1;
    }
    if (streamStart < 0) {
      pos = after;
      continue;
    }

    const foundDict = findPrecedingDict(data, segStart, idx);
    if (!foundDict) {
      pos = after;
      continue;
    }

    if (streams.length >= MAX_PDF_STREAMS) {
      throw new PdfLimitError(`PDF exceeds maximum stream count (${MAX_PDF_STREAMS}).`);
    }

    const nonStreamText = data.toString("latin1", segStart, foundDict.dictStart);
    if (!encrypted && ENCRYPT_PATTERN.test(nonStreamText)) encrypted = true;
    indexNonStreamObjects(nonStreamText, objects);

    const dict = data.toString("latin1", foundDict.dictStart, foundDict.dictEnd);
    if (!encrypted && ENCRYPT_PATTERN.test(dict)) encrypted = true;

    const objNum = parseLeadingObjNum(data, segStart, foundDict.dictStart);
    if (objNum !== null) objects.set(objNum, dict);

    // Prefer direct /Length when it lands cleanly at `endstream`.
    let streamEnd = -1;
    let nextPos = -1;
    const directLength = parseDirectLength(dict);
    if (directLength !== null && streamStart + directLength <= data.length) {
      const probeEnd = Math.min(data.length, streamStart + directLength + 32);
      const endPos = data.indexOf(ENDSTREAM_BYTES, streamStart + directLength);
      if (endPos >= 0 && endPos <= probeEnd) {
        let onlySpace = true;
        for (let j = streamStart + directLength; j < endPos; j += 1) {
          if (!isPdfWhitespace(data[j]!)) {
            onlySpace = false;
            break;
          }
        }
        if (onlySpace) {
          streamEnd = streamStart + directLength;
          nextPos = endPos + ENDSTREAM_BYTES.length;
        }
      }
    }

    if (streamEnd < 0) {
      const endPos = data.indexOf(ENDSTREAM_BYTES, streamStart);
      if (endPos < 0) {
        // Truncated stream: keep bounded remainder and stop scanning.
        streamEnd = data.length;
        nextPos = data.length;
      } else {
        streamEnd = endPos;
        if (streamEnd >= streamStart + 2 && data[streamEnd - 2] === 0x0d && data[streamEnd - 1] === 0x0a) {
          streamEnd -= 2;
        } else if (streamEnd >= streamStart + 1 && (data[streamEnd - 1] === 0x0a || data[streamEnd - 1] === 0x0d)) {
          streamEnd -= 1;
        }
        nextPos = endPos + ENDSTREAM_BYTES.length;
      }
    }

    streams.push({ objNum, dict, rawData: data.subarray(streamStart, streamEnd) });
    pos = nextPos;
    segStart = nextPos;
  }

  if (segStart < data.length) {
    const tailText = data.toString("latin1", segStart, data.length);
    if (!encrypted && ENCRYPT_PATTERN.test(tailText)) encrypted = true;
    indexNonStreamObjects(tailText, objects);
  }

  return { encrypted, streams, objects };
}

// ---------------------------------------------------------------------------------------------
// Stream filter decoding & predictors
// ---------------------------------------------------------------------------------------------

function parseFilters(dict: string): string[] {
  const arr = /\/Filter\s*\[([^\]]*)\]/.exec(dict);
  if (arr) {
    return [...arr[1]!.matchAll(/\/([A-Za-z0-9]+)/g)].map((m) => m[1]!);
  }
  const single = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dict);
  return single ? [single[1]!] : [];
}

function isSkippableStream(dict: string): boolean {
  if (/\/Subtype\s*\/(?:Image|Type1C|CIDFontType0C|OpenType|XML)\b/.test(dict)) return true;
  if (/\/Type\s*\/(?:XRef|Metadata)\b/.test(dict)) return true;
  // Embedded font binaries carry /Length1 (Type1/TrueType); never content or CMap streams.
  if (/\/Length1\b/.test(dict)) return true;
  return false;
}

function isBufferLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  const message = String((error as { message?: unknown }).message ?? "");
  return /maxOutputLength|Cannot create a Buffer larger than/i.test(message);
}

function decodeAsciiHex(input: Buffer, maxOutput: number): Buffer {
  const bytes: number[] = [];
  let hi = -1;
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i]!;
    if (b === 0x3e) break; // '>'
    if (isPdfWhitespace(b)) continue;
    const nib = hexNibble(b);
    if (nib < 0) continue;
    if (hi < 0) {
      hi = nib;
    } else {
      if (bytes.length >= maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
      bytes.push((hi << 4) | nib);
      hi = -1;
    }
  }
  if (hi >= 0) {
    if (bytes.length >= maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    bytes.push(hi << 4);
  }
  return Buffer.from(bytes);
}

function decodeAscii85(input: Buffer, maxOutput: number): Buffer {
  const out: number[] = [];
  const tuple: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i]!;
    if (isPdfWhitespace(b)) continue;
    if (b === 0x7e && i + 1 < input.length && input[i + 1] === 0x3e) break; // '~>'
    if (b === 0x7a && tuple.length === 0) {
      if (out.length + 4 > maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b < 33 || b > 117) continue;
    tuple.push(b - 33);
    if (tuple.length === 5) {
      let value = 0;
      for (const digit of tuple) value = value * 85 + digit;
      if (out.length + 4 > maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      tuple.length = 0;
    }
  }
  if (tuple.length > 1) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let value = 0;
    for (const digit of tuple) value = value * 85 + digit;
    const take = count - 1;
    if (out.length + take > maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    for (let j = 0; j < take; j += 1) out.push((value >>> (24 - j * 8)) & 0xff);
  }
  return Buffer.from(out);
}

function inflateSafe(input: Buffer, maxOutput: number): Buffer | null {
  try {
    return inflateSync(input, { maxOutputLength: maxOutput });
  } catch (error) {
    if (isBufferLimitError(error)) {
      throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    }
  }
  try {
    return inflateSync(input, { maxOutputLength: maxOutput, finishFlush: zlibConstants.Z_SYNC_FLUSH });
  } catch (error) {
    if (isBufferLimitError(error)) {
      throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    }
  }
  try {
    return inflateRawSync(input, { maxOutputLength: maxOutput });
  } catch (error) {
    if (isBufferLimitError(error)) {
      throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    }
    return null;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function applyPredictor(data: Buffer, dict: string, maxOutput: number): Buffer | null {
  const parms = /\/DecodeParms\s*<<([^>]*)>>/.exec(dict)?.[1];
  if (!parms) return data;
  const predictor = Number(/\/Predictor\s+(\d+)/.exec(parms)?.[1] ?? "1");
  if (!Number.isFinite(predictor) || predictor <= 1) return data;

  const columns = Number(/\/Columns\s+(\d+)/.exec(parms)?.[1] ?? "1");
  const colors = Number(/\/Colors\s+(\d+)/.exec(parms)?.[1] ?? "1");
  const bpc = Number(/\/BitsPerComponent\s+(\d+)/.exec(parms)?.[1] ?? "8");
  if (columns < 1 || columns > 1_000_000 || colors < 1 || colors > 16 || bpc < 1 || bpc > 16) return null;

  const bytesPerPixel = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBytes = Math.ceil((columns * colors * bpc) / 8);

  if (predictor === 2 && bpc === 8) {
    const out = Buffer.from(data);
    for (let offset = 0; offset + rowBytes <= out.length; offset += rowBytes) {
      for (let i = bytesPerPixel; i < rowBytes; i += 1) {
        out[offset + i] = (out[offset + i]! + out[offset + i - bytesPerPixel]!) & 0xff;
      }
    }
    return out;
  }

  if (predictor >= 10 && predictor <= 15) {
    const stride = rowBytes + 1;
    if (stride <= 1) return null;
    const rows = Math.floor(data.length / stride);
    if (rows * rowBytes > maxOutput) throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    const out = Buffer.alloc(rows * rowBytes);
    let prev = Buffer.alloc(rowBytes);
    for (let r = 0; r < rows; r += 1) {
      const src = r * stride;
      const dst = r * rowBytes;
      const filter = data[src]!;
      const cur = out.subarray(dst, dst + rowBytes);
      for (let i = 0; i < rowBytes; i += 1) {
        const raw = data[src + 1 + i]!;
        const left = i >= bytesPerPixel ? cur[i - bytesPerPixel]! : 0;
        const up = prev[i]!;
        const upLeft = i >= bytesPerPixel ? prev[i - bytesPerPixel]! : 0;
        if (filter === 0) cur[i] = raw;
        else if (filter === 1) cur[i] = (raw + left) & 0xff;
        else if (filter === 2) cur[i] = (raw + up) & 0xff;
        else if (filter === 3) cur[i] = (raw + ((left + up) >>> 1)) & 0xff;
        else if (filter === 4) cur[i] = (raw + paeth(left, up, upLeft)) & 0xff;
        else return null;
      }
      prev = cur;
    }
    return out;
  }

  return null;
}

function decodeStream(stream: RawStream, remainingTotal: number): Buffer | null {
  if (isSkippableStream(stream.dict)) return null;
  const maxAllowed = Math.min(MAX_PDF_STREAM_BYTES, remainingTotal);
  if (maxAllowed <= 0) throw new PdfLimitError("PDF exceeds maximum total uncompressed size.");

  const filters = parseFilters(stream.dict);
  if (filters.length === 0) {
    if (stream.rawData.length > MAX_PDF_STREAM_BYTES || stream.rawData.length > remainingTotal) {
      throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    }
    return stream.rawData;
  }

  let current: Buffer = stream.rawData;
  for (const filter of filters) {
    if (filter === "FlateDecode" || filter === "Fl") {
      const inflated = inflateSafe(current, maxAllowed);
      if (!inflated) return null;
      const unpredicted = applyPredictor(inflated, stream.dict, maxAllowed);
      if (!unpredicted) return null;
      current = unpredicted;
    } else if (filter === "ASCIIHexDecode" || filter === "AHx") {
      current = decodeAsciiHex(current, maxAllowed);
    } else if (filter === "ASCII85Decode" || filter === "A85") {
      current = decodeAscii85(current, maxAllowed);
    } else {
      // Unsupported or image filter (DCTDecode, JPXDecode, CCITTFaxDecode, etc.) — skip cleanly.
      return null;
    }
    if (current.length > MAX_PDF_STREAM_BYTES || current.length > remainingTotal) {
      throw new PdfLimitError("PDF stream exceeds maximum safe uncompressed size.");
    }
  }
  return current;
}

// ---------------------------------------------------------------------------------------------
// PDF 1.5 Object Streams (/Type /ObjStm)
// ---------------------------------------------------------------------------------------------

function parseObjectStream(dict: string, decoded: Buffer, objects: Map<number, string>): void {
  const nMatch = /\/N\s+(\d+)/.exec(dict);
  const firstMatch = /\/First\s+(\d+)/.exec(dict);
  if (!nMatch || !firstMatch) return;
  const count = Number(nMatch[1]);
  const first = Number(firstMatch[1]);
  if (!Number.isSafeInteger(count) || count <= 0 || count > 100_000 || first < 0 || first > decoded.length) return;

  const headerNums = decoded.toString("latin1", 0, first).trim().split(/\s+/).map(Number);
  if (headerNums.length < count * 2) return;

  const entries: Array<{ objNum: number; offset: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const objNum = headerNums[i * 2]!;
    const offset = headerNums[i * 2 + 1]!;
    if (!Number.isSafeInteger(objNum) || !Number.isSafeInteger(offset) || offset < 0) return;
    entries.push({ objNum, offset });
  }

  for (let i = 0; i < entries.length; i += 1) {
    const start = first + entries[i]!.offset;
    const end = i + 1 < entries.length ? first + entries[i + 1]!.offset : decoded.length;
    if (start < first || end < start || end > decoded.length) continue;
    const objNum = entries[i]!.objNum;
    if (!objects.has(objNum)) {
      objects.set(objNum, decoded.toString("latin1", start, end));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// ToUnicode CMap parser & string decoders
// ---------------------------------------------------------------------------------------------

interface CodespaceRange {
  len: number;
  low: Uint8Array;
  high: Uint8Array;
}

interface ToUnicodeMap {
  byLen: Map<number, Map<number, string>>;
  lengths: number[];
  ranges: CodespaceRange[];
}

function hexNibble(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const hi = hexNibble(padded.charCodeAt(i * 2));
    const lo = hexNibble(padded.charCodeAt(i * 2 + 1));
    out[i] = ((hi < 0 ? 0 : hi) << 4) | (lo < 0 ? 0 : lo);
  }
  return out;
}

function bytesToUint(bytes: Uint8Array, offset = 0, len = bytes.length): number {
  let value = 0;
  for (let i = 0; i < len; i += 1) {
    value = value * 256 + bytes[offset + i]!;
  }
  return value;
}

function decodeUtf16BeBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  if (bytes.length === 1) return String.fromCharCode(bytes[0]!);
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const unit = (bytes[i]! << 8) | bytes[i + 1]!;
    if (unit !== 0) out += String.fromCharCode(unit);
  }
  return out;
}

function decodeUtf16LeBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const unit = bytes[i]! | (bytes[i + 1]! << 8);
    if (unit !== 0) out += String.fromCharCode(unit);
  }
  return out;
}

function decodeWinAnsi(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b >= 0x80 && b <= 0x9f) {
      out += WIN_ANSI_EXTRA[b] ?? String.fromCharCode(b);
    } else if (b !== 0) {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function decodeMacRoman(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b >= 0x80) out += MAC_ROMAN_HIGH[b - 0x80] ?? "";
    else if (b !== 0) out += String.fromCharCode(b);
  }
  return out;
}

function isCMapText(text: string): boolean {
  return /\b(?:begincmap|beginbfchar|beginbfrange)\b/.test(text);
}

function parseToUnicodeCMap(text: string): ToUnicodeMap | null {
  const byLen = new Map<number, Map<number, string>>();
  const ranges: CodespaceRange[] = [];
  let totalEntries = 0;

  const setMapping = (len: number, code: number, value: string): boolean => {
    if (totalEntries >= MAX_CMAP_ENTRIES || len < 1 || len > 4) return false;
    let bucket = byLen.get(len);
    if (!bucket) {
      bucket = new Map();
      byLen.set(len, bucket);
    }
    if (!bucket.has(code)) totalEntries += 1;
    bucket.set(code, value);
    return true;
  };

  for (const block of text.matchAll(/begincodespacerange\b([\s\S]*?)endcodespacerange\b/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      const low = hexToBytes(pair[1]!);
      const high = hexToBytes(pair[2]!);
      if (low.length > 0 && low.length === high.length && low.length <= 4) {
        ranges.push({ len: low.length, low, high });
      }
    }
  }

  for (const block of text.matchAll(/beginbfchar\b([\s\S]*?)endbfchar\b/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      const src = hexToBytes(pair[1]!);
      const dst = hexToBytes(pair[2]!);
      if (src.length >= 1 && src.length <= 4) {
        if (!setMapping(src.length, bytesToUint(src), decodeUtf16BeBytes(dst))) break;
      }
    }
  }

  for (const block of text.matchAll(/beginbfrange\b([\s\S]*?)endbfrange\b/g)) {
    const entryRe = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:\[([\s\S]*?)\]|<([0-9A-Fa-f\s]+)>)/g;
    for (const entry of block[1]!.matchAll(entryRe)) {
      const startBytes = hexToBytes(entry[1]!);
      const endBytes = hexToBytes(entry[2]!);
      if (startBytes.length === 0 || startBytes.length !== endBytes.length || startBytes.length > 4) continue;
      const start = bytesToUint(startBytes);
      const end = bytesToUint(endBytes);
      if (end < start || end - start > MAX_CMAP_RANGE) continue;

      if (entry[3] !== undefined) {
        // Array destination: <start> <end> [<dst0> <dst1> ...]
        let offset = 0;
        for (const dstMatch of entry[3].matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
          if (start + offset > end) break;
          const value = decodeUtf16BeBytes(hexToBytes(dstMatch[1]!));
          if (!setMapping(startBytes.length, start + offset, value)) break;
          offset += 1;
        }
      } else if (entry[4] !== undefined) {
        // Scalar destination: <start> <end> <dstStart>
        const baseDst = hexToBytes(entry[4]);
        if (baseDst.length === 0) continue;
        for (let offset = 0; offset <= end - start; offset += 1) {
          const dst = new Uint8Array(baseDst);
          if (dst.length === 1) {
            dst[0] = (dst[0]! + offset) & 0xff;
          } else {
            const lastUnit = ((dst[dst.length - 2]! << 8) | dst[dst.length - 1]!) + offset;
            if (lastUnit > 0xffff) break;
            dst[dst.length - 2] = (lastUnit >>> 8) & 0xff;
            dst[dst.length - 1] = lastUnit & 0xff;
          }
          if (!setMapping(startBytes.length, start + offset, decodeUtf16BeBytes(dst))) break;
        }
      }
    }
  }

  if (byLen.size === 0) return null;
  const lengths = [...byLen.keys()].sort((a, b) => b - a);
  return { byLen, lengths, ranges };
}

function mergeCMaps(maps: Iterable<ToUnicodeMap>): ToUnicodeMap | null {
  const byLen = new Map<number, Map<number, string>>();
  const ranges: CodespaceRange[] = [];
  let total = 0;
  for (const map of maps) {
    ranges.push(...map.ranges);
    for (const [len, bucket] of map.byLen) {
      let target = byLen.get(len);
      if (!target) {
        target = new Map();
        byLen.set(len, target);
      }
      for (const [code, value] of bucket) {
        if (!target.has(code) && total < MAX_CMAP_ENTRIES) {
          target.set(code, value);
          total += 1;
        }
      }
    }
  }
  if (byLen.size === 0) return null;
  return { byLen, lengths: [...byLen.keys()].sort((a, b) => b - a), ranges };
}

function matchesCodespace(bytes: Uint8Array, offset: number, range: CodespaceRange): boolean {
  if (offset + range.len > bytes.length) return false;
  for (let i = 0; i < range.len; i += 1) {
    const b = bytes[offset + i]!;
    if (b < range.low[i]! || b > range.high[i]!) return false;
  }
  return true;
}

function decodeWithCMap(bytes: Uint8Array, cmap: ToUnicodeMap): string {
  let out = "";
  const minLen = cmap.lengths[cmap.lengths.length - 1] ?? 1;
  let i = 0;
  while (i < bytes.length) {
    let matched = false;
    if (cmap.ranges.length > 0) {
      for (const range of cmap.ranges) {
        if (!matchesCodespace(bytes, i, range)) continue;
        const code = bytesToUint(bytes, i, range.len);
        const mapped = cmap.byLen.get(range.len)?.get(code);
        if (mapped !== undefined) {
          out += mapped;
        } else if (range.len === 1 && bytes[i]! >= 0x20) {
          out += decodeWinAnsi(bytes.subarray(i, i + 1));
        }
        i += range.len;
        matched = true;
        break;
      }
      if (matched) continue;
    }

    for (const len of cmap.lengths) {
      if (i + len > bytes.length) continue;
      const code = bytesToUint(bytes, i, len);
      const mapped = cmap.byLen.get(len)?.get(code);
      if (mapped !== undefined) {
        out += mapped;
        i += len;
        matched = true;
        break;
      }
    }
    if (!matched) {
      if (minLen === 1 && bytes[i]! >= 0x20) {
        out += decodeWinAnsi(bytes.subarray(i, i + 1));
      }
      i += Math.min(minLen, bytes.length - i);
    }
  }
  return out;
}

function looksLikeBomlessUtf16Be(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes.length % 2 !== 0) return false;
  let zeroHigh = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    const hi = bytes[i]!;
    const lo = bytes[i + 1]!;
    if (hi === 0 && (lo === 0x09 || lo === 0x0a || lo === 0x0d || (lo >= 0x20 && lo <= 0x7e))) {
      zeroHigh += 1;
    }
  }
  return zeroHigh >= bytes.length / 4;
}

interface FontInfo {
  cmap?: ToUnicodeMap;
  macRoman?: boolean;
}

function decodePdfString(bytes: Uint8Array, hex: boolean, font: FontInfo | undefined, fallbackCMap: ToUnicodeMap | null): string {
  if (bytes.length === 0) return "";
  if (font) {
    if (font.cmap) return decodeWithCMap(bytes, font.cmap);
  } else if (fallbackCMap) {
    return decodeWithCMap(bytes, fallbackCMap);
  }

  // UTF-16BE / UTF-16LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16BeBytes(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeUtf16LeBytes(bytes.subarray(2));
  }
  if (hex && looksLikeBomlessUtf16Be(bytes)) {
    return decodeUtf16BeBytes(bytes);
  }
  return font?.macRoman ? decodeMacRoman(bytes) : decodeWinAnsi(bytes);
}

// ---------------------------------------------------------------------------------------------
// Font, Page, and Resource resolution
// ---------------------------------------------------------------------------------------------

function extractNestedDict(source: string, key: string): string | null {
  const match = new RegExp(`\\/${key}\\s*<<`).exec(source);
  if (!match) return null;
  let i = match.index + match[0].length;
  let depth = 1;
  const start = i;
  while (i < source.length && depth > 0) {
    if (source[i] === "<" && source[i + 1] === "<") {
      depth += 1;
      i += 2;
    } else if (source[i] === ">" && source[i + 1] === ">") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i);
      i += 2;
    } else {
      i += 1;
    }
  }
  return null;
}

function resolveDict(source: string, key: string, objects: Map<number, string>): string | null {
  const inline = extractNestedDict(source, key);
  if (inline !== null) return inline;
  const ref = new RegExp(`\\/${key}\\s+(\\d+)\\s+\\d+\\s+R\\b`).exec(source);
  if (!ref) return null;
  const target = objects.get(Number(ref[1]));
  if (!target) return null;
  const start = target.indexOf("<<");
  if (start < 0) return target;
  let depth = 1;
  let i = start + 2;
  while (i < target.length && depth > 0) {
    if (target[i] === "<" && target[i + 1] === "<") {
      depth += 1;
      i += 2;
    } else if (target[i] === ">" && target[i + 1] === ">") {
      depth -= 1;
      if (depth === 0) return target.slice(start + 2, i);
      i += 2;
    } else {
      i += 1;
    }
  }
  return target.slice(start + 2);
}

function parseFontMap(
  resourceDict: string,
  objects: Map<number, string>,
  fontByObj: Map<number, FontInfo>,
  cmapsByObj: Map<number, ToUnicodeMap>,
): Map<string, FontInfo> {
  const fonts = new Map<string, FontInfo>();
  const fontDict = resolveDict(resourceDict, "Font", objects);
  if (!fontDict) return fonts;

  for (const match of fontDict.matchAll(/\/([A-Za-z0-9._+-]+)\s+(\d+)\s+\d+\s+R\b/g)) {
    const alias = match[1]!;
    const objNum = Number(match[2]);
    fonts.set(alias, fontByObj.get(objNum) ?? {});
  }
  for (const match of fontDict.matchAll(/\/([A-Za-z0-9._+-]+)\s*<<([^>]*)>>/g)) {
    const alias = match[1]!;
    if (fonts.has(alias)) continue;
    const inline = match[2]!;
    const toUni = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/.exec(inline);
    fonts.set(alias, {
      cmap: toUni ? cmapsByObj.get(Number(toUni[1])) : undefined,
      macRoman: /\/Encoding\s*\/MacRomanEncoding\b/.test(inline),
    });
  }
  return fonts;
}

function parseXObjectMap(resourceDict: string, objects: Map<number, string>): Map<string, number> {
  const xobjects = new Map<string, number>();
  const xobjDict = resolveDict(resourceDict, "XObject", objects);
  if (!xobjDict) return xobjects;
  for (const match of xobjDict.matchAll(/\/([A-Za-z0-9._+-]+)\s+(\d+)\s+\d+\s+R\b/g)) {
    xobjects.set(match[1]!, Number(match[2]));
  }
  return xobjects;
}

function parseContentsRefs(pageDict: string, objects: Map<number, string>): number[] {
  const arr = /\/Contents\s*\[([^\]]*)\]/.exec(pageDict);
  if (arr) {
    return [...arr[1]!.matchAll(/(\d+)\s+\d+\s+R\b/g)].map((m) => Number(m[1]));
  }
  const single = /\/Contents\s+(\d+)\s+\d+\s+R\b/.exec(pageDict);
  if (!single) return [];
  const ref = Number(single[1]);
  const target = objects.get(ref)?.trim();
  if (target && target.startsWith("[")) {
    const nested = [...target.matchAll(/(\d+)\s+\d+\s+R\b/g)].map((m) => Number(m[1]));
    if (nested.length > 0) return nested;
  }
  return [ref];
}

interface PagePlan {
  contentRefs: number[];
  resources: string | null;
}

function collectPages(objects: Map<number, string>): PagePlan[] {
  const pages: PagePlan[] = [];
  const visited = new Set<number>();

  const walk = (objNum: number, inheritedResources: string | null, depth: number): void => {
    if (depth > 32 || visited.has(objNum)) return;
    visited.add(objNum);
    const body = objects.get(objNum);
    if (!body) return;
    const ownResources = resolveDict(body, "Resources", objects);
    const resources = ownResources ?? inheritedResources;

    if (/\/Type\s*\/Pages\b/.test(body)) {
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(body);
      if (kids) {
        for (const ref of kids[1]!.matchAll(/(\d+)\s+\d+\s+R\b/g)) {
          walk(Number(ref[1]), resources, depth + 1);
        }
      }
      return;
    }

    if (/\/Type\s*\/Page\b/.test(body)) {
      const contentRefs = parseContentsRefs(body, objects);
      if (contentRefs.length > 0) pages.push({ contentRefs, resources });
    }
  };

  // Start from /Type /Catalog -> /Pages if present.
  for (const [, body] of objects) {
    if (/\/Type\s*\/Catalog\b/.test(body)) {
      const pagesRef = /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(body);
      if (pagesRef) {
        walk(Number(pagesRef[1]), null, 0);
        break;
      }
    }
  }

  // Fallback: walk standalone /Type /Page objects if catalog didn't yield pages.
  if (pages.length === 0) {
    for (const [objNum, body] of objects) {
      if (/\/Type\s*\/Page\b/.test(body) && !/\/Type\s*\/Pages\b/.test(body)) {
        walk(objNum, null, 0);
      }
    }
  }

  return pages;
}

// ---------------------------------------------------------------------------------------------
// Content stream tokenizer & text interpreter
// ---------------------------------------------------------------------------------------------

type Token =
  | { type: "string"; bytes: Uint8Array; hex: boolean }
  | { type: "number"; value: number }
  | { type: "name"; value: string }
  | { type: "array"; items: Token[] }
  | { type: "op"; value: string };

function readLiteralString(buf: Buffer, start: number): { bytes: Uint8Array; next: number } {
  const out: number[] = [];
  let i = start + 1; // skip '('
  let depth = 1;
  while (i < buf.length && depth > 0) {
    const b = buf[i]!;
    if (b === 0x5c) {
      i += 1;
      if (i >= buf.length) break;
      const esc = buf[i]!;
      if (esc === 0x6e) { out.push(0x0a); i += 1; }
      else if (esc === 0x72) { out.push(0x0d); i += 1; }
      else if (esc === 0x74) { out.push(0x09); i += 1; }
      else if (esc === 0x62) { out.push(0x08); i += 1; }
      else if (esc === 0x66) { out.push(0x0c); i += 1; }
      else if (esc === 0x28 || esc === 0x29 || esc === 0x5c) { out.push(esc); i += 1; }
      else if (esc === 0x0d) {
        i += 1;
        if (i < buf.length && buf[i] === 0x0a) i += 1;
      } else if (esc === 0x0a) {
        i += 1;
      } else if (esc >= 0x30 && esc <= 0x37) {
        let octal = esc - 0x30;
        i += 1;
        for (let k = 0; k < 2 && i < buf.length; k += 1) {
          const d = buf[i]!;
          if (d < 0x30 || d > 0x37) break;
          octal = octal * 8 + (d - 0x30);
          i += 1;
        }
        out.push(octal & 0xff);
      } else {
        out.push(esc);
        i += 1;
      }
      continue;
    }
    if (b === 0x28) {
      depth += 1;
      out.push(b);
      i += 1;
      continue;
    }
    if (b === 0x29) {
      depth -= 1;
      if (depth > 0) out.push(b);
      i += 1;
      continue;
    }
    if (b === 0x0d) {
      out.push(0x0a);
      i += 1;
      if (i < buf.length && buf[i] === 0x0a) i += 1;
      continue;
    }
    out.push(b);
    i += 1;
  }
  return { bytes: new Uint8Array(out), next: i };
}

function readHexString(buf: Buffer, start: number): { bytes: Uint8Array; next: number } {
  const bytes: number[] = [];
  let i = start + 1; // skip '<'
  let hi = -1;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x3e) {
      i += 1;
      break;
    }
    const nib = hexNibble(b);
    if (nib >= 0) {
      if (hi < 0) hi = nib;
      else {
        bytes.push((hi << 4) | nib);
        hi = -1;
      }
    }
    i += 1;
  }
  if (hi >= 0) bytes.push(hi << 4);
  return { bytes: new Uint8Array(bytes), next: i };
}

function skipDict(buf: Buffer, start: number): number {
  let i = start + 2;
  let depth = 1;
  while (i < buf.length && depth > 0) {
    const b = buf[i]!;
    if (b === 0x28) {
      i = readLiteralString(buf, i).next;
    } else if (b === 0x3c && i + 1 < buf.length && buf[i + 1] === 0x3c) {
      depth += 1;
      i += 2;
    } else if (b === 0x3e && i + 1 < buf.length && buf[i + 1] === 0x3e) {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

function tokenizeContent(buf: Buffer): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  const readToken = (): Token | null => {
    while (i < buf.length) {
      const b = buf[i]!;
      if (isPdfWhitespace(b)) {
        i += 1;
        continue;
      }
      if (b === 0x25) {
        while (i < buf.length && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1;
        continue;
      }
      if (b === 0x28) {
        const str = readLiteralString(buf, i);
        i = str.next;
        return { type: "string", bytes: str.bytes, hex: false };
      }
      if (b === 0x3c) {
        if (i + 1 < buf.length && buf[i + 1] === 0x3c) {
          i = skipDict(buf, i);
          continue;
        }
        const hex = readHexString(buf, i);
        i = hex.next;
        return { type: "string", bytes: hex.bytes, hex: true };
      }
      if (b === 0x5b) {
        i += 1;
        const items: Token[] = [];
        while (i < buf.length) {
          while (i < buf.length && isPdfWhitespace(buf[i]!)) i += 1;
          if (i >= buf.length || buf[i] === 0x5d) {
            if (i < buf.length) i += 1;
            break;
          }
          const item = readToken();
          if (item) items.push(item);
        }
        return { type: "array", items };
      }
      if (b === 0x5d) {
        i += 1;
        continue;
      }
      if (b === 0x2f) {
        i += 1;
        const start = i;
        while (i < buf.length && !isPdfWhitespace(buf[i]!) && !isPdfDelimiter(buf[i]!)) i += 1;
        return { type: "name", value: buf.toString("latin1", start, i) };
      }

      // Number or operator
      const start = i;
      while (i < buf.length && !isPdfWhitespace(buf[i]!) && !isPdfDelimiter(buf[i]!)) i += 1;
      if (i === start) {
        i += 1;
        continue;
      }
      const word = buf.toString("latin1", start, i);
      if (word === "BI") {
        // Skip inline image payload up to EI operator.
        const idIdx = buf.indexOf("ID", i);
        if (idIdx >= 0) {
          let search = idIdx + 2;
          while (search < buf.length) {
            const ei = buf.indexOf("EI", search);
            if (ei < 0) { i = buf.length; break; }
            const beforeOk = ei === 0 || isPdfWhitespace(buf[ei - 1]!);
            const afterOk = ei + 2 >= buf.length || isPdfWhitespace(buf[ei + 2]!);
            if (beforeOk && afterOk) {
              i = ei + 2;
              break;
            }
            search = ei + 2;
          }
        }
        continue;
      }
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
        return { type: "number", value: Number(word) };
      }
      return { type: "op", value: word };
    }
    return null;
  };

  while (i < buf.length) {
    const tok = readToken();
    if (!tok) break;
    tokens.push(tok);
  }
  return tokens;
}

type Matrix = [number, number, number, number, number, number];

function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

function applyPoint(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

interface ContentContext {
  fonts: Map<string, FontInfo>;
  globalFonts: Map<string, FontInfo>;
  fallbackCMap: ToUnicodeMap | null;
  xobjects: Map<string, number>;
  decodedStreamsByObj: Map<number, { dict: string; data: Buffer }>;
  objects: Map<number, string>;
  fontByObj: Map<number, FontInfo>;
  cmapsByObj: Map<number, ToUnicodeMap>;
  visitedXObjects: Set<number>;
  depth: number;
}

function extractTextFromContent(buf: Buffer, ctx: ContentContext): string {
  const tokens = tokenizeContent(buf);
  const chunks: string[] = [];
  const operands: Token[] = [];
  const ctmStack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  let tm: Matrix = [1, 0, 0, 1, 0, 0];
  let tlm: Matrix = [1, 0, 0, 1, 0, 0];

  let inText = false;
  let hasEmitted = false;
  let movedSinceBt = false;
  let fontName = "";
  let fontSize = 10;
  let leading = 0;
  let lastX: number | null = null;
  let lastY: number | null = null;
  let charsOnLine = 0;

  const endsWithWhitespace = (): boolean => {
    if (chunks.length === 0) return true;
    const last = chunks[chunks.length - 1]!;
    return last.length === 0 || /\s$/.test(last);
  };

  const emitSpace = () => {
    if (hasEmitted && !endsWithWhitespace()) chunks.push(" ");
  };

  const emitNewline = () => {
    if (!hasEmitted) return;
    if (chunks.length > 0 && chunks[chunks.length - 1]!.endsWith("\n")) return;
    chunks.push("\n");
    charsOnLine = 0;
  };

  const effectiveSize = (): number => {
    const scale = Math.max(Math.hypot(tm[0], tm[1]), Math.hypot(tm[2], tm[3]));
    const ctmScale = Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3]));
    const size = Math.abs(fontSize) * (scale || 1) * (ctmScale || 1);
    return size > 0.5 && Number.isFinite(size) ? size : 10;
  };

  const currentFont = (): FontInfo | undefined => {
    if (!fontName) return undefined;
    return ctx.fonts.get(fontName) ?? ctx.globalFonts.get(fontName);
  };

  const ensureTextBreak = () => {
    if (!hasEmitted || movedSinceBt) return;
    const [nx, ny] = applyPoint(ctm, tm[4], tm[5]);
    const threshold = Math.max(1.5, effectiveSize() * 0.35);
    if (lastY !== null && Math.abs(ny - lastY) > threshold) {
      emitNewline();
    } else {
      emitSpace();
    }
    lastX = nx;
    lastY = ny;
    movedSinceBt = true;
  };

  const emitTextToken = (token: Extract<Token, { type: "string" }>) => {
    const text = decodePdfString(token.bytes, token.hex, currentFont(), ctx.fallbackCMap);
    if (text.length === 0) return;
    chunks.push(text);
    hasEmitted = true;
    charsOnLine += text.length;
    if (lastX === null || lastY === null) {
      const [nx, ny] = applyPoint(ctm, tm[4], tm[5]);
      lastX = nx;
      lastY = ny;
    }
  };

  const numAt = (idx: number): number | null => {
    const tok = operands[idx];
    return tok && tok.type === "number" ? tok.value : null;
  };

  for (const token of tokens) {
    if (token.type !== "op") {
      if (operands.length < MAX_OPERANDS) operands.push(token);
      continue;
    }

    const op = token.value;
    switch (op) {
      case "q":
        if (ctmStack.length < MAX_CTM_DEPTH) ctmStack.push([...ctm]);
        break;
      case "Q":
        if (ctmStack.length > 0) ctm = ctmStack.pop()!;
        break;
      case "cm": {
        if (operands.length >= 6) {
          const vals = operands.slice(-6).map((t) => (t.type === "number" ? t.value : NaN));
          if (vals.every(Number.isFinite)) {
            ctm = multiplyMatrix(vals as Matrix, ctm);
          }
        }
        break;
      }
      case "BT":
        inText = true;
        movedSinceBt = false;
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        break;
      case "ET":
        inText = false;
        break;
      case "Tf": {
        if (operands.length >= 2) {
          const nameTok = operands[operands.length - 2];
          const sizeTok = operands[operands.length - 1];
          if (nameTok?.type === "name") fontName = nameTok.value;
          if (sizeTok?.type === "number" && Number.isFinite(sizeTok.value) && sizeTok.value !== 0) {
            fontSize = Math.abs(sizeTok.value);
          }
        }
        break;
      }
      case "TL": {
        const val = numAt(operands.length - 1);
        if (val !== null) leading = val;
        break;
      }
      case "Td":
      case "TD": {
        if (!inText || operands.length < 2) break;
        const tx = numAt(operands.length - 2);
        const ty = numAt(operands.length - 1);
        if (tx === null || ty === null) break;
        if (op === "TD") leading = -ty;
        tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
        tm = [...tlm];
        const [nx, ny] = applyPoint(ctm, tm[4], tm[5]);
        const size = effectiveSize();
        const lineThreshold = Math.max(1.5, size * 0.35);
        if (hasEmitted) {
          if (Math.abs(ty) > 0.5 || (lastY !== null && Math.abs(ny - lastY) > lineThreshold)) {
            emitNewline();
          } else if (Math.abs(tx) > 0.5 && (charsOnLine > 1 || Math.abs(tx) > size * 0.75)) {
            emitSpace();
          }
        }
        lastX = nx;
        lastY = ny;
        charsOnLine = 0;
        movedSinceBt = true;
        break;
      }
      case "Tm": {
        if (!inText || operands.length < 6) break;
        const vals = operands.slice(-6).map((t) => (t.type === "number" ? t.value : NaN));
        if (!vals.every(Number.isFinite)) break;
        tm = vals as Matrix;
        tlm = [...tm];
        const [nx, ny] = applyPoint(ctm, tm[4], tm[5]);
        const size = effectiveSize();
        const lineThreshold = Math.max(1.5, size * 0.35);
        if (hasEmitted && lastY !== null) {
          if (Math.abs(ny - lastY) > lineThreshold) {
            emitNewline();
          } else if (lastX !== null && Math.abs(nx - lastX) > 0.5 && (charsOnLine > 1 || Math.abs(nx - lastX) > size * 0.75)) {
            emitSpace();
          }
        }
        lastX = nx;
        lastY = ny;
        charsOnLine = 0;
        movedSinceBt = true;
        break;
      }
      case "T*": {
        if (!inText) break;
        tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
        tm = [...tlm];
        emitNewline();
        const [nx, ny] = applyPoint(ctm, tm[4], tm[5]);
        lastX = nx;
        lastY = ny;
        movedSinceBt = true;
        break;
      }
      case "Tj": {
        if (!inText || operands.length < 1) break;
        const tok = operands[operands.length - 1];
        if (tok?.type === "string") {
          ensureTextBreak();
          emitTextToken(tok);
        }
        break;
      }
      case "TJ": {
        if (!inText || operands.length < 1) break;
        const arr = operands[operands.length - 1];
        if (arr?.type !== "array") break;
        ensureTextBreak();
        for (const item of arr.items) {
          if (item.type === "string") {
            emitTextToken(item);
          } else if (item.type === "number" && item.value <= KERNING_SPACE_THRESHOLD) {
            emitSpace();
          }
        }
        break;
      }
      case "'": {
        if (!inText || operands.length < 1) break;
        const tok = operands[operands.length - 1];
        if (tok?.type === "string") {
          tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
          tm = [...tlm];
          emitNewline();
          movedSinceBt = true;
          emitTextToken(tok);
        }
        break;
      }
      case '"': {
        if (!inText || operands.length < 3) break;
        const tok = operands[operands.length - 1];
        if (tok?.type === "string") {
          tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
          tm = [...tlm];
          emitNewline();
          movedSinceBt = true;
          emitTextToken(tok);
        }
        break;
      }
      case "Do": {
        if (ctx.depth >= MAX_XOBJECT_DEPTH || operands.length < 1) break;
        const nameTok = operands[operands.length - 1];
        if (nameTok?.type !== "name") break;
        const xobjNum = ctx.xobjects.get(nameTok.value);
        if (xobjNum === undefined || ctx.visitedXObjects.has(xobjNum)) break;
        const entry = ctx.decodedStreamsByObj.get(xobjNum);
        if (!entry || !/\/Subtype\s*\/Form\b/.test(entry.dict)) break;
        ctx.visitedXObjects.add(xobjNum);
        const formResources = resolveDict(entry.dict, "Resources", ctx.objects);
        const nested = extractTextFromContent(entry.data, {
          ...ctx,
          fonts: formResources ? parseFontMap(formResources, ctx.objects, ctx.fontByObj, ctx.cmapsByObj) : ctx.fonts,
          xobjects: formResources ? parseXObjectMap(formResources, ctx.objects) : ctx.xobjects,
          depth: ctx.depth + 1,
        });
        ctx.visitedXObjects.delete(xobjNum);
        if (nested.trim()) {
          emitNewline();
          chunks.push(nested);
          hasEmitted = true;
        }
        break;
      }
      default:
        break;
    }

    operands.length = 0;
  }

  return chunks.join("");
}

function normalizeExtractedText(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    // Strip NUL and non-whitespace control characters.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned;
}

/**
 * Extracts readable plain text from a PDF buffer using pure Node.js standard library primitives.
 * Never throws on malformed, encrypted, scanned, or adversarial PDFs.
 */
export function extractPdfText(data: Buffer): PdfTextResult {
  try {
    if (!Buffer.isBuffer(data) || !hasPdfHeader(data)) {
      return { kind: "unreadable", reason: "Not a valid PDF file (missing %PDF- header)." };
    }

    const scanned = scanPdf(data);
    if (scanned.encrypted) {
      return { kind: "unreadable", reason: "This PDF is encrypted and its text cannot be read." };
    }

    let totalInflated = 0;
    const decodedStreams: Array<{ objNum: number | null; dict: string; data: Buffer }> = [];
    const decodedStreamsByObj = new Map<number, { dict: string; data: Buffer }>();
    const cmapsByObj = new Map<number, ToUnicodeMap>();
    const allCMaps: ToUnicodeMap[] = [];
    const cmapStreamIndexes = new Set<number>();

    for (const stream of scanned.streams) {
      const decoded = decodeStream(stream, MAX_PDF_TOTAL_BYTES - totalInflated);
      if (!decoded) continue;
      totalInflated += decoded.length;
      if (totalInflated > MAX_PDF_TOTAL_BYTES) {
        throw new PdfLimitError("PDF exceeds maximum total uncompressed size.");
      }

      if (/\/Type\s*\/ObjStm\b/.test(stream.dict)) {
        parseObjectStream(stream.dict, decoded, scanned.objects);
        continue;
      }

      const idx = decodedStreams.length;
      decodedStreams.push({ objNum: stream.objNum, dict: stream.dict, data: decoded });
      if (stream.objNum !== null) {
        decodedStreamsByObj.set(stream.objNum, { dict: stream.dict, data: decoded });
      }

      // Check for ToUnicode CMap streams.
      const latin1 = decoded.toString("latin1");
      if (isCMapText(latin1)) {
        const cmap = parseToUnicodeCMap(latin1);
        if (cmap) {
          if (stream.objNum !== null) cmapsByObj.set(stream.objNum, cmap);
          allCMaps.push(cmap);
          cmapStreamIndexes.add(idx);
        }
      }
    }

    // Build font object -> FontInfo map (ToUnicode + encoding).
    const fontByObj = new Map<number, FontInfo>();
    for (const [objNum, body] of scanned.objects) {
      if (!/\/Type\s*\/Font\b|\/ToUnicode\b|\/BaseFont\b/.test(body)) continue;
      const toUni = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/.exec(body);
      fontByObj.set(objNum, {
        cmap: toUni ? cmapsByObj.get(Number(toUni[1])) : undefined,
        macRoman: /\/Encoding\s*\/MacRomanEncoding\b/.test(body),
      });
    }

    // Document-wide fallback font alias map and fallback CMap.
    const globalFonts = new Map<string, FontInfo>();
    const globalXObjects = new Map<string, number>();
    for (const [, body] of scanned.objects) {
      for (const [alias, info] of parseFontMap(body, scanned.objects, fontByObj, cmapsByObj)) {
        if (!globalFonts.has(alias)) globalFonts.set(alias, info);
      }
      for (const [alias, objNum] of parseXObjectMap(body, scanned.objects)) {
        if (!globalXObjects.has(alias)) globalXObjects.set(alias, objNum);
      }
    }
    const fallbackCMap = allCMaps.length === 1 ? allCMaps[0]! : mergeCMaps(allCMaps);

    const pageTexts: string[] = [];
    const pages = collectPages(scanned.objects);
    const usedObjNums = new Set<number>();

    if (pages.length > 0) {
      for (const page of pages) {
        const pageFonts = page.resources
          ? parseFontMap(page.resources, scanned.objects, fontByObj, cmapsByObj)
          : new Map<string, FontInfo>();
        const pageXObjects = page.resources
          ? parseXObjectMap(page.resources, scanned.objects)
          : globalXObjects;
        const pageParts: string[] = [];
        for (const ref of page.contentRefs) {
          const entry = decodedStreamsByObj.get(ref);
          if (!entry) continue;
          usedObjNums.add(ref);
          const part = extractTextFromContent(entry.data, {
            fonts: pageFonts,
            globalFonts,
            fallbackCMap,
            xobjects: pageXObjects,
            decodedStreamsByObj,
            objects: scanned.objects,
            fontByObj,
            cmapsByObj,
            visitedXObjects: new Set(),
            depth: 0,
          });
          if (part.trim()) pageParts.push(part);
        }
        if (pageParts.length > 0) pageTexts.push(pageParts.join("\n"));
      }
    }

    // Fallback when PDF has no /Page tree (e.g. minimal or broken structure): scan all content streams in file order.
    if (pageTexts.length === 0) {
      for (let idx = 0; idx < decodedStreams.length; idx += 1) {
        if (cmapStreamIndexes.has(idx)) continue;
        const entry = decodedStreams[idx]!;
        if (entry.objNum !== null && usedObjNums.has(entry.objNum)) continue;
        const part = extractTextFromContent(entry.data, {
          fonts: globalFonts,
          globalFonts,
          fallbackCMap,
          xobjects: globalXObjects,
          decodedStreamsByObj,
          objects: scanned.objects,
          fontByObj,
          cmapsByObj,
          visitedXObjects: new Set(),
          depth: 0,
        });
        if (part.trim()) pageTexts.push(part);
      }
    }

    const text = normalizeExtractedText(pageTexts.join("\n\n"));
    if (!text) {
      return { kind: "unreadable", reason: "No readable text found in this PDF (it may be scanned or image-only)." };
    }
    return { kind: "text", text };
  } catch (error) {
    // expected: malformed or unsupported vendor PDFs are reported back to the caller as unreadable.
    if (error instanceof PdfLimitError) {
      return { kind: "unreadable", reason: error.message };
    }
    return {
      kind: "unreadable",
      reason: `This PDF could not be read (${error instanceof Error ? error.message : "unknown error"}).`,
    };
  }
}
