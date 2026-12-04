import { describe, expect, it } from "vitest";
import { FailureDelay, WindowLimiter } from "../../src/auth/limits.js";
import { ARGON2_OPTIONS, hashPassword, verifyPassword } from "../../src/auth/password.js";
import { generateSetupToken, setupTokenMatches } from "../../src/auth/setup-token.js";

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("WindowLimiter", () => {
  it("allows max hits per window and key, then reports the wait", () => {
    const clock = fakeClock();
    const limiter = new WindowLimiter(5, 60_000, clock);
    for (let i = 0; i < 5; i++) expect(limiter.consume("a").ok).toBe(true);
    clock.advance(20_000);
    expect(limiter.consume("a")).toEqual({ ok: false, retryAfterMs: 40_000 });
    expect(limiter.consume("b").ok).toBe(true);
    clock.advance(40_000);
    expect(limiter.consume("a").ok).toBe(true);
  });
});

describe("FailureDelay", () => {
  it("delays exponentially after 5 consecutive failures and resets on success", () => {
    const clock = fakeClock();
    const delay = new FailureDelay(clock);
    for (let i = 0; i < 4; i++) expect(delay.fail("admin")).toBe(0);
    expect(delay.check("admin").ok).toBe(true);
    expect(delay.fail("admin")).toBe(1_000);
    expect(delay.check("admin")).toEqual({ ok: false, retryAfterMs: 1_000 });
    clock.advance(1_000);
    expect(delay.check("admin").ok).toBe(true);
    expect(delay.fail("admin")).toBe(2_000);
    clock.advance(2_000);
    expect(delay.fail("admin")).toBe(4_000);
    expect(delay.failures("admin")).toBe(7);
    expect(delay.check("other").ok).toBe(true);
    delay.reset("admin");
    expect(delay.failures("admin")).toBe(0);
    expect(delay.check("admin").ok).toBe(true);
  });

  it("caps the delay and forgets a quiet key", () => {
    const clock = fakeClock();
    const delay = new FailureDelay(clock, { maxDelayMs: 10_000, forgetAfterMs: 60_000 });
    let last = 0;
    for (let i = 0; i < 20; i++) last = delay.fail("x");
    expect(last).toBe(10_000);
    clock.advance(10_000 + 59_999);
    expect(delay.failures("x")).toBe(20);
    clock.advance(1);
    expect(delay.failures("x")).toBe(0);
  });
});

describe("passwords", () => {
  it("hashes with argon2id m=19456 t=2 p=1 and verifies", async () => {
    expect(ARGON2_OPTIONS).toMatchObject({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    const hash = await hashPassword("correct horse battery");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(hash).not.toContain("correct horse");
    expect(await verifyPassword(hash, "correct horse battery")).toBe(true);
    expect(await verifyPassword(hash, "correct horse batterY")).toBe(false);
    expect(await verifyPassword("not a hash", "correct horse battery")).toBe(false);
  });
});

describe("setup token", () => {
  it("is 24 random alphanumerics and compares exactly", () => {
    const a = generateSetupToken();
    expect(a).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(generateSetupToken()).not.toBe(a);
    expect(setupTokenMatches(a, a)).toBe(true);
    expect(setupTokenMatches(a, ` ${a}\n`)).toBe(true); // pasted from the file
    expect(setupTokenMatches(a, a.slice(1))).toBe(false);
    expect(setupTokenMatches(a, "")).toBe(false);
  });
});
