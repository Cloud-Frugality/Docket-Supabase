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
      size: u32(bytes, at + 20),
      offset: u32(bytes, at + 42),
    });
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32);
  }
  return entries;
}

/** One file out of a zip, up to `limit` bytes of it, and whether that cut it short. Null when it can't be read. */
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

/** XML with its character references read as the characters they stand for, so nothing is spelt around a check. */
function xmlPlain(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&#x([0-9a-f]{1,6});|&#(\d{1,7});|&(amp|lt|gt|quot|apos);/gi, (whole, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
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

const RELATIONSHIP_START = /<(?:[\w.-]{1,64}:)?Relationship\b/iy;
const MAX_TAG = 8 * 1024;

/**
 * Every Relationship tag in a .rels part, found by hand: a pattern reading from each start to the next ">"
 * took minutes on a crafted file with no ">" in it. Null when a tag never closes or is longer than any real
 * one, so the file is refused as unreadable.
 */
export function relationshipTags(text: string): string[] | null {
  const tags: string[] = [];
  for (let at = text.indexOf("<"); at >= 0; at = text.indexOf("<", at + 1)) {
    RELATIONSHIP_START.lastIndex = at;
    if (!RELATIONSHIP_START.test(text)) continue;
    const end = text.indexOf(">", at);
    if (end < 0 || end - at > MAX_TAG) return null;
    tags.push(text.slice(at, end + 1));
    at = end;
  }
  return tags;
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
  return [...tag.matchAll(new RegExp(`\\s(?:[\\w.-]{1,64}:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "gi"))].map((m) => xmlPlain(m[1] ?? m[2]));
}

/** What one relationship brings in that it should not. */
function relationshipFindings(relationship: string): Finding[] {
  const found: Finding[] = [];
  const plain = xmlPlain(relationship);
  // Every Target and Type in the tag is read, so one Office reads can't hide behind one it ignores.
  const types = attributeValues(relationship, "Type");
  const link = types.length > 0 && types.every((type) => /\/hyperlink$/i.test(type.trim()));
  for (const address of attributeValues(relationship, "Target")) {
    if (FETCHED_KIND.test(plain) && isElsewhere(address)) found.push("template");
    // Only one kept outside the document: a part inside it is named with a single slash. A link to click fetches nothing.
    if (/TargetMode\s*=\s*["']External/i.test(plain) && !link && isOtherComputer(address)) found.push("template");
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
 * A zip part's text a piece at a time, so a large spreadsheet is never held whole. Each piece stops before its
 * last "<", so a tag is never cut in two. False when it can't be read or runs past what is left to read.
 */
async function zipPieces(bytes: Uint8Array, entry: ZipEntry, budget: { left: number }, use: (piece: string) => void): Promise<boolean> {
  if (!matchesAt(bytes, PK_FILE, entry.offset) || (entry.method !== 0 && entry.method !== 8)) return false;
  const start = entry.offset + 30 + u16(bytes, entry.offset + 26) + u16(bytes, entry.offset + 28);
  const stored = new Blob([bytes.subarray(start, start + entry.size) as BlobPart]).stream();
  const reader = (entry.method === 8 ? stored.pipeThrough(new DecompressionStream("deflate-raw")) : stored).getReader();
  let carry = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      budget.left -= next.value.length;
      const text = carry + latin1(next.value);
      const cut = Math.max(0, text.lastIndexOf("<"));
      use(text.slice(0, cut));
      carry = text.slice(cut);
      if (budget.left < 0 || carry.length > MAX_OPEN_TAG) {
        await reader.cancel();
        return false;
      }
    }
  } catch {
    return false;
  }
  use(carry);
  return true;
}

// In OpenDocument a link is an attribute (xlink:href, under any prefix) of the element it belongs to.
const ODF_LINK = /<((?:[\w.-]{1,64}:)?[\w.-]{1,128})|\s[\w.-]{1,64}:href\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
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
    if (!kinds || kinds.cut) found.push("unreadable");
    else if (/vbaProject|vbaData|macroEnabled|macrosheet/i.test(xmlPlain(textOf(kinds.data)))) found.push("macros");
  } else {
    // OpenDocument: says what it is in a file called mimetype, and keeps macros in Basic or Scripts.
    if (!names.includes("mimetype") || !names.includes("content.xml")) return ["mismatch"];
    if (names.some((n) => n.startsWith("Basic/") || n.startsWith("Scripts/"))) found.push("macros");
  }
  if (names.some((n) => PROGRAM.test(n))) found.push("program");
  // The parts that are embedded objects, and the ones Word imports as text as it opens (altChunks), as the
  // relationships and links name them: Office finds them that way, whatever folder they are in.
  const objects = new Set<string>();
  const chunks = new Set<string>();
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
    const relationships = relationshipTags(textOf(read.data));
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
      }
    }
  }
  if (!office) {
    // OpenDocument has no relationship files: its links are in its content and styles, held to the same rules.
    const textLeft = { left: MAX_TEXT_READ };
    for (const part of entries.filter((e) => /(^|\/)(content|styles)\.xml$/i.test(e.name))) {
      const folder = part.name.slice(0, part.name.lastIndexOf("/") + 1);
      const read = await zipPieces(bytes, part, textLeft, (piece) => {
        // A tag is never cut in two, so a link's element is always in the same piece.
        if (!piece.includes(":href")) return;
        let element = "";
        for (const m of piece.matchAll(ODF_LINK)) {
          if (m[1] !== undefined) {
            element = m[1].slice(m[1].indexOf(":") + 1);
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
    else if (zipEntries(read.data)?.some((e) => /vbaProject|vbaData|macrosheets?\//i.test(e.name))) found.push("macros");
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
const PAGE_ADDRESS = /=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))|url\(\s*["']?([^"')\s]*)/gi;

/** Text Word imports into a document as it opens (an altChunk): rich text, another Word document, or a web page. */
async function chunkFindings(data: Uint8Array, depth: number, budget: { left: number }): Promise<Finding[]> {
  if (depth >= MAX_NESTING) return ["unreadable"];
  if (/^\s*\{\\rtf/.test(head(data, 64))) return findings(data.subarray(data.indexOf(0x7b)), "imported.rtf");
  if (zipEntries(data)) return (await inspectZip(data, "docx", depth + 1, budget)).filter((f) => f !== "mismatch");
  // A web page, on its own or as an MHT with its parts packed in base64 or quoted-printable.
  const page = latin1(data);
  const parts = mailParts(page);
  if (!parts) return ["unreadable"];
  const texts = [page];
  for (const part of parts) {
    const encoding = /^content-transfer-encoding:\s*(base64|quoted-printable)/im.exec(part.head)?.[1].toLowerCase();
    const unpacked = encoding ? mailBytes(part.body, encoding) : null;
    if (unpacked) texts.push(latin1(unpacked));
  }
  const found: Finding[] = [];
  if (texts.some((text) => /editdata\.mso/i.test(text))) found.push("macros");
  // Anything it names on another computer counts, a link included: Word fetches a page's pictures and frames as
  // it imports it, and a link can't be told apart from those here.
  for (const text of texts) {
    for (const m of text.matchAll(PAGE_ADDRESS)) if (isOtherComputer(xmlPlain(m[1] ?? m[2] ?? m[3] ?? m[4]))) found.push("template");
  }
  return found;
}

/**
 * An Office document saved as XML, which opens in Word or Excel, held to the rules its zip form is as far as
 * one file carries them. Any other XML is only data.
 */
async function inspectOfficeXml(bytes: Uint8Array): Promise<Finding[]> {
  const text = textOf(bytes);
  if (!/<\?mso-application\b/i.test(text)) return [];
  const found: Finding[] = [];
  // It can carry a macro project as any Word file can.
  if (/vbaProject|vbaData|macrosPresent\s*=\s*["']yes|editdata\.mso/i.test(xmlPlain(text))) found.push("macros");
  // A whole package in one file keeps its relationships as the zip does, and Word 2003's own XML names its template itself.
  const relationships = relationshipTags(text);
  if (!relationships) found.push("unreadable");
  for (const relationship of relationships ?? []) found.push(...relationshipFindings(relationship));
  for (const m of text.matchAll(/<(?:[\w.-]{1,64}:)?attachedTemplate\b([^<>]*)/gi)) {
    if (attributeValues(m[1], "val").some(isElsewhere)) found.push("template");
  }
  // Its parts travel inside it in base64: one named as a program, or an older Office file, which is how an
  // embedded object or a packaged program is kept, is checked as it would be in the zip.
  for (const m of text.matchAll(/<(?:[\w.-]{1,64}:)?part\b([^<>]*)/gi)) {
    if (attributeValues(m[1], "name").some(isProgramName)) found.push("program");
  }
  const budget = { left: MAX_OBJECTS_READ };
  for (const m of text.matchAll(/<(?:[\w.-]{1,64}:)?binaryData\b[^<>]*>([^<]*)/gi)) {
    // An older Office file starts 0M8R4KGx in base64.
    if (!/^\s*0M8R4KGx/.test(m[1])) continue;
    const data = budget.left > 0 ? mailBytes(m[1], "base64") : null;
    if (!data) {
      found.push("unreadable");
      continue;
    }
    budget.left -= data.length;
    if (namesProgram(data)) found.push("program");
    found.push(...(await inspectOle(data, "", 1, budget)).filter((f) => f !== "mismatch"));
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
  }
  return found;
}

/** The objects a presentation carries inside its main stream, each unpacked. Null for one that can't be opened. */
async function presentationObjects(deck: Uint8Array, budget: { left: number }): Promise<(Uint8Array | null)[]> {
  const objects: (Uint8Array | null)[] = [];
  // Records inside records: a kind and a length each, and the ones marked 0xF hold more records.
  const walk = async (from: number, end: number, depth: number): Promise<void> => {
    for (let at = from; at + 8 <= end;) {
      const stop = Math.min(end, at + 8 + u32(deck, at + 4));
      if (u16(deck, at + 2) === 0x1011) {
        const body = deck.subarray(at + 8, stop);
        // Packed when its first number says so: then four bytes of length, and the object deflated.
        const packed = (u16(deck, at) >> 4) === 1;
        const object = budget.left <= 0 ? null : packed ? await inflate(body.subarray(4), "deflate", budget.left) : body;
        if (object) budget.left -= object.length;
        objects.push(object && object.length < MAX_OBJECT_READ ? object : null);
      } else if ((deck[at] & 0x0f) === 0x0f && depth < 32) {
        await walk(at + 8, stop, depth + 1);
      }
      at = stop;
    }
  };
  await walk(0, deck.length, 0);
  return objects;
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
  for (const entry of named("\u0001Ole10Native")) {
    const object = whole(entry);
    if (object && namesProgram(object)) found.push("program");
  }
  // A presentation keeps its objects inside its main stream, packed. Each is a container of its own.
  for (const entry of named("PowerPoint Document")) {
    const deck = whole(entry, MAX_OBJECTS_READ);
    for (const object of deck ? await presentationObjects(deck, budget) : []) {
      if (!object) found.push("unreadable");
      else if (matchesAt(object, OLE, 0)) found.push(...(await inspectOle(object, "", depth + 1, budget)).filter((f) => f !== "mismatch"));
      else if (namesProgram(object)) found.push("program");
    }
  }

  if (ending === "msg") {
    // An Outlook message keeps each attachment in a storage of its own, with its name and its bytes as streams.
    // Only those names are read: a subject or an address that ends like a program's name is not an attachment.
    const inAttachment = (e: OleEntry) => /^__attach_version1\.0_#/i.test(file.entries[e.parent]?.name ?? "");
    for (const entry of streams.filter((e) => inAttachment(e) && /^__substg1\.0_370[47]001[EF]$/i.test(e.name))) {
      const got = file.read(entry, 2048);
      if (!got) continue;
      const name = /F$/i.test(entry.name) ? new TextDecoder("utf-16le").decode(got.data) : latin1(got.data);
      // eslint-disable-next-line no-control-regex
      const plain = name.replace(/\u0000+$/, "");
      if (isProgramName(plain)) found.push("program");
      // A message attached to the message is opened too: its attachments are held to the same rules.
      if (/\.(msg|eml)$/i.test(plain.trim())) {
        const data = streams.find((e) => e.parent === entry.parent && /^__substg1\.0_37010102$/i.test(e.name));
        const inner = data ? whole(data) : null;
        if (inner) found.push(...(await inspectMail(inner, depth + 1, budget)));
      }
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

/** Whether what passes for a stream's bytes holds whole objects ("12 0 obj", "endobj"): then it is not image data, and is read. */
function holdsObjects(bytes: Uint8Array, start: number, stop: number): boolean {
  for (let at = find(bytes, OBJ, start, stop); at >= 0; at = find(bytes, OBJ, at + 1, stop)) {
    if (at >= 3 && bytes[at - 3] === 0x65 && bytes[at - 2] === 0x6e && bytes[at - 1] === 0x64) return true;
    if (at >= 2 && PDF_SPACE.has(bytes[at - 1]) && bytes[at - 2] >= 0x30 && bytes[at - 2] <= 0x39) return true;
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

// What a reader may unpack a stream with. Only FlateDecode (Fl for short) is unpacked here.
const PDF_FILTERS = new Set([
  "FlateDecode", "Fl", "ASCIIHexDecode", "AHx", "ASCII85Decode", "A85", "LZWDecode", "LZW", "RunLengthDecode", "RL",
  "CCITTFaxDecode", "CCF", "JBIG2Decode", "DCTDecode", "DCT", "JPXDecode", "Crypt",
]);

/**
 * How many times packed objects are deflated, by every /Filter between `from` and their stream, so one put
 * there to mislead is counted too. Null when one asks for a filter that isn't unpacked here, or they disagree.
 */
function pdfInflations(bytes: Uint8Array, from: number, stream: number): number | null {
  const text = latin1(bytes.subarray(from, stream)).replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  let times: number | undefined;
  for (const m of text.matchAll(/\/Filter(?![^\s/[\]<>(){}%])\s*(\[[^\]]*\]|\/[^\s/[\]<>(){}%]*|\d+\s+\d+\s+R)?/g)) {
    const value = m[1];
    if (value === undefined) continue;
    const names = [...value.matchAll(/\/([^\s/[\]<>(){}%]*)/g)].map((n) => n[1]);
    // Kept in another object, or a list with more than names in it: can't be followed here.
    if (/^\d/.test(value) || (value.startsWith("[") && value.slice(1, -1).replace(/\/[^\s/[\]<>(){}%]*/g, "").trim())) return null;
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
          objects = unpacked >= PDF_UNPACK_LIMIT ? null : await inflateStream(objects, PDF_UNPACK_LIMIT - unpacked);
          if (objects) unpacked += objects.length;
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
  // An attachment named as a program. A message attached as plain text has its headers in this text too.
  const found: Finding[] = emailPartNames(message).some(isProgramName) ? ["program"] : [];
  const parts = mailParts(message);
  if (!parts) return [...found, "unreadable"];
  // A message attached in base64 or quoted-printable hides its own attachments' names until it is unpacked.
  let left = MAX_OBJECTS_READ;
  for (const part of parts) {
    const encoding = /^content-transfer-encoding:\s*(base64|quoted-printable)/im.exec(part.head)?.[1].toLowerCase();
    const isMail = /^content-type:\s*(?:message\/|application\/vnd\.ms-outlook)/im.test(part.head) ||
      emailPartNames(part.head).some((name) => /\.(eml|msg)$/i.test(name.trim()));
    found.push(...unnamedAttachments(part.head, part.body, encoding));
    if (!encoding || !isMail) continue;
    const inner = part.body.length <= left ? mailBytes(part.body, encoding) : null;
    if (!inner) {
      found.push("unreadable");
      continue;
    }
    left -= part.body.length;
    found.push(...(await inspectMail(inner, depth + 1, budget)));
  }
  return found;
}

// Windows drops dots and spaces from the end of a name, so they don't hide what it ends in.
const isProgramName = (name: string) => PROGRAM.test(name.trim().replace(/[. ]+$/, ""));

const isLetter = (b: number | undefined) => b !== undefined && ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a));

/**
 * The text of the rich text group open at `from`, as Word reads it: control words left out, \\, \{, \},
 * \'hh and \uN read as the characters they stand for, and the groups inside joined on. Each `word` inside
 * (another field or template) starts a new piece, after a zero. Also where the group ends, so it is read once.
 */
function rtfText(bytes: Uint8Array, from: number, word: string): { text: string; end: number } {
  let text = "";
  // How many characters stand in after each \uN, which each group sets for itself.
  const skips = [1];
  let skip = 0;
  const add = (char: string) => {
    if (skip > 0) skip--;
    else text += char;
  };
  let i = from;
  for (; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x7b) {
      skips.push(skips[skips.length - 1]);
    } else if (b === 0x7d) {
      skips.pop();
      if (skips.length === 0) break;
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
        text += String.fromCharCode(value & 0xffff);
        skip = skips[skips.length - 1];
      } else if (name === "uc" && value !== undefined) {
        skips[skips.length - 1] = value;
      } else if (name === "bin" && value !== undefined) {
        // Raw bytes, which may be braces that don't count.
        i += Math.max(0, value);
      } else if (name === word) {
        text += "\0";
      }
    } else {
      if (bytes[i + 1] === 0x5c || bytes[i + 1] === 0x7b || bytes[i + 1] === 0x7d) add(String.fromCharCode(bytes[i + 1]));
      i++;
    }
  }
  return { text, end: i };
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
    const read = rtfText(bytes, at + RTF_FIELD.length, "fldinst");
    end = read.end;
    for (const instruction of read.text.split("\0")) {
      const [name = "", ...args] = instruction.replace(/\s+/g, " ").trim().slice(0, 4096).match(/"[^"]*"?|[^\s"]+/g) ?? [];
      const field = name.toLowerCase();
      if (field === "dde" || field === "ddeauto") return true;
      const fetches = FETCHING_FIELDS[field];
      // Backslashes are doubled again for the field, so however many an address starts with, it is another computer's.
      if (fetches && args.slice(0, 6).some((arg) => fetches(arg.replace(/^"|"$/g, "").replace(/^\\{2,}/, "\\\\")))) return true;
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

/** Everything wrong with a file, whatever the organisation has switched off. */
async function findings(bytes: Uint8Array, fileName: string): Promise<Finding[]> {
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
      return inspectZip(bytes, ending);
    case "doc":
    case "xls":
    case "ppt":
    case "vsd":
    case "mpp":
    case "msg":
      return inspectOle(bytes, ending);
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
      return inspectMail(bytes, 0);
    case "xml":
      if (!looksLikeText(bytes)) return ["mismatch"];
      // XML that says it is an Office document opens in Word or Excel.
      return inspectOfficeXml(bytes);
    default:
      // Text, CSV, Markdown, JSON and XML: anything, as long as it is text.
      return unless(looksLikeText(bytes));
  }
}

/**
 * A file that isn't the kind its name says, checked as the kind it starts like too. Word opens rich text or an
 * older document under any of its names, so with "contents" switched off the other checks still hold.
 */
async function asWhatItIs(bytes: Uint8Array): Promise<Finding[]> {
  const kinds = [
    ...(head(bytes, 5).startsWith("{\\rtf") ? ["rtf"] : []),
    ...(find(bytes, PDF_START, 0, Math.min(bytes.length, 1024)) >= 0 ? ["pdf"] : []),
    ...(matchesAt(bytes, OLE, 0) ? ["doc"] : []),
    ...(matchesAt(bytes, PK_FILE, 0) ? ["docx", "xlsx", "pptx", "vsdx", "odt"] : []),
    ...(/<\?mso-application\b/i.test(textOf(bytes.subarray(0, 4096))) ? ["xml"] : []),
  ];
  const found: Finding[] = [];
  for (const kind of kinds) {
    const own = await findings(bytes, `file.${kind}`);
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
