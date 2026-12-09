import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Csp = Record<string, string>;

/** Path to the Tauri config under test; overridable only by tooling that proves the test bites. */
const confPath = process.env.CSP_CONF_PATH ?? resolve(__dirname, "../src-tauri/tauri.conf.json");
const conf = JSON.parse(readFileSync(confPath, "utf8")) as {
  app: { security: { csp: Csp; devCsp: Csp } };
};
const { csp, devCsp } = conf.app.security;

const expectedProd: Csp = {
  "default-src": "'self'",
  "script-src": "'self'",
  "style-src": "'self' 'unsafe-inline'",
  "img-src": "'self' data: blob:",
  "font-src": "'self' data:",
  "connect-src": "ipc: http://ipc.localhost",
  "object-src": "'none'",
  "base-uri": "'self'",
  "frame-src": "'none'",
  "form-action": "'none'",
};

describe("Tauri content security policy", () => {
  it("production csp is the strict object form", () => {
    expect(typeof csp).toBe("object");
    expect(csp).toEqual(expectedProd);
  });

  // devCsp is NOT enforced on desktop `tauri dev` (Tauri 2 applies the CSP only in the
  // tauri:// asset handler; desktop dev loads devUrl directly). Kept for mobile/dev-proxy parity.
  it("devCsp equals csp plus the dev server origins", () => {
    expect(devCsp).toEqual({
      ...expectedProd,
      "script-src": "'self' http://localhost:1420",
      "connect-src": "ipc: http://ipc.localhost ws://localhost:1420 http://localhost:1420",
    });
  });

  it("never allows unsafe-eval or wildcard sources", () => {
    for (const policy of [csp, devCsp]) {
      for (const value of Object.values(policy)) {
        expect(value).not.toContain("'unsafe-eval'");
        expect(value.split(/\s+/)).not.toContain("*");
        expect(value).not.toContain("*");
      }
    }
  });

  it("production connect-src has no http(s) origin other than ipc.localhost", () => {
    const origins = csp["connect-src"].match(/https?:\/\/[^\s;]+/g) ?? [];
    expect(origins.filter((o) => o !== "http://ipc.localhost")).toEqual([]);
  });
});
