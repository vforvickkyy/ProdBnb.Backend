/**
 * Booking codes (HKB-7Q4M9KX). The database makes them (public.booking_code_for, with a secret key
 * kept in Vault); this file only reads them: it cleans up what a person typed or scanned, checks the
 * check character, and tells a code apart from a plain booking number ("#42", which only the team
 * sees).
 *
 * Crockford base32: 0-9 and A-Z without I, L, O and U. When typing, I and L count as 1 and O as 0, so
 * a code read over the phone still works.
 */
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The check character for a code body: odd weights 1, 3, 5 ... (mod 32), as in the database. */
export function checkCharacter(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const v = CODE_ALPHABET.indexOf(body[i]!);
    if (v < 0) throw new Error(`Not a code character: ${body[i]}`);
    sum += v * (2 * (i + 1) - 1);
  }
  return CODE_ALPHABET[sum % 32]!;
}

/** Upper case, typing look-alikes fixed (I/L -> 1, O -> 0), spaces and dashes inside the code dropped. */
function cleanCore(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

export type BookingLookup =
  | { kind: "code"; core: string }
  | { kind: "number"; number: number }
  | { kind: "id"; id: string }
  | { kind: "invalid"; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What someone typed into a "booking" box: a full code ("HKB-7Q4M9KX", "hkb 7q4m9kx"), the code
 * without its prefix ("7Q4M9KX"), a scanned pass link (".../v/HKB-7Q4M9KX?k=..."), a team booking
 * number ("#42", "42"), or a booking id.
 */
export function parseBookingLookup(input: string, options: { allowNumber?: boolean } = {}): BookingLookup {
  let raw = input.trim();
  if (!raw) return { kind: "invalid", reason: "Type a booking code." };
  if (UUID.test(raw)) return { kind: "id", id: raw.toLowerCase() };

  const link = raw.match(/\/v\/([A-Za-z0-9-]+)/);
  if (link) raw = link[1]!;

  if (options.allowNumber) {
    const n = raw.match(/^#?\s*(\d{1,12})$/);
    if (n) return { kind: "number", number: Number(n[1]) };
  }

  // Drop a letters-only prefix before a dash or space ("HKB-", "hkb ").
  const parts = raw.split(/[\s-]+/).filter(Boolean);
  if (parts.length > 1 && /^[A-Za-z]{1,6}$/.test(parts[0]!)) parts.shift();
  const core = cleanCore(parts.join(""));
  if (!/^[0-9A-Z]+$/.test(core) || [...core].some((c) => !CODE_ALPHABET.includes(c))) {
    return { kind: "invalid", reason: "That doesn't look like a booking code." };
  }
  if (core.length !== 7 && core.length !== 9) {
    return { kind: "invalid", reason: "A booking code has 7 or 9 characters after the dash." };
  }
  const body = core.slice(0, -1);
  if (checkCharacter(body) !== core.slice(-1)) {
    return { kind: "invalid", reason: "That code has a typo: check each character." };
  }
  return { kind: "code", core };
}

/** "HKB-7Q4M9KX" -> "7Q4M9KX". */
export function codeCore(code: string): string {
  const i = code.indexOf("-");
  return i >= 0 ? code.slice(i + 1) : code;
}
