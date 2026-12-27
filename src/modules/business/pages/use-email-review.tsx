/**
 * Email review for the business pages: one hook that opens the review dialog for any email, plus
 * the document helpers the Generate buttons and the email attachments share, and the Outlook
 * connect step shared by the Email tab and the dialog. No SQL here; persistence goes through
 * `src/core`, files through `src/modules/business/invoice-files.ts`, Outlook through `src/outlook.ts`.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  EmailReviewDialog,
  type EmailAttachment,
  type EmailReviewAccount,
  type EmailReviewDraft,
  type EmailReviewOutcome,
} from "../../../components";
import { useBookReadOnly } from "../../../book-access";
import {
  buildEstimateRenderSpec,
  buildMailto,
  buildRenderSpec,
  buildStatementSpec,
  getEstimateDetail,
  getInvoiceDetail,
  markDocumentsEmailed,
  recordEstimateDocument,
  recordInvoiceDocument,
  type ArchivedInvoiceFile,
  type ExistingInvoiceDocument,
  type Repositories,
} from "../../../core";
import {
  archiveEstimateDocuments,
  archiveInvoiceDocuments,
  archiveStatementPdf,
  INVALID_LOGO_MESSAGE,
} from "../invoice-files";
import { connectOutlookAccount, loadOutlookSettings, outlookKey } from "../../../outlook";
import { loadSettings } from "../../../settings";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving documents.";
    if (obj.kind === "invalid_logo") return INVALID_LOGO_MESSAGE;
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

/**
 * The repositories the document helpers below last worked with. A real send marks its attached
 * documents emailed through them, so every page that sends (and none of them has to pass its
 * repositories to the hook) gets the marking. `UseEmailReviewOptions.repos` wins when given.
 */
let lastRepos: Repositories | null = null;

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
  lastRepos = repos;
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
  lastRepos = repos;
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
  lastRepos = repos;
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

// ---------------------------------------------------------------- the hook

/** Marks the attached files emailed; a failure is returned as a warning and never undoes the send. */
export async function markAttachmentsEmailed(
  repos: Repositories | null,
  paths: string[],
  page: "invoice" | "estimate",
): Promise<string | null> {
  if (paths.length === 0) return null;
  const warning = `The files could not be marked as emailed, so they can still be deleted from the ${page} page.`;
  if (repos === null) return warning;
  try {
    await markDocumentsEmailed(repos, paths, new Date().toISOString());
    return null;
  } catch {
    return warning;
  }
}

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
  /** Where a real send marks its attached documents emailed; defaults to the repositories the document helpers last used. */
  repos?: Repositories;
  /** The page whose files are sent, named in the marking-failure warning; default "invoice". */
  documentPage?: "invoice" | "estimate";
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
    const settle = async (outcome: EmailReviewOutcome, to: string) => {
      const opts = latest.current;
      // Close first so Send / Mark as sent cannot be used again while the files are being marked.
      if (outcome !== "unrecorded") setView(null);
      // The email went out (also when it could not be recorded, or the user confirmed it was sent):
      // its generated files are now "emailed" and can no longer be deleted. A test send never gets here.
      const warning = await markAttachmentsEmailed(
        opts.repos ?? lastRepos,
        attachments.map((a) => a.path),
        opts.documentPage ?? "invoice",
      );
      if (outcome === "unrecorded") {
        opts.onChanged?.();
        if (warning !== null) opts.onError(warning);
        return;
      }
      const done = outcome === "mail" ? request.notices.mail() : request.notices.sent(to);
      opts.onDone(warning === null ? done : `${done} ${warning}`);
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
        onSettled={(outcome, to) => void settle(outcome, to)}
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
