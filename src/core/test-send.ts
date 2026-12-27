/**
 * Test sends: the exact subject, body and attachments of a real email, sent to an address the user
 * chooses. A test message carries a "[Test] " subject, no `[ref ...]` token and no tracking ref, so
 * nothing about it can be matched or recorded as a real letter or business email.
 */

/** What a test send is built from. */
export interface TestMessageInput {
  subject: string;
  body: string;
  attachments?: string[];
}

export interface TestMessage {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachments: string[];
}

const REF_TOKEN = /\s*\[ref\s+[^\]]*\]\s*/gi;
const TEST_PREFIX = "[Test] ";

/** The subject with every `[ref ...]` token removed and "[Test] " in front (once). */
export function testSubject(subject: string): string {
  const cleaned = subject
    .replace(REF_TOKEN, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  const bare = cleaned.startsWith("[Test]") ? cleaned.slice("[Test]".length).trim() : cleaned;
  return `${TEST_PREFIX}${bare}`.trimEnd();
}

/** The message for a test send to `to`: no cc, no tracking ref. */
export function testMessage(input: TestMessageInput, to: string): TestMessage {
  return {
    to: [to],
    cc: [],
    subject: testSubject(input.subject),
    body: input.body,
    attachments: input.attachments ?? [],
  };
}

/** One plain address: a non-empty local part and a dotted domain, no spaces, commas or brackets. */
export function validTestAddress(value: string): boolean {
  const a = value.trim();
  const at = a.indexOf("@");
  if (at < 1 || a.indexOf("@", at + 1) !== -1) return false;
  if ([...a].some((c) => /[\s<>,;]/.test(c) || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
    return false;
  }
  const domain = a.slice(at + 1);
  return /^[^.]+(\.[^.]+)+$/.test(domain);
}
