import type { Database, SqlValue } from "../db";
import type {
  InsuranceDocument,
  InsuranceIndexRow,
  InsurancePolicy,
  InsurancePolicyPatch,
  NewInsuranceDocument,
  NewInsurancePolicy,
} from "../bill-types";
import { ValidationError } from "../errors";
import { insertDocumentPages } from "./bills";

const KINDS = new Set(["declarations", "policy", "endorsement", "other"]);
const SOURCES = new Set(["upload", "sync"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OWNERS = new Set(["personal", "business"]);

function assertDate(value: string | null | undefined, label: string): void {
  if (value !== null && value !== undefined && !ISO_DATE.test(value)) {
    throw new ValidationError(`${label} must be a date like 2026-03-15.`);
  }
}

export interface InsuranceRepo {
  createPolicy(policy: NewInsurancePolicy): Promise<InsurancePolicy>;
  /** Apply the given fields; null for an unknown policy. */
  updatePolicy(id: number, patch: InsurancePolicyPatch): Promise<InsurancePolicy | null>;
  getPolicy(id: number): Promise<InsurancePolicy | null>;
  listPolicies(): Promise<InsurancePolicy[]>;
  /** Add a document (and its pages); an identical file (sha256) on the policy is not added twice. */
  addDocument(
    policyId: number,
    doc: NewInsuranceDocument,
  ): Promise<{ document: InsuranceDocument; added: boolean }>;
  /** Remove a document and its page text. */
  removeDocument(documentId: number): Promise<boolean>;
  listDocuments(policyId: number): Promise<InsuranceDocument[]>;
  listIndexedPaths(): Promise<string[]>;
  indexRows(): Promise<InsuranceIndexRow[]>;
  /** Link a bill to a policy (null clears the link); false for an unknown bill. */
  linkBill(billId: number, policyId: number | null): Promise<boolean>;
}

export function createInsuranceRepo(db: Database): InsuranceRepo {
  async function getPolicy(id: number): Promise<InsurancePolicy | null> {
    const rows = await db.select<InsurancePolicy>("SELECT * FROM insurance_policies WHERE id = ?", [
      id,
    ]);
    return rows[0] ?? null;
  }

  function assertPolicy(p: InsurancePolicyPatch): void {
    if (p.insurer !== undefined && p.insurer.trim() === "") {
      throw new ValidationError("Insurer is required.");
    }
    if (p.label !== undefined && p.label.trim() === "") {
      throw new ValidationError("Policy label is required.");
    }
    assertDate(p.term_start, "Term start");
    assertDate(p.term_end, "Term end");
    if (p.owner !== undefined && !OWNERS.has(p.owner)) {
      throw new ValidationError(`Unknown policy owner: ${String(p.owner)}.`);
    }
  }

  return {
    async createPolicy(policy) {
      assertPolicy(policy);
      if (policy.insurer.trim() === "") throw new ValidationError("Insurer is required.");
      const result = await db.execute(
        `INSERT INTO insurance_policies
           (insurer, payee_id, label, policy_number, term_start, term_end, notes, owner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          policy.insurer.trim(),
          policy.payee_id ?? null,
          policy.label.trim(),
          policy.policy_number ?? null,
          policy.term_start ?? null,
          policy.term_end ?? null,
          policy.notes ?? null,
          policy.owner ?? "personal",
        ],
      );
      const created = await getPolicy(result.lastInsertId);
      if (created === null) throw new Error("insurance.createPolicy: row missing");
      return created;
    },

    async updatePolicy(id, patch) {
      assertPolicy(patch);
      const sets: string[] = [];
      const params: SqlValue[] = [];
      const add = (column: string, value: SqlValue | undefined): void => {
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value);
        }
      };
      add("insurer", patch.insurer?.trim());
      add("label", patch.label?.trim());
      add("payee_id", patch.payee_id);
      add("policy_number", patch.policy_number);
      add("term_start", patch.term_start);
      add("term_end", patch.term_end);
      add("notes", patch.notes);
      add("owner", patch.owner);
      if (sets.length > 0) {
        await db.execute(`UPDATE insurance_policies SET ${sets.join(", ")} WHERE id = ?`, [
          ...params,
          id,
        ]);
      }
      return getPolicy(id);
    },

    getPolicy,

    listPolicies() {
      return db.select<InsurancePolicy>(
        "SELECT * FROM insurance_policies ORDER BY owner DESC, insurer, label, term_start, id",
      );
    },

    async addDocument(policyId, doc) {
      if (!KINDS.has(doc.kind)) {
        throw new ValidationError(`Unknown insurance document kind: ${doc.kind}.`);
      }
      if (!SOURCES.has(doc.source)) {
        throw new ValidationError(`Unknown insurance document source: ${doc.source}.`);
      }
      return db.transaction(async (tx) => {
        const existing = await tx.select<InsuranceDocument>(
          "SELECT * FROM insurance_documents WHERE policy_id = ? AND sha256 = ?",
          [policyId, doc.sha256],
        );
        if (existing.length > 0) return { document: existing[0], added: false };
        const result = await tx.execute(
          `INSERT INTO insurance_documents
             (policy_id, kind, archived_path, sha256, original_name, source, page_count, pages_unread)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            policyId,
            doc.kind,
            doc.archived_path,
            doc.sha256,
            doc.original_name,
            doc.source,
            doc.page_count ?? null,
            doc.pages_unread ?? 0,
          ],
        );
        await insertDocumentPages(tx, "insurance", result.lastInsertId, doc.pages ?? []);
        const rows = await tx.select<InsuranceDocument>(
          "SELECT * FROM insurance_documents WHERE id = ?",
          [result.lastInsertId],
        );
        return { document: rows[0], added: true };
      });
    },

    async removeDocument(documentId) {
      const result = await db.execute("DELETE FROM insurance_documents WHERE id = ?", [documentId]);
      return result.rowsAffected > 0;
    },

    listDocuments(policyId) {
      return db.select<InsuranceDocument>(
        "SELECT * FROM insurance_documents WHERE policy_id = ? ORDER BY kind, id",
        [policyId],
      );
    },

    async listIndexedPaths() {
      const rows = await db.select<{ archived_path: string }>(
        "SELECT archived_path FROM insurance_documents ORDER BY archived_path",
      );
      return rows.map((r) => r.archived_path);
    },

    indexRows() {
      return db.select<InsuranceIndexRow>(
        `SELECT p.insurer AS insurer, p.label AS policy, p.policy_number AS policy_number,
                p.term_start AS term_start, p.term_end AS term_end, d.kind AS kind,
                d.archived_path AS path, d.sha256 AS sha256, d.page_count AS page_count,
                d.pages_unread AS pages_unread
         FROM insurance_documents d JOIN insurance_policies p ON p.id = d.policy_id
         ORDER BY p.insurer, p.label, d.kind, d.archived_path`,
      );
    },

    async linkBill(billId, policyId) {
      const result = await db.execute("UPDATE bills SET insurance_policy_id = ? WHERE id = ?", [
        policyId,
        billId,
      ]);
      return result.rowsAffected > 0;
    },
  };
}
