/**
 * AuditLab RL-15 (MED, 2026-12-08): a Turnstile refusal caused by OUR
 * dependency (siteverify unreachable / non-2xx / internal-error) must not
 * keep the rate-limit charge; a refusal of the caller's token must.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { checkTurnstile, verifyTurnstile } from "../src/validation";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => vi.restoreAllMocks());

describe("checkTurnstile tri-state (RL-15)", () => {
  it("ok on success:true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: true }));
    expect(await checkTurnstile("t", "secret")).toBe("ok");
  });
  it("rejected on an expired/reused token (timeout-or-duplicate) -- keeps the charge", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["timeout-or-duplicate"] }));
    expect(await checkTurnstile("t", "secret", true)).toBe("rejected");
  });
  it("rejected on an invalid token", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["invalid-input-response"] }));
    expect(await checkTurnstile("t", "secret")).toBe("rejected");
  });
  it("unavailable on Cloudflare internal-error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["internal-error"] }));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("unavailable on invalid-input-secret (our expired/invalid key) -- residual", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["invalid-input-secret"] }));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("unavailable on bad-request (our malformed request) -- residual", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["bad-request"] }));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("a caller-token code beside an our-fault code stays rejected", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["bad-request", "invalid-input-response"] }));
    expect(await checkTurnstile("t", "secret")).toBe("rejected");
  });
  it("an oversized token is rejected before any fetch", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: false, "error-codes": ["bad-request"] }));
    expect(await checkTurnstile("x".repeat(2049), "secret")).toBe("rejected");
    expect(f).not.toHaveBeenCalled();
  });
  it("unavailable on a non-2xx siteverify response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ success: true }, 503));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("unavailable on unparseable JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>", { status: 200 }));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("unavailable on network failure / abort", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("aborted"));
    expect(await checkTurnstile("t", "secret")).toBe("unavailable");
  });
  it("still fails closed: verifyTurnstile is false for unavailable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect(await verifyTurnstile("t", "secret", true)).toBe(false);
  });
  it("missing-token semantics unchanged", async () => {
    expect(await checkTurnstile(undefined, "secret")).toBe("rejected");
    expect(await checkTurnstile("", "secret", true)).toBe("ok");
    expect(await checkTurnstile("t", undefined)).toBe("ok");
  });
});
