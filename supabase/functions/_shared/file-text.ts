// The words in a stored file, for an assistant to read: plain text as it is, Office and OpenDocument files
// from the XML inside them, and an email's text body. PDFs are read by the mcp function itself, with a
// library this file can't load. Import-free, so the tests run this file.

/** What a file's text read came to: the text, or why there is none. */
export type FileText = { ok: true; text: string } | { ok: false; error: string };

const no = (error: string): FileText => ({ ok: false, error });
const UNREADABLE = "This file could not be read.";

/** The end of a file's name, lower case: "docx" for "Plan.DOCX". */
export function endingOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot + 1).trim().toLowerCase();
}

const PLAIN = ["txt", "csv", "md", "json", "xml"];

/** Text in UTF-8, or UTF-16 when it starts with the mark that says so. */
function decode(bytes: Uint8Array, charset = "utf-8"): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// ---------------------------------------------------------------- zip

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

interface ZipEntry {
  name: string;
  method: number;
  size: number;
  offset: number;
}

/** The files a zip lists, from its directory at the end. Null when it isn't one. */
function zipEntries(bytes: Uint8Array): ZipEntry[] | null {
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 66_000); at--) {
    if (u32(bytes, at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = u16(bytes, end + 10);
  let at = u32(bytes, end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || u32(bytes, at) !== 0x02014b50) return null;
    const nameLength = u16(bytes, at + 28);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: u16(bytes, at + 10),
      size: u32(bytes, at + 20),
      offset: u32(bytes, at + 42),
    });
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32);
  }
  return entries;
}

// However small the file, one read unpacks no more than this, all its parts together: a crafted zip (many
// parts, or one part listed many times) can't fill the memory. A file with more is read as far as this goes.
export const MAX_UNPACKED = 16 * 1024 * 1024;

/** What one read may still unpack. */
interface Budget {
  left: number;
}

const newBudget = (): Budget => ({ left: MAX_UNPACKED });

async function inflateRaw(data: Uint8Array, budget: Budget): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    while (total < budget.left) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    if (total >= budget.left) await reader.cancel();
  } catch {
    // Bytes after the end make it throw; what came out before still counts.
  }
  budget.left = Math.max(0, budget.left - total);
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** One part of a zip as text, or null when it isn't there or can't be read. Found by name, or given. */
async function zipText(bytes: Uint8Array, entries: ZipEntry[], part: string | ZipEntry, budget: Budget): Promise<string | null> {
  const entry = typeof part === "string" ? entries.find((e) => e.name === part) : part;
  if (!entry || u32(bytes, entry.offset) !== 0x04034b50) return null;
  const start = entry.offset + 30 + u16(bytes, entry.offset + 26) + u16(bytes, entry.offset + 28);
  const data = bytes.subarray(start, start + entry.size);
  let out: Uint8Array | null = null;
  if (entry.method === 0) {
    out = data.subarray(0, budget.left);
    budget.left -= out.length;
  } else if (entry.method === 8) {
    out = await inflateRaw(data, budget);
  }
  return out ? decode(out) : null;
}

/** The parts whose names match, in the order their numbers say (slide2 before slide10). */
function numbered(entries: ZipEntry[], pattern: RegExp): ZipEntry[] {
  const number = (e: ZipEntry) => Number(/(\d+)\.xml$/.exec(e.name)?.[1] ?? 0);
  return entries.filter((e) => pattern.test(e.name)).sort((a, b) => number(a) - number(b));
}

// ---------------------------------------------------------------- XML

// The patterns here are written so they can't take long on a crafted file: a tag is matched as `<[^<>]*>`, and
// an element is looked for only up to the last place it closes (`upTo`), so no opener is left with nowhere to
// stop but the end. Otherwise many openers and no closer take time with the square of the file's size.

/** The text up to and including the last `closer`, or nothing when it never closes. */
export function upTo(text: string, closer: string): string {
  const at = text.lastIndexOf(closer);
  return at < 0 ? "" : text.slice(0, at + closer.length);
}

/** Character references read as the characters they stand for. */
export function xmlUnescape(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&#x([0-9a-f]{1,6});|&#(\d{1,7});|&(amp|lt|gt|quot|apos|nbsp);/gi, (whole, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The words in some XML: each paragraph (`paragraph` is its closing tag's name) on a line of its own. */
function xmlWords(xml: string, paragraph: string): string {
  return xmlUnescape(
    xml
      .replace(new RegExp(`</${paragraph}>`, "g"), "\n")
      .replace(/<(?:w:tab|text:tab)\b[^<>]*\/>/g, "\t")
      .replace(/<(?:w:br|a:br|text:line-break)\b[^<>]*\/>/g, "\n")
      .replace(/<[^<>]*>/g, ""),
  ).split("\n").map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The words in a string's `<t>` runs, joined. */
const runs = (xml: string) => xmlUnescape([...upTo(xml, "</t>").matchAll(/<t\b[^<>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));

// The most text a spreadsheet's read may come to. Unpacking is capped above, but a shared string is copied into
// every cell that names it, so a small file of one long string named in many cells would make far more.
export const MAX_SHEET_TEXT = MAX_UNPACKED;
const SHEET_TOO_LONG = "This spreadsheet holds more text than can be read here. Open it in Docket instead.";

/** A spreadsheet's sheets as lines of cells, a tab between each; null when they come to more than MAX_SHEET_TEXT. */
async function sheetsText(bytes: Uint8Array, entries: ZipEntry[], budget: Budget): Promise<string | null> {
  const shared: string[] = [];
  const sharedXml = (await zipText(bytes, entries, "xl/sharedStrings.xml", budget)) ?? "";
  for (const si of upTo(sharedXml, "</si>").matchAll(/<si>[\s\S]*?<\/si>/g)) shared.push(runs(si[0]));
  const workbook = (await zipText(bytes, entries, "xl/workbook.xml", budget)) ?? "";
  const names = [...workbook.matchAll(/<sheet\b[^<>]*\bname="([^"]*)"/g)].map((m) => xmlUnescape(m[1]));
  const out: string[] = [];
  // Counted before each cell is kept, so the text is never built past the limit.
  let room = MAX_SHEET_TEXT;
  const sheets = numbered(entries, /^xl\/worksheets\/sheet\d+\.xml$/);
  for (const [at, part] of sheets.entries()) {
    if (budget.left === 0) break;
    const xml = (await zipText(bytes, entries, part, budget)) ?? "";
    const rows: string[] = [];
    for (const [row] of upTo(xml, "</row>").matchAll(/<row\b[\s\S]*?<\/row>/g)) {
      const cells: string[] = [];
      // Cells after the last that closes have no value, so leaving them out changes nothing.
      for (const [cell] of upTo(row, "</c>").matchAll(/<c\b[^<>]*?(?:\/>|>[\s\S]*?<\/c>)/g)) {
        const type = /\bt="([^"]*)"/.exec(cell)?.[1];
        const value = /<v>([\s\S]*?)<\/v>/.exec(upTo(cell, "</v>"))?.[1];
        const words = type === "s" ? (shared[Number(value)] ?? "") : type === "inlineStr" ? runs(cell) : value === undefined ? "" : xmlUnescape(value);
        room -= words.length + 1;
        if (room < 0) return null;
        cells.push(words);
      }
      while (cells.length && cells[cells.length - 1] === "") cells.pop();
      if (cells.length) rows.push(cells.join("\t"));
    }
    out.push(`# ${names[at] ?? `Sheet ${at + 1}`}\n${rows.join("\n")}`);
  }
  return out.join("\n\n").trim();
}

async function officeText(bytes: Uint8Array, ending: string): Promise<FileText> {
  const entries = zipEntries(bytes);
  if (!entries) return no(UNREADABLE);
  const budget = newBudget();
  if (ending === "docx") {
    const xml = await zipText(bytes, entries, "word/document.xml", budget);
    return xml === null ? no(UNREADABLE) : { ok: true, text: xmlWords(xml, "w:p") };
  }
  if (ending === "xlsx") {
    const text = await sheetsText(bytes, entries, budget);
    return text === null ? no(SHEET_TOO_LONG) : { ok: true, text };
  }
  if (ending === "pptx") {
    const slides: string[] = [];
    for (const [at, part] of numbered(entries, /^ppt\/slides\/slide\d+\.xml$/).entries()) {
      if (budget.left === 0) break;
      slides.push(`# Slide ${at + 1}\n${xmlWords((await zipText(bytes, entries, part, budget)) ?? "", "a:p")}`);
    }
    return { ok: true, text: slides.join("\n\n").trim() };
  }
  // OpenDocument keeps everything in content.xml.
  const xml = await zipText(bytes, entries, "content.xml", budget);
  if (xml === null) return no(UNREADABLE);
  // A heading ends a line as a paragraph does, and a table's cells are kept apart.
  return { ok: true, text: xmlWords(xml.replace(/<\/text:h>/g, "</text:p>").replace(/<\/table:table-cell>/g, "\t"), "text:p") };
}

// ---------------------------------------------------------------- email

function splitMessage(raw: string): { headers: Map<string, string>; body: string } {
  const cut = raw.search(/\r?\n\r?\n/);
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const body = cut < 0 ? "" : raw.slice(cut).replace(/^\r?\n\r?\n/, "");
  const headers = new Map<string, string>();
  // A header carries on over lines that start with a space.
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body };
}

function param(header: string, name: string): string {
  return new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, "i").exec(header)?.[1]?.trim() ?? "";
}

/** A part's body as text, its transfer encoding undone. */
function partText(body: string, headers: Map<string, string>): string {
  const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
  const charset = param(headers.get("content-type") ?? "", "charset") || "utf-8";
  if (encoding === "base64") {
    try {
      const binary = atob(body.replace(/\s+/g, ""));
      return decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)), charset);
    } catch {
      return "";
    }
  }
  if (encoding === "quoted-printable") {
    const bytes: number[] = [];
    const text = body.replace(/=\r?\n/g, "");
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "=" && /^[0-9A-F]{2}$/i.test(text.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(text.charCodeAt(i) & 0xff);
      }
    }
    return decode(Uint8Array.from(bytes), charset);
  }
  return body;
}

/** The text of a message part: its plain text, else its HTML without the tags. Nested parts three deep. */
function bodyOf(raw: string, depth = 0): { plain: string; html: string } {
  const { headers, body } = splitMessage(raw);
  const type = (headers.get("content-type") ?? "text/plain").toLowerCase();
  if (type.startsWith("multipart/") && depth < 3) {
    const boundary = param(headers.get("content-type") ?? "", "boundary");
    if (!boundary) return { plain: "", html: "" };
    let plain = "";
    let html = "";
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith("--")) break;
      const found = bodyOf(part.replace(/^\r?\n/, ""), depth + 1);
      plain ||= found.plain;
      html ||= found.html;
    }
    return { plain, html };
  }
  if ((headers.get("content-disposition") ?? "").toLowerCase().startsWith("attachment")) return { plain: "", html: "" };
  if (type.startsWith("text/html")) return { plain: "", html: partText(body, headers) };
  if (type.startsWith("text/plain")) return { plain: partText(body, headers), html: "" };
  return { plain: "", html: "" };
}

/** HTML without each `<name>...</name>` element, found one after another so an opener with no closer can't take long. */
function withoutElement(html: string, name: string): string {
  const open = new RegExp(`<${name}\\b`, "gi");
  const close = new RegExp(`</${name}>`, "gi");
  let out = "";
  let at = 0;
  for (let found = open.exec(html); found; found = open.exec(html)) {
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) break;
    out += html.slice(at, found.index);
    at = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(at);
}

export function emailText(raw: string): string {
  const { headers } = splitMessage(raw);
  const top = ["from", "to", "cc", "date", "subject"]
    .filter((name) => headers.has(name))
    .map((name) => `${name[0].toUpperCase()}${name.slice(1)}: ${headers.get(name)}`);
  const { plain, html } = bodyOf(raw);
  const text = plain || xmlUnescape(withoutElement(withoutElement(html, "script"), "style").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^<>]*>/g, ""));
  return [...top, "", text.replace(/\r\n/g, "\n").trim()].join("\n").trim();
}

// ---------------------------------------------------------------- draw.io

/**
 * A draw.io file's XML with each diagram readable. draw.io often saves a diagram packed: its XML, URL-encoded,
 * deflated and put in base64. Those are unpacked in place; one that won't unpack is left as it was.
 */
export async function drawioText(xml: string): Promise<string> {
  const budget = newBudget();
  const parts: string[] = [];
  let last = 0;
  for (const match of upTo(xml, "</diagram>").matchAll(/(<diagram\b[^<>]*>)([\s\S]*?)(<\/diagram>)/g)) {
    const inside = match[2].trim();
    let unpacked: string | null = null;
    if (inside && !inside.startsWith("<")) {
      try {
        const packed = Uint8Array.from(atob(inside), (ch) => ch.charCodeAt(0));
        const out = budget.left > 0 ? await inflateRaw(packed, budget) : null;
        if (out) unpacked = decodeURIComponent(decode(out));
      } catch {
        unpacked = null;
      }
    }
    const at = match.index ?? 0;
    parts.push(xml.slice(last, at), match[1], unpacked ?? match[2], match[3]);
    last = at + match[0].length;
  }
  parts.push(xml.slice(last));
  return parts.join("");
}

// ---------------------------------------------------------------- PDF

// pdf.js has no limit on what a stream unpacks to, so a PDF is looked over before it is handed to it: a small
// stream that unpacks to gigabytes would fill the memory, and nothing can stop pdf.js once it has started.
// Deflate is the packing pdf.js unpacks for text, so each stream is unpacked here as far as the limits go and
// counted; the other packings it knows (LZW, run length, ASCII85, hex and Brotli) can't be told from their bytes,
// so a PDF that names one is refused, as is an encrypted one, whose streams can't be read here at all. The picture
// packings (JPEG, JPEG 2000, JBIG2, fax) unpack to whatever size their own bytes say; text never needs them, so
// their names are taken out before pdf.js sees the file (`withoutPictureFilters`).

/** The most one of a PDF's streams may unpack to. */
export const MAX_PDF_STREAM = 32 * 1024 * 1024;
/** The most a PDF's streams may unpack to together. */
export const MAX_PDF_UNPACKED = 256 * 1024 * 1024;
export const PDF_TOO_BIG = "This PDF unpacks to more than can be read here. Open it in Docket instead.";
export const PDF_LOCKED = "This PDF is encrypted, so it can't be read here. Open it in Docket instead.";
export const PDF_PACKED = "This PDF is packed in a way that can't be read here. Open it in Docket instead.";

const NAME_END = String.raw`(?![^\s/<>\[\]()%{}])`;
const ENCRYPTED = new RegExp(String.raw`/Encrypt${NAME_END}`);
const PACKINGS = new RegExp(String.raw`/(?:LZWDecode|RunLengthDecode|ASCII85Decode|ASCIIHexDecode|BrotliDecode|Crypt)${NAME_END}`);
// The picture packings, short names included, as pdf.js knows them.
const PICTURE_FILTERS = new Set(["DCTDecode", "DCT", "JPXDecode", "JPX", "JBIG2Decode", "CCITTFaxDecode", "CCF"]);
const PICTURE_PACKINGS = new RegExp(String.raw`/(?:${[...PICTURE_FILTERS].join("|")})${NAME_END}`);
// The short names only where a name can follow, so three letters in packed bytes are not taken for one.
const SHORT_PACKINGS = new RegExp(String.raw`(?:[\s\[\]>)}]|obj|/[^\s/<>\[\]()%{}]+)/(?:LZW|RL|A85|AHx)${NAME_END}`);

const plainPdfNames = (text: string) =>
  text.includes("#") ? text.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : text;

/** Why some of a PDF's text stops it being read, or null. `#41` in a name stands for `A`, so those are read first. */
function refusedName(text: string): string | null {
  const names = plainPdfNames(text);
  if (ENCRYPTED.test(names)) return PDF_LOCKED;
  return PACKINGS.test(names) || SHORT_PACKINGS.test(names) ? PDF_PACKED : null;
}

/**
 * Whether unpacked bytes may be an object stream: pdf.js reads one from two whole numbers at its start, after
 * any spaces and comments. A page's contents usually start otherwise, but can start with numbers too.
 */
function mayHoldObjects(text: string): boolean {
  let at = 0;
  for (;;) {
    while (at < text.length && /\s|\0/.test(text[at])) at++;
    if (text[at] !== "%") break;
    // However long the comment: pdf.js skips it all.
    while (at < text.length && text[at] !== "\n" && text[at] !== "\r") at++;
  }
  return /^[+\-.]?\d/.test(text.slice(at, at + 2));
}

/** Whether bytes start as pdf.js takes deflate to start (it doesn't look at the window size, as zlib does). */
const deflateStart = (b: Uint8Array) => b.length >= 2 && (b[0] & 0x0f) === 8 && ((b[0] << 8) | b[1]) % 31 === 0 && (b[1] & 0x20) === 0;

interface PdfBudget {
  /** Bytes still to be unpacked, all streams together. */
  left: number;
  /** Packed bytes still to be read: a crafted file can't make the same bytes be read over and over. */
  reads: number;
}

/** Bytes in pieces as a stream, without copying. The file's own bytes are counted, as streams can overlap. */
function pieces(bytes: Uint8Array, budget: PdfBudget, counted: boolean): ReadableStream<BufferSource> {
  let at = 0;
  return new ReadableStream<BufferSource>({
    pull(controller) {
      if (at >= bytes.length || (counted && budget.reads <= 0)) return controller.close();
      const piece = bytes.subarray(at, at + 64 * 1024);
      at += piece.length;
      if (counted) budget.reads -= piece.length;
      controller.enqueue(piece as Uint8Array<ArrayBuffer>);
    },
  });
}

/** What some packed bytes unpack to, up to `cap`: null past it; `clean` when they were one whole zlib stream. */
async function unpack(source: ReadableStream<BufferSource>, format: "deflate" | "deflate-raw", cap: number): Promise<{ out: Uint8Array | null; clean: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let clean = true;
  const reader = source.pipeThrough(new DecompressionStream(format)).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        return { out: null, clean: false };
      }
      chunks.push(value);
    }
  } catch {
    // Bytes after the end, or bytes that aren't deflate: what came out before still counts.
    clean = false;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return { out, clean };
}

/**
 * Counts what a stream's bytes unpack to, as pdf.js would unpack them, and looks in what comes out (an object
 * stream holds names too). Packed twice is unpacked again. `region` is its bytes up to "endstream". Why it is
 * refused, or null.
 */
async function countStream(bytes: Uint8Array, region: Uint8Array, budget: PdfBudget, depth = 0): Promise<string | null> {
  if (!deflateStart(bytes)) return null;
  const counted = depth === 0;
  const cap = Math.min(MAX_PDF_STREAM, budget.left);
  // Up to "endstream" when that is one whole zlib stream; else on until the unpacking stops, as pdf.js goes by
  // the length the stream says it has, which a crafted file can set past an "endstream" inside the packed bytes.
  let found = await unpack(pieces(region, budget, counted), "deflate", cap);
  if (found.out !== null && !found.clean) found = await unpack(pieces(bytes.subarray(2), budget, counted), "deflate-raw", cap);
  if (budget.reads <= 0) return PDF_PACKED;
  if (found.out === null) return PDF_TOO_BIG;
  budget.left -= found.out.length;
  const text = new TextDecoder("latin1").decode(found.out);
  const why = refusedName(text);
  if (why) return why;
  // A stream's own dictionary is never in an object stream, so a picture packing named in one is a filter given
  // by reference (/Filter 12 0 R), which can't be taken out of packed bytes as `withoutPictureFilters` does.
  if (mayHoldObjects(text) && PICTURE_PACKINGS.test(plainPdfNames(text))) return PDF_PACKED;
  return depth < 3 ? countStream(found.out, found.out, budget, depth + 1) : null;
}

/** Why a PDF can't be handed to pdf.js, or null when it can. */
export async function pdfRefusal(bytes: Uint8Array): Promise<string | null> {
  const raw = new TextDecoder("latin1").decode(bytes);
  const why = refusedName(raw);
  if (why) return why;
  const budget: PdfBudget = { left: MAX_PDF_UNPACKED, reads: bytes.length * 4 + 4 * 1024 * 1024 };
  // Every stream, even one that seems to sit inside another's bytes: pdf.js finds objects by where the file says.
  let end = 0;
  // pdf.js starts a stream's bytes on the line after "stream", whatever else that line holds. Found by searching
  // forward, never with a pattern: "stream" then anything up to a line break, as a regex, went back over the rest
  // of the file for each "stream" on a last line with no break, and a 1 MB line of them held the function for good.
  // The next line breaks are kept once found, so a file with no "\r" in it isn't searched to its end each time.
  let newline = -1, ret = -1;
  for (let at = raw.indexOf("stream"); at >= 0; at = raw.indexOf("stream", at + 1)) {
    if (at > 0 && /[A-Za-z]/.test(raw[at - 1])) continue;
    if (newline < at) newline = raw.indexOf("\n", at + 6) >>> 0;
    if (ret < at) ret = raw.indexOf("\r", at + 6) >>> 0;
    const lineEnd = Math.min(newline, ret);
    // No line break after it, nor after any "stream" further on.
    if (lineEnd >= raw.length) break;
    const start = lineEnd + (raw[lineEnd] === "\r" && raw[lineEnd + 1] === "\n" ? 2 : 1);
    // The rest of the line is the stream's own, as it was for the pattern.
    at = start - 1;
    if (!deflateStart(bytes.subarray(start, start + 2))) continue;
    // Looked for again only once passed, so many streams and no "endstream" can't take long.
    if (end >= 0 && end < start) end = raw.indexOf("endstream", start);
    let stop = end < 0 ? bytes.length : end;
    while (stop > start && (bytes[stop - 1] === 0x0a || bytes[stop - 1] === 0x0d)) stop--;
    const refused = await countStream(bytes.subarray(start), bytes.subarray(start, stop), budget);
    if (refused) return refused;
  }
  return null;
}

const PDF_NAME_ENDS = new Set([0, 9, 10, 12, 13, 32, 37, 40, 41, 47, 60, 62, 91, 93, 123, 125]);
const hexDigit = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);

/**
 * A copy of a PDF with every picture packing's name (/DCTDecode, /JPX, /CCITTFax#44ecode...) written over with
 * X's of the same length, so nothing moves. pdf.js passes a filter it doesn't know over, leaving the bytes as
 * they are, so a page or font marked as a picture can't be unpacked to a size its own bytes make up. Pictures
 * themselves are never unpacked for text. Names are found as pdf.js reads them, wherever they are, so one an
 * indirect /Filter points to is caught too; one inside packed bytes is refused by `pdfRefusal`.
 */
export function withoutPictureFilters(bytes: Uint8Array): Uint8Array {
  let out: Uint8Array | null = null;
  for (let at = bytes.indexOf(0x2f); at >= 0; at = bytes.indexOf(0x2f, at + 1)) {
    let name = "";
    let end = at + 1;
    // The longest picture name is 14 letters, 42 bytes written all in #xx.
    for (; end < bytes.length && end - at <= 43 && !PDF_NAME_ENDS.has(bytes[end]); end++) {
      if (bytes[end] === 0x23 && end + 2 < bytes.length && hexDigit(bytes[end + 1]) && hexDigit(bytes[end + 2])) {
        name += String.fromCharCode(Number.parseInt(String.fromCharCode(bytes[end + 1], bytes[end + 2]), 16));
        end += 2;
      } else {
        name += String.fromCharCode(bytes[end]);
      }
    }
    if (!PICTURE_FILTERS.has(name) || (end < bytes.length && !PDF_NAME_ENDS.has(bytes[end]))) continue;
    out ??= bytes.slice();
    out.fill(0x58, at + 1, end);
  }
  return out ?? bytes;
}

// ---------------------------------------------------------------- the file

/** The words in a file, by the end of its name. A PDF, a picture or an older Office file says it isn't read here. */
export async function fileText(bytes: Uint8Array, fileName: string): Promise<FileText> {
  const ending = endingOf(fileName);
  if (PLAIN.includes(ending)) return { ok: true, text: decode(bytes) };
  if (ending === "drawio") return { ok: true, text: await drawioText(decode(bytes)) };
  if (ending === "eml") return { ok: true, text: emailText(decode(bytes)) };
  if (["docx", "xlsx", "pptx", "odt", "ods", "odp"].includes(ending)) return officeText(bytes, ending);
  return no(`A .${ending || "file"} file can't be read as text here.`);
}
