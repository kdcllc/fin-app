import { describe, expect, it } from "vitest";
import { decodeStatementBytes, sha256Hex } from "../../src/core/statement-text";

describe("decodeStatementBytes", () => {
  it("strips a UTF-8 BOM", () => {
    expect(decodeStatementBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0xc3, 0xa9]))).toBe("Aé");
  });
  it("decodes UTF-16 LE with BOM", () => {
    expect(decodeStatementBytes(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00]))).toBe("Aé");
  });
  it("decodes UTF-16 BE with BOM", () => {
    expect(decodeStatementBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x00, 0xe9]))).toBe("Aé");
  });
  it("decodes plain UTF-8", () => {
    expect(decodeStatementBytes(new Uint8Array([0x43, 0xc3, 0xa9]))).toBe("Cé");
  });
  it("falls back to windows-1252 for invalid UTF-8", () => {
    expect(decodeStatementBytes(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toBe("Café");
  });
  it("never throws on odd input", () => {
    expect(decodeStatementBytes(new Uint8Array([]))).toBe("");
    expect(() => decodeStatementBytes(new Uint8Array([0xff, 0xfe, 0x41]))).not.toThrow();
    expect(() => decodeStatementBytes(new Uint8Array([0xff, 0xff, 0xff]))).not.toThrow();
  });
});

describe("sha256Hex", () => {
  it("matches the known vector for abc", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
