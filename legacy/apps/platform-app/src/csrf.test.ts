import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCsrfToken, verifyCsrfToken } from "./csrf.js";

const SAVED = process.env.PLATFORM_SESSION_SECRET;
const NOW = Date.parse("2026-08-25T00:00:00.000Z");

beforeEach(() => {
  process.env.PLATFORM_SESSION_SECRET = "csrf-test-secret-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
});

afterEach(() => {
  if (SAVED === undefined) delete process.env.PLATFORM_SESSION_SECRET;
  else process.env.PLATFORM_SESSION_SECRET = SAVED;
});

describe("session-bound CSRF", () => {
  it("accepts the exact member/action before expiry", () => {
    const token = createCsrfToken("member_a", "watchlist.add", NOW + 60_000);
    expect(token).not.toBeNull();
    expect(verifyCsrfToken(token ?? "", "member_a", "watchlist.add", NOW)).toBe(true);
  });

  it("rejects wrong member, action, expiry and tampering", () => {
    const token = createCsrfToken("member_a", "watchlist.add", NOW + 60_000) ?? "";
    expect(verifyCsrfToken(token, "member_b", "watchlist.add", NOW)).toBe(false);
    expect(verifyCsrfToken(token, "member_a", "alert.create", NOW)).toBe(false);
    expect(verifyCsrfToken(token, "member_a", "watchlist.add", NOW + 60_000)).toBe(false);
    expect(verifyCsrfToken(`${token.slice(0, -1)}A`, "member_a", "watchlist.add", NOW)).toBe(false);
  });

  it("fails closed when the shared session secret is missing", () => {
    delete process.env.PLATFORM_SESSION_SECRET;
    expect(createCsrfToken("member_a", "watchlist.add", NOW + 60_000)).toBeNull();
    expect(verifyCsrfToken("anything", "member_a", "watchlist.add", NOW)).toBe(false);
  });
});
