import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { extractPdfText, MAX_PDF_STREAMS } from "./pdf-text";

/** Helper to assemble a valid synthetic PDF from numbered objects and an optional trailer body. */
function buildPdf(objects: Array<{ num: number; body: string | Buffer }>, trailer = "<< /Root 1 0 R >>"): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
  for (const obj of objects) {
    parts.push(Buffer.from(`${obj.num} 0 obj\n`));
    parts.push(Buffer.isBuffer(obj.body) ? obj.body : Buffer.from(obj.body, "latin1"));
    parts.push(Buffer.from("\nendobj\n"));
  }
  parts.push(Buffer.from(`trailer\n${trailer}\n%%EOF\n`));
  return Buffer.concat(parts);
}

function streamObj(dictEntries: string, data: Buffer | string): Buffer {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1");
  const dict = dictEntries.includes("/Length")
    ? `<< ${dictEntries} >>`
    : `<< ${dictEntries ? dictEntries + " " : ""}/Length ${payload.length} >>`;
  return Buffer.concat([Buffer.from(`${dict}\nstream\n`, "latin1"), payload, Buffer.from("\nendstream", "latin1")]);
}

describe("extractPdfText: uncompressed streams and text operators", () => {
  it("extracts Tj, TJ kerning spacing, escaped parens, octal escapes, and multi-line Td/T* receipt", () => {
    const content = [
      "BT",
      "/F1 12 Tf",
      "16 TL",
      "72 720 Td",
      "(Acme Cloud \\(Pro\\) Receipt) Tj",
      "0 -18 Td",
      "[(Plan:) -220 (Sta) -30 (ndard) -180 ($19.99/month)] TJ",
      "T*",
      "(Status: \\050Paid\\051 \\\\ Confirmed) Tj",
      "(Thank you for subscribing!) '",
      "ET",
    ].join("\n");

    const pdf = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>" },
      { num: 4, body: streamObj("", content) },
      { num: 5, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    ]);

    const result = extractPdfText(pdf);
    expect(result).toEqual({
      kind: "text",
      text: [
        "Acme Cloud (Pro) Receipt",
        "Plan: Standard $19.99/month",
        "Status: (Paid) \\ Confirmed",
        "Thank you for subscribing!",
      ].join("\n"),
    });
  });

  it("handles Tm positioning, WinAnsi punctuation, and UTF-16BE BOM literal strings", () => {
    const utf16 = Buffer.concat([
      Buffer.from("BT\n/F1 11 Tf\n1 0 0 1 72 700 Tm\n(", "latin1"),
      Buffer.from([0xfe, 0xff, 0x00, 0x49, 0x00, 0x6e, 0x00, 0x76, 0x00, 0x6f, 0x00, 0x69, 0x00, 0x63, 0x00, 0x65]),
      Buffer.from(") Tj\n1 0 0 1 72 680 Tm\n(", "latin1"),
      // WinAnsi: 0x80 = €, 0x96 = –
      Buffer.from([0x80, 0x32, 0x39, 0x2e, 0x30, 0x30, 0x20, 0x96, 0x20]),
      Buffer.from("Annual) Tj\nET", "latin1"),
    ]);

    const pdf = buildPdf([{ num: 1, body: streamObj("", utf16) }]);
    const result = extractPdfText(pdf);
    expect(result).toEqual({
      kind: "text",
      text: "Invoice\n€29.00 – Annual",
    });
  });
});

describe("extractPdfText: FlateDecode compressed streams", () => {
  it("decompresses real zlib-compressed invoice streams (both direct and array /Filter)", () => {
    const page1 = deflateSync(
      Buffer.from(
        "BT /F1 12 Tf 72 720 Td (Stripe Invoice #INV-2026-09) Tj 0 -20 Td [(Amount) -200 (Due:) -200 ($49.00)] TJ ET",
        "latin1",
      ),
    );
    const page2 = deflateSync(
      Buffer.from("BT /F1 12 Tf 72 720 Td (Paid via Visa ending in 4242) Tj ET", "latin1"),
    );

    const pdf = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      // Deliberately list page 4 before page 3 to confirm page tree ordering.
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>" },
      { num: 4, body: "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>" },
      { num: 5, body: streamObj("/Filter /FlateDecode", page1) },
      { num: 6, body: streamObj("/Filter [/FlateDecode]", page2) },
    ]);

    const result = extractPdfText(pdf);
    expect(result).toEqual({
      kind: "text",
      text: "Stripe Invoice #INV-2026-09\nAmount Due: $49.00\n\nPaid via Visa ending in 4242",
    });
  });

  it("handles FlateDecode with PNG Up predictor and skips DCTDecode image streams cleanly", () => {
    const rawContent = Buffer.from("BT /F1 10 Tf 50 700 Td (Receipt #7788) Tj ET", "latin1");
    // Encode using PNG Up predictor (filter byte 2 per row) with Columns = rawContent.length.
    const predicted = Buffer.concat([Buffer.from([2]), rawContent]);
    const compressed = deflateSync(predicted);

    const pdf = buildPdf([
      { num: 1, body: streamObj("/Subtype /Image /Filter /DCTDecode /Width 100 /Height 100", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])) },
      { num: 2, body: streamObj(`/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${rawContent.length} >>`, compressed) },
    ]);

    const result = extractPdfText(pdf);
    expect(result).toEqual({ kind: "text", text: "Receipt #7788" });
  });

  it("extracts text from Form XObjects invoked via Do", () => {
    const formStream = deflateSync(Buffer.from("BT /F1 10 Tf 10 10 Td (Inside Form XObject: $99.50) Tj ET", "latin1"));
    const pageStream = Buffer.from("q /Fm1 Do Q", "latin1");

    const pdf = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>" },
      { num: 4, body: streamObj("", pageStream) },
      { num: 5, body: streamObj("/Type /XObject /Subtype /Form /Filter /FlateDecode", formStream) },
    ]);

    expect(extractPdfText(pdf)).toEqual({ kind: "text", text: "Inside Form XObject: $99.50" });
  });
});

describe("extractPdfText: ToUnicode CMaps", () => {
  it("decodes beginbfchar and beginbfrange (scalar and array) hex strings", () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "3 beginbfchar",
      "<0001> <0024>", // $
      "<0002> <002E>", // .
      "<0003> <0020>", // space
      "endbfchar",
      "2 beginbfrange",
      "<0004> <000D> <0030>", // 0..9
      "<0010> <0012> [<0050006100690064> <00660069> <20AC>]", // "Paid", "fi", "€"
      "endbfrange",
      "endcmap",
    ].join("\n");

    // <0010> = "Paid", <0003> = " ", <0001> = "$", <0005> = "1", <000D> = "9", <0002> = ".", <000D> = "9", <000D> = "9"
    // Then on next line: <0011> = "fi", <0003> = " ", <0012> = "€", <0006> = "2", <0004> = "0"
    const content = "BT /F1 12 Tf 72 720 Td <0010000300010005000D0002000D000D> Tj 0 -18 Td <00110003001200060004> Tj ET";

    const pdf = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>" },
      { num: 4, body: streamObj("/Filter /FlateDecode", deflateSync(Buffer.from(content, "latin1"))) },
      { num: 5, body: "<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>" },
      { num: 6, body: streamObj("/Filter /FlateDecode", deflateSync(Buffer.from(cmap, "latin1"))) },
    ]);

    expect(extractPdfText(pdf)).toEqual({
      kind: "text",
      text: "Paid $19.99\nfi €20",
    });
  });

  it("isolates per-font ToUnicode CMaps when two subsetted fonts reuse the same glyph IDs", () => {
    const cmap1 = "begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0001> <0041>\n<0002> <0042>\nendbfchar\nendcmap";
    const cmap2 = "begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0001> <0039>\n<0002> <0038>\nendbfchar\nendcmap";
    const content = "BT /F1 12 Tf 72 720 Td <00010002> Tj 0 -16 Td /F2 12 Tf <00010002> Tj 0 -16 Td /F3 12 Tf (Plain) Tj ET";

    const pdf = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 9 0 R >> >> /Contents 4 0 R >>" },
      { num: 4, body: streamObj("", content) },
      { num: 5, body: "<< /Type /Font /Subtype /Type0 /ToUnicode 7 0 R >>" },
      { num: 6, body: "<< /Type /Font /Subtype /Type0 /ToUnicode 8 0 R >>" },
      { num: 7, body: streamObj("", cmap1) },
      { num: 8, body: streamObj("", cmap2) },
      { num: 9, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    ]);

    expect(extractPdfText(pdf)).toEqual({
      kind: "text",
      text: "AB\n98\nPlain",
    });
  });

  it("resolves Font/ToUnicode dictionaries stored inside PDF 1.5 compressed /ObjStm streams", () => {
    const cmap = "begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0001> <0024>\n<0002> <0035>\nendbfchar\nendcmap";
    const fontObj = "<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>";
    const pageObj = "<< /Type /Page /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>";
    const header = `5 0 3 ${fontObj.length + 1}\n`;
    const objStmPayload = Buffer.from(`${header}${fontObj}\n${pageObj}`, "latin1");
    const content = "BT /F1 12 Tf 72 720 Td <00010002> Tj ET";

    const pdf = buildPdf([
      { num: 4, body: streamObj("/Filter /FlateDecode", deflateSync(Buffer.from(content, "latin1"))) },
      { num: 6, body: streamObj("/Filter /FlateDecode", deflateSync(Buffer.from(cmap, "latin1"))) },
      { num: 7, body: streamObj(`/Type /ObjStm /N 2 /First ${header.length} /Filter /FlateDecode`, deflateSync(objStmPayload)) },
    ]);

    expect(extractPdfText(pdf)).toEqual({ kind: "text", text: "$5" });
  });
});

describe("extractPdfText: encrypted, scanned, malformed, and safety limits", () => {
  it("returns unreadable for encrypted PDFs (trailer and xref stream)", () => {
    const trailerEncrypted = buildPdf(
      [
        { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { num: 2, body: streamObj("", "BT (Secret) Tj ET") },
      ],
      "<< /Root 1 0 R /Encrypt 9 0 R >>",
    );
    const res1 = extractPdfText(trailerEncrypted);
    expect(res1.kind).toBe("unreadable");
    if (res1.kind === "unreadable") expect(res1.reason.toLowerCase()).toContain("encrypt");

    const xrefEncrypted = buildPdf([
      { num: 1, body: streamObj("/Type /XRef /Encrypt << /Filter /Standard >>", Buffer.alloc(8)) },
    ]);
    const res2 = extractPdfText(xrefEncrypted);
    expect(res2.kind).toBe("unreadable");
    if (res2.kind === "unreadable") expect(res2.reason.toLowerCase()).toContain("encrypt");
  });

  it("returns unreadable for scanned/image-only PDFs with no text", () => {
    const scanned = buildPdf([
      { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { num: 3, body: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>" },
      { num: 4, body: streamObj("", "q 612 0 0 792 0 0 cm /Im0 Do Q") },
      { num: 5, body: streamObj("/Type /XObject /Subtype /Image /Filter /DCTDecode", Buffer.from([0xff, 0xd8, 0xff, 0xd9])) },
    ]);
    const result = extractPdfText(scanned);
    expect(result.kind).toBe("unreadable");
  });

  it("never crashes on non-PDF, empty, or truncated files", () => {
    expect(extractPdfText(Buffer.alloc(0))).toMatchObject({ kind: "unreadable" });
    expect(extractPdfText(Buffer.from("<html>not a pdf</html>"))).toMatchObject({ kind: "unreadable" });
    expect(extractPdfText(Buffer.from("%PDF-1.7\n1 0 obj << /Filter /FlateDecode /Length 99999 >>\nstream\n\x78\x9c\x00"))).toMatchObject({
      kind: "unreadable",
    });
  });

  it("blocks zlib decompression bombs exceeding max stream size", () => {
    // 21 MiB of zeros compresses to ~21 KiB, exceeding MAX_PDF_STREAM_BYTES (20 MiB).
    const bomb = deflateSync(Buffer.alloc(21 * 1024 * 1024, 0x41));
    expect(bomb.length).toBeLessThan(100 * 1024);
    const pdf = buildPdf([{ num: 1, body: streamObj("/Filter /FlateDecode", bomb) }]);

    const result = extractPdfText(pdf);
    expect(result.kind).toBe("unreadable");
    if (result.kind === "unreadable") {
      expect(result.reason.toLowerCase()).toContain("size");
    }
  });

  it("blocks cumulative inflated size exceeding total PDF limit", () => {
    // Three 18 MiB streams = 54 MiB > 50 MiB total cap.
    const chunk = deflateSync(Buffer.alloc(18 * 1024 * 1024, 0x20));
    const pdf = buildPdf([
      { num: 1, body: streamObj("/Filter /FlateDecode", chunk) },
      { num: 2, body: streamObj("/Filter /FlateDecode", chunk) },
      { num: 3, body: streamObj("/Filter /FlateDecode", chunk) },
    ]);

    const result = extractPdfText(pdf);
    expect(result.kind).toBe("unreadable");
    if (result.kind === "unreadable") {
      expect(result.reason.toLowerCase()).toContain("size");
    }
  });

  it("blocks PDFs exceeding the maximum stream count", () => {
    const objs = Array.from({ length: MAX_PDF_STREAMS + 1 }, (_, i) => ({
      num: i + 1,
      body: streamObj("", " "),
    }));
    const pdf = buildPdf(objs);

    const result = extractPdfText(pdf);
    expect(result.kind).toBe("unreadable");
    if (result.kind === "unreadable") {
      expect(result.reason.toLowerCase()).toContain("stream");
    }
  });
});
