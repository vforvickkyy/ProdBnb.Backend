/**
 * Reads a search sentence the way a person means it -- "court room in Chandigarh", "warehouses under 5000",
 * "best villas", "podcast studio near me" -- and turns it into search filters.
 *
 * Pure and synchronous: it only needs the vocabulary (space types with their synonyms, and known places),
 * which `smartSearch.ts` loads and caches. No AI, no network: a few string passes over a short sentence.
 *
 * What it understands:
 *   - a space type, by its name or any synonym, with or without spaces ("courtroom" = "court room"),
 *     singular or plural ("villas"), and small typos ("warehose");
 *   - a place, after "in / at / near / around" or anywhere when it is a known place ("chandigarh villas"),
 *     also with small typos ("chandigrah"); an unknown place after "in" is passed on for Google to find;
 *   - "near me" (the app sends the person's position);
 *   - a budget: "under 5000", "below ₹5k", "max 1.5 lakh", "₹3000", "upto rs 2,000", "above 10000",
 *     "between 2000 and 5000" -- compared with the listing's starting price, whatever its unit;
 *   - crew size: "for 50 people", "30 crew", "20 pax";
 *   - order words: "best / top / popular" (most relevant), "cheap / cheapest / affordable" (lowest price),
 *     "newest / latest", "nearest / closest";
 *   - everything else is kept as words to look for in listing titles, areas and descriptions.
 */

export interface VocabSpaceType {
  id: string;
  name: string;
  synonyms: string[];
}

export interface VocabPlace {
  name: string;
  aliases: string[];
  latitude: number;
  longitude: number;
  radius_km: number;
  listing_count?: number;
}

export interface Vocabulary {
  spaceTypes: VocabSpaceType[];
  places: VocabPlace[];
}

export type ParsedSort = "relevant" | "price_asc" | "price_desc" | "newest" | "nearest";

export interface ParsedQuery {
  /** The sentence as typed, trimmed. */
  text: string;
  spaceTypes: { id: string; name: string; matched: string }[];
  /** A known place (with how wide its area is). */
  place: VocabPlace | null;
  /** Words after "in / at / near" that aren't a known place: the caller may ask Google for them. */
  placeText: string | null;
  nearMe: boolean;
  /** Rupees (whole), not paise. */
  budgetMax: number | null;
  budgetMin: number | null;
  capacityMin: number | null;
  sort: ParsedSort | null;
  /** What is left to look for in the listing's own words, or null. */
  keywords: string | null;
}

// ---------------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------------

/** Words that carry no meaning for search on their own. */
const FILLER = new Set([
  "a", "an", "the", "for", "with", "and", "or", "of", "to", "on", "my", "me", "i", "we", "our", "us",
  "show", "find", "search", "need", "want", "looking", "look", "get", "some", "any", "please", "available",
  "location", "locations", "place", "places", "space", "spaces", "venue", "venues", "property", "properties",
  "shoot", "shoots", "shooting", "film", "filming", "photoshoot", "rent", "rental", "hire", "book", "booking",
  "like", "type", "kind", "good", "nice", "great", "options", "option", "list", "is", "are", "that", "which",
  "in", "at", "near", "around", "nearby", "inside", "within",
]);

const SORT_WORDS: Record<string, ParsedSort> = {
  best: "relevant",
  top: "relevant",
  popular: "relevant",
  recommended: "relevant",
  famous: "relevant",
  cheap: "price_asc",
  cheapest: "price_asc",
  affordable: "price_asc",
  budget: "price_asc",
  economical: "price_asc",
  lowest: "price_asc",
  expensive: "price_desc",
  costliest: "price_desc",
  premium: "price_desc",
  newest: "newest",
  latest: "newest",
  new: "newest",
  nearest: "nearest",
  closest: "nearest",
};

const PLACE_PREPOSITIONS = ["in", "at", "near", "around", "inside", "nearby"];

/** Lowercase, ₹ / rs / inr spelled one way, punctuation out (keeping digits, dots inside numbers, commas in numbers). */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // café -> cafe
    .replace(/₹/g, " rs ")
    .replace(/\b(inr|rupees?|rs\.?)(?=\s|\d|$)/g, " rs ")
    .replace(/(\d),(?=\d)/g, "$1") // 5,000 -> 5000
    .replace(/[^a-z0-9.\s/-]/g, " ")
    .replace(/(^|\s)[./-]+|[./-]+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "villas" -> "villa", "warehouses" -> "warehouse", "factories" -> "factory", "glass" stays. */
export function singular(word: string): string {
  if (word.length <= 3) return word;
  if (/ies$/.test(word) && word.length > 4) return word.slice(0, -3) + "y";
  if (/(ses|xes|zes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (/ss$/.test(word) || /us$/.test(word) || /is$/.test(word)) return word;
  if (word.endsWith("s")) return word.slice(0, -1);
  return word;
}

/** The form two phrases are compared in: singular words, no spaces or dashes ("Court rooms" -> "courtroom"). */
export function compact(phrase: string): string {
  return normalise(phrase)
    .split(/[\s/-]+/)
    .filter(Boolean)
    .map(singular)
    .join("");
}

/** Edit distance (a swap of two neighbouring letters counts as one), stopping early once it passes `max`. */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prevPrev: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prevPrev[j - 2]! + 1);
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

/** How many typos a word of this length may have and still count. */
function typoAllowance(length: number): number {
  if (length >= 9) return 2;
  if (length >= 5) return 1;
  return 0;
}

// ---------------------------------------------------------------------------------------------------
// Vocabulary index
// ---------------------------------------------------------------------------------------------------

interface Entry<T> {
  key: string; // compact form
  words: number; // how many words the phrase has
  value: T;
  label: string;
}

export interface VocabIndex {
  types: Entry<VocabSpaceType>[];
  places: Entry<VocabPlace>[];
  maxTypeWords: number;
  maxPlaceWords: number;
}

function wordCount(phrase: string): number {
  return normalise(phrase).split(/[\s/-]+/).filter(Boolean).length;
}

export function buildIndex(vocab: Vocabulary): VocabIndex {
  const types: Entry<VocabSpaceType>[] = [];
  for (const t of vocab.spaceTypes) {
    // "School / classroom" also answers to "school" and "classroom".
    const parts = t.name.includes("/") ? t.name.split("/").map((s) => s.trim()) : [];
    for (const phrase of [t.name, ...parts, ...t.synonyms]) {
      const key = compact(phrase);
      if (key.length < 2) continue;
      types.push({ key, words: wordCount(phrase), value: t, label: phrase });
    }
  }
  const places: Entry<VocabPlace>[] = [];
  for (const p of vocab.places) {
    for (const phrase of [p.name, ...p.aliases]) {
      const key = compact(phrase);
      if (key.length < 2) continue;
      places.push({ key, words: wordCount(phrase), value: p, label: phrase });
    }
  }
  return {
    types,
    places,
    maxTypeWords: Math.max(1, ...types.map((e) => e.words)) + 1, // +1: "court room" typed as "court rooms set"
    maxPlaceWords: Math.max(1, ...places.map((e) => e.words)),
  };
}

/** Finds the entry a run of words names: exact (compact form) first, then within a small typo allowance. */
function lookup<T>(entries: Entry<T>[], words: string[], fuzzy: boolean): Entry<T> | null {
  const key = words.map(singular).join("");
  if (key.length < 2) return null;
  const exact = entries.find((e) => e.key === key);
  if (exact) return exact;
  if (!fuzzy) return null;
  const allowed = typoAllowance(key.length);
  if (allowed === 0) return null;
  let best: Entry<T> | null = null;
  let bestDistance = allowed + 1;
  for (const e of entries) {
    if (e.key.length < 5) continue; // short words ("bar", "pub") only match exactly
    const d = editDistance(key, e.key, allowed);
    if (d < bestDistance) {
      best = e;
      bestDistance = d;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------------

function toRupees(amount: string, unit: string | undefined): number | null {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const u = (unit ?? "").trim();
  let value = n;
  if (u === "k" || u === "thousand") value = n * 1_000;
  else if (u === "l" || u === "lakh" || u === "lakhs" || u === "lac" || u === "lacs") value = n * 100_000;
  else if (u === "cr" || u === "crore") value = n * 10_000_000;
  const rounded = Math.round(value);
  return rounded > 0 && rounded <= 10_000_000 ? rounded : null;
}

const AMOUNT = String.raw`(?:rs\s*)?(\d+(?:\.\d+)?)\s*(k|thousand|lakhs?|lacs?|l|cr|crore)?\b(?:\s*rs)?`;

/** Takes the budget out of the sentence. Returns what's left. */
function takeBudget(text: string, out: ParsedQuery): string {
  const patterns: { re: RegExp; apply: (m: RegExpMatchArray) => boolean }[] = [
    {
      re: new RegExp(String.raw`\b(?:between|from)\s+${AMOUNT}\s*(?:and|to|-)\s*${AMOUNT}`),
      apply: (m) => {
        const lo = toRupees(m[1]!, m[2]);
        const hi = toRupees(m[3]!, m[4] ?? m[2]);
        if (lo === null || hi === null) return false;
        out.budgetMin = Math.min(lo, hi);
        out.budgetMax = Math.max(lo, hi);
        return true;
      },
    },
    {
      re: new RegExp(String.raw`\b(?:under|below|less than|lower than|upto|up to|max(?:imum)?|within|budget(?: of)?|not more than|cheaper than|<)\s*${AMOUNT}`),
      apply: (m) => {
        const v = toRupees(m[1]!, m[2]);
        if (v === null) return false;
        out.budgetMax = v;
        return true;
      },
    },
    {
      re: new RegExp(String.raw`\b(?:above|over|more than|min(?:imum)?|at least|starting|>)\s*${AMOUNT}`),
      apply: (m) => {
        const v = toRupees(m[1]!, m[2]);
        if (v === null) return false;
        out.budgetMin = v;
        return true;
      },
    },
    {
      // "rs 3000", "3000 rs", "5k" -- a price on its own means "up to".
      re: /(?:\brs\s*(\d+(?:\.\d+)?)\s*(k|thousand|lakhs?|lacs?|l|cr|crore)?\b|\b(\d+(?:\.\d+)?)\s*(k|thousand|lakhs?|lacs?|cr|crore)\b|\b(\d+(?:\.\d+)?)\s*rs\b)/,
      apply: (m) => {
        const v = m[1] !== undefined ? toRupees(m[1], m[2]) : m[3] !== undefined ? toRupees(m[3], m[4]) : toRupees(m[5]!, undefined);
        if (v === null) return false;
        out.budgetMax = v;
        return true;
      },
    },
  ];
  let rest = text;
  for (const p of patterns) {
    const m = rest.match(p.re);
    if (m && p.apply(m)) {
      rest = rest.replace(m[0], " ");
      // "per day / per hour / a day" after a price says nothing more: the budget is the starting price.
      rest = rest.replace(/\b(?:per|a|\/)\s*(?:day|hour|hr|shift|night)\b|\bdaily\b|\bhourly\b/g, " ");
      break;
    }
  }
  return rest;
}

/** "for 50 people", "30 crew", "20 pax" -> capacity. */
function takeCapacity(text: string, out: ParsedQuery): string {
  const m = text.match(/\b(?:for\s+)?(\d{1,4})\s*(?:\+\s*)?(?:people|persons?|pax|crew|members?|guests?|heads?)\b/);
  if (!m) return text;
  const n = Number(m[1]);
  if (n > 0 && n <= 5000) out.capacityMin = n;
  return text.replace(m[0], " ");
}

function takeNearMe(text: string, out: ParsedQuery): string {
  const re = /\b(?:near|around|close to|nearby)\s+(?:me|my location|here|my place)\b|\bnearby\s*$/;
  if (!re.test(text)) return text;
  out.nearMe = true;
  return text.replace(re, " ");
}

/**
 * Finds space types and places in a list of words, longest phrases first, and returns the words
 * nobody claimed. Places are looked for first only after a place word ("in", "at", "near"); a known
 * place anywhere else is picked up too ("chandigarh villas").
 */
function takeTypesAndPlaces(words: string[], index: VocabIndex, out: ParsedQuery): string[] {
  const claimed = new Array<boolean>(words.length).fill(false);

  const claim = (from: number, to: number) => {
    for (let i = from; i < to; i++) claimed[i] = true;
  };

  const scan = <T>(
    entries: Entry<T>[],
    maxWords: number,
    fuzzy: boolean,
    onMatch: (e: Entry<T>, from: number, to: number) => boolean,
    range: [number, number] = [0, words.length]
  ) => {
    for (let n = Math.min(maxWords, range[1] - range[0]); n >= 1; n--) {
      for (let i = range[0]; i + n <= range[1]; i++) {
        if (claimed.slice(i, i + n).some(Boolean)) continue;
        const run = words.slice(i, i + n);
        if (n === 1 && (FILLER.has(run[0]!) || SORT_WORDS[run[0]!] || /^\d/.test(run[0]!))) continue;
        // A phrase holding a filler word ("film city", "shooting floor") must match exactly.
        const hasFiller = run.some((w) => FILLER.has(w));
        const e = lookup(entries, run, fuzzy && !hasFiller);
        if (e && onMatch(e, i, i + n)) claim(i, i + n);
      }
    }
  };

  // 1. Places after "in / at / near ...": the words up to the end (or the next place word).
  const prepAt = words.findIndex((w, i) => PLACE_PREPOSITIONS.includes(w) && i < words.length - 1);
  if (prepAt >= 0) {
    const end = words.length;
    scan(index.places, index.maxPlaceWords, true, (e) => {
      if (out.place) return false;
      out.place = e.value;
      return true;
    }, [prepAt + 1, end]);
  }

  // 2. Space types, exact first (so "bar" doesn't steal a typo-matched longer word), then with typos.
  const onType = (e: Entry<VocabSpaceType>, from: number, to: number) => {
    if (out.spaceTypes.some((t) => t.id === e.value.id)) return true;
    out.spaceTypes.push({ id: e.value.id, name: e.value.name, matched: words.slice(from, to).join(" ") });
    return true;
  };
  scan(index.types, index.maxTypeWords, false, onType);
  scan(index.types, 2, true, onType);

  // 3. A known place named anywhere ("chandigarh villas"), exact or with a typo.
  if (!out.place) {
    scan(index.places, index.maxPlaceWords, true, (e) => {
      if (out.place) return false;
      out.place = e.value;
      return true;
    });
  }

  // 4. Words after "in / at / near" nobody understood are a place for Google ("in dharampur").
  if (!out.place && prepAt >= 0) {
    const tail = words.slice(prepAt + 1).filter((w, k) => !claimed[prepAt + 1 + k] && !FILLER.has(w) && !SORT_WORDS[w]);
    if (tail.length > 0 && tail.length <= 4 && tail.every((w) => /^[a-z][a-z.-]*$/.test(w))) {
      out.placeText = tail.join(" ");
      for (let i = prepAt + 1; i < words.length; i++) if (tail.includes(words[i]!)) claimed[i] = true;
    }
  }

  return words.filter((_, i) => !claimed[i]);
}

export function parseQuery(input: string, index: VocabIndex): ParsedQuery {
  const out: ParsedQuery = {
    text: input.trim(),
    spaceTypes: [],
    place: null,
    placeText: null,
    nearMe: false,
    budgetMax: null,
    budgetMin: null,
    capacityMin: null,
    sort: null,
    keywords: null,
  };

  let text = normalise(input);
  text = takeBudget(text, out);
  text = takeCapacity(text, out);
  text = takeNearMe(text, out);

  // Order words. "budget" only counts as one when no amount was given ("budget villas").
  const words = text.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const w of words) {
    const sort = SORT_WORDS[w];
    if (sort && !(w === "budget" && out.budgetMax !== null)) {
      out.sort ??= sort;
      continue;
    }
    kept.push(w);
  }
  // "price low to high" / "low price"
  const joined = kept.join(" ");
  let rest = kept;
  if (/\b(?:low(?:est)? (?:to high )?price|price low to high|low cost|less price)\b/.test(joined)) {
    out.sort ??= "price_asc";
    rest = joined.replace(/\b(?:low(?:est)? (?:to high )?price|price low to high|low cost|less price)\b/, " ").split(/\s+/).filter(Boolean);
  }

  const left = takeTypesAndPlaces(rest, index, out);
  const keywords = left.filter((w) => !FILLER.has(w) && !/^[.\-/]+$/.test(w) && !/^\d+$/.test(w));
  out.keywords = keywords.length > 0 ? keywords.join(" ") : null;

  if (out.budgetMin !== null && out.budgetMax !== null && out.budgetMin > out.budgetMax) {
    [out.budgetMin, out.budgetMax] = [out.budgetMax, out.budgetMin];
  }
  return out;
}
