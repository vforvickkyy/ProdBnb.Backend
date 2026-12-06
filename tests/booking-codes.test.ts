import { describe, expect, it } from "vitest";
import { checkCharacter, codeCore, parseBookingLookup } from "../src/lib/bookingCode";
import { formatDocumentNumber, periodFor, seriesProblems } from "../src/modules/numbering/numbering.service";
import { adminClient } from "./setup";

/**
 * Booking codes (made by the database from the running number and a secret key) and the document
 * number patterns (Settings -> Numbering).
 */
describe("booking codes", () => {
  it("are unique, non-sequential, and carry a check character the API agrees with", async () => {
    const codes: string[] = [];
    for (let n = 1; n <= 300; n++) {
      const { data, error } = await adminClient.rpc("booking_code_for", { _n: n, _len: 6 });
      expect(error).toBeNull();
      codes.push(data as string);
    }
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) {
      expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{7}$/);
      expect(checkCharacter(c.slice(0, 6))).toBe(c[6]);
    }
    // Consecutive numbers don't give neighbouring codes (no visible counting).
    const sorted = [...codes].sort();
    expect(codes.slice(0, 20)).not.toEqual(sorted.slice(0, 20));
    const { data: eight } = await adminClient.rpc("booking_code_for", { _n: 5, _len: 8 });
    expect(eight).toMatch(/^[0-9A-Z]{9}$/);
  });

  it("new bookings get a code from the trigger, and the code can't be changed", async () => {
    const { data } = await adminClient.from("bookings").select("id, booking_code, booking_number").order("booking_number", { ascending: false }).limit(1).maybeSingle();
    if (!data) return; // empty local database
    expect(data.booking_code).toMatch(/^[A-Z]{1,6}-[0-9A-Z]{7,9}$/);
    await adminClient.from("bookings").update({ booking_code: "HKB-AAAAAAA" }).eq("id", data.id);
    const { data: after } = await adminClient.from("bookings").select("booking_code").eq("id", data.id).single();
    expect(after!.booking_code).toBe(data.booking_code);
  });

  it("reads what people type or scan", () => {
    const body = "7Q4M9K";
    const code = body + checkCharacter(body);
    expect(parseBookingLookup(`HKB-${code}`)).toEqual({ kind: "code", core: code });
    expect(parseBookingLookup(`hkb ${code.toLowerCase()}`)).toEqual({ kind: "code", core: code });
    expect(parseBookingLookup(code)).toEqual({ kind: "code", core: code });
    expect(parseBookingLookup(`https://heken.co/v/HKB-${code}?k=abc`)).toEqual({ kind: "code", core: code });
    expect(parseBookingLookup("#42", { allowNumber: true })).toEqual({ kind: "number", number: 42 });
    expect(parseBookingLookup("42").kind).toBe("invalid");
    // A single wrong character is caught by the check character.
    const typo = (code[0] === "7" ? "8" : "7") + code.slice(1);
    expect(parseBookingLookup(typo)).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/typo/) });
    // I, L and O are read as 1, 1 and 0.
    const withOne = "1Q4M9K";
    const c1 = withOne + checkCharacter(withOne);
    expect(parseBookingLookup("I" + c1.slice(1))).toEqual({ kind: "code", core: c1 });
    expect(codeCore("HKB-7Q4M9KX")).toBe("7Q4M9KX");
    expect(parseBookingLookup("00000000-0000-0000-0000-000000000001")).toEqual({ kind: "id", id: "00000000-0000-0000-0000-000000000001" });
  });
});

describe("document numbering", () => {
  const at = new Date("2026-12-06T10:00:00Z");

  it("formats patterns and picks the counter period", () => {
    expect(formatDocumentNumber("{PREFIX}/{FY}/{SEQ:4}", "INV", at, 7)).toBe("INV/26-27/0007");
    expect(formatDocumentNumber("{PREFIX}-{YYYY}{MM}-{SEQ}", "CN", at, 12)).toBe("CN-202612-12");
    expect(formatDocumentNumber("{PREFIX}/{YY}/{SEQ:5}", "RCPT", at, 3)).toBe("RCPT/26/00003");
    expect(periodFor("financial_year", new Date("2027-03-31T12:00:00Z"))).toBe("26-27");
    expect(periodFor("financial_year", new Date("2027-04-01T00:00:00+05:30"))).toBe("27-28");
    expect(periodFor("calendar_year", at)).toBe("2026");
    expect(periodFor("never", at)).toBe("all");
  });

  it("refuses patterns that would break GST rules or repeat numbers", () => {
    expect(seriesProblems("invoice", { prefix: "INV", pattern: "{PREFIX}/{FY}/{SEQ:4}", reset: "financial_year" })).toEqual([]);
    expect(seriesProblems("invoice", { prefix: "INV", pattern: "{PREFIX}/{SEQ:4}", reset: "financial_year" })[0]).toMatch(/\{FY\}/);
    expect(seriesProblems("invoice", { prefix: "INV", pattern: "{PREFIX}/{FY}", reset: "financial_year" })[0]).toMatch(/\{SEQ\}/);
    expect(seriesProblems("invoice", { prefix: "INVOIC", pattern: "{PREFIX}-HEKEN/{FY}/{SEQ:4}", reset: "financial_year" })[0]).toMatch(/16 characters/);
    expect(seriesProblems("receipt", { prefix: "RCPT", pattern: "{PREFIX}-HEKEN/{FY}/{SEQ:4}", reset: "financial_year" })).toEqual([]);
    expect(seriesProblems("credit_note", { prefix: "CN", pattern: "{PREFIX} {FY} {SEQ}", reset: "financial_year" })[0]).toMatch(/Only letters/);
    expect(seriesProblems("credit_note", { prefix: "CN", pattern: "{PREFIX}/{SEQ:4}", reset: "never" })).toEqual([]);
    expect(seriesProblems("credit_note", { prefix: "CN", pattern: "{PREFIX}/{DATE}/{SEQ}", reset: "never" })[0]).toMatch(/Unknown/);
  });
});
