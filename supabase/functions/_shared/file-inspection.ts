// Looks inside an uploaded file and refuses what should not be stored. No
// database here, so the tests run this file.
//
// This is not antivirus. It checks two things a name can't tell us: that the
// file really is the kind its name says, and that it carries none of the usual
// ways a document does harm when opened: macros, a PDF that runs scripts or
// launches programs or carries other files, a program tucked inside an Office
// file or attached to an email, a template or object pulled from elsewhere, an
// object embedded in rich text. A file that can't be read well enough to check
// is refused too.
//
// Each check is the organisation's to switch off (UPLOAD_CHECKS, mirrored in
// the Windows app). A file is read for everything
// it has wrong with it, and refused for the first of those still switched on.

import { uploadKindOf } from "./upload-rules.ts";

/** What can be wrong with a file, worst first, and what the person is told. */
export const REFUSED = {
  mismatch: "This file's contents are not what its name says, so it was refused.",
  unreadable: "This file is damaged or can't be checked, so it was refused.",
  macros: "This file contains macros, which are not allowed. Save it without macros and upload it again.",
  pdfActive: "This PDF runs scripts or launches programs, which is not allowed.",
  pdfFiles: "This PDF carries other files inside it or uses an XFA form, which is not allowed.",
  program: "This file has a program inside it, which is not allowed.",
  template: "This file loads a template, an object or a picture from somewhere else when it is opened, which is not allowed.",
  rtfObject: "This file has an embedded object, which is not allowed in rich text.",
  locked: "This file is password-protected, so it can't be checked. Remove the password and upload it again.",
} as const;
type Finding = keyof typeof REFUSED;

/** The checks an organisation can switch off, each with the findings it stands for. */
export const UPLOAD_CHECKS = ["contents", "macros", "pdf_scripts", "pdf_files", "programs", "templates", "rtf_objects", "locked"] as const;
export type UploadCheck = (typeof UPLOAD_CHECKS)[number];

const CHECK_OF: Record<Finding, UploadCheck> = {
  mismatch: "contents",
  unreadable: "contents",
  macros: "macros",
  pdfActive: "pdf_scripts",
  pdfFiles: "pdf_files",
  program: "programs",
  template: "templates",
  rtfObject: "rtf_objects",
  locked: "locked",
};

/** The checks switched off, as stored or as sent: known ones only, each once. Null when it isn't a list. */
export function parseChecksOff(raw: unknown): UploadCheck[] | null {
  if (!Array.isArray(raw)) return null;
  return UPLOAD_CHECKS.filter((check) => raw.includes(check));
}

// ---------------------------------------------------------------- bytes

const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const utf16 = (text: string) => Uint8Array.from([...text].flatMap((c) => [c.charCodeAt(0), 0]));

function matchesAt(hay: Uint8Array, needle: Uint8Array, at: number): boolean {
  if (at < 0 || at + needle.length > hay.length) return false;
  for (let i = 0; i < needle.length; i++) if (hay[at + i] !== needle[i]) return false;
  return true;
}

/** Where `needle` first is at or after `from`, before `end`; -1 when it isn't. */
function find(hay: Uint8Array, needle: Uint8Array, from = 0, end = hay.length): number {
  // The built-in search finds the first byte quickly; the rest is checked by hand. It looks no further than
  // `end`, or a short search repeated through a file would read to its end every time.
  const room = end < hay.length ? hay.subarray(0, end) : hay;
  for (let at = room.indexOf(needle[0], from); at >= 0 && at + needle.length <= end; at = room.indexOf(needle[0], at + 1)) {
    if (matchesAt(hay, needle, at)) return at;
  }
  return -1;
}

const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

/** Unpacks compressed bytes, up to a limit. Null when nothing could be read, or with `whole` when the data breaks off or is damaged. */
async function inflate(data: Uint8Array, format: "deflate" | "deflate-raw", limit: number, whole = false): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(format)).getReader();
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    if (total >= limit) await reader.cancel();
  } catch {
    // Bytes after the end of the data make it throw; what came out before still counts, unless it all has to.
    if (whole) return null;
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

// ---------------------------------------------------------------- zip (Office, OpenDocument)

interface ZipEntry {
  name: string;
  method: number;
  /** Bit 0 set: locked with a password. */
  flags: number;
  size: number;
  offset: number;
}

const PK_FILE = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
const PK_ENTRY = Uint8Array.from([0x50, 0x4b, 0x01, 0x02]);
const PK_END = Uint8Array.from([0x50, 0x4b, 0x05, 0x06]);

/** The files a zip lists, read from its directory. Null when it can't be read. */
function zipEntries(bytes: Uint8Array): ZipEntry[] | null {
  if (!matchesAt(bytes, PK_FILE, 0)) return null;
  // The directory's own record is at the very end, before an optional comment.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 66000); at--) {
    if (matchesAt(bytes, PK_END, at)) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = u16(bytes, end + 10);
  let at = u32(bytes, end + 16);
  // The larger zip format is not something an office document needs.
  if (count === 0xffff || at === 0xffffffff) return null;
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (!matchesAt(bytes, PK_ENTRY, at)) return null;
    const nameLength = u16(bytes, at + 28);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: u16(bytes, at + 10),
      flags: u16(bytes, at + 8),
      size: u32(bytes, at + 20),
      offset: u32(bytes, at + 42),
    });
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32);
  }
  return entries;
}

/** One file out of a zip, up to `limit` bytes of it, and whether that cut it short. Null when it can't be read. Anything stopped at `limit` counts as cut. */
async function zipBytes(bytes: Uint8Array, entry: ZipEntry, limit: number): Promise<{ data: Uint8Array; cut: boolean } | null> {
  if (!matchesAt(bytes, PK_FILE, entry.offset)) return null;
  const start = entry.offset + 30 + u16(bytes, entry.offset + 26) + u16(bytes, entry.offset + 28);
  const data = bytes.subarray(start, start + entry.size);
  if (entry.method === 0) return { data: data.subarray(0, limit), cut: data.length > limit };
  if (entry.method !== 8) return null;
  const out = await inflate(data, "deflate-raw", limit);
  return out ? { data: out, cut: out.length >= limit } : null;
}

/**
 * Bytes as the text they are: two-byte text is read as two-byte text, so a
 * part written that way is checked like any other. Anything else is a byte a character.
 */
function textOf(bytes: Uint8Array): string {
  const little = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0);
  const big = (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c);
  return little || big ? new TextDecoder(little ? "utf-16le" : "utf-16be").decode(bytes) : latin1(bytes);
}

/**
 * How a part's bytes are read as text: two-byte text by its mark or its first "<", anything else a byte a
 * character. Null for four-byte text, which isn't read here.
 */
function encodingOf(b: Uint8Array): "utf-16le" | "utf-16be" | "latin1" | null {
  if ((b[0] === 0 && b[1] === 0) || (b[0] === 0xff && b[1] === 0xfe && b[2] === 0 && b[3] === 0) || (b[0] === 0x3c && b[1] === 0 && b[2] === 0 && b[3] === 0)) {
    return null;
  }
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0x3c && b[1] === 0)) return "utf-16le";
  if ((b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0 && b[1] === 0x3c)) return "utf-16be";
  return "latin1";
}

// The encodings read a byte at a time, where every character a check looks for is the same byte as in plain
// ASCII, and the ones two-byte text may say it is in. Text that says it is in anything else can't be read here.
const NARROW_CHARSET = /^(?:utf-?8|us-ascii|ascii|iso[-_]?8859-\d{1,2}|latin-?1|windows-12\d\d|cp-?12\d\d|x-cp12\d\d|shift[-_]jis|sjis|x-sjis|windows-31j|cp932|euc-jp|euc-kr|ks_c_5601-1987|gb2312|gbk|gb18030|big5|big5-hkscs|koi8-[ru]|tis-620|windows-874)$/i;
const WIDE_CHARSET = /^(?:utf-?16(?:le|be)?|unicode|ucs-2)$/i;

/**
 * Whether text read one way says it is in an encoding it can be read that way in: XML by its declaration (and
 * it has to start like XML), a web page or an MHT by every charset it names.
 */
function soundText(text: string, wide: boolean, xml: boolean): boolean {
  const ok = (name: string) => (wide ? WIDE_CHARSET : NARROW_CHARSET).test(name.trim());
  if (xml) {
    const start = text.replace(/^(?:\ufeff|\u00ef\u00bb\u00bf)/, "").trimStart();
    if (start !== "" && !start.startsWith("<")) return false;
    const declared = /^<\?xml\b[^>]*?\bencoding\s*=\s*["']([^"']*)["']/i.exec(start.slice(0, 1024))?.[1];
    return declared === undefined || ok(declared);
  }
  for (const m of text.matchAll(/charset\s*=\s*["']?([^\s"';>]{1,64})/gi)) if (!ok(m[1])) return false;
  return true;
}

/**
 * Bytes as the text they are, two-byte text included. Null when that can't be done with confidence: four-byte
 * text, zero bytes in one-byte text, or an encoding named that isn't the one it was read in.
 */
function decodedText(bytes: Uint8Array, xml: boolean): string | null {
  const encoding = encodingOf(bytes);
  if (!encoding || (encoding === "latin1" && bytes.includes(0))) return null;
  const text = new TextDecoder(encoding).decode(bytes);
  return soundText(text, encoding !== "latin1", xml) ? text : null;
}

/** XML with its character references read as the characters they stand for, so nothing is spelt around a check. */
function xmlPlain(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  // Any number of digits: XML takes &#00000104; as h.
  return text.replace(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos);/gi, (whole, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// The named references a web page may spell an address's characters with. Others are left as they are.
const HTML_NAMED: Record<string, string> = {
  tab: "\t", newline: "\n", nbsp: "\u00a0", excl: "!", quot: '"', num: "#", dollar: "$", percnt: "%", amp: "&", apos: "'",
  lpar: "(", rpar: ")", ast: "*", midast: "*", plus: "+", comma: ",", period: ".", sol: "/", colon: ":", semi: ";", lt: "<",
  equals: "=", gt: ">", quest: "?", commat: "@", lsqb: "[", lbrack: "[", bsol: "\\", rsqb: "]", rbrack: "]", hat: "^",
  lowbar: "_", underbar: "_", grave: "`", diacriticalgrave: "`", lcub: "{", lbrace: "{", verbar: "|", vert: "|",
  verticalline: "|", rcub: "}", rbrace: "}",
};

/** A web page's text with its references read as a browser reads them: with or without the ";", and by name. */
function htmlPlain(text: string): string {
  return text.replace(/&#x([0-9a-f]+);?|&#(\d+);?|&([a-z]+);?/gi, (whole, hex, dec, name) => {
    if (name !== undefined) return HTML_NAMED[name.toLowerCase()] ?? whole;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

// What runs when double-clicked, wherever it is inside a document: most of Outlook's own blocked list.
// The two-letter vb and ws are left out, as they turn up by chance in a packaged object's bytes.
const PROGRAM_ENDINGS =
  "exe|dll|scr|com|pif|bat|cmd|ps1|ps1xml|ps2|psc1|psc2|psm1|vbs|vbe|js|jse|wsc|wsf|wsh|sct|hta|jar|msi|msp|mst|msc|lnk|cpl|reg|" +
  "inf|ins|isp|chm|hlp|scf|shb|shs|url|xll|gadget|application|appref-ms|settingcontent-ms|appx|appxbundle|msix|msixbundle";
const PROGRAM = new RegExp(`\\.(${PROGRAM_ENDINGS})$`, "i");

// A program's name as a packaged object keeps it: one-byte characters, then a zero. Windows drops
// full stops and spaces from the end of a name, so a few may come between the ending and the zero.
const PACKED_PROGRAM = new RegExp(`\\.(${PROGRAM_ENDINGS})[. ]{0,16}\\0`, "i");
/** Whether a packaged object's bytes name a program. Read a piece at a time, so a large one is never one long string. */
function namesProgram(data: Uint8Array): boolean {
  const PIECE = 4 * 1024 * 1024;
  // Each piece starts a little before the last ended, so a name across the join is still seen.
  for (let at = 0; at < data.length; at += PIECE - 64) {
    if (PACKED_PROGRAM.test(latin1(data.subarray(at, at + PIECE)))) return true;
  }
  return false;
}

// A name's prefix, of any length and in any letters, as XML allows: anything up to its colon that can't end a name.
const PREFIX = `(?:[^\\s<>/=:"'!?]+:)?`;
const MAX_TAG = 8 * 1024;

/** Where the tag opened at `at` ends: its first ">" outside quotes, as a parser takes it. -1 when it doesn't close soon enough. */
function tagEnd(text: string, at: number): number {
  let quote = "";
  for (let i = at + 1; i < Math.min(text.length, at + MAX_TAG); i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    } else if (c === "<") {
      return -1;
    }
  }
  return -1;
}

const ATTRIBUTE = /\s+([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

/** A tag's attributes, each name with any prefix kept. Null when they can't all be read, quotes closed. */
function tagAttributes(tag: string): { name: string; value: string }[] | null {
  const element = /^<[^\s/>]+/.exec(tag);
  if (!element) return null;
  const list: { name: string; value: string }[] = [];
  let at = element[0].length;
  for (;;) {
    ATTRIBUTE.lastIndex = at;
    const m = ATTRIBUTE.exec(tag);
    if (!m) break;
    list.push({ name: m[1], value: m[2] ?? m[3] });
    at = ATTRIBUTE.lastIndex;
  }
  return /^\s*\/?>$/.test(tag.slice(at)) ? list : null;
}

const TAG_STARTS = new Map<string, RegExp>();

/**
 * Every tag of this name, with any prefix and in any case, found by hand: a pattern reading from each start to
 * the next ">" took minutes on a crafted file with no ">" in it. Each runs to its real end, a ">" inside quotes
 * included, with where that is. Null when one never closes, runs on longer than any real one, or has attributes
 * that can't all be read, so the file is refused as unreadable rather than read in part.
 */
function tagsNamed(text: string, local: string): { tag: string; end: number }[] | null {
  let start = TAG_STARTS.get(local);
  if (!start) TAG_STARTS.set(local, (start = new RegExp(`<${PREFIX}${local}(?=[\\s/>])`, "iy")));
  const tags: { tag: string; end: number }[] = [];
  for (let at = text.indexOf("<"); at >= 0; at = text.indexOf("<", at + 1)) {
    start.lastIndex = at;
    if (!start.test(text)) continue;
    const end = tagEnd(text, at);
    if (end < 0) return null;
    const tag = text.slice(at, end + 1);
    if (!tagAttributes(tag)) return null;
    tags.push({ tag, end: end + 1 });
    at = end;
  }
  return tags;
}

/**
 * Every Relationship tag in a .rels part. Null when one can't be read whole, or when the part declares
 * entities of its own, which could spell a value any way at all.
 */
export function relationshipTags(text: string): string[] | null {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(text)) return null;
  return tagsNamed(text, "Relationship")?.map((t) => t.tag) ?? null;
}

// What a relationship may not bring in from somewhere else: a linked object, a frame, a sub-document or the template.
const FETCHED_KIND = /(oleObject|frame|subDocument|attachedTemplate)["']/i;
// Somewhere else: over a network, or through a handler that fetches for it. A file: address is only
// somewhere else when it is not a drive on this computer (file:///C:/...), however many slashes it is written with.
const ELSEWHERE = /^(https?:|ftp:|\\\\|\/\/|file:(?!\/{0,3}(?:localhost\/)?[a-z][:|][\\/])|mhtml:|ms-[a-z-]+:|x-usc:)/i;
// Another computer's files (\\\\server\\share, however it is written). Windows signs in to one it is asked to open, so
// nothing in a document may point there but a link the reader clicks: a picture linked this way is fetched as
// the document is drawn, and hands over the reader's sign-in.
const OTHER_COMPUTER = /^(\\\\|\/\/|file:(?!\/{0,3}(?:localhost\/)?[a-z][:|][\\/]))/i;
/** An address as it will be read: spaces and control characters in it are dropped before it is used. */
// eslint-disable-next-line no-control-regex
const isElsewhere = (target: string) => ELSEWHERE.test(target.replace(/[\u0000-\u0020]/g, ""));
// eslint-disable-next-line no-control-regex
const isOtherComputer = (target: string) => OTHER_COMPUTER.test(target.replace(/[\u0000-\u0020]/g, "").replaceAll("%5c", "\\").replaceAll("%5C", "\\"));
// The most of one document's relationship files, and of its embedded objects, that is unpacked to be read.
// One with more than this can't be checked, so it is refused rather than passed half read.
const MAX_RELS_READ = 32 * 1024 * 1024;
const MAX_OBJECTS_READ = 64 * 1024 * 1024;
const MAX_OBJECT_READ = 32 * 1024 * 1024;
const MAX_TYPES_READ = 8 * 1024 * 1024;
// An object inside an object, a message attached to a message: this deep is read, and no deeper.
const MAX_NESTING = 3;

// The folder an Office file keeps its main part in, by the end of its name.
const OFFICE_FOLDER: Record<string, string> = { docx: "word/", xlsx: "xl/", pptx: "ppt/", vsdx: "visio/" };

// The header of the older Office container.
const OLE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** Every value a tag gives an attribute of this name, with any prefix and in any case. */
function attributeValues(tag: string, name: string): string[] {
  return (tagAttributes(tag) ?? [])
    .filter((a) => a.name.slice(a.name.lastIndexOf(":") + 1).toLowerCase() === name.toLowerCase())
    .map((a) => xmlPlain(a.value));
}

/** What one relationship brings in that it should not. */
function relationshipFindings(relationship: string): Finding[] {
  const found: Finding[] = [];
  const plain = xmlPlain(relationship);
  // Every Target and Type in the tag is read, so one Office reads can't hide behind one it ignores.
  const types = attributeValues(relationship, "Type");
  const link = types.length > 0 && types.every((type) => /\/hyperlink$/i.test(type.trim()));
  const external = attributeValues(relationship, "TargetMode").some((mode) => /^\s*External/i.test(mode));
  for (const address of attributeValues(relationship, "Target")) {
    if (FETCHED_KIND.test(plain) && isElsewhere(address)) found.push("template");
    // Only one kept outside the document: a part inside it is named with a single slash. A link to click fetches nothing.
    if (external && !link && isOtherComputer(address)) found.push("template");
  }
  if (/macrosheet["']/i.test(plain)) found.push("macros");
  return found;
}

/** Where a link inside a package leads, as the name of a part in lower case: from `folder`, unless it starts at the top. */
function partName(folder: string, target: string): string {
  let path = target.replaceAll("\\", "/");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A stray % is read as it is.
  }
  const pieces: string[] = [];
  for (const piece of (path.startsWith("/") ? path : folder + path).split("/")) {
    if (piece === "..") pieces.pop();
    else if (piece !== "" && piece !== ".") pieces.push(piece);
  }
  return pieces.join("/").toLowerCase();
}

// The longest an OpenDocument tag may run on, and the most of its text that is read.
const MAX_OPEN_TAG = 1024 * 1024;
const MAX_TEXT_READ = 256 * 1024 * 1024;

/**
 * A zip part's text a piece at a time, so a large spreadsheet is never held whole, read in the encoding it is
 * in (two-byte text too). Each piece stops before its last "<", so a tag is never cut in two. False when it
 * can't be read, is in an encoding it can't be read in, declares entities of its own, or runs past what is left to read.
 */
async function zipPieces(bytes: Uint8Array, entry: ZipEntry, budget: { left: number }, use: (piece: string) => void): Promise<boolean> {
  if (!matchesAt(bytes, PK_FILE, entry.offset) || (entry.method !== 0 && entry.method !== 8)) return false;
  const start = entry.offset + 30 + u16(bytes, entry.offset + 26) + u16(bytes, entry.offset + 28);
  const stored = new Blob([bytes.subarray(start, start + entry.size) as BlobPart]).stream();
  const reader = (entry.method === 8 ? stored.pipeThrough(new DecompressionStream("deflate-raw")) : stored).getReader();
  let decoder: TextDecoder | undefined;
  let wide = false;
  let opening = "";
  let carry = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      budget.left -= next.value.length;
      if (!decoder) {
        const encoding = encodingOf(next.value);
        decoder = encoding ? new TextDecoder(encoding) : undefined;
        wide = encoding !== "latin1";
      }
      // A zero in one-byte text means it is in an encoding it doesn't say.
      const unread = !decoder || (!wide && next.value.includes(0));
      const decoded = decoder && !unread ? decoder.decode(next.value, { stream: true }) : "";
      if (opening.length < 1024) opening += decoded.slice(0, 1024 - opening.length);
      const text = carry + decoded;
      const cut = Math.max(0, text.lastIndexOf("<"));
      const piece = text.slice(0, cut);
      carry = text.slice(cut);
      if (unread || budget.left < 0 || carry.length > MAX_OPEN_TAG || /<!ENTITY/i.test(piece)) {
        await reader.cancel();
        return false;
      }
      use(piece);
    }
    carry += decoder?.decode() ?? "";
  } catch {
    return false;
  }
  if (/<!ENTITY/i.test(carry) || !soundText(opening, wide, true)) return false;
  use(carry);
  return true;
}

// In OpenDocument a link is an attribute (xlink:href, under any prefix) of the element it belongs to.
const ODF_LINK = new RegExp(`<(${PREFIX}[^\\s<>/=:"'!?]+)|\\s[^\\s<>/=:"']+:href\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`, "g");
// The elements that keep Basic or other script inside the document's own text, as a document saved with its macros inline has them.
const ODF_SCRIPT = /^(script|libraries|library-embedded|source-code)$/i;
// A workbook's link that starts another program for its data (DDE).
const DDE_LINK = new RegExp(`<${PREFIX}ddeLink(?=[\\s/>])`, "i");
// The elements that bring something in to show as part of the document, as a relationship's object, frame or sub-document does.
const ODF_FETCHED = /^(object|object-ole|floating-frame|section-source|plugin|applet|table-source)$/;

/** `depth` counts the documents it is imported inside, and `budget` is what is left to read of the whole upload. */
async function inspectZip(bytes: Uint8Array, ending: string, depth = 0, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  const entries = zipEntries(bytes);
  if (!entries) {
    if (!matchesAt(bytes, OLE, 0)) return ["mismatch"];
    // A password-protected Office file is not a zip at all: it is the older container with the locked file in a
    // stream at its top, beside how it was locked. Anything else is an older Office file under a newer name, read as one too.
    const file = compound(bytes);
    const atTop = (name: string) => file?.entries.some((e) => e.type === 2 && e.parent === 0 && e.name === name) ?? false;
    return atTop("EncryptionInfo") && atTop("EncryptedPackage") ? ["locked"] : ["mismatch", ...(await inspectOle(bytes, "", depth, budget))];
  }
  // Real parts never share bytes, so together they are smaller than the file. Parts laid over each other would be unpacked again and again.
  if (entries.reduce((sum, e) => sum + e.size, 0) > bytes.length) return ["unreadable"];
  const names = entries.map((e) => e.name);
  const found: Finding[] = [];
  const office = OFFICE_FOLDER[ending];
  if (office) {
    if (!names.includes("[Content_Types].xml") || !names.some((n) => n.startsWith(office))) return ["mismatch"];
    // A macro project, or one of Excel's older macro sheets, by its name or by what the file says its parts are.
    if (names.some((n) => /vbaProject|vbaData|macrosheets?\//i.test(n))) found.push("macros");
    const types = entries.find((e) => e.name === "[Content_Types].xml");
    const kinds = types ? await zipBytes(bytes, types, MAX_TYPES_READ) : null;
    const listed = kinds && !kinds.cut ? decodedText(kinds.data, true) : null;
    if (listed === null || /<!ENTITY/i.test(listed)) found.push("unreadable");
    else if (/vbaProject|vbaData|macroEnabled|macrosheet/i.test(xmlPlain(listed))) found.push("macros");
  } else {
    // OpenDocument: says what it is in a file called mimetype, and keeps macros in Basic or Scripts.
    if (!names.includes("mimetype") || !names.includes("content.xml")) return ["mismatch"];
    if (names.some((n) => n.startsWith("Basic/") || n.startsWith("Scripts/"))) found.push("macros");
  }
  if (names.some((n) => PROGRAM.test(n))) found.push("program");
  // The parts that are embedded objects, the ones Word imports as text as it opens (altChunks), and a workbook's
  // links to other workbooks, as the relationships and links name them: Office finds them that way, whatever folder they are in.
  const objects = new Set<string>();
  const chunks = new Set<string>();
  const links = new Set<string>();
  // A file can name a template, a linked object, a frame or a sub-document to
  // fetch as it opens, which is how a clean-looking file brings macros or an
  // exploit in. Only one fetched from elsewhere counts: most documents name a
  // template on the author's own disk, which does nothing anywhere else, and
  // a link to a web page fetches nothing until it is clicked.
  let relsLeft = MAX_RELS_READ;
  // Office reads part names in any case.
  for (const part of entries.filter((e) => /\.rels$/i.test(e.name))) {
    const read = relsLeft > 0 ? await zipBytes(bytes, part, relsLeft) : null;
    if (read === null || read.cut) {
      found.push("unreadable");
      if (relsLeft <= 0 || read?.cut) break;
      continue;
    }
    relsLeft -= read.data.length;
    // The tag may carry a prefix, and its values may be written in character references.
    const written = decodedText(read.data, true);
    const relationships = written === null ? null : relationshipTags(written);
    if (!relationships) {
      found.push("unreadable");
      continue;
    }
    // A .rels file sits in _rels beside the part it is about, and its targets start from that part's folder.
    const rels = part.name.toLowerCase().lastIndexOf("_rels/");
    const folder = rels >= 0 ? part.name.slice(0, rels) : part.name.slice(0, part.name.lastIndexOf("/") + 1);
    for (const relationship of relationships) {
      found.push(...relationshipFindings(relationship));
      const types = attributeValues(relationship, "Type").map((type) => type.trim());
      for (const target of attributeValues(relationship, "Target")) {
        if (types.some((type) => /\/(oleObject|package)$/i.test(type))) objects.add(partName(folder, target));
        if (types.some((type) => /\/aFChunk$/i.test(type))) chunks.add(partName(folder, target));
        if (types.some((type) => /\/externalLink$/i.test(type))) links.add(partName(folder, target));
      }
    }
  }
  const textLeft = { left: MAX_TEXT_READ };
  // A workbook's link to a DDE server starts that program for its data, as a DDE field in rich text does.
  for (const part of entries.filter((e) => /(^|\/)externalLinks\/[^/]+$/i.test(e.name) || links.has(e.name.toLowerCase()))) {
    const read = await zipPieces(bytes, part, textLeft, (piece) => {
      if (DDE_LINK.test(piece)) found.push("template");
    });
    if (!read) found.push("unreadable");
  }
  if (!office) {
    // OpenDocument has no relationship files: its links are in its content and styles, held to the same rules.
    for (const part of entries.filter((e) => /(^|\/)(content|styles)\.xml$/i.test(e.name))) {
      const folder = part.name.slice(0, part.name.lastIndexOf("/") + 1);
      const read = await zipPieces(bytes, part, textLeft, (piece) => {
        // A tag is never cut in two, so a link's element is always in the same piece.
        let element = "";
        for (const m of piece.matchAll(ODF_LINK)) {
          if (m[1] !== undefined) {
            element = m[1].slice(m[1].indexOf(":") + 1);
            // Basic kept inline, which LibreOffice loads as it would from the Basic folder.
            if (ODF_SCRIPT.test(element)) found.push("macros");
            continue;
          }
          const target = xmlPlain(m[2] ?? m[3]);
          // A link the reader clicks fetches nothing until then.
          if (element === "a") continue;
          if ((ODF_FETCHED.test(element) && isElsewhere(target)) || isOtherComputer(target)) found.push("template");
          else if (element === "object-ole") objects.add(partName(folder, target));
        }
      });
      if (!read) found.push("unreadable");
    }
  }
  // A program can also be wrapped as a packaged object, which Office shows as an icon to double-click.
  // An embedded PDF or spreadsheet is wrapped the same way and is fine: only a program's name counts.
  // Every embedded object is read, whatever it is called, since its name is the document's to choose.
  for (const object of entries.filter((e) => /embeddings\/[^/]+$/i.test(e.name) || objects.has(e.name.toLowerCase()))) {
    const read = budget.left > 0 ? await zipBytes(bytes, object, Math.min(MAX_OBJECT_READ, budget.left)) : null;
    if (read === null || read.cut) {
      // Too much to read, or packed in a way that can't be opened: it can't be said to be clean.
      if (budget.left <= 0 || read?.cut) {
        found.push("unreadable");
        break;
      }
      continue;
    }
    budget.left -= read.data.length;
    if (namesProgram(read.data)) found.push("program");
    // An older Office file embedded whole is opened as one, so a macro project in it is found; a newer one names its own.
    if (matchesAt(read.data, OLE, 0)) found.push(...(await inspectOle(read.data, "", depth + 1, budget)).filter((f) => f !== "mismatch"));
    else if (zipEntries(read.data)) found.push(...(await nestedZipFindings(read.data, depth + 1, budget)));
  }
  // Text Word imports into the document as it opens, checked as it would be on its own.
  for (const chunk of entries.filter((e) => chunks.has(e.name.toLowerCase()))) {
    const read = budget.left > 0 ? await zipBytes(bytes, chunk, Math.min(MAX_OBJECT_READ, budget.left)) : null;
    if (read === null || read.cut) {
      found.push("unreadable");
      continue;
    }
    budget.left -= read.data.length;
    found.push(...(await chunkFindings(read.data, depth, budget)));
  }
  return found;
}

// What a web page names in its tags and its style, any of which may be fetched as it is drawn.
const PAGE_ADDRESS = /=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))|url\(\s*["']?([^"')]{0,2048})/gi;

/** Text Word imports into a document as it opens (an altChunk): rich text, another Word document, or a web page. */
async function chunkFindings(data: Uint8Array, depth: number, budget: { left: number }): Promise<Finding[]> {
  if (depth >= MAX_NESTING) return ["unreadable"];
  if (/^\s*\{\\rtf/.test(head(data, 64))) return findings(data.subarray(data.indexOf(0x7b)), "imported.rtf");
  if (zipEntries(data)) return (await inspectZip(data, "docx", depth + 1, budget)).filter((f) => f !== "mismatch");
  // A web page, on its own or as an MHT with its parts packed in base64 or quoted-printable, each read in the
  // encoding it is in. One that can't be read that way can't be checked.
  const page = decodedText(data, false);
  const parts = page === null ? null : mailParts(page);
  if (page === null || !parts) return ["unreadable"];
  const texts = [page];
  for (const part of parts) {
    const encoding = /^content-transfer-encoding:\s*(base64|quoted-printable)/im.exec(part.head)?.[1].toLowerCase();
    // Only the text parts are pages: a picture's bytes are not.
    if (!encoding || (/^content-type:/im.test(part.head) && !/^content-type:\s*text\//im.test(part.head))) continue;
    const unpacked = mailBytes(part.body, encoding);
    const text = unpacked ? decodedText(unpacked, false) : null;
    if (text === null) return ["unreadable"];
    texts.push(text);
  }
  const found: Finding[] = [];
  if (texts.some((text) => /editdata\.mso/i.test(text))) found.push("macros");
  // Anything it names on another computer counts, a link included: Word fetches a page's pictures and frames as
  // it imports it, and a link can't be told apart from those here. An address is read as a browser reads it, and
  // one that starts with a reference that isn't known here could be anything.
  for (const text of texts) {
    for (const m of text.matchAll(PAGE_ADDRESS)) {
      const written = m[4] !== undefined ? cssPlain(m[4]) : (m[1] ?? m[2] ?? m[3]);
      const address = htmlPlain(written);
      // eslint-disable-next-line no-control-regex
      if (isOtherComputer(address) || (/^[\u0000-\u0020]*&[a-z]/i.test(address) && /[\\/]/.test(address))) found.push("template");
    }
  }
  return found;
}

/** A style's escapes (\5c, \/) read as the characters they stand for. */
const cssPlain = (text: string) =>
  text.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_, hex: string | undefined, char: string | undefined) => {
    if (hex === undefined) return char ?? "";
    const code = Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });

/**
 * A zip inside something else: an Office or OpenDocument file is checked as one, and any other zip as an
 * archive, each file in it held to the rules it would be held to on its own.
 */
async function nestedZipFindings(data: Uint8Array, depth: number, budget: { left: number }): Promise<Finding[]> {
  if (depth > MAX_NESTING) return ["unreadable"];
  const entries = zipEntries(data);
  if (!entries) return ["unreadable"];
  const names = entries.map((e) => e.name);
  const office = names.includes("[Content_Types].xml") ? Object.keys(OFFICE_FOLDER).find((kind) => names.some((n) => n.startsWith(OFFICE_FOLDER[kind]))) : undefined;
  const kind = office ?? (names.includes("mimetype") && names.includes("content.xml") ? "odt" : undefined);
  if (kind) return (await inspectZip(data, kind, depth, budget)).filter((f) => f !== "mismatch");
  if (entries.reduce((sum, e) => sum + e.size, 0) > data.length) return ["unreadable"];
  const found: Finding[] = [];
  for (const entry of entries) {
    // Folders, and files with nothing in them (an empty deflated file is two bytes).
    if (entry.name.endsWith("/") || entry.size === 0 || (entry.method === 8 && entry.size <= 2)) {
      found.push(...nameFindings(entry.name));
      continue;
    }
    if ((entry.flags & 1) !== 0) {
      found.push(...nameFindings(entry.name), "locked");
      continue;
    }
    const read = budget.left > 0 ? await zipBytes(data, entry, Math.min(MAX_OBJECT_READ, budget.left)) : null;
    if (read === null || read.cut) {
      found.push(...nameFindings(entry.name), "unreadable");
      if (budget.left <= 0 || read?.cut) break;
      continue;
    }
    budget.left -= read.data.length;
    found.push(...(await attachedFindings(entry.name, read.data, depth + 1, budget)));
  }
  return found;
}

// Office files that carry macros by design, whatever is inside them.
const MACRO_KIND = /\.(docm|dotm|xlsm|xltm|xlam|xla|pptm|potm|ppsm|ppam|ppa|sldm|vsdm|vstm|vssm)$/i;
// Archives that aren't zips, which can't be opened here to see what is in them.
const OTHER_ARCHIVE = /\.(7z|rar|cab|iso|img|vhdx?|gz|tgz|tar|bz2|xz|lzh|lha|arj|ace|zipx|z)$/i;

/** What a file's name alone says is wrong with it, as an attachment or inside an archive. */
function nameFindings(name: string): Finding[] {
  const plain = name.trim().replace(/[. ]+$/, "");
  return [...(PROGRAM.test(plain) ? ["program" as const] : []), ...(MACRO_KIND.test(plain) ? ["macros" as const] : [])];
}

/**
 * A file inside another (an email's attachment, a file in an archive), held to the rules it would be held to
 * uploaded on its own: checked as the kind its name says and, when it isn't that, as the kind its bytes start like.
 */
async function attachedFindings(name: string, data: Uint8Array, depth: number, budget: { left: number }): Promise<Finding[]> {
  // How deep it is counts where something is opened inside it: a message, an archive, an Office file's objects.
  const found = nameFindings(name);
  const plain = name.trim().replace(/[. ]+$/, "");
  if (/\.(eml|msg)$/i.test(plain)) return [...found, ...(await inspectMail(data, depth, budget))];
  if (zipEntries(data)) return [...found, ...(await nestedZipFindings(data, depth, budget))];
  if (OTHER_ARCHIVE.test(plain)) return [...found, "unreadable"];
  const own: Finding[] = uploadKindOf(plain) ? await findings(data, plain, depth, budget) : ["mismatch"];
  found.push(...own.filter((f) => f !== "mismatch"));
  if (own.includes("mismatch")) found.push(...(await asWhatItIs(data, depth, budget)));
  return found;
}

/**
 * An Office document saved as XML, which opens in Word or Excel, held to the rules its zip form is as far as
 * one file carries them. Any other XML is only data.
 */
async function inspectOfficeXml(bytes: Uint8Array, depth = 0, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  // Read in the encoding it is in: one that can't be read can't be said not to be an Office document.
  const text = decodedText(bytes, true);
  if (text === null) return ["unreadable"];
  if (!/<\?mso-application\b/i.test(text)) return [];
  const found: Finding[] = [];
  // It can carry a macro project as any Word file can.
  if (/vbaProject|vbaData|macrosPresent\s*=\s*["']yes|editdata\.mso/i.test(xmlPlain(text))) found.push("macros");
  // A whole package in one file keeps its relationships as the zip does, and Word 2003's own XML names its template itself.
  const relationships = relationshipTags(text);
  const templates = tagsNamed(text, "attachedTemplate");
  const parts = tagsNamed(text, "part");
  const binaries = tagsNamed(text, "binaryData");
  if (!relationships || !templates || !parts || !binaries) found.push("unreadable");
  for (const relationship of relationships ?? []) found.push(...relationshipFindings(relationship));
  for (const { tag } of templates ?? []) if (attributeValues(tag, "val").some(isElsewhere)) found.push("template");
  // Its parts travel inside it in base64: one named as a program, or an older Office file, which is how an
  // embedded object or a packaged program is kept, is checked as it would be in the zip.
  for (const { tag } of parts ?? []) if (attributeValues(tag, "name").some(isProgramName)) found.push("program");
  for (const { end } of binaries ?? []) {
    const close = text.indexOf("<", end);
    const content = text.slice(end, close < 0 ? text.length : close);
    // An older Office file starts 0M8R4KGx in base64.
    if (!/^\s*0M8R4KGx/.test(content)) continue;
    const data = budget.left > 0 ? mailBytes(content, "base64") : null;
    if (!data) {
      found.push("unreadable");
      continue;
    }
    budget.left -= data.length;
    if (namesProgram(data)) found.push("program");
    found.push(...(await inspectOle(data, "", depth + 1, budget)).filter((f) => f !== "mismatch"));
  }
  return found;
}

// ---------------------------------------------------------------- older Office (doc, xls, ppt, vsd, mpp, msg)

// How a macro project is named in the file's own directory, which is in
// two-byte characters. Every one has this stream, and ordinary writing never
// spells it.
const VBA_PROJECT = utf16("_VBA_PROJECT");
// The storages and streams a macro project is kept in: Word's Macros, Excel's _VBA_PROJECT_CUR, and VBA inside either.
const MACRO_ENTRY = /^(_VBA_PROJECT|_VBA_PROJECT_CUR|VBA|Macros)$/i;

// The older Office file is a small file system: sectors chained through a table, and a directory of
// storages (folders) and streams (files). It is read here so a check looks at what is really in the
// file, wherever its pieces lie, and not at whatever bytes happen to sit side by side.
const MAX_OLE_ENTRIES = 20_000;
// From here up a sector number means the end of a chain, or no sector.
const NO_SECTOR = 0xfffffffa;
const NOTHING = 0xffffffff;

interface OleEntry {
  name: string;
  /** 1 a storage, 2 a stream, 5 the root; 0 an unused slot. */
  type: number;
  start: number;
  size: number;
  /** The storage it is in, as a place in `entries`; -1 for the root and for one nothing leads to. */
  parent: number;
}

interface Compound {
  entries: OleEntry[];
  /** A stream's bytes, up to `limit`, and whether that cut it short. Null when it can't be read. */
  read: (entry: OleEntry, limit: number) => { data: Uint8Array; cut: boolean } | null;
}

/** The older Office container opened: its directory, and a way to read a stream. Null when it can't be read. */
function compound(bytes: Uint8Array): Compound | null {
  if (bytes.length < 512 || !matchesAt(bytes, OLE, 0)) return null;
  const sectorSize = 1 << u16(bytes, 30);
  if ((sectorSize !== 512 && sectorSize !== 4096) || u16(bytes, 32) !== 6) return null;
  const sectors = Math.ceil(bytes.length / sectorSize);
  const sectorAt = (sector: number) => (sector + 1) * sectorSize;

  // Where the table of chains is kept: the first 109 sectors of it are named in the header, the rest in a chain of their own.
  const tables: number[] = [];
  for (let i = 0; i < 109; i++) tables.push(u32(bytes, 76 + 4 * i));
  for (let more = u32(bytes, 68), n = 0; more < NO_SECTOR; n++) {
    const at = sectorAt(more);
    if (n > sectors || at + sectorSize > bytes.length) return null;
    for (let i = 0; i < sectorSize / 4 - 1; i++) tables.push(u32(bytes, at + 4 * i));
    more = u32(bytes, at + sectorSize - 4);
  }
  const next = (sector: number): number => {
    const table = tables[Math.floor(sector / (sectorSize / 4))];
    if (table === undefined || table >= NO_SECTOR) return NOTHING;
    const at = sectorAt(table) + 4 * (sector % (sectorSize / 4));
    return at + 4 <= bytes.length ? u32(bytes, at) : NOTHING;
  };
  /** The sectors of a chain, in order, up to `most` of them. Null when it leads outside the file or back on itself. */
  const chain = (start: number, most: number): number[] | null => {
    const list: number[] = [];
    // A chain that comes round to a sector again would repeat it for ever: a tiny file read as a huge one.
    const seen = new Set<number>();
    for (let sector = start; sector < NO_SECTOR && list.length < most; sector = next(sector)) {
      if (sectorAt(sector) >= bytes.length || seen.has(sector)) return null;
      seen.add(sector);
      list.push(sector);
    }
    return list;
  };
  const gather = (list: readonly number[], size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i * sectorSize < size && i < list.length; i++) {
      out.set(bytes.subarray(sectorAt(list[i]), sectorAt(list[i]) + Math.min(sectorSize, size - i * sectorSize)), i * sectorSize);
    }
    return out;
  };

  const mostEntries = Math.ceil((MAX_OLE_ENTRIES * 128) / sectorSize);
  const listed = chain(u32(bytes, 48), Math.min(sectors, mostEntries) + 1);
  if (!listed || listed.length === 0 || listed.length > Math.min(sectors, mostEntries)) return null;
  const directory = gather(listed, listed.length * sectorSize);
  const entries: OleEntry[] = [];
  const links: { left: number; right: number; child: number }[] = [];
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const length = Math.min(64, u16(directory, at + 64));
    entries.push({
      name: new TextDecoder("utf-16le").decode(directory.subarray(at, at + Math.max(0, length - 2))),
      type: directory[at + 66],
      start: u32(directory, at + 116),
      // The larger sectors come with sizes past 4 GB, which no upload is.
      size: sectorSize === 4096 && u32(directory, at + 124) !== 0 ? Number.MAX_SAFE_INTEGER : u32(directory, at + 120),
      parent: -1,
    });
    links.push({ left: u32(directory, at + 68), right: u32(directory, at + 72), child: u32(directory, at + 76) });
  }
  if (entries[0]?.type !== 5) return null;
  // Which storage each entry is in: a storage names one child, and the rest hang off it to the left and right.
  const placed = new Set<number>([0]);
  const todo: [number, number][] = [[links[0].child, 0]];
  while (todo.length > 0) {
    const [id, parent] = todo.pop()!;
    if (id >= entries.length || placed.has(id)) continue;
    placed.add(id);
    entries[id].parent = parent;
    todo.push([links[id].left, parent], [links[id].right, parent], [links[id].child, id]);
  }

  // Small streams are packed together into one stream of their own, in pieces of 64 bytes.
  const cutoff = u32(bytes, 56);
  const smallChains = chain(u32(bytes, 60), sectors);
  if (!smallChains) return null;
  const smallTable = gather(smallChains, smallChains.length * sectorSize);
  let small: Uint8Array | null | undefined;
  const smallStream = (): Uint8Array | null => {
    if (small === undefined) {
      const list = chain(entries[0].start, sectors);
      small = list ? gather(list, Math.min(entries[0].size, list.length * sectorSize)) : null;
    }
    return small;
  };

  const read = (entry: OleEntry, limit: number): { data: Uint8Array; cut: boolean } | null => {
    if (entry.type !== 2) return null;
    const size = Math.min(entry.size, limit);
    const cut = entry.size > limit;
    if (entry.size >= cutoff) {
      const list = chain(entry.start, Math.ceil(size / sectorSize));
      return list && list.length * sectorSize >= size ? { data: gather(list, size), cut } : null;
    }
    const packed = smallStream();
    // A small stream can't be larger than the area it is packed in, nor come back to a piece it has had.
    if (!packed || size > packed.length) return null;
    const out = new Uint8Array(size);
    const seen = new Set<number>();
    for (let piece = entry.start, at = 0; at < size; at += 64) {
      if (piece >= NO_SECTOR || piece * 64 >= packed.length || piece * 4 + 4 > smallTable.length || seen.has(piece)) return null;
      seen.add(piece);
      out.set(packed.subarray(piece * 64, piece * 64 + Math.min(64, size - at)), at);
      piece = u32(smallTable, piece * 4);
    }
    return { data: out, cut };
  };
  return { entries, read };
}

/** What a workbook's own records say is wrong with it: one of Excel's older macro sheets, a macro module, or a password. */
function workbookFindings(book: Uint8Array): Finding[] {
  const found: Finding[] = [];
  // Records one after another: a kind, a length, then that many bytes.
  for (let at = 0; at + 4 <= book.length; at += 4 + u16(book, at + 2)) {
    const kind = u16(book, at);
    // Locked with a password (Excel's own unspoken one included): its sheets can't be told apart, so it can't be checked.
    if (kind === 0x002f) return ["locked"];
    // The list of sheets says what each is, and each sheet says it again where it starts: 1 or 0x40 a macro sheet, 6 a macro module.
    const sheet = kind === 0x0085 ? book[at + 9] : kind === 0x0809 ? u16(book, at + 6) : 0;
    if ((kind === 0x0085 && (sheet === 1 || sheet === 6)) || (kind === 0x0809 && (sheet === 0x0040 || sheet === 0x0006))) found.push("macros");
    // A link to another workbook names its sheets; one that names none is a DDE or OLE link, which starts another
    // program for its data (0x0401 instead of a length is the workbook itself, 0x3A01 an add-in's functions).
    if (kind === 0x01ae && at + 8 <= book.length) {
      const chars = u16(book, at + 6);
      if (u16(book, at + 4) === 0 && chars !== 0x0401 && chars !== 0x3a01) found.push("template");
    }
    // A name a link brings in. Its flags say it is a DDE item kept up to date or as a picture, or an OLE object
    // or link, all of which start another program; any other name has them clear. Older workbooks have no link
    // records, only these.
    if (kind === 0x0023 && at + 6 <= book.length && (u16(book, at + 4) & 0x001e) !== 0) found.push("template");
  }
  return found;
}

/**
 * Where a presentation's own index says its records are: Current User names the last edit, each edit names its
 * directory of records and the edit before it. Read as well as every offset, as an object it points to may have
 * a record head PowerPoint takes and the scan below does not.
 */
function persistOffsets(deck: Uint8Array, currentUser: Uint8Array | null): number[] {
  if (!currentUser || currentUser.length < 20 || u16(currentUser, 2) !== 0x0ff6) return [];
  const offsets: number[] = [];
  const edits = new Set<number>();
  const directories = new Set<number>();
  // Each edit and each directory read once, so a chain that comes round again, or many edits naming one
  // directory, can't take long.
  for (let edit = u32(currentUser, 16); edit + 24 <= deck.length && u16(deck, edit + 2) === 0x0ff5 && !edits.has(edit); edit = u32(deck, edit + 16)) {
    edits.add(edit);
    const directory = u32(deck, edit + 20);
    if (directories.has(directory) || directory + 8 > deck.length || u16(deck, directory + 2) !== 0x1772) continue;
    directories.add(directory);
    const end = Math.min(deck.length, directory + 8 + u32(deck, directory + 4));
    // Each entry: a first record number and how many follow (the top 12 bits), then each one's offset.
    for (let at = directory + 8; at + 4 <= end; ) {
      const count = u32(deck, at) >>> 20;
      at += 4;
      for (let i = 0; i < count && at + 4 <= end; i++, at += 4) offsets.push(u32(deck, at));
    }
  }
  return offsets;
}

/** The objects a presentation carries inside its main stream, each unpacked. Null for one that can't be opened. */
async function presentationObjects(deck: Uint8Array, currentUser: Uint8Array | null, budget: { left: number }): Promise<(Uint8Array | null)[]> {
  // PowerPoint goes to each object by where it starts, as its directory of objects says, not by walking from one
  // record to the next, so one tucked inside another record's bytes is still opened. Every place that starts like
  // an object's record (a version of 0, a kind of 0x1011, packed or not) is read, and so is every place the
  // directory names that holds that kind with any other head.
  const starts = new Map<number, boolean>();
  for (let at = deck.indexOf(0x11, 2); at >= 2; at = deck.indexOf(0x11, at + 1)) {
    const first = u16(deck, at - 2);
    if (deck[at + 1] === 0x10 && at + 6 <= deck.length && (first === 0x0000 || first === 0x0010)) starts.set(at - 2, false);
  }
  for (const start of persistOffsets(deck, currentUser)) {
    if (start + 8 <= deck.length && u16(deck, start + 2) === 0x1011 && !starts.has(start)) starts.set(start, true);
  }
  const objects: (Uint8Array | null)[] = [];
  for (const [start, indexed] of [...starts].sort((a, b) => a[0] - b[0])) {
    const first = u16(deck, start);
    const body = deck.subarray(start + 8, Math.min(deck.length, start + 8 + u32(deck, start + 4)));
    const limit = Math.min(MAX_OBJECT_READ, budget.left);
    if (limit <= 0) {
      objects.push(null);
      break;
    }
    // Packed when its first number says so: then four bytes of length, and the object deflated. A head the scan
    // doesn't know is read both ways, as which PowerPoint takes isn't written down.
    const packed = first === 0x0000 ? null : await inflate(body.subarray(4), "deflate", limit);
    const plain = first === 0x0010 ? null : body.subarray(0, limit);
    // Each costs something, so a deck of many can't be tried for free; one stopped at the limit wasn't read whole.
    budget.left -= Math.max(1024, (first === 0x0000 ? 0 : (packed?.length ?? body.length)) + (plain?.length ?? 0));
    if (first === 0x0010 || (indexed && packed)) objects.push(packed && packed.length < limit ? packed : null);
    if (plain) objects.push(plain.length < limit ? plain : null);
  }
  return objects;
}

/**
 * A file wrapped by Packager, which Office shows as an icon to double-click: a size, its label, where it came
 * from, a temporary path and then its bytes. Null when the stream isn't laid out so (an older OLE object's own data).
 */
function packagedFile(native: Uint8Array): { name: string; data: Uint8Array } | null {
  let at = 6;
  const text = (): string | null => {
    const end = native.indexOf(0, at);
    if (end < 0 || end - at > 4096) return null;
    const value = latin1(native.subarray(at, end));
    at = end + 1;
    return value;
  };
  const label = text();
  const path = text();
  if (label === null || path === null || at + 8 > native.length) return null;
  at += 4 + 4 + u32(native, at + 4);
  if (at + 4 > native.length) return null;
  const size = u32(native, at);
  if (at + 4 + size > native.length) return null;
  return { name: label || path.slice(path.lastIndexOf("\\") + 1), data: native.subarray(at + 4, at + 4 + size) };
}

/** `budget` is what is left to read of the whole upload, shared with everything it is nested in. */
async function inspectOle(bytes: Uint8Array, ending: string, depth = 0, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  if (!matchesAt(bytes, OLE, 0)) return ["mismatch"];
  if (depth > MAX_NESTING) return ["unreadable"];
  const file = compound(bytes);
  // Not a container that can be opened: nothing in it can be said to be clean.
  if (!file) return [find(bytes, VBA_PROJECT) >= 0 ? "macros" : "unreadable"];
  const found: Finding[] = [];
  const streams = file.entries.filter((e) => e.type === 2);
  const named = (name: string) => streams.filter((e) => e.name.toLowerCase() === name.toLowerCase());
  /** A stream read whole, within what is left to read. Too much, or broken, and the file can't be checked. */
  const whole = (entry: OleEntry, most = MAX_OBJECT_READ): Uint8Array | null => {
    const limit = Math.min(most, budget.left);
    const got = limit > 0 ? file.read(entry, limit) : null;
    // Spent whether it reads or not, so many entries naming one broken or oversized stream can't be tried for free.
    budget.left -= Math.max(0, Math.min(entry.size, limit));
    if (!got || got.cut) {
      found.push("unreadable");
      return null;
    }
    return got.data;
  };

  if (find(bytes, VBA_PROJECT) >= 0 || file.entries.some((e) => e.type !== 0 && MACRO_ENTRY.test(e.name))) found.push("macros");
  // A password-protected Word file or presentation hides what is inside it.
  for (const entry of named("WordDocument")) {
    const start = file.read(entry, 32);
    if (start && (u16(start.data, 10) & 0x0100) !== 0) found.push("locked");
  }
  if (named("EncryptedSummary").length > 0) found.push("locked");
  // A workbook, the file's own or one embedded in a document, says what its sheets are.
  for (const entry of [...named("Workbook"), ...named("Book")]) {
    const book = whole(entry, MAX_OBJECTS_READ);
    if (book) found.push(...workbookFindings(book));
  }
  // A program wrapped as a packaged object, which Office shows as an icon to double-click: Word and Excel
  // keep each in a stream of this name, wherever in the file it is embedded.
  // The file inside is held to the rules it would be held to uploaded on its own, a PDF or an Office file included.
  for (const entry of named("\u0001Ole10Native")) {
    const object = whole(entry);
    if (object && namesProgram(object)) found.push("program");
    const wrapped = object ? packagedFile(object) : null;
    if (wrapped) found.push(...(await attachedFindings(wrapped.name, wrapped.data, depth + 1, budget)));
  }
  // An object some other program keeps as its own file, as Acrobat keeps an embedded PDF: checked as whatever it
  // starts like.
  for (const entry of named("CONTENTS")) {
    const object = whole(entry);
    if (object) found.push(...(await asWhatItIs(object, depth + 1, budget)));
  }
  // A presentation keeps its objects inside its main stream, packed. Each is a container of its own.
  for (const entry of named("PowerPoint Document")) {
    const deck = whole(entry, MAX_OBJECTS_READ);
    const user = streams.find((e) => e.parent === entry.parent && e.name.toLowerCase() === "current user");
    const currentUser = user ? file.read(user, 4096)?.data ?? null : null;
    for (const object of deck ? await presentationObjects(deck, currentUser, budget) : []) {
      if (!object) found.push("unreadable");
      else if (matchesAt(object, OLE, 0)) found.push(...(await inspectOle(object, "", depth + 1, budget)).filter((f) => f !== "mismatch"));
      else if (namesProgram(object)) found.push("program");
    }
  }
  // A newer Office document embedded in an older one keeps its zip in a stream of this name.
  for (const entry of named("Package")) {
    const object = whole(entry);
    if (object && zipEntries(object)) found.push(...(await nestedZipFindings(object, depth + 1, budget)));
  }

  if (ending === "msg") {
    // An Outlook message keeps each attachment in a storage of its own, with its names and its bytes as streams.
    // Only those names are read: a subject or an address that ends like a program's name is not an attachment.
    for (const [id, storage] of file.entries.entries()) {
      if (storage.type !== 1 || !/^__attach_version1\.0_#/i.test(storage.name)) continue;
      const kids = streams.filter((e) => e.parent === id);
      const names: string[] = [];
      // The long name first, then the short one.
      for (const entry of ["3707", "3704"].flatMap((tag) => kids.filter((e) => new RegExp(`^__substg1\\.0_${tag}001[EF]$`, "i").test(e.name)))) {
        const got = file.read(entry, 2048);
        if (!got) continue;
        const name = /F$/i.test(entry.name) ? new TextDecoder("utf-16le").decode(got.data) : latin1(got.data);
        // eslint-disable-next-line no-control-regex
        names.push(name.replace(/\u0000+$/, ""));
      }
      found.push(...names.flatMap(nameFindings));
      // Its bytes are held to the rules they would be held to uploaded on their own: a message attached is opened
      // too, and an Office file, a PDF or a zip is checked as one.
      const data = kids.find((e) => /^__substg1\.0_37010102$/i.test(e.name));
      const inner = data ? whole(data) : null;
      if (inner) found.push(...(await attachedFindings(names[0] ?? "", inner, depth + 1, budget)));
    }
    // A message embedded as an object sits in a storage inside the attachment; its own attachments are in the
    // same directory and were read above. Only how deep they go is counted here.
    for (const entry of file.entries.filter((e) => /^__substg1\.0_3701000D$/i.test(e.name))) {
      let levels = 0;
      for (let at = entry, n = 0; at && n < 64; at = file.entries[at.parent], n++) if (/^__substg1\.0_3701000D$/i.test(at.name)) levels++;
      if (levels > MAX_NESTING) found.push("unreadable");
    }
  }
  return found;
}

// ---------------------------------------------------------------- PDF

const PDF_START = ascii("%PDF-");
const STREAM = ascii("stream");
const END_STREAM = ascii("endstream");
// The most one PDF's packed objects may unpack to, all told.
const PDF_UNPACK_LIMIT = 64 * 1024 * 1024;

const PDF_NAME_END = new Set([0, 9, 10, 12, 13, 32, 37, 40, 41, 47, 60, 62, 91, 93, 123, 125]);

const DICT_START = ascii("<<");

/** The names (/Like /This) between two points, with #xx escapes read as the characters they stand for. */
function plainNames(bytes: Uint8Array, from: number, end: number, into: Set<string>): void {
  // Searched only up to `end`, as this runs between every pair of strings.
  const room = bytes.subarray(0, end);
  for (let at = room.indexOf(0x2f, from); at >= 0; at = room.indexOf(0x2f, at + 1)) {
    let name = "";
    for (let i = at + 1; i < end && name.length < 16 && !PDF_NAME_END.has(bytes[i]); i++) {
      if (bytes[i] === 0x23 && i + 2 < end) {
        const code = Number.parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16);
        if (!Number.isNaN(code)) {
          name += String.fromCharCode(code);
          i += 2;
          continue;
        }
      }
      name += String.fromCharCode(bytes[i]);
    }
    into.add(name);
  }
}

/**
 * The names between two points, leaving out text in brackets: that is a string, so a link to
 * ".../JavaScript/..." or a title "HTML/CSS/JS" is not read as names. A "string" that never closes, or that
 * holds a dictionary or an object, is read as names after all, so brackets can't hide an object that a reader
 * goes straight to by its offset.
 */
function pdfNames(bytes: Uint8Array, from: number, end: number, into: Set<string>): void {
  let comment = false;
  let at = from;
  for (let i = from; i < end; i++) {
    const b = bytes[i];
    // A "(" in a comment starts no string.
    if (b === 0x25) comment = true;
    else if (b === 10 || b === 13) comment = false;
    // A bracket inside a name ends the name, so it opens a string here too.
    if (b !== 0x28 || comment) continue;
    const close = pdfStringEnd(bytes, i, end);
    if (close < 0) break;
    // One holding a dictionary or object is read whole later, never searched for strings again, so each
    // byte is looked at a few times at most.
    if (find(bytes, DICT_START, i, close) < 0 && !holdsObjects(bytes, i, close)) {
      plainNames(bytes, at, i, into);
      at = close + 1;
    }
    i = close;
  }
  plainNames(bytes, at, end, into);
}

/** Where the string opened at `open` closes, counting nested brackets and backslash escapes; -1 when it doesn't close before `end`. */
function pdfStringEnd(bytes: Uint8Array, open: number, end: number): number {
  let depth = 0;
  for (let i = open; i < end; i++) {
    if (bytes[i] === 0x5c) {
      i++;
    } else if (bytes[i] === 0x28) {
      depth++;
    } else if (bytes[i] === 0x29 && --depth === 0) {
      return i;
    }
  }
  return -1;
}

const PDF_SPACE = new Set([0, 9, 10, 12, 13, 32]);
const OBJ = ascii("obj");

/** Whether the word "stream" at `stream` follows a dictionary's end, as a real stream's does. One in a comment or a string does not. */
function afterDictionary(bytes: Uint8Array, stream: number): boolean {
  let i = stream - 1;
  while (i >= 0 && PDF_SPACE.has(bytes[i])) i--;
  return i >= 1 && bytes[i] === 0x3e && bytes[i - 1] === 0x3e;
}

/** Where the dictionary that ends just before `stream` starts, matching each >> to its <<; `from` when it can't be found. */
function dictionaryStart(bytes: Uint8Array, from: number, stream: number): number {
  let depth = 0;
  for (let i = stream - 1; i > from; i--) {
    if (bytes[i] === 0x3e && bytes[i - 1] === 0x3e) {
      depth++;
      i--;
    } else if (bytes[i] === 0x3c && bytes[i - 1] === 0x3c) {
      depth--;
      i--;
      if (depth === 0) return i;
    }
  }
  return from;
}

/**
 * Whether what passes for a stream's bytes holds whole objects ("12 0 obj", "endobj"): then it is not image
 * data, and is read. A reader takes any run of spaces, line breaks and comments between "0" and "obj".
 */
function holdsObjects(bytes: Uint8Array, start: number, stop: number): boolean {
  for (let at = find(bytes, OBJ, start, stop); at >= 0; at = find(bytes, OBJ, at + 1, stop)) {
    if (at >= 3 && bytes[at - 3] === 0x65 && bytes[at - 2] === 0x6e && bytes[at - 1] === 0x64) return true;
    let i = at - 1;
    let lineBreak = false;
    while (i >= start && PDF_SPACE.has(bytes[i])) {
      if (bytes[i] === 10 || bytes[i] === 13) lineBreak = true;
      i--;
    }
    if (i === at - 1 || i < start) continue;
    if (bytes[i] >= 0x30 && bytes[i] <= 0x39) return true;
    // A comment runs to the end of its line, so a % on the line before may be hiding the number.
    if (lineBreak) {
      for (let j = i; j >= start && j > i - 4096 && bytes[j] !== 10 && bytes[j] !== 13; j--) if (bytes[j] === 0x25) return true;
    }
  }
  return false;
}

/**
 * A PDF stream's bytes unpacked. The line break before "endstream" isn't part of the data, and Deno's unpacker
 * throws on bytes past the end before giving anything back, so it is dropped first. The data itself can end in
 * one of those bytes, so the whole stream is tried too.
 */
async function inflateStream(data: Uint8Array, limit: number): Promise<Uint8Array | null> {
  let end = data.length;
  if (data[end - 1] === 10) end--;
  if (data[end - 1] === 13) end--;
  // Packed data that breaks off counts as none: a reader that goes by /Length may unpack more of it than we can.
  const trimmed = end < data.length ? await inflate(data.subarray(0, end), "deflate", limit, true) : null;
  return trimmed ?? await inflate(data, "deflate", limit, true);
}

/** Where a stream's data ends by its /Length, when that is a number in its dictionary and "endstream" follows it; -1 otherwise. */
function lengthEnd(bytes: Uint8Array, dictionary: number, stream: number, start: number): number {
  const length = /\/Length\s+(\d{1,10})(?![\d\s]*R)/.exec(latin1(bytes.subarray(dictionary, stream)))?.[1];
  if (length === undefined) return -1;
  const stop = start + Number(length);
  let after = stop;
  while (after < bytes.length && after - stop < 16 && PDF_SPACE.has(bytes[after])) after++;
  return matchesAt(bytes, END_STREAM, after) ? stop : -1;
}

// What a reader may unpack a stream with (pdf.js knows Brotli and the short JPX too). Only FlateDecode (Fl for
// short) is unpacked here.
const PDF_FILTERS = new Set([
  "FlateDecode", "Fl", "ASCIIHexDecode", "AHx", "ASCII85Decode", "A85", "LZWDecode", "LZW", "RunLengthDecode", "RL",
  "CCITTFaxDecode", "CCF", "JBIG2Decode", "DCTDecode", "DCT", "JPXDecode", "JPX", "BrotliDecode", "Crypt",
]);

/**
 * How many times packed objects are deflated, by every /Filter between `from` and their stream, so one put
 * there to mislead is counted too. Null when one asks for a filter that isn't unpacked here, or they disagree.
 */
function pdfInflations(bytes: Uint8Array, from: number, stream: number): number | null {
  const text = latin1(bytes.subarray(from, stream)).replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const nameEnd = /[\s/[\]<>(){}%]/;
  let times: number | undefined;
  // Read by hand, a short way at a time: a pattern running from each /Filter[ to a "]" that never came took
  // time that grew with the square of the file.
  for (let at = text.indexOf("/F"); at >= 0; at = text.indexOf("/F", at + 1)) {
    // pdf.js takes /F, the short name inline pictures use, as a stream's filter too. /F is also a file's name or
    // an annotation's flags elsewhere, so it counts only when it names filters.
    const short = at + 2 >= text.length || nameEnd.test(text[at + 2]);
    if (!short && text.slice(at + 2, at + 7) !== "ilter") continue;
    let i = at + (short ? 2 : 7);
    // /FilterX is another name.
    if (i < text.length && !nameEnd.test(text[i])) continue;
    while (i < text.length && PDF_SPACE.has(text.charCodeAt(i))) i++;
    let value: string;
    if (text[i] === "[") {
      const close = text.slice(i, i + 1024).indexOf("]");
      // A list that doesn't close soon, or holds another list, can't be followed here.
      if (close < 0 || text.slice(i + 1, i + close).includes("[")) {
        if (short) continue;
        return null;
      }
      value = text.slice(i, i + close + 1);
    } else if (text[i] === "/") {
      let j = i + 1;
      while (j < text.length && j - i < 128 && !nameEnd.test(text[j])) j++;
      value = text.slice(i, j);
    } else if (/\d/.test(text[i] ?? "") && !short) {
      // Kept in another object.
      return null;
    } else {
      continue;
    }
    const names = [...value.matchAll(/\/([^\s/[\]<>(){}%]*)/g)].map((n) => n[1]);
    // A list with more than names in it: can't be followed here.
    const onlyNames = !(value.startsWith("[") && value.slice(1, -1).replace(/\/[^\s/[\]<>(){}%]*/g, "").trim());
    if (short && (!onlyNames || names.length === 0 || !names.every((name) => PDF_FILTERS.has(name)))) continue;
    if (!onlyNames) return null;
    // A password handler's or a signature's /Filter is not a stream's.
    if (value.startsWith("/") && !PDF_FILTERS.has(names[0])) continue;
    if (!names.every((name) => name === "FlateDecode" || name === "Fl")) return null;
    if (times !== undefined && times !== names.length) return null;
    times = names.length;
  }
  return times ?? 0;
}

async function inspectPdf(bytes: Uint8Array): Promise<Finding[]> {
  if (find(bytes, PDF_START, 0, Math.min(bytes.length, 1024)) < 0) return ["mismatch"];
  const names = new Set<string>();
  let unpacked = 0;
  // Set when some of its packed objects could not be opened to look inside.
  let sealed = false;
  // Names are only read outside the streams, whose bytes are images and fonts
  // and would give false alarms. The one kind of stream that holds objects is
  // unpacked and read too.
  let at = 0;
  while (at < bytes.length) {
    let stream = find(bytes, STREAM, at);
    // "endstream" holds the word too, and so can a comment: a stream starts with it on a line of its own,
    // straight after its dictionary. Anything else is read as ordinary bytes, so nothing hides behind it.
    while (stream >= 0 && !((bytes[stream + 6] === 10 || (bytes[stream + 6] === 13 && bytes[stream + 7] === 10)) && afterDictionary(bytes, stream))) {
      stream = find(bytes, STREAM, stream + 1);
    }
    const until = stream < 0 ? bytes.length : stream;
    // What comes before the stream, its own dictionary last.
    const before = new Set<string>();
    pdfNames(bytes, at, until, before);
    for (const name of before) names.add(name);
    if (stream < 0) break;
    const start = stream + (bytes[stream + 6] === 13 ? 8 : 7);
    const dictionary = dictionaryStart(bytes, at, stream);
    // The data runs for its /Length, as a reader takes it, so the word "endstream" inside it ends nothing.
    const byLength = lengthEnd(bytes, dictionary, stream, start);
    const stop = byLength >= 0 ? byLength : find(bytes, END_STREAM, start);
    if (stop < 0) return ["unreadable"];
    // What kind of stream it is. Read as names, so one written in escapes (/Obj#53tm) is still seen for
    // what it is. One that doesn't say it holds objects but is laid out as one (/N and /First) is read as one too.
    const own = new Set<string>();
    pdfNames(bytes, dictionary, stream, own);
    if (before.has("ObjStm") || (own.has("N") && own.has("First"))) {
      const times = pdfInflations(bytes, at, stream);
      if (times === 0) {
        // Not packed at all: its objects are there to read.
        pdfNames(bytes, start, stop, names);
      } else {
        // Predictors shuffle the bytes again after unpacking, and aren't undone here.
        let objects: Uint8Array | null = times === null || before.has("Predictor") ? null : bytes.subarray(start, stop);
        for (let i = 0; objects && i < (times ?? 0); i++) {
          const limit = PDF_UNPACK_LIMIT - unpacked;
          objects = limit <= 0 ? null : await inflateStream(objects, limit);
          if (objects) unpacked += objects.length;
          // Stopped at the limit, the rest is unread, and a reader unpacks it all: it can't be said to be clean.
          if (objects && objects.length >= limit) objects = null;
        }
        if (objects) pdfNames(objects, 0, objects.length, names);
        else sealed = true;
      }
    } else if (holdsObjects(bytes, start, stop)) {
      // Objects tucked between a made-up "stream" and "endstream" are still objects to a reader that goes straight to them.
      pdfNames(bytes, start, stop, names);
    }
    at = find(bytes, END_STREAM, stop) + END_STREAM.length;
  }
  const found: Finding[] = [];
  // Packed objects that won't open are how a password-protected PDF looks. In one that isn't, they mean damage.
  if (names.has("Encrypt")) found.push("locked");
  else if (sealed) found.push("unreadable");
  if (names.has("JavaScript") || names.has("JS") || names.has("Launch")) found.push("pdfActive");
  // Files attached inside the PDF, and the XFA kind of form, which is a program of its own.
  if (names.has("EmbeddedFile") || names.has("EmbeddedFiles") || names.has("XFA")) found.push("pdfFiles");
  return found;
}

// ---------------------------------------------------------------- email and rich text

/** A header value's encoded words (=?utf-8?B?...?=) read as the text they stand for. */
function encodedWords(value: string): string {
  return value
    // Words that follow each other are one piece of text.
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?[^?\s]+\?([bq])\?([^?]*)\?=/gi, (whole, kind: string, body: string) => {
      try {
        return kind.toLowerCase() === "b"
          ? atob(body)
          : body.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      } catch {
        return whole;
      }
    });
}

/**
 * The names an email gives its parts and attachments, as a mail program would
 * show them: read from the Content-Type and Content-Disposition headers only
 * (never the message's own text), with a name split over several parameters
 * put together and its encodings undone.
 */
function emailPartNames(message: string): string[] {
  const names: string[] = [];
  for (const header of message.match(/^content-(?:type|disposition):.*(?:\r?\n[ \t].*)*/gim) ?? []) {
    const flat = header.replace(/\r?\n[ \t]+/g, " ");
    // Each name as its pieces: name, name*, and name*0, name*1 and so on.
    const pieces = new Map<string, string[]>();
    for (const m of flat.matchAll(/;\s*((?:file)?name)(?:\*(\d{1,3}))?(\*)?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/gi)) {
      let piece = m[4] !== undefined ? m[4].replace(/\\(.)/g, "$1") : (m[5] ?? "");
      if (m[3]) {
        // Written as charset'language'text, with % for the characters it can't hold.
        if (m[2] === undefined || Number(m[2]) === 0) piece = piece.replace(/^[^']*'[^']*'/, "");
        piece = piece.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      }
      const key = `${m[1].toLowerCase()}${m[2] !== undefined ? "#" : m[3] ? "*" : ""}`;
      const list = pieces.get(key) ?? [];
      list[Number(m[2] ?? 0)] = piece;
      pieces.set(key, list);
    }
    for (const list of pieces.values()) names.push(encodedWords(list.join("")));
  }
  return names;
}

// The most pieces one email is cut into, and the most of an attached message that is unpacked to be read.
const MAX_MAIL_BOUNDARIES = 100;
const MAX_MAIL_PARTS = 5000;

/** An email's parts, each as its headers and what follows them. Null when it has too many to read. */
function mailParts(message: string): { head: string; body: string }[] | null {
  const boundaries = [...new Set([...message.matchAll(/\bboundary\s*=\s*(?:"([^"\r\n]{1,200})"|([^\s;"]{1,200}))/gi)].map((m) => m[1] ?? m[2]))];
  if (boundaries.length > MAX_MAIL_BOUNDARIES) return null;
  // Every line that divides one part from the next, wherever it is nested.
  const cuts: [number, number][] = [];
  for (const boundary of boundaries) {
    const mark = `--${boundary}`;
    for (let at = message.indexOf(mark); at >= 0; at = message.indexOf(mark, at + 1)) {
      if (at > 0 && message[at - 1] !== "\n") continue;
      const end = message.indexOf("\n", at);
      cuts.push([at, end < 0 ? message.length : end + 1]);
      if (cuts.length > MAX_MAIL_PARTS) return null;
    }
  }
  cuts.sort((a, b) => a[0] - b[0]);
  const parts: { head: string; body: string }[] = [];
  let from = 0;
  for (const [start, end] of [...cuts, [message.length, message.length]]) {
    if (start > from) {
      const piece = message.slice(from, start);
      const gap = /\r?\n\r?\n/.exec(piece);
      parts.push(gap ? { head: piece.slice(0, gap.index), body: piece.slice(gap.index + gap[0].length) } : { head: piece, body: "" });
    }
    from = Math.max(from, end);
  }
  return parts;
}

/** A part's text turned back into its bytes. Null when it can't be. */
function mailBytes(body: string, encoding: string): Uint8Array | null {
  try {
    if (encoding === "base64") {
      const packed = body.replace(/[^A-Za-z0-9+/]/g, "");
      return Uint8Array.from(atob(packed.length % 4 === 1 ? packed.slice(0, -1) : packed), (c) => c.charCodeAt(0));
    }
    const plain = body.replace(/=\r?\n/g, "").replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    return Uint8Array.from(plain, (c) => c.charCodeAt(0) & 0xff);
  } catch {
    return null;
  }
}

// A file written into a message's text, as uuencode and yEnc do, which some mail programs still show as an attachment.
const TEXT_ATTACHMENT = /^(?:begin(?:-base64)? [0-7]{3,4} |=ybegin .*?\bname=)(.*)$/gim;

/** Whether Outlook's winmail.dat carries a program, by an attachment's title or the long name in its properties. */
function tnefNamesProgram(data: Uint8Array): boolean {
  if (data.length < 6 || u32(data, 0) !== 0x223e9f78) return false;
  for (let at = 6; at + 9 <= data.length; at += 11 + u32(data, at + 5)) {
    const id = u32(data, at + 1);
    const value = data.subarray(at + 9, at + 9 + u32(data, at + 5));
    if (id === 0x00018010 && isProgramName(latin1(value).split("\0")[0])) return true;
    // The properties hold the long name in one-byte or two-byte text, ending in a zero.
    if (id === 0x00069005 && (namesProgram(value) || PACKED_PROGRAM.test(new TextDecoder("utf-16le").decode(value)))) return true;
  }
  return false;
}

/** What a part carries that no header names: files written into its text, and the ones in Outlook's winmail.dat. */
function unnamedAttachments(head: string, body: string, encoding: string | undefined): Finding[] {
  const tnef = /^content-type:\s*application\/(?:vnd\.)?ms-tnef/im.test(head) || emailPartNames(head).some((name) => /^winmail\.dat$/i.test(name.trim()));
  const text = !/^content-type:/im.test(head) || /^content-type:\s*text\//im.test(head);
  if (!tnef && !text) return [];
  const bytes = encoding ? mailBytes(body, encoding) : Uint8Array.from(body, (c) => c.charCodeAt(0));
  if (!bytes) return ["unreadable"];
  if (tnef) return tnefNamesProgram(bytes) ? ["program"] : [];
  const plain = latin1(bytes);
  // BinHex keeps a file's name inside what it encodes, which isn't undone here.
  if (/^\(This file must be converted with BinHex/im.test(plain)) return ["unreadable"];
  return [...plain.matchAll(TEXT_ATTACHMENT)].some((m) => isProgramName(m[1])) ? ["program"] : [];
}

/**
 * An email as text (.eml) or as Outlook keeps it (.msg), checked. `depth` counts the messages it is attached inside,
 * and `budget` is what is left to read of the whole upload.
 */
async function inspectMail(bytes: Uint8Array, depth: number, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  if (depth > MAX_NESTING) return ["unreadable"];
  if (matchesAt(bytes, OLE, 0)) return (await inspectOle(bytes, "msg", depth, budget)).filter((f) => f !== "mismatch");
  const message = latin1(bytes);
  // An attachment named as a program or a macro-enabled Office file. A message attached as plain text has its headers in this text too.
  const found: Finding[] = emailPartNames(message).flatMap(nameFindings);
  const parts = mailParts(message);
  if (!parts) return [...found, "unreadable"];
  for (const part of parts) {
    const encoding = /^content-transfer-encoding:\s*(base64|quoted-printable)/im.exec(part.head)?.[1].toLowerCase();
    const names = [...new Set(emailPartNames(part.head).map((name) => name.trim()))];
    const isMail = /^content-type:\s*(?:message\/|application\/vnd\.ms-outlook)/im.test(part.head) || names.some((name) => /\.(eml|msg)$/i.test(name));
    // A file, attached or shown in the text: one with a name, or of a kind that is neither text nor more parts.
    const isFile = names.length > 0 || (/^content-type:/im.test(part.head) && !/^content-type:\s*(?:text\/|multipart\/|message\/)/im.test(part.head));
    found.push(...unnamedAttachments(part.head, part.body, encoding));
    // A message attached as it is was read with the rest of this one, its parts among these.
    if (isMail ? !encoding : !isFile) continue;
    // Packed in base64 or quoted-printable, it hides what it is until it is unpacked.
    const inner = part.body.length > budget.left ? null : encoding ? mailBytes(part.body, encoding) : Uint8Array.from(part.body, (c) => c.charCodeAt(0) & 0xff);
    if (!inner) {
      found.push("unreadable");
      continue;
    }
    budget.left -= part.body.length;
    if (isMail) found.push(...(await inspectMail(inner, depth + 1, budget)));
    // Held to the rules it would be held to uploaded on its own.
    else for (const name of names.length > 0 ? names : [""]) found.push(...(await attachedFindings(name, inner, depth + 1, budget)));
  }
  return found;
}

// Windows drops dots and spaces from the end of a name, so they don't hide what it ends in.
const isProgramName = (name: string) => PROGRAM.test(name.trim().replace(/[. ]+$/, ""));

const isLetter = (b: number | undefined) => b !== undefined && ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a));

/**
 * Reads the rich text group open at `from` as Word does: control words left out, \\, \{, \}, \'hh and \uN read
 * as the characters they stand for. Each character goes to `char`, each control word to `word` with how deep in
 * groups it is (1 the group read), and `closed` hears each group inside end, with how deep that leaves it.
 * Gives back where the group ends, so it is read once.
 */
function rtfWalk(
  bytes: Uint8Array,
  from: number,
  char: (c: string) => void,
  word: (name: string, depth: number) => void,
  closed: (depth: number) => void = () => {},
): number {
  // How many characters stand in after each \uN, which each group sets for itself.
  const skips = [1];
  let skip = 0;
  const add = (c: string) => {
    if (skip > 0) skip--;
    else char(c);
  };
  let i = from;
  for (; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x7b) {
      skips.push(skips[skips.length - 1]);
    } else if (b === 0x7d) {
      skips.pop();
      if (skips.length === 0) break;
      closed(skips.length);
    } else if (b === 10 || b === 13) {
      // Line breaks in rich text are not part of its text.
    } else if (b !== 0x5c) {
      add(String.fromCharCode(b));
    } else if (bytes[i + 1] === 0x27) {
      const code = Number.parseInt(String.fromCharCode(bytes[i + 2], bytes[i + 3]), 16);
      if (!Number.isNaN(code)) add(String.fromCharCode(code));
      i += 3;
    } else if (isLetter(bytes[i + 1])) {
      // A control word: letters, perhaps a number, and a space that only ends it. Read by hand, as a file can be
      // nothing but these.
      let j = i + 1;
      let name = "";
      while (name.length < 32 && isLetter(bytes[j])) name += String.fromCharCode(bytes[j++]);
      const digits = bytes[j] === 0x2d ? j + 1 : j;
      let k = digits;
      while (k - digits < 10 && bytes[k] >= 0x30 && bytes[k] <= 0x39) k++;
      const value = k > digits ? Number(latin1(bytes.subarray(j, k))) : undefined;
      if (k === digits) k = j;
      i = bytes[k] === 0x20 ? k : k - 1;
      if (name === "u" && value !== undefined) {
        char(String.fromCharCode(value & 0xffff));
        skip = skips[skips.length - 1];
      } else if (name === "uc" && value !== undefined) {
        skips[skips.length - 1] = value;
      } else if (name === "bin" && value !== undefined) {
        // Raw bytes, which may be braces that don't count.
        i += Math.max(0, value);
      } else {
        word(name, skips.length);
      }
    } else {
      if (bytes[i + 1] === 0x5c || bytes[i + 1] === 0x7b || bytes[i + 1] === 0x7d) add(String.fromCharCode(bytes[i + 1]));
      i++;
    }
  }
  return i;
}

/**
 * The text of the rich text group open at `from`, as Word reads it, the groups inside joined on. Each `word`
 * inside (another template) starts a new piece, after a zero. Also where the group ends.
 */
function rtfText(bytes: Uint8Array, from: number, word: string): { text: string; end: number } {
  let text = "";
  const end = rtfWalk(bytes, from, (c) => (text += c), (name) => {
    if (name === word) text += "\0";
  });
  return { text, end };
}

// Where a field inside another field's instruction stands: Word works it out first and puts what it gives there.
const NESTED = "\u0001";

/**
 * The instructions of the field whose instruction group opens at `from`, and of every field inside it, as Word
 * reads them: a field inside another leaves NESTED in its place, and the text after it goes back to the outer one.
 */
function rtfInstructions(bytes: Uint8Array, from: number): { instructions: string[]; end: number } {
  // The fields being read, innermost last: the instruction so far, how deep the field's group is, and how deep
  // its instruction's group is while that is being read.
  const open: { text: string; depth: number; reading: number }[] = [{ text: "", depth: 0, reading: 1 }];
  const instructions: string[] = [];
  const end = rtfWalk(
    bytes,
    from,
    (c) => {
      const field = open[open.length - 1];
      if (field.reading > 0) field.text += c;
    },
    (name, depth) => {
      const field = open[open.length - 1];
      if (name === "field") {
        if (field.reading > 0) field.text += NESTED;
        open.push({ text: "", depth, reading: 0 });
      } else if (name === "fldinst") {
        // One without \field of its own is read as a field inside all the same.
        if (field.reading > 0 || field.depth === 0) {
          field.text += NESTED;
          open.push({ text: "", depth, reading: depth });
        } else {
          field.reading = depth;
        }
      }
    },
    (depth) => {
      const field = open[open.length - 1];
      if (field.reading > depth) field.reading = 0;
      if (open.length > 1 && field.depth > depth) instructions.push(open.pop()!.text);
    },
  );
  for (const field of open) instructions.push(field.text);
  return { instructions, end };
}

const RTF_TEMPLATE = ascii("\\template");

/** Whether rich text names a template to fetch from somewhere else as it opens. One on the author's own disk is ordinary. */
function rtfFetchesTemplate(bytes: Uint8Array): boolean {
  let end = -1;
  for (let at = find(bytes, RTF_TEMPLATE); at >= 0; at = find(bytes, RTF_TEMPLATE, at + 1)) {
    if (at < end) continue;
    const read = rtfText(bytes, at + RTF_TEMPLATE.length, "template");
    end = read.end;
    if (read.text.split("\0").some(isElsewhere)) return true;
  }
  return false;
}

const RTF_FIELD = ascii("\\fldinst");
// Fields that fetch what they name as the document opens or is updated: a picture (only another computer's hands
// over the reader's sign-in, as in Office files), another document's text, or a linked object.
const FETCHING_FIELDS: Record<string, (target: string) => boolean> = {
  includepicture: isOtherComputer,
  import: isOtherComputer,
  includetext: isElsewhere,
  include: isElsewhere,
  link: isElsewhere,
};

/**
 * Whether rich text has a field that fetches from somewhere else, or a DDE one, which starts a program for
 * its data. A field is read as Word reads it, so escapes, split words and capitals hide nothing.
 */
function rtfFieldsFetch(bytes: Uint8Array): boolean {
  let end = -1;
  for (let at = find(bytes, RTF_FIELD); at >= 0; at = find(bytes, RTF_FIELD, at + 1)) {
    // A field inside another was read with it.
    if (at < end) continue;
    const read = rtfInstructions(bytes, at + RTF_FIELD.length);
    end = read.end;
    for (const instruction of read.instructions) {
      const [name = "", ...args] = instruction.replace(/\s+/g, " ").trim().slice(0, 4096).match(/"[^"]*"?|[^\s"]+/g) ?? [];
      const field = name.toLowerCase();
      // A name another field makes can't be known before Word works it out.
      if (field === "dde" || field === "ddeauto" || field.includes(NESTED)) return true;
      const fetches: ((target: string) => boolean) | undefined = FETCHING_FIELDS[field];
      if (!fetches) continue;
      // Nor can an address another field makes.
      if (args.some((arg) => arg.includes(NESTED))) return true;
      // Backslashes are doubled again for the field, so however many an address starts with, it is another computer's.
      if (args.slice(0, 6).some((arg) => fetches(arg.replace(/^"|"$/g, "").replace(/^\\{2,}/, "\\\\")))) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- the rest

const startsWith = (bytes: Uint8Array, ...signature: number[]) => matchesAt(bytes, Uint8Array.from(signature), 0);

/** Plain text has no zero bytes, unless it is the two-byte kind, which says so in its first two. */
function looksLikeText(bytes: Uint8Array): boolean {
  if (startsWith(bytes, 0xff, 0xfe) || startsWith(bytes, 0xfe, 0xff)) return true;
  return bytes.subarray(0, 8192).indexOf(0) < 0;
}

const head = (bytes: Uint8Array, length = 4096) => latin1(bytes.subarray(0, length));

/**
 * What text a spreadsheet opens carries that runs: SYLK, which Excel reads from any text that starts "ID" and
 * which can hold Excel 4.0 macros, and a DDE formula (=cmd|'/c calc'!A0), which starts a program for its data.
 */
function sheetTextFindings(bytes: Uint8Array): Finding[] {
  const text = textOf(bytes);
  const lines = text.replace(/^(?:\ufeff|\u00ef\u00bb\u00bf)/, "").split(/\r\n|\r|\n/);
  const found: Finding[] = [];
  if (lines[0].startsWith("ID") && lines.some((line) => /^(?:C|F|O|NN|NE|NU|W|B|P);/.test(line))) found.push("macros");
  for (const line of lines) {
    const pipe = line.indexOf("|");
    // A cell that starts with = + - or @ is a formula; one with a | and then a ! names a program and what to ask it for.
    if (pipe >= 0 && line.indexOf("!", pipe) > pipe && /(?:^|[,;\t])[ "]*[=+\-@]/.test(line.slice(0, pipe))) {
      found.push("template");
      break;
    }
  }
  return found;
}

/** Everything wrong with a file, whatever the organisation has switched off. `depth` and `budget` are as the file it is inside has them. */
async function findings(bytes: Uint8Array, fileName: string, depth = 0, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  const ending = fileName.slice(fileName.lastIndexOf(".") + 1).trim().toLowerCase();
  if (!uploadKindOf(fileName)) return ["mismatch"];
  const unless = (ok: boolean): Finding[] => (ok ? [] : ["mismatch"]);
  switch (ending) {
    case "pdf":
      return inspectPdf(bytes);
    case "docx":
    case "xlsx":
    case "pptx":
    case "vsdx":
    case "odt":
    case "ods":
    case "odp":
      return inspectZip(bytes, ending, depth, budget);
    case "doc":
    case "xls":
    case "ppt":
    case "vsd":
    case "mpp":
    case "msg":
      return inspectOle(bytes, ending, depth, budget);
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "tif":
    case "tiff":
      // Any picture under any picture's name: a PNG saved as .jpg is common and does no harm.
      return unless(
        startsWith(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ||
          startsWith(bytes, 0xff, 0xd8, 0xff) ||
          /^GIF8[79]a/.test(head(bytes, 6)) ||
          (head(bytes, 4) === "RIFF" && latin1(bytes.subarray(8, 12)) === "WEBP") ||
          startsWith(bytes, 0x49, 0x49, 0x2a, 0x00) ||
          startsWith(bytes, 0x4d, 0x4d, 0x00, 0x2a),
      );
    case "rtf":
      if (!head(bytes, 5).startsWith("{\\rtf")) return ["mismatch"];
      // Embedded objects are how rich text has carried attacks; ordinary letters and reports have none.
      return [
        ...(find(bytes, ascii("\\objdata")) >= 0 || find(bytes, ascii("\\objemb")) >= 0 ? ["rtfObject" as const] : []),
        ...(rtfFetchesTemplate(bytes) || rtfFieldsFetch(bytes) ? ["template" as const] : []),
      ];
    case "drawio":
      return unless(looksLikeText(bytes) && /<mxfile|<mxGraphModel/.test(head(bytes)));
    case "eml":
      if (!looksLikeText(bytes) || !/^(From|Received|Return-Path|Delivered-To|MIME-Version|Date|Subject|Message-ID|To|X-[\w-]+):/im.test(head(bytes))) return ["mismatch"];
      return inspectMail(bytes, depth, budget);
    case "xml":
      if (!looksLikeText(bytes)) return ["mismatch"];
      // XML that says it is an Office document opens in Word or Excel.
      return inspectOfficeXml(bytes, depth, budget);
    case "csv":
    case "txt":
      // Excel opens these, and reads what it can run in them.
      return looksLikeText(bytes) ? sheetTextFindings(bytes) : ["mismatch"];
    default:
      // Text, CSV, Markdown, JSON and XML: anything, as long as it is text.
      return unless(looksLikeText(bytes));
  }
}

/**
 * A file that isn't the kind its name says, checked as the kind it starts like too. Word opens rich text or an
 * older document under any of its names, so with "contents" switched off the other checks still hold.
 */
async function asWhatItIs(bytes: Uint8Array, depth = 0, budget = { left: MAX_OBJECTS_READ }): Promise<Finding[]> {
  const kinds = [
    ...(head(bytes, 5).startsWith("{\\rtf") ? ["rtf"] : []),
    ...(find(bytes, PDF_START, 0, Math.min(bytes.length, 1024)) >= 0 ? ["pdf"] : []),
    ...(matchesAt(bytes, OLE, 0) ? ["doc"] : []),
    ...(matchesAt(bytes, PK_FILE, 0) ? ["docx", "xlsx", "pptx", "vsdx", "odt"] : []),
    ...(/<\?mso-application\b/i.test(textOf(bytes.subarray(0, 4096))) ? ["xml"] : []),
    // Excel reads text that starts "ID" as SYLK, whatever it is called.
    ...(/^(?:\u00ef\u00bb\u00bf)?ID/.test(head(bytes, 5)) ? ["csv"] : []),
  ];
  const found: Finding[] = [];
  for (const kind of kinds) {
    const own = await findings(bytes, `file.${kind}`, depth, budget);
    if (!own.includes("mismatch")) found.push(...own);
  }
  return found;
}

/**
 * Why this file can't be stored, or null when nothing the organisation checks
 * for is wrong with it. `fileName` says what kind it claims to be; `off` is
 * the checks switched off.
 */
export async function inspectFile(bytes: Uint8Array, fileName: string, off: readonly string[] = []): Promise<string | null> {
  const named = await findings(bytes, fileName);
  const found = named.includes("mismatch") ? [...named, ...(await asWhatItIs(bytes))] : named;
  const first = (Object.keys(REFUSED) as Finding[]).find((finding) => found.includes(finding) && !off.includes(CHECK_OF[finding]));
  return first ? REFUSED[first] : null;
}
