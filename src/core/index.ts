/**
 * Public entry of the core data-access layer.
 *
 * BOUNDARY RULE: code outside `src/core/` imports from THIS module only —
 * never from `core/adapters/*` or `core/repositories/*` directly (enforced by
 * the `no-restricted-imports` rule in eslint.config.js). All SQL lives inside
 * this package; UI components never issue queries. See src/core/README.md.
 */
import type { BatchStatement, Database, ExecuteResult } from "./db";
import { createAccountsRepo, type AccountsRepo } from "./repositories/accounts";
import { createStatementsRepo, type StatementsRepo } from "./repositories/statements";
import { createAgentQueriesRepo, type AgentQueriesRepo } from "./repositories/agent-queries";
import { createChatRepo, type ChatRepo } from "./repositories/chat";
import { createChangeSetsRepo, type ChangeSetsRepo } from "./repositories/change-sets";
import { createPdfLayoutsRepo, type PdfLayoutsRepo } from "./repositories/pdf-layouts";
import { createQuickbooksRepo, type QuickbooksRepo } from "./repositories/quickbooks";
import {
  createTaxLinesRepo,
  resolveEffectiveTaxLines,
  type TaxLinesRepo,
} from "./repositories/tax-lines";
import { createBankDetailsRepo, type BankDetailsRepo } from "./repositories/bank-details";
import { createAccountViewsRepo } from "./repositories/account-views";
import type { AccountViewsRepo } from "./account-view-types";
import {
  createEntityTransactionsRepo,
  type EntityTransactionsRepo,
} from "./repositories/entity-transactions";
import { createEntityActivityRepo, type EntityActivityRepo } from "./repositories/entity-activity";
import {
  createTransactionSearchRepo,
  type TransactionSearchRepo,
} from "./repositories/transaction-search";
import { createCategoriesRepo, type CategoriesRepo } from "./repositories/categories";
import {
  annotateImportRowsWithDedup,
  commitReviewedImport,
  type DuplicateDecision,
  type ImportCommitProgress,
  type ImportCommitStage,
  type ImportDedupState,
  type ImportReviewRow,
  type ReviewedImportCommitInput,
  type ReviewedImportCommitResult,
} from "./import-review";
import {
  buildQuickAddDraft,
  createManualPayment,
  deletePayment,
  resolvePayeeDefaults,
  updateManualPayment,
  type ManualPaymentInput,
  type PaymentQuickAddDraft,
} from "./payment-entry";
import {
  getBillPayGridForYear,
  type BillPayGrid,
  type BillPayGridCell,
  type BillPayGridCellPayment,
  type BillPayGridMonthTotal,
  type BillPayGridRow,
} from "./payment-grid";
import {
  dismissRecurringBillSuggestion,
  getRecurringBillSuggestions,
  getRecurringDashboardMonth,
  linkRecurringPayment,
  type RecurringPaymentTarget,
  type RecurringBillSuggestion,
  type RecurringBillStatus,
  type RecurringDashboardItem,
  type RecurringDashboardMonth,
  type RecurringDashboardOptions,
} from "./recurring-dashboard";
import { createLedgerRepo, type LedgerRepo } from "./repositories/ledger";
import { createGnucashPushesRepo, type GnucashPushesRepo } from "./repositories/gnucash-pushes";
import {
  createStatementLibraryRepo,
  type StatementLibraryRepo,
} from "./repositories/statement-library";
import { createExportRepo, type ExportRepo } from "./repositories/export";
import {
  createInvestmentExportSkipsRepo,
  type InvestmentExportSkipsRepo,
} from "./investments/export-skips";
import { createImportLogRepo, type ImportLogRepo } from "./repositories/import-log";
import { createPaymentsRepo, type PaymentsRepo } from "./repositories/payments";
import { createPayeesRepo, type PayeesRepo } from "./repositories/payees";
import { createBillsRepo, type BillsRepo } from "./repositories/bills";
import { createInsuranceRepo, type InsuranceRepo } from "./repositories/insurance";
import { createReceiptsRepo, type ReceiptsRepo } from "./repositories/receipts";
import { createPayeeAliasesRepo, type PayeeAliasesRepo } from "./repositories/payee-aliases";
import {
  createBusinessOutlookRepo,
  type BusinessOutlookRepo,
} from "./business/repositories/business-outlook";
import { createPrivacyDataRepo, type PrivacyDataRepo } from "./privacy/repositories/privacy-data";
import {
  createPrivacyOutlookRepo,
  type PrivacyOutlookRepo,
} from "./privacy/repositories/privacy-outlook";
import {
  createPrivacyMembersRepo,
  type PrivacyMembersRepo,
} from "./privacy/repositories/privacy-members";
import {
  createPrivacyCustomFieldsRepo,
  type PrivacyCustomFieldsRepo,
} from "./privacy/repositories/privacy-custom-fields";
import {
  createPrivacySettingsRepo,
  type PrivacySettingsRepo,
} from "./privacy/repositories/privacy-settings";
import {
  createPrivacyImportsRepo,
  type PrivacyImportsRepo,
} from "./privacy/repositories/privacy-imports";
import {
  createPrivacyLettersRepo,
  type PrivacyLettersRepo,
} from "./privacy/repositories/privacy-letters";
import {
  createPrivacyRepliesRepo,
  type PrivacyRepliesRepo,
} from "./privacy/repositories/privacy-replies";
import {
  createPrivacySightingsRepo,
  type PrivacySightingsRepo,
} from "./privacy/repositories/privacy-sightings";
import {
  createPrivacyCatalogRepo,
  type PrivacyCatalogRepo,
} from "./privacy/repositories/privacy-catalog";
import { createBookSettingsRepo, type BookSettingsRepo } from "./repositories/book-settings";
import { createRecurringBillsRepo, type RecurringBillsRepo } from "./repositories/recurring-bills";
import { createBusinessesRepo } from "./business/repositories/businesses";
import { createBusinessFinanceRepo } from "./business/repositories/business-finance";
import { createCategoryMoveRepo, type CategoryMoveRepo } from "./repositories/category-move";
import type { BusinessFinanceRepo } from "./business/business-finance-types";
import { createInvoicesRepo } from "./business/repositories/invoices";
import { createInvoicePaymentsRepo } from "./business/repositories/invoice-payments";
import { createEstimatesRepo } from "./business/repositories/estimates";
import { createRecurringSchedulesRepo } from "./business/repositories/recurring";
import { createTimeLogRepo } from "./business/repositories/time-log";
import { createCollectionsRepo } from "./business/repositories/collections";
import { createBusinessReportsRepo } from "./business/repositories/business-reports";
import { createDonationsRepo, type DonationsRepo } from "./business/repositories/invoice-donations";
import { createCommoditiesRepo, type CommoditiesRepo } from "./repositories/commodities";
import {
  createInvestmentAccountsRepo,
  type InvestmentAccountsRepo,
} from "./investments/repositories/investment-accounts";
import {
  createInvestmentImportsRepo,
  type InvestmentImportsRepo,
} from "./investments/repositories/investment-imports";
import { createPricesRepo, type PricesRepo } from "./repositories/prices";
import { createLotsRepo, type LotsRepo } from "./investments/repositories/lots";
import {
  createInvestmentReportsRepo,
  type InvestmentReportsRepo,
} from "./investments/repositories/report-queries";
import {
  createContributionLimitsRepo,
  type ContributionLimitsRepo,
} from "./investments/repositories/contribution-limits";
import {
  createRetirementTagsRepo,
  type RetirementTagsRepo,
} from "./investments/repositories/retirement-tags";
import {
  createMetalProductsRepo,
  type MetalProductsRepo,
} from "./investments/repositories/metal-products";
import { linkReportDatabase } from "./report-db-link";
import {
  allTimeWindow,
  calendarYearWindow,
  formatCentsDecimal,
  formatPaymentsCsv,
  formatReportCsv,
  formatYearSheetCsv,
  listPaymentsForReport,
  runReportQuery,
  trailing12Window,
  validateReportFilter,
  yoyWindowForCalendarYear,
} from "./report-queries";

import { createModuleSchemaRepo, type ModuleSchemaRepo } from "./module-schema";
export type { BatchStatement, Database, ExecuteResult, ModuleSchemaStatus, SqlValue } from "./db";
export {
  DatabaseLockedError,
  EntityInUseError,
  ForeignKeyViolationError,
  ImportRecordNotFoundError,
  PayeeMergeError,
  StaleTransactionError,
  ValidationError,
  isSqliteLockErrorMessage,
  mapSqliteError,
} from "./errors";
export {
  ReconciledTransactionError,
  SPLIT_COUNTERPART_LABEL,
  UnbalancedTransactionError,
  type StaleGuardOptions,
  assertTransactionUnchanged,
  balanceAsOf,
  createIncome,
  createTransfer,
  deleteTransaction,
  reconciledAccountIds,
  reconciledLockMessage,
  getAccountTree,
  getRegister,
  getTransaction,
  naturalBalance,
  postTransaction,
  setOpeningBalance,
  updateTransaction,
} from "./ledger";
export {
  CHECK_NUMBER_MAX_LENGTH,
  checkNumberFromCsvCell,
  checkNumberFromDescription,
  normalizeCheckNumber,
} from "./check-number";
export { getRegisterSummary } from "./register-summary";
export type { RegisterSummary } from "./register-summary";
export {
  ReconciliationError,
  TransactionNotFoundError,
  finish,
  getBalances,
  getInProgress,
  getReconcileSummaries,
  getStatementPrefill,
  hasOtherReconciledSplits,
  isReconcilable,
  listCandidates,
  listHistory,
  setCleared,
  startOrResume,
  unreconcile,
} from "./reconciliation";
export type { ReconcileBalances, ReconcileSummary } from "./reconciliation";
export type {
  AccountTreeNode,
  AccountTreeOptions,
  BalanceOptions,
  IncomeInput,
  RegisterRow,
  TransferInput,
} from "./ledger";
export type {
  AccountBalanceRow,
  GnucashBookImportInput,
  GnucashBookImportResult,
  LedgerRepo,
  RegisterQuery,
  ReconcileSummaryRow,
  RegisterSplitRow,
} from "./repositories/ledger";
export type {
  AccountSubtype,
  AccountSystemRole,
  AccountType,
  LedgerAccount,
  LedgerAccountPatch,
  NewLedgerAccount,
  NewSplit,
  NewTransaction,
  ReconcileCandidate,
  ReconcileState,
  Reconciliation,
  Split,
  Transaction,
  TransactionSource,
} from "./entities";
export { parsePaymentCells } from "./cell-parser";
export { buildPayeeProposals, normalizePayeeLabel } from "./payee-normalization";
export type {
  Account,
  AccountKind,
  AccountPatch,
  BillFrequency,
  Category,
  CategoryPatch,
  ImportLogEntry,
  NewAccount,
  NewCategory,
  NewImportLogEntry,
  NewPayee,
  NewPayment,
  NewRecurringBill,
  Payee,
  PayeePatch,
  Payment,
  PaymentPatch,
  PaymentSource,
  RecurringBill,
  RecurringBillPatch,
  RecurringBillPaymentLink,
  XlsxBusinessKey,
} from "./entities";
export type {
  AccountHint,
  AccountHintKind,
  CategorySuggestion,
  NormalizedPayeeLabel,
  PayeeProposal,
} from "./payee-normalization";
export type {
  ParsePaymentCellsResult,
  ParsedPaymentCellRecord,
  PaymentCellInput,
  UnparsedPaymentCell,
} from "./cell-parser";
export type { AccountsRepo } from "./repositories/accounts";
export type { CategoriesRepo } from "./repositories/categories";
export type { ImportLogRepo } from "./repositories/import-log";
export type { PaymentFilter, PaymentsRepo } from "./repositories/payments";
export type { PayeesRepo, PayeeUsage } from "./repositories/payees";
export { duplicatePayeeGroups, payeeIsInUse, payeeNameKey, payeeUsageText } from "./payee-usage";
export { statementNameKey } from "./payee-key";
export {
  dropFundingTail,
  loadPayeeMatchContext,
  matchImportPayees,
  matchPayee,
  payeeDuplicateKey,
  statementPayeeName,
} from "./payee-match";
export type { PayeeMatch, PayeeMatchCandidate } from "./payee-match";
export { aliasUpsertStatement } from "./repositories/payee-aliases";
export type { PayeeAliasMatch, PayeeAliasesRepo } from "./repositories/payee-aliases";
export type { RecurringBillsRepo } from "./repositories/recurring-bills";
export {
  ACCOUNT_VIEW_PRESETS,
  DEFAULT_ACCOUNT_VIEW_SORT,
  DEFAULT_ACCOUNT_VIEW_STATE,
  EMPTY_ACCOUNT_VIEW_CRITERIA,
  accountViewRefKey,
} from "./account-view-types";
export type {
  AccountViewCriteria,
  AccountViewInput,
  AccountViewPreset,
  AccountViewPresetId,
  AccountViewRef,
  AccountViewRow,
  AccountViewSort,
  AccountViewSortKey,
  AccountViewState,
  AccountViewTotals,
  AccountViewTypeTotal,
  AccountViewsRepo,
  ReportAccountScope,
  ResolvedAccountView,
  SavedAccountView,
} from "./account-view-types";
export {
  matchAccountView,
  presetById,
  reportScopeForView,
  resolveAccountView,
  validateAccountViewCriteria,
  validateAccountViewSort,
} from "./account-views";
export { createAccountViewsRepo } from "./repositories/account-views";
export { closeAccount, closeBlocker, reopenAccount } from "./account-closing";
export type { ClosingNoun } from "./account-closing";
export type { AccountClosingRepos } from "./account-closing";
export { listEntityTransactions } from "./entity-transactions";
export type {
  EntityKind,
  EntityRef,
  EntityTransactionOptions,
  EntityTransactionRow,
  EntityTransactions,
} from "./entity-transactions";
export { listEntityActivity, listActivityYears, periodBounds } from "./entity-activity";
export type { EntityPeriod, EntityActivity, EntityActivitySummary } from "./entity-activity";
export { createEntityActivityRepo } from "./repositories/entity-activity";
export type { EntityActivityRepo } from "./repositories/entity-activity";
export {
  TRANSACTION_SEARCH_DEFAULT_LIMIT,
  TRANSACTION_SEARCH_MAX_LIMIT,
  hasSearchCriteria,
  matchesSearchWords,
  normalizeSearchText,
  parseSearchAmount,
  searchTransactions,
} from "./transaction-search";
export type {
  TransactionSearchQuery,
  TransactionSearchResult,
  TransactionSearchRow,
  TransactionSearchStatus,
} from "./transaction-search";
export { createTransactionSearchRepo } from "./repositories/transaction-search";
export type {
  SearchAccountRow,
  SearchCandidateRow,
  TransactionSearchRepo,
} from "./repositories/transaction-search";
export { DEFAULT_PAYMENT_SORT, applyPaymentQuery, monthWindow, shiftMonth } from "./payment-query";
export type {
  PaymentNameLookup,
  PaymentQuery,
  PaymentSort,
  PaymentSortKey,
  PaymentStatus,
} from "./payment-query";
export type { EntityTransactionsRepo } from "./repositories/entity-transactions";
export { createStatementsRepo } from "./repositories/statements";
export { createAgentQueriesRepo } from "./repositories/agent-queries";
export type { AgentQueriesRepo } from "./repositories/agent-queries";
export { createChatRepo } from "./repositories/chat";
export type { ChatRepo } from "./repositories/chat";
export { createChangeSetsRepo } from "./repositories/change-sets";
export type { ChangeSetInsertInput, ChangeSetsRepo } from "./repositories/change-sets";
export { createPdfLayoutsRepo } from "./repositories/pdf-layouts";
export type {
  PdfLayoutInput,
  PdfLayoutRecord,
  PdfLayoutSource,
  PdfLayoutsRepo,
} from "./repositories/pdf-layouts";
export * from "./pdf-types";
export * from "./pdf-statement";
export * from "./pdf-ai";
export * from "./pdf-import";
export * from "./change-set-types";
export * from "./change-sets";
export * from "./txf-types";
export * from "./txf";
export * from "./workbook-types";
export * from "./bill-types";
export * from "./bill-files";
export * from "./bill-extract";
export * from "./bill-matching";
export { billStatus, chooseBillForDocument, ftsQuery } from "./repositories/bills";
export type { BillsRepo } from "./repositories/bills";
export type { InsuranceRepo } from "./repositories/insurance";
export type { ReceiptsRepo } from "./repositories/receipts";
export { createReceiptsRepo } from "./repositories/receipts";
export {
  getModuleInstalled,
  installModule,
  isModuleRemoved,
  moduleInstalledKey,
  setModuleInstalled,
} from "./module-install";
export type { BookSettingsRepo } from "./repositories/book-settings";
export * from "./category-move";
export type {
  AccountRef,
  BusinessTaxLineRow,
  CategoryMergeRow,
  CategoryMoveRepo,
  PayeeDefaultRow,
  SplitMoveRow,
} from "./repositories/category-move";
export * from "./statement-archive-names";
export * from "./bank-details";
export * from "./agent-bill-tools";
export * from "./agent-statement-tools";
export * from "./agent-ledger-actions";
export * from "./ledger-action-types";
export * from "./statement-library-types";
export * from "./statement-library";
export { createStatementLibraryRepo } from "./repositories/statement-library";
export * from "./gnucash-push-types";
export * from "./gnucash-push";
export type {
  GnucashPush,
  GnucashPushLink,
  GnucashPushesRepo,
  NewGnucashPush,
  NewGnucashPushLink,
} from "./repositories/gnucash-pushes";
export * from "./bill-action-types";
export * from "./bill-actions";
export * from "./agent-receipt-tools";
export * from "./receipt-action-types";
export * from "./receipt-actions";
export * from "./receipt-types";
export * from "./receipts";
export { createBankDetailsRepo };
export type { BankDetailsRepo };
export { createTaxLinesRepo, resolveEffectiveTaxLines };
export type { TaxLinesRepo };
export type {
  ChatRole,
  GpuInfo,
  GpuVendor,
  HardwareProfile,
  HardwareTier,
  JsonSchema,
  LlmChatOptions,
  LlmChatRequest,
  LlmChatResult,
  LlmError,
  LlmErrorKind,
  LlmMessage,
  LlmModelInfo,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
  LlmToolSpec,
  LoadedModel,
  LocalOnlyMode,
  ModelRecommendation,
  OllamaStatus,
  ReadonlySqlResult,
} from "./llm-types";
export type {
  AccountNode,
  AgentTool,
  AgentToolContext,
  DatePreset,
  DateRangeArg,
  Money,
  Provenance,
  ReadonlySqlPort,
  SplitAggregateRow,
  SplitDetailRow,
  SplitFilter,
  SplitGroupBy,
  ToolResult,
} from "./agent-tool-types";
export type {
  AccountTaxLineMapping,
  ChatConversation,
  ChatMessageRecord,
  ChatToolCallRecord,
  NewChatMessage,
  NewChatToolCall,
  TaxLine,
  TaxLineKind,
} from "./chat-types";
export {
  RECOMMENDATIONS_VERSION,
  classifyHardwareTier,
  isToolCapableLocalModel,
  recommendModel,
} from "./model-policy";
export { createAgentToolCatalog, formatMoney, resolveDateRange } from "./agent-tools";
export {
  AGENT_SYSTEM_PROMPT,
  MAX_TOOL_ROUNDS,
  TAX_DISCLAIMER,
  cancelAgentTurn,
  isNoAnswerText,
  runAgentTurn,
  toolResultMessage,
} from "./agent-loop";
export type { AgentAnswer, AgentEvent, AgentLoopDeps, AgentTurnInput } from "./agent-loop";
export { clarifyQuestion } from "./ask-clarify";
export type { ClarifyInput, ClarifyRecentMessage, ClarifyResult } from "./ask-clarify";
export type { AskAttachment } from "./ask-attachments";
export { attachedLine, buildAttachments } from "./ask-attachments";
export type { StatementCommitInput, StatementsRepo } from "./repositories/statements";
export {
  DEFAULT_MATCH_WINDOW_DAYS,
  StatementImportError,
  StatementParseError,
} from "./statement-types";
export type {
  AccountStatement,
  CsvAmountMapping,
  CsvDateFormat,
  CsvMapping,
  CsvTable,
  LineDecision,
  ParsedStatementFile,
  PlanLineStatus,
  PlanMatch,
  PlanSuggestion,
  StatementAccountKey,
  StatementFormat,
  StatementImportDecisions,
  StatementImportPlan,
  StatementImportResult,
  StatementImportSummary,
  StatementLine,
  StatementPlanLine,
  UnparsedLine,
} from "./statement-types";
export { archiveAccountLabel, archiveYear, validateImportArchive } from "./import-archive";
export type { ImportArchive } from "./import-archive";
export {
  applyCsvMapping,
  csvHeaderSignature,
  csvMappingFitsTable,
  parseCsvTable,
} from "./statement-csv";
export { flipStatementLines, sectionDirection } from "./statement-direction";
export type { SectionDirection } from "./statement-direction";
export { isOfx, parseOfx } from "./statement-ofx";
export { decodeStatementBytes, sha256Hex } from "./statement-text";
export {
  commitStatementImport,
  deleteUndoneStatementImport,
  listStatementImports,
  parseStatementFile,
  planStatementImport,
  prepareUndoneImportDelete,
  suggestAccountForStatement,
  suggestCounterpart,
  suggestCsvProfile,
  undoStatementImport,
} from "./statement-import";
export type {
  ReportDimension,
  ReportFilter,
  ReportGrain,
  ReportPaymentRow,
  ReportQuerySpec,
  ReportRow,
} from "./report-queries";
export {
  allTimeWindow,
  annotateImportRowsWithDedup,
  calendarYearWindow,
  commitReviewedImport,
  formatCentsDecimal,
  formatPaymentsCsv,
  formatReportCsv,
  formatYearSheetCsv,
  getBillPayGridForYear,
  buildQuickAddDraft,
  createManualPayment,
  deletePayment,
  listPaymentsForReport,
  resolvePayeeDefaults,
  runReportQuery,
  trailing12Window,
  updateManualPayment,
  validateReportFilter,
  yoyWindowForCalendarYear,
  getRecurringDashboardMonth,
  linkRecurringPayment,
  getRecurringBillSuggestions,
  dismissRecurringBillSuggestion,
};
export type {
  BillPayGrid,
  BillPayGridCell,
  BillPayGridCellPayment,
  BillPayGridMonthTotal,
  BillPayGridRow,
  DuplicateDecision,
  ImportCommitProgress,
  ImportCommitStage,
  ImportDedupState,
  ImportReviewRow,
  ManualPaymentInput,
  PaymentQuickAddDraft,
  RecurringBillStatus,
  RecurringDashboardItem,
  RecurringDashboardMonth,
  RecurringDashboardOptions,
  RecurringPaymentTarget,
  RecurringBillSuggestion,
  ReviewedImportCommitInput,
  ReviewedImportCommitResult,
};
export { openRustSqliteDatabase } from "./adapters/rust-sqlite";
export { formatLocalIsoDate, localToday } from "./local-date";
export { SUPPORTED_GNUCASH_RESAVE } from "./gnucash-types";
export type {
  GnucashAccount,
  GnucashAccountType,
  GnucashBook,
  GnucashBookAccount,
  GnucashBookCounts,
  GnucashBookProbe,
  GnucashBookSplit,
  GnucashBookTransaction,
  GnucashSkippedItem,
  GnucashSplit,
  GnucashTransaction,
  GnucashTransactionError,
  GnucashTransactionList,
} from "./gnucash-types";
export {
  GnucashMappingConflictError,
  MAPPING_ACCOUNT_TYPES,
  MAPPING_CATEGORY_TYPES,
  applyAccountMapping,
  applyCategoryMapping,
  clearMapping,
  mappingAccountTargets,
  mappingCategoryTargets,
  mappingStatus,
  suggestAccountMappings,
  suggestCategoryMappings,
} from "./gnucash-mapping";
export type { MappingKind, MappingStatus, MappingSuggestion } from "./gnucash-mapping";
export {
  FullImportConflictError,
  commitFullGnucashImport,
  planFullGnucashImport,
  summarizeFullImport,
} from "./gnucash-full-import";
export type {
  FullImportAccountPlan,
  FullImportAlreadyImported,
  FullImportDecisions,
  FullImportNotImported,
  FullImportOptions,
  FullImportOverlap,
  FullImportPayeePlan,
  FullImportPlan,
  FullImportResult,
  FullImportSummary,
  FullImportTxnPlan,
} from "./gnucash-full-import";
export { commitGnucashImport, planGnucashImport } from "./gnucash-import";
export type {
  GnucashImportApproval,
  GnucashImportFieldDiff,
  GnucashImportOptions,
  GnucashImportPlan,
  GnucashImportPlanMergeCandidateRow,
  GnucashImportPlanNewRow,
  GnucashImportPlanUnchangedRow,
  GnucashImportPlanUnmappableRow,
  GnucashImportPlanUnreadableRow,
  GnucashImportPlanUpdatedRow,
  GnucashImportResult,
} from "./gnucash-import";
export * from "./quickbooks-types";
export { normalizeQuickbooksType, parseQuickbooksFiles } from "./quickbooks-parse";
export * from "./import-detect";
export {
  commitQuickbooksImport,
  planQuickbooksImport,
  summarizeQuickbooksImport,
} from "./quickbooks-import";
export { createQuickbooksRepo } from "./repositories/quickbooks";
export type {
  QuickbooksAccountRef,
  QuickbooksCommitInput,
  QuickbooksRepo,
} from "./repositories/quickbooks";
export { divRoundHalfAway, valueCents } from "./money-math";
export * from "./export";
export type { ExportRepo } from "./repositories/export";
export type { CommoditiesRepo } from "./repositories/commodities";
export type { PricesRepo } from "./repositories/prices";

/** Every repository, wired to one database connection. */
export interface Repositories {
  accounts: AccountsRepo;
  bankDetails: BankDetailsRepo;
  bills: BillsRepo;
  insurance: InsuranceRepo;
  receipts: ReceiptsRepo;
  businesses: ReturnType<typeof createBusinessesRepo>;
  businessFinance: BusinessFinanceRepo;
  invoices: ReturnType<typeof createInvoicesRepo>;
  invoicePayments: ReturnType<typeof createInvoicePaymentsRepo>;
  estimates: ReturnType<typeof createEstimatesRepo>;
  recurringSchedules: ReturnType<typeof createRecurringSchedulesRepo>;
  timeLog: ReturnType<typeof createTimeLogRepo>;
  collections: ReturnType<typeof createCollectionsRepo>;
  businessReports: ReturnType<typeof createBusinessReportsRepo>;
  donations: DonationsRepo;
  commodities: CommoditiesRepo;
  investmentAccounts: InvestmentAccountsRepo;
  investmentImports: InvestmentImportsRepo;
  prices: PricesRepo;
  lots: LotsRepo;
  investmentReports: InvestmentReportsRepo;
  contributionLimits: ContributionLimitsRepo;
  retirementTags: RetirementTagsRepo;
  metalProducts: MetalProductsRepo;
  agentQueries: AgentQueriesRepo;
  chat: ChatRepo;
  changeSets: ChangeSetsRepo;
  pdfLayouts: PdfLayoutsRepo;
  taxLines: TaxLinesRepo;
  accountViews: AccountViewsRepo;
  categories: CategoriesRepo;
  categoryMove: CategoryMoveRepo;
  entityActivity: EntityActivityRepo;
  entityTransactions: EntityTransactionsRepo;
  transactionSearch: TransactionSearchRepo;
  importLog: ImportLogRepo;
  ledger: LedgerRepo;
  /** Records of transactions pushed into a GnuCash book. */
  gnucashPushes: GnucashPushesRepo;
  /** Stored statement files and their embedded text chunks. */
  statementLibrary: StatementLibraryRepo;
  /** Export reads (accounts, transactions in a range); see `selectForExport`. */
  exportData: ExportRepo;
  /** Accounts the Investments module leaves out of an export (empty without its tables). */
  investmentExportSkips: InvestmentExportSkipsRepo;
  payees: PayeesRepo;
  payeeAliases: PayeeAliasesRepo;
  outlook: BusinessOutlookRepo;
  privacyMembers: PrivacyMembersRepo;
  privacySettings: PrivacySettingsRepo;
  privacyCustomFields: PrivacyCustomFieldsRepo;
  privacyLetters: PrivacyLettersRepo;
  privacyImports: PrivacyImportsRepo;
  privacyReplies: PrivacyRepliesRepo;
  privacyOutlook: PrivacyOutlookRepo;
  privacySightings: PrivacySightingsRepo;
  privacyCatalog: PrivacyCatalogRepo;
  privacyData: PrivacyDataRepo;
  bookSettings: BookSettingsRepo;
  moduleSchema: ModuleSchemaRepo;
  payments: PaymentsRepo;
  quickbooks: QuickbooksRepo;
  recurringBills: RecurringBillsRepo;
  statements: StatementsRepo;
  /**
   * Run a prebuilt statement list as ONE atomic SQLite transaction in a
   * single round trip — the import-commit path. Inside `withTransaction` the
   * statements run inline, atomic with the outer transaction.
   */
  batch(statements: BatchStatement[]): Promise<ExecuteResult[]>;
  /** Execute repository operations atomically in one transaction. */
  withTransaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
}

/** Wire all repositories to a `Database` (any adapter). */
export function createRepositories(db: Database): Repositories {
  function wire(database: Database): Repositories {
    const ledger = createLedgerRepo(database);
    const repos: Repositories = {
      accounts: createAccountsRepo(database, ledger),
      bankDetails: createBankDetailsRepo(database),
      bills: createBillsRepo(database),
      insurance: createInsuranceRepo(database),
      receipts: createReceiptsRepo(database),
      businesses: createBusinessesRepo(database),
      businessFinance: createBusinessFinanceRepo(database),
      invoices: createInvoicesRepo(database),
      invoicePayments: createInvoicePaymentsRepo(database),
      estimates: createEstimatesRepo(database),
      recurringSchedules: createRecurringSchedulesRepo(database),
      timeLog: createTimeLogRepo(database),
      collections: createCollectionsRepo(database),
      businessReports: createBusinessReportsRepo(database),
      donations: createDonationsRepo(database),
      commodities: createCommoditiesRepo(database),
      investmentAccounts: createInvestmentAccountsRepo(database),
      investmentImports: createInvestmentImportsRepo(database),
      prices: createPricesRepo(database),
      lots: createLotsRepo(database),
      investmentReports: createInvestmentReportsRepo(database),
      contributionLimits: createContributionLimitsRepo(database),
      retirementTags: createRetirementTagsRepo(database),
      metalProducts: createMetalProductsRepo(database),
      agentQueries: createAgentQueriesRepo(database),
      chat: createChatRepo(database),
      changeSets: createChangeSetsRepo(database),
      pdfLayouts: createPdfLayoutsRepo(database),
      taxLines: createTaxLinesRepo(database),
      accountViews: createAccountViewsRepo(database),
      categories: createCategoriesRepo(database, ledger),
      categoryMove: createCategoryMoveRepo(database),
      entityActivity: createEntityActivityRepo(database),
      entityTransactions: createEntityTransactionsRepo(database),
      transactionSearch: createTransactionSearchRepo(database),
      importLog: createImportLogRepo(database),
      ledger,
      gnucashPushes: createGnucashPushesRepo(database),
      statementLibrary: createStatementLibraryRepo(database),
      exportData: createExportRepo(database),
      investmentExportSkips: createInvestmentExportSkipsRepo(database),
      payees: createPayeesRepo(database, ledger),
      payeeAliases: createPayeeAliasesRepo(database),
      outlook: createBusinessOutlookRepo(database),
      privacyMembers: createPrivacyMembersRepo(database),
      privacySettings: createPrivacySettingsRepo(database),
      privacyCustomFields: createPrivacyCustomFieldsRepo(database),
      privacyLetters: createPrivacyLettersRepo(database),
      privacyImports: createPrivacyImportsRepo(database),
      privacyReplies: createPrivacyRepliesRepo(database),
      privacyOutlook: createPrivacyOutlookRepo(database),
      privacySightings: createPrivacySightingsRepo(database),
      privacyCatalog: createPrivacyCatalogRepo(database),
      privacyData: createPrivacyDataRepo(database),
      bookSettings: createBookSettingsRepo(database),
      moduleSchema: createModuleSchemaRepo(database),
      payments: createPaymentsRepo(database, ledger),
      quickbooks: createQuickbooksRepo(database),
      recurringBills: createRecurringBillsRepo(database),
      statements: createStatementsRepo(database),
      batch(statements: BatchStatement[]): Promise<ExecuteResult[]> {
        return database.batch(statements);
      },
      withTransaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
        return database.transaction((txDb) => work(wire(txDb)));
      },
    };
    linkReportDatabase(repos, database);
    return repos;
  }

  return wire(db);
}
export {
  getDashboardOverview,
  overviewPeriods,
  percentChange,
  type DashboardCategoryTotal,
  type DashboardOverview,
  type DashboardOverviewOptions,
} from "./dashboard-overview";

// Installable modules: each folder's barrel is its public surface.
export {
  createModuleSchemaRepo,
  getModuleSchemaVersion,
  hasModuleSchema,
  moduleTablesPresent,
  SCHEMA_MODULE_IDS,
  type ModuleSchemaRepo,
} from "./module-schema";
export * from "./business";
export {
  DocumentDeleteError,
  deleteEstimateDocument,
  deleteInvoiceDocument,
  documentDeletable,
  markDocumentsEmailed,
  type DocumentDeleteCode,
  type DocumentFileIo,
} from "./business/invoice-documents";
export {
  testMessage,
  testSubject,
  validTestAddress,
  type TestMessage,
  type TestMessageInput,
} from "./test-send";
export * from "./privacy";
export * from "./investments";
