// The organisation's accent colour, #RRGGBB in capitals, or null for Docket's blue. The Windows app makes any colour
// readable itself, so only its shape is checked here. Free of the database, so the tests run this file.

const HEX = /^#[0-9A-F]{6}$/;

/** The colour as kept: null for anything that isn't one. */
export function storedAccent(raw: unknown): string | null {
  return typeof raw === "string" && HEX.test(raw) ? raw : null;
}

/** The colour sent to be saved: "#0f6cbd" or "0F6CBD" kept as "#0F6CBD"; null or "" for Docket's blue. */
export function parseAccent(raw: unknown): { ok: true; accent: string | null } | { ok: false; error: string } {
  if (raw === null || raw === "") return { ok: true, accent: null };
  if (typeof raw !== "string") return { ok: false, error: "The accent colour must be text, as #0F6CBD." };
  const trimmed = raw.trim();
  const hex = (trimmed.startsWith("#") ? trimmed : `#${trimmed}`).toUpperCase();
  if (!HEX.test(hex)) return { ok: false, error: "The accent colour must be # and six hex digits, as #0F6CBD." };
  return { ok: true, accent: hex };
}
