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

// However small the file, a part unpacks to no more than this: a crafted zip can't fill the memory.
const MAX_PART = 32 * 1024 * 1024;

async function inflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    while (total < MAX_PART) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    if (total >= MAX_PART) await reader.cancel();
  } catch {
    // Bytes after the end make it throw; what came out before still counts.
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** One part of a zip as text, or null when it isn't there or can't be read. */
async function zipText(bytes: Uint8Array, entries: ZipEntry[], name: string): Promise<string | null> {
  const entry = entries.find((e) => e.name === name);
  if (!entry || u32(bytes, entry.offset) !== 0x04034b50) return null;
  const start = entry.offset + 30 + u16(bytes, entry.offset + 26) + u16(bytes, entry.offset + 28);
  const data = bytes.subarray(start, start + entry.size);
  const out = entry.method === 0 ? data : entry.method === 8 ? await inflateRaw(data) : null;
  return out ? decode(out) : null;
}

/** The parts whose names match, in the order their numbers say (slide2 before slide10). */
function numbered(entries: ZipEntry[], pattern: RegExp): string[] {
  const number = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);
  return entries.map((e) => e.name).filter((name) => pattern.test(name)).sort((a, b) => number(a) - number(b));
}

// ---------------------------------------------------------------- XML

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
      .replace(/<(?:w:tab|text:tab)\b[^>]*\/>/g, "\t")
      .replace(/<(?:w:br|a:br|text:line-break)\b[^>]*\/>/g, "\n")
      .replace(/<[^>]*>/g, ""),
  ).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A spreadsheet's sheets as lines of cells, a tab between each. */
async function sheetsText(bytes: Uint8Array, entries: ZipEntry[]): Promise<string> {
  const shared: string[] = [];
  const sharedXml = await zipText(bytes, entries, "xl/sharedStrings.xml");
  for (const si of sharedXml?.match(/<si>[\s\S]*?<\/si>/g) ?? []) {
    shared.push(xmlUnescape([...si.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
  }
  const workbook = (await zipText(bytes, entries, "xl/workbook.xml")) ?? "";
  const names = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => xmlUnescape(m[1]));
  const out: string[] = [];
  const sheets = numbered(entries, /^xl\/worksheets\/sheet\d+\.xml$/);
  for (const [at, part] of sheets.entries()) {
    const xml = (await zipText(bytes, entries, part)) ?? "";
    const rows: string[] = [];
    for (const row of xml.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const cell of row.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const type = /\bt="([^"]*)"/.exec(cell)?.[1];
        const value = /<v>([\s\S]*?)<\/v>/.exec(cell)?.[1];
        if (type === "s") cells.push(shared[Number(value)] ?? "");
        else if (type === "inlineStr") cells.push(xmlUnescape([...cell.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
        else cells.push(value === undefined ? "" : xmlUnescape(value));
      }
      if (cells.some((c) => c !== "")) rows.push(cells.join("\t").replace(/\t+$/, ""));
    }
    out.push(`# ${names[at] ?? `Sheet ${at + 1}`}\n${rows.join("\n")}`);
  }
  return out.join("\n\n").trim();
}

async function officeText(bytes: Uint8Array, ending: string): Promise<FileText> {
  const entries = zipEntries(bytes);
  if (!entries) return no(UNREADABLE);
  if (ending === "docx") {
    const xml = await zipText(bytes, entries, "word/document.xml");
    return xml === null ? no(UNREADABLE) : { ok: true, text: xmlWords(xml, "w:p") };
  }
  if (ending === "xlsx") return { ok: true, text: await sheetsText(bytes, entries) };
  if (ending === "pptx") {
    const slides: string[] = [];
    for (const [at, part] of numbered(entries, /^ppt\/slides\/slide\d+\.xml$/).entries()) {
      slides.push(`# Slide ${at + 1}\n${xmlWords((await zipText(bytes, entries, part)) ?? "", "a:p")}`);
    }
    return { ok: true, text: slides.join("\n\n").trim() };
  }
  // OpenDocument keeps everything in content.xml.
  const xml = await zipText(bytes, entries, "content.xml");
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

export function emailText(raw: string): string {
  const { headers } = splitMessage(raw);
  const top = ["from", "to", "cc", "date", "subject"]
    .filter((name) => headers.has(name))
    .map((name) => `${name[0].toUpperCase()}${name.slice(1)}: ${headers.get(name)}`);
  const { plain, html } = bodyOf(raw);
  const text = plain || xmlUnescape(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]*>/g, ""));
  return [...top, "", text.replace(/\r\n/g, "\n").trim()].join("\n").trim();
}

// ---------------------------------------------------------------- draw.io

/**
 * A draw.io file's XML with each diagram readable. draw.io often saves a diagram packed: its XML, URL-encoded,
 * deflated and put in base64. Those are unpacked in place; one that won't unpack is left as it was.
 */
export async function drawioText(xml: string): Promise<string> {
  const parts: string[] = [];
  let last = 0;
  for (const match of xml.matchAll(/(<diagram\b[^>]*>)([\s\S]*?)(<\/diagram>)/g)) {
    const inside = match[2].trim();
    let unpacked: string | null = null;
    if (inside && !inside.startsWith("<")) {
      try {
        const packed = Uint8Array.from(atob(inside), (ch) => ch.charCodeAt(0));
        const out = await inflateRaw(packed);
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
