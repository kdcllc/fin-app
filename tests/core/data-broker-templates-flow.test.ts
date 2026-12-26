import { afterEach, describe, expect, it } from "vitest";
import { activeCatalog, loadActiveCatalog } from "../../src/core/privacy/data-broker-catalog";
import { emailBrokersOn, nextLetters } from "../../src/core/privacy/data-broker-queue";
import {
  sendLetterAgain,
  type LetterMessage,
  type SendLetter,
} from "../../src/core/privacy/data-broker-send";
import { previewLetters } from "../../src/core/privacy/data-broker-preview";
import { CONFIRM } from "../../src/core/privacy/data-broker-letters";
import { openTestDb, type TestDb } from "../support/test-db";

// All values are invented.
const NOW = new Date(Date.UTC(2026, 11, 16));
const REF = /\[ref [0-9a-f]{10}\]$/;

let t: TestDb;
afterEach(() => t?.close());

const addMember = (consent: "self" | "agreed" | "none", name: string) =>
  t.repos.privacyMembers.create({
    full_name: name,
    addresses: [{ city: "Springfield", state: "NC", street: null, postal_code: null }],
    consent,
  });

async function ready() {
  t = openTestDb({ newBook: true, modules: ["data-brokers"] });
  const d = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...d, residence_state: "NC", daily_cap: 50 });
}

/** The request block as the locked text composes it (first line to the confirmation). */
function requestBlock(body: string): string {
  const start = body.indexOf("I am asking you");
  return body.slice(start, body.indexOf(CONFIRM) + CONFIRM.length);
}

describe("privacy flow: household and person fields with a saved template", () => {
  it("queues one letter per member holding their own values and the locked request, and a resend composes the same", async () => {
    await ready();
    const avery = await addMember("self", "Avery Example");
    const jordan = await addMember("agreed", "Jordan Example");
    const repo = t.repos.privacyCustomFields;
    await repo.upsert({ member_id: null, key: "office", label: "Office", value: "North Annex" });
    await repo.upsert({ member_id: null, key: "case_no", label: "Case", value: "HOUSE-100" });
    await repo.upsert({ member_id: avery.id, key: "case_no", label: "Case", value: "AVERY-7" });
    await repo.upsert({ member_id: jordan.id, key: "case_no", label: "Case", value: "JORDAN-9" });
    await loadActiveCatalog(t.repos);
    const keep = emailBrokersOn(await t.repos.privacySettings.get())
      .slice(0, 2)
      .map((b) => b.id);
    const off = activeCatalog()
      .map((b) => b.id)
      .filter((id) => !keep.includes(id));
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      disabled_brokers: off,
    });
    const defaults = (await nextLetters(t.repos, NOW)).letters;
    expect(defaults).toHaveLength(4);
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_subject_template: "Removal for {first_name}",
      letter_body_template:
        "Greetings {broker},\n\n{request}\n\nOffice {office}\nCase {case_no}\n{signer}",
    });

    // Only two email brokers stay on, so one call queues both members' letters.
    const first = await nextLetters(t.repos, NOW);
    expect(first.templateFallback).toBeUndefined();
    const letters = first.letters;
    const byMember = (id: number) => letters.filter((l) => l.member_id === id);
    const averyLetters = byMember(avery.id);
    const jordanLetters = byMember(jordan.id);
    expect(averyLetters.length).toBeGreaterThan(0);
    expect(jordanLetters.length).toBeGreaterThan(0);

    for (const l of averyLetters) {
      expect(l.subject).toMatch(/^Removal for Avery \[ref [0-9a-f]{10}\]$/);
      expect(l.body).toContain("Office North Annex\nCase AVERY-7\nAvery Example");
      expect(l.body).not.toContain("JORDAN-9");
      expect(l.body).not.toContain("HOUSE-100");
      expect(l.body).toContain(CONFIRM);
    }
    for (const l of jordanLetters) {
      expect(l.subject).toMatch(/^Removal for Jordan \[ref [0-9a-f]{10}\]$/);
      expect(l.body).toContain("Office North Annex\nCase JORDAN-9\nJordan Example");
      expect(l.body).not.toContain("AVERY-7");
    }
    let compared = 0;
    // the locked request block is identical to the one in the default letter
    for (const l of [...averyLetters, ...jordanLetters]) {
      const plain = defaults.find(
        (x) => x.member_id === l.member_id && x.broker_id === l.broker_id,
      );
      if (plain === undefined) continue;
      expect(plain.body).not.toBeNull();
      expect(requestBlock(l.body)).toBe(requestBlock(plain.body as string));
      expect(requestBlock(l.body).length).toBeGreaterThan(40);
      compared += 1;
    }
    expect(compared).toBe(4);

    // a resend of a failed row composes from the same saved template and fields
    const firstLetter = averyLetters[0];
    await t.repos.privacyLetters.claim({
      member_id: avery.id,
      broker_id: firstLetter.broker_id,
      recipient: firstLetter.recipient,
      subject: firstLetter.subject,
      legal_basis: firstLetter.legal_basis,
      law_state: firstLetter.law_state,
      state: "failed",
      error_code: "offline",
    });
    const row = (await t.repos.privacyLetters.list()).find(
      (r) => r.member_id === avery.id && r.broker_id === firstLetter.broker_id,
    )!;
    const sent: LetterMessage[] = [];
    const send: SendLetter = async (m) => {
      sent.push(m);
    };
    const res = await sendLetterAgain(t.repos, row, send);
    expect(res.outcome).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/^Removal for Avery \[ref [0-9a-f]{10}\]$/);
    expect(sent[0].body).toBe(firstLetter.body);
  });

  it("a letter with no saved template is the default letter and carries no custom value", async () => {
    await ready();
    const avery = await addMember("self", "Avery Example");
    await t.repos.privacyCustomFields.upsert({
      member_id: avery.id,
      key: "case_no",
      label: "Case",
      value: "AVERY-7",
    });
    const { letters, templateFallback } = await nextLetters(t.repos, NOW);
    expect(templateFallback).toBeUndefined();
    const l = letters.find((x) => x.member_id === avery.id)!;
    expect(l.subject).toMatch(
      /^Personal information deletion request \(.+\) \[ref [0-9a-f]{10}\]$/,
    );
    expect(l.body.startsWith("Hello,\n\n")).toBe(true);
    expect(l.body.endsWith("\nAvery Example")).toBe(true);
    expect(l.body).not.toContain("AVERY-7");
    expect(l.subject).toMatch(REF);
  });

  it("previewing writes nothing and queues no letter", async () => {
    await ready();
    const avery = await addMember("self", "Avery Example");
    const riley = await addMember("none", "Riley Example");
    const before = await t.repos.privacyLetters.list();
    const previews = await previewLetters(t.repos);
    expect(previews.find((p) => p.member_id === avery.id)!.status).toBe("letter");
    expect(previews.find((p) => p.member_id === riley.id)!.status).toBe("no_consent");
    const after = await t.repos.privacyLetters.list();
    expect(after).toEqual(before);
    expect(after).toHaveLength(0);
  });
});
