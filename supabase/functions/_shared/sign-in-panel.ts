// What the Windows app's sign-in card shows beside its form, for the organisation (Settings, Organisation): Docket's
// monster, nothing (the form alone), or the organisation's own image. An image is placed by where its middle is
// (x and y, from 0 to 1 across the image) and how far it is zoomed (1 just covers the panel), so it suits any size
// of window. The image itself is kept apart (organisation_sign_in_images) and read on its own; the setting names it
// by its SHA-256, so the app fetches it only when it has changed. Free of the database, so the tests run this file.

export const SIGN_IN_PANELS = ["monster", "none", "image"] as const;
export type SignInPanelKind = (typeof SIGN_IN_PANELS)[number];

export type SignInPanel = { panel: SignInPanelKind; x: number; y: number; zoom: number; image: string | null };

export const DEFAULT_SIGN_IN: SignInPanel = { panel: "monster", x: 0.5, y: 0.5, zoom: 1, image: null };

// Zoomed out, a wide logo can sit whole in a tall panel; zoomed in, a corner of a photo can fill it.
export const MIN_ZOOM = 0.1, MAX_ZOOM = 4;

// The app shrinks an image to at most 1600 pixels a side before it sends it, so this is room to spare.
export const MAX_IMAGE_BYTES = 1_500_000;
const MAX_SIDE = 4096, MIN_SIDE = 16;

const HASH = /^[0-9a-f]{64}$/;

const inRange = (n: unknown, lo: number, hi: number): n is number => typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi;

/** The setting as kept: anything odd in it is Docket's own. */
export function storedSignIn(raw: unknown): SignInPanel {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SIGN_IN };
  const r = raw as Record<string, unknown>;
  const panel = (SIGN_IN_PANELS as readonly unknown[]).includes(r.panel) ? r.panel as SignInPanelKind : "monster";
  const image = typeof r.image === "string" && HASH.test(r.image) ? r.image : null;
  return {
    // An image setting with no image kept is the monster.
    panel: panel === "image" && !image ? "monster" : panel,
    x: inRange(r.x, 0, 1) ? r.x : 0.5,
    y: inRange(r.y, 0, 1) ? r.y : 0.5,
    zoom: inRange(r.zoom, MIN_ZOOM, MAX_ZOOM) ? r.zoom : 1,
    image,
  };
}

/**
 * The setting sent to be saved. `image` is the hash of the image it will use: the one just sent, or the one kept.
 * An image panel needs one.
 */
export function parseSignIn(raw: unknown, image: string | null): { ok: true; signIn: SignInPanel } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The sign-in panel must be an object." };
  const r = raw as Record<string, unknown>;
  if (!(SIGN_IN_PANELS as readonly unknown[]).includes(r.panel)) return { ok: false, error: "The sign-in panel must be monster, none or image." };
  const x = r.x ?? 0.5, y = r.y ?? 0.5, zoom = r.zoom ?? 1;
  if (!inRange(x, 0, 1) || !inRange(y, 0, 1)) return { ok: false, error: "The image's position must be between 0 and 1." };
  if (!inRange(zoom, MIN_ZOOM, MAX_ZOOM)) return { ok: false, error: `The image's zoom must be between ${MIN_ZOOM} and ${MAX_ZOOM}.` };
  const panel = r.panel as SignInPanelKind;
  if (panel === "image" && !image) return { ok: false, error: "Choose an image for the sign-in panel." };
  return { ok: true, signIn: { panel, x, y, zoom, image } };
}

/**
 * An image sent as base64: a PNG or JPEG of sensible size, read by its own bytes, never by what it says it is.
 * Gives the bytes and its kind; the caller hashes them.
 */
export function parseSignInImage(raw: unknown):
  | { ok: true; bytes: Uint8Array; mime: "image/png" | "image/jpeg"; width: number; height: number }
  | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, error: "The image must be sent as base64." };
  // Base64 is four characters for three bytes; anything past the limit is refused before it is decoded.
  if (raw.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) return { ok: false, error: "The image is too large. Use one under 1.5 MB." };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return { ok: false, error: "The image must be sent as base64." };
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  } catch {
    return { ok: false, error: "The image must be sent as base64." };
  }
  if (bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: "The image is too large. Use one under 1.5 MB." };
  const size = pngSize(bytes) ?? jpegSize(bytes);
  if (!size) return { ok: false, error: "The image must be a PNG or JPEG." };
  const { width, height, mime } = size;
  if (width < MIN_SIDE || height < MIN_SIDE || width > MAX_SIDE || height > MAX_SIDE) {
    return { ok: false, error: `The image must be between ${MIN_SIDE} and ${MAX_SIDE} pixels a side.` };
  }
  return { ok: true, bytes, mime, width, height };
}

/** The image's SHA-256, as the app works it out too: lower-case hex. */
export async function imageHash(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// A PNG's size, from its header chunk, which must come first.
function pngSize(b: Uint8Array) {
  if (b.length < 33 || PNG.some((v, i) => b[i] !== v)) return null;
  if (String.fromCharCode(b[12], b[13], b[14], b[15]) !== "IHDR") return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20), mime: "image/png" as const };
}

// A JPEG's size, from its first frame header, stepping over the segments before it.
function jpegSize(b: Uint8Array) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    // Padding, and markers that stand alone.
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = view.getUint16(at + 2);
    if (length < 2) return null;
    // Every start of frame but the huffman, arithmetic and restart tables that share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > b.length) return null;
      return { height: view.getUint16(at + 5), width: view.getUint16(at + 7), mime: "image/jpeg" as const };
    }
    at += 2 + length;
  }
  return null;
}
