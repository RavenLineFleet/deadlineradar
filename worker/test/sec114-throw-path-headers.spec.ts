/**
 * AuditLab SEC-114 (LOW, 2026-12-08): an exception escaping routeRequest()
 * used to bypass withSecurityHeaders(), so the throw path (Cloudflare 1101)
 * carried none of the 7 security headers. fetch() now catches at the outermost
 * point and returns a wrapped 500. A request whose url is unparseable makes
 * routeRequest()'s first line (new URL(request.url)) throw deterministically.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function testExecutionContext(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
}

const EXPECTED: Record<string, string> = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function throwingRequest(): Request {
  return { url: "not a url", method: "GET", headers: new Headers() } as unknown as Request;
}

async function call(envOverrides: Record<string, unknown> = {}): Promise<Response> {
  const worker = (await import("../src/index")).default;
  return worker.fetch(throwingRequest(), { ...env, ...envOverrides } as never, testExecutionContext());
}

describe("SEC-114: the throw path carries every security header", () => {
  it("production branch: a throw inside routeRequest returns a 500 with all 7 headers", async () => {
    const resp = await call({ STATIC_SITE_BASE_URL: undefined });
    expect(resp.status).toBe(500);
    for (const [k, v] of Object.entries(EXPECTED)) expect(resp.headers.get(k), k).toBe(v);
    expect(await resp.text()).not.toContain("not a url");
  });

  it("preview branch (STATIC_SITE_BASE_URL set): same guarantee", async () => {
    const resp = await call({ STATIC_SITE_BASE_URL: "https://preview.example" });
    expect(resp.status).toBe(500);
    for (const [k, v] of Object.entries(EXPECTED)) expect(resp.headers.get(k), k).toBe(v);
  });
});
