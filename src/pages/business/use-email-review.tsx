/**
 * Email review for the business pages: one hook that opens the review dialog for any email, plus
 * the document helpers the Generate buttons and the email attachments share, and the Outlook
 * connect step shared by the Email tab and the dialog. No SQL here; persistence goes through
 * `src/core`, files through `src/invoice-files.ts`, Outlook through `src/outlook.ts`.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  EmailReviewDialog,
  type EmailAttachment,
  type EmailReviewAccount,
  type EmailReviewDraft,
  type EmailReviewOutcome,
} from "../../components";
import { useBookReadOnly } from "../../book-access";
import {
  buildEstimateRenderSpec,
  buildMailto,
  buildRenderSpec,
  buildStatementSpec,
  getEstimateDetail,
  getInvoiceDetail,
  recordEstimateDocument,
  recordInvoiceDocument,
  type ArchivedInvoiceFile,
  type ExistingInvoiceDocument,
  type Repositories,
} from "../../core";
import {
  archiveEstimateDocuments,
  archiveInvoiceDocuments,
  archiveStatementPdf,
} from "../../invoice-files";
import {
  loadOutlookSettings,
  newConnectionId,
  outlookConnect,
  outlookDisconnect,
  outlookKey,
  saveOutlookConnection,
} from "../../outlook";
import { loadSettings } from "../../settings";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving documents.";
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") return obj.kind;
  }
  return String(e);
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

// ---------------------------------------------------------------- documents

/** A recording failure part-way through archiving; earlier documents stay recorded. */
export class PartialArchiveError extends Error {
  constructor(
    readonly recorded: number,
    total: number,
    cause: unknown,
    verb: "Archived" | "Recorded" = "Archived",
  ) {
    super(`${verb} ${recorded} of ${total} documents: ${errorMessage(cause)}`);
  }
}

export interface GeneratedDocuments {
  /** The notice the Generate button shows. */
  message: string;
  recorded: number;
  pdf: EmailAttachment | null;
}

function pdfOf(files: ArchivedInvoiceFile[]): EmailAttachment | null {
  const pdf = files.find((f) => f.kind === "pdf");
  return pdf ? { name: basename(pdf.archivedPath), path: pdf.archivedPath } : null;
}

/** The Generate button of an invoice: archive PDF + XLSX and record what is new. */
export async function generateInvoiceDocuments(
  repos: Repositories,
  invoiceId: number,
  today: string,
): Promise<GeneratedDocuments> {
  const d = await getInvoiceDetail(repos, invoiceId);
  if (!d) throw new Error(`Invoice ${invoiceId} does not exist.`);
  const spec = await buildRenderSpec(repos, d.id);
  const existing: ExistingInvoiceDocument[] = [];
  for (const kind of ["pdf", "xlsx"] as const) {
    const newest = d.documents.find((doc) => doc.kind === kind);
    if (newest) {
      existing.push({ kind, specSha256: newest.spec_sha256, archivedPath: newest.archived_path });
    }
  }
  const year = Number((d.issue_date ?? today).slice(0, 4));
  const files = await archiveInvoiceDocuments({
    spec,
    formats: ["pdf", "xlsx"],
    customerLabel: d.customer_name,
    year,
    existing,
  });
  const known = new Set(d.documents.map((doc) => doc.archived_path));
  const fresh = files.filter((file) => !known.has(file.archivedPath));
  let recorded = 0;
  for (const file of fresh) {
    try {
      await recordInvoiceDocument(repos, d.id, {
        kind: file.kind,
        archived_path: file.archivedPath,
        sha256: file.sha256,
        version: file.version,
        original_name: null,
        spec_sha256: file.specSha256,
      });
    } catch (e) {
      throw new PartialArchiveError(recorded, fresh.length, e);
    }
    recorded += 1;
  }
  const message =
    recorded === 0 && files.every((f) => f.deduplicated)
      ? "Already archived."
      : recorded === 1
        ? "Archived 1 document."
        : `Archived ${recorded} documents.`;
  return { message, recorded, pdf: pdfOf(files) };
}

/** The Generate button of an estimate: archive PDF + XLSX and record what is new. */
export async function generateEstimateDocuments(
  repos: Repositories,
  estimateId: number,
  today: string,
): Promise<GeneratedDocuments> {
  const d = await getEstimateDetail(repos, estimateId, today);
  if (!d) throw new Error(`Estimate ${estimateId} does not exist.`);
  const spec = await buildEstimateRenderSpec(repos, d.id);
  const existing: ExistingInvoiceDocument[] = [];
  for (const kind of ["pdf", "xlsx"] as const) {
    const newest = d.documents.find((doc) => doc.kind === kind);
    if (newest) {
      existing.push({ kind, specSha256: newest.spec_sha256, archivedPath: newest.archived_path });
    }
  }
  const year = Number((d.issue_date ?? today).slice(0, 4));
  const files = await archiveEstimateDocuments({
    spec,
    formats: ["pdf", "xlsx"],
    customerLabel: d.customer_name,
    year,
    existing,
  });
  const known = new Set(d.documents.map((doc) => doc.archived_path));
  let recorded = 0;
  try {
    for (const file of files) {
      if (file.kind === "attachment" || known.has(file.archivedPath)) continue;
      await recordEstimateDocument(repos, d.id, {
        kind: file.kind,
        archived_path: file.archivedPath,
        sha256: file.sha256,
        version: file.version,
        spec_sha256: file.specSha256,
      });
      recorded += 1;
    }
  } catch (e) {
    throw new PartialArchiveError(recorded, files.length, e, "Recorded");
  }
  const message =
    recorded === 0 && files.every((f) => f.deduplicated)
      ? "Already archived."
      : recorded === 1
        ? "Archived 1 document."
        : `Archived ${recorded} documents.`;
  return { message, recorded, pdf: pdfOf(files) };
}

/** The Statement button of a customer: render and archive the statement PDF. */
export async function archiveCustomerStatement(
  repos: Repositories,
  customerId: number,
  customerName: string,
  today: string,
): Promise<ArchivedInvoiceFile> {
  const spec = await buildStatementSpec(repos, customerId, { asOf: today });
  return archiveStatementPdf({
    spec,
    customerLabel: customerName,
    year: Number(today.slice(0, 4)),
  });
}

/** The PDFs of the listed invoices, made by the Generate code. */
export async function invoicePdfs(
  repos: Repositories,
  invoiceIds: number[],
  today: string,
): Promise<EmailAttachment[]> {
  const out: EmailAttachment[] = [];
  for (const id of invoiceIds) {
    const { pdf } = await generateInvoiceDocuments(repos, id, today);
    if (pdf === null) throw new Error("The invoice PDF could not be made.");
    out.push(pdf);
  }
  return out;
}

// ---------------------------------------------------------------- outlook

export interface OutlookState {
  clientId: string | null;
  /** Settings key of this business in the open book; `null` when the book path is unknown. */
  key: string | null;
  connection: EmailReviewAccount | null;
}

/** Where Outlook stands for one business. A failed read means "not connected"; never throws. */
export async function resolveOutlook(businessId: number): Promise<OutlookState> {
  const none: OutlookState = { clientId: null, key: null, connection: null };
  try {
    const settings = await loadSettings();
    const bookPath = settings.bookPath;
    const outlook = await loadOutlookSettings();
    const key = bookPath ? outlookKey(bookPath, businessId) : null;
    const stored = key === null ? undefined : outlook.connections[key];
    return {
      clientId: outlook.clientId,
      key,
      connection:
        stored && outlook.clientId
          ? { address: stored.address, connectionId: stored.connectionId }
          : null,
    };
  } catch {
    return none;
  }
}

/**
 * Sign in and remember the account under `key`. The old sign-in is removed only after the save
 * succeeded; when the save fails or `isGone()` says the screen left, the new sign-in is removed.
 * Resolves `null` when the screen is gone. Rejects with the `OutlookError` or the save error.
 */
export async function connectOutlookAccount(args: {
  clientId: string;
  key: string;
  oldConnectionId: string | null;
  isGone: () => boolean;
}): Promise<EmailReviewAccount | null> {
  const connectionId = newConnectionId();
  const account = await outlookConnect(args.clientId, connectionId);
  if (args.isGone()) {
    await outlookDisconnect(connectionId).catch(() => undefined);
    return null;
  }
  try {
    await saveOutlookConnection(args.key, {
      connectionId,
      address: account.address,
      name: account.name,
    });
  } catch (e) {
    await outlookDisconnect(connectionId).catch(() => undefined);
    throw e;
  }
  if (args.oldConnectionId !== null && args.oldConnectionId !== connectionId) {
    await outlookDisconnect(args.oldConnectionId).catch(() => undefined);
  }
  return { address: account.address, connectionId };
}

// ---------------------------------------------------------------- the hook

export interface EmailReviewRequest {
  businessId: number;
  title: string;
  /** Builds the draft; runs first, so a missing address or number fails before anything opens. */
  load: () => Promise<EmailReviewDraft>;
  /** Makes the PDFs with the Generate code. Runs just before review when connected, and on Show file. */
  prepare: () => Promise<EmailAttachment[]>;
  /** Marks what the page marks today; runs only after the email went out. */
  record: () => Promise<void>;
  notices: {
    /** After Outlook sent it (`to` is the address list). */
    sent: (to: string) => string;
    /** After the mail program was opened. */
    mail: () => string;
  };
}

interface OpenReview {
  request: EmailReviewRequest;
  draft: EmailReviewDraft;
  state: OutlookState;
  attachments: EmailAttachment[];
}

export interface UseEmailReviewOptions {
  /** A message to show once the email went out and what is marked was written. */
  onDone: (message: string) => void;
  /** Something changed in the book (also after a sent email whose recording failed). */
  onChanged?: () => void;
  onError: (message: string) => void;
  onOpenSettings?: () => void;
}

export function useEmailReview(options: UseEmailReviewOptions): {
  start: (request: EmailReviewRequest) => Promise<void>;
  /** True while the draft and files are being made. */
  starting: boolean;
  dialog: ReactNode;
} {
  const readOnly = useBookReadOnly();
  const [view, setView] = useState<OpenReview | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const goneRef = useRef(false);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  // Leaving the page means a sign-in that finishes later is not kept (see connectOutlookAccount).
  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
    };
  }, []);

  const start = useCallback(async (request: EmailReviewRequest) => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      const state = await resolveOutlook(request.businessId);
      const draft = await request.load();
      const attachments = state.connection !== null ? await request.prepare() : [];
      setView({ request, draft, state, attachments });
    } catch (e) {
      latest.current.onError(errorMessage(e));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, []);

  let dialog: ReactNode = null;
  if (view !== null) {
    const { request, draft, state, attachments } = view;
    const settle = (outcome: EmailReviewOutcome, to: string) => {
      const opts = latest.current;
      if (outcome === "unrecorded") {
        opts.onChanged?.();
        return;
      }
      setView(null);
      opts.onDone(outcome === "mail" ? request.notices.mail() : request.notices.sent(to));
    };
    dialog = (
      <EmailReviewDialog
        key={request.title}
        open
        title={request.title}
        draft={draft}
        account={state.connection}
        clientId={state.clientId}
        attachments={attachments}
        readOnly={readOnly}
        toMailto={buildMailto}
        record={request.record}
        onSettled={settle}
        onClose={() => setView(null)}
        onConnectAgain={
          state.clientId !== null && state.key !== null
            ? async () => {
                const next = await connectOutlookAccount({
                  clientId: state.clientId as string,
                  key: state.key as string,
                  oldConnectionId: state.connection?.connectionId ?? null,
                  isGone: () => goneRef.current,
                });
                if (next)
                  setView((v) => (v ? { ...v, state: { ...v.state, connection: next } } : v));
                return next;
              }
            : undefined
        }
        onShowFile={async () => {
          const files = attachments.length > 0 ? attachments : await request.prepare();
          if (files.length === 0) throw new Error("There is no file to show.");
          await revealItemInDir(files[0].path);
        }}
        onOpenSettings={options.onOpenSettings}
      />
    );
  }

  return { start, starting, dialog };
}
