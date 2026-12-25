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
  type RecurringBillSuggestion,
  type RecurringBillStatus,
  type RecurringDashboardItem,
  type RecurringDashboardMonth,
  type RecurringDashboardOptions,
} from "./recurring-dashboard";
import { createLedgerRepo, type LedgerRepo } from "./repositories/ledger";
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
} from "./repositories/business-outlook";
import { createPrivacyDataRepo, type PrivacyDataRepo } from "./repositories/privacy-data";
import { createPrivacyOutlookRepo, type PrivacyOutlookRepo } from "./repositories/privacy-outlook";
import { createPrivacyMembersRepo, type PrivacyMembersRepo } from "./repositories/privacy-members";
import {
  createPrivacySettingsRepo,
  type PrivacySettingsRepo,
} from "./repositories/privacy-settings";
import { createPrivacyImportsRepo, type PrivacyImportsRepo } from "./repositories/privacy-imports";
import { createPrivacyLettersRepo, type PrivacyLettersRepo } from "./repositories/privacy-letters";
import { createPrivacyRepliesRepo, type PrivacyRepliesRepo } from "./repositories/privacy-replies";
import {
  createPrivacySightingsRepo,
  type PrivacySightingsRepo,
} from "./repositories/privacy-sightings";
import { createPrivacyCatalogRepo, type PrivacyCatalogRepo } from "./repositories/privacy-catalog";
import { createBookSettingsRepo, type BookSettingsRepo } from "./repositories/book-settings";
import { createRecurringBillsRepo, type RecurringBillsRepo } from "./repositories/recurring-bills";
import { createBusinessesRepo } from "./repositories/businesses";
import { createBusinessFinanceRepo } from "./repositories/business-finance";
import { createCategoryMoveRepo, type CategoryMoveRepo } from "./repositories/category-move";
import type { BusinessFinanceRepo } from "./business-finance-types";
import { createInvoicesRepo } from "./repositories/invoices";
import { createInvoicePaymentsRepo } from "./repositories/invoice-payments";
import { createEstimatesRepo } from "./repositories/estimates";
import { createRecurringSchedulesRepo } from "./repositories/recurring";
import { createTimeLogRepo } from "./repositories/time-log";
import { createCollectionsRepo } from "./repositories/collections";
import { createBusinessReportsRepo } from "./repositories/business-reports";
import { createDonationsRepo, type DonationsRepo } from "./repositories/invoice-donations";
import { createCommoditiesRepo, type CommoditiesRepo } from "./repositories/commodities";
import {
  createInvestmentAccountsRepo,
  type InvestmentAccountsRepo,
} from "./repositories/investment-accounts";
import { createPricesRepo, type PricesRepo } from "./repositories/prices";
import { createLotsRepo, type LotsRepo } from "./repositories/lots";
import {
  createContributionLimitsRepo,
  type ContributionLimitsRepo,
} from "./repositories/contribution-limits";
import { createRetirementTagsRepo, type RetirementTagsRepo } from "./repositories/retirement-tags";
import { createMetalProductsRepo, type MetalProductsRepo } from "./repositories/metal-products";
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

export type { BatchStatement, Database, ExecuteResult, SqlValue } from "./db";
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
export * from "./business-types";
export * from "./business-finance-types";
export { createBusinessFinanceRepo } from "./repositories/business-finance";
export * from "./business-parse";
export * from "./businesses";
export * from "./invoice-numbering";
export { parseAddressLine, stateCode } from "./data-broker-address";
export * from "./invoice-math";
export * from "./invoices";
export * from "./invoice-matching";
export * from "./bill-types";
export * from "./bill-files";
export * from "./bill-extract";
export * from "./bill-matching";
export { billStatus, chooseBillForDocument, ftsQuery } from "./repositories/bills";
export type { BillsRepo } from "./repositories/bills";
export type { InsuranceRepo } from "./repositories/insurance";
export type { ReceiptsRepo } from "./repositories/receipts";
export { createReceiptsRepo } from "./repositories/receipts";
export * from "./receivables";
export * from "./tracker-import";
export * from "./estimates";
export * from "./recurring";
export * from "./time-log";
export * from "./email";
export * from "./collections";
export { lateFeeNotice, type LateFeeNotice } from "./invoice-late-fee";
export type { SharedOutlookConnection } from "./repositories/business-outlook";
export type {
  PrivacyMember,
  PrivacyMemberInput,
  PrivacyMembersRepo,
} from "./repositories/privacy-members";
export type { PrivacySettings, PrivacySettingsRepo } from "./repositories/privacy-settings";
export type {
  PrivacyImport,
  PrivacyImportInput,
  PrivacyImportsRepo,
} from "./repositories/privacy-imports";
export type {
  PrivacyLetter,
  PrivacyLetterImport,
  PrivacyLetterInput,
  PrivacyLetterKind,
  PrivacyLetterState,
  PrivacyLettersRepo,
} from "./repositories/privacy-letters";
export {
  REPLY_CATEGORIES,
  type PrivacyReply,
  type PrivacyReplyCategory,
  type PrivacyReplyDecidedBy,
  type PrivacyReplyInput,
  type PrivacyRepliesRepo,
} from "./repositories/privacy-replies";
export {
  authenticated as replyAuthenticated,
  checkReplies,
  collectLinks,
  confirmLink,
  identifyBroker,
  isChecking,
  matchLetter,
  modelCategory,
  ruleCategory,
  visibleText,
  type CheckReport,
  type InboxMessage,
  type ListInbox,
  type ReplyModel,
} from "./data-broker-replies";
export { dueFollowups, sendFollowups, type DueFollowup } from "./data-broker-followups";
export type { PrivacyDataRepo } from "./repositories/privacy-data";
export {
  getModuleInstalled,
  isModuleRemoved,
  moduleInstalledKey,
  setModuleInstalled,
} from "./module-install";
export type { PrivacyOutlookConnection, PrivacyOutlookRepo } from "./repositories/privacy-outlook";
export {
  DEFAULT_RESPONSE_DAYS,
  bookHousehold,
  dueAtFor,
  localDay,
  nextLetters,
  retryableLetters,
  SEND_UNKNOWN,
  type NextLetters,
  type QueuedLetter,
  type RetryableLetter,
  emailBrokersOn,
  type RetryableLetters,
  composeReminder,
  refOf,
} from "./data-broker-queue";
export {
  isSending,
  sendErrorCode,
  sendLetterAgain,
  sendNextLetters,
  type LetterMessage,
  type SendAgainResult,
  type SendLetter,
  type SendReport,
} from "./data-broker-send";
export {
  activeCatalog,
  BROKER_CATALOG,
  brokersOff,
  defaultOffIds,
  loadActiveCatalog,
  unregisteredIds,
} from "./data-broker-catalog";
export {
  applyCatalogRefresh,
  CATALOG_SOURCE_URL,
  CatalogRefreshError,
  planCatalogRefresh,
  refreshCatalog,
  type CatalogChange,
  type CatalogContact,
  type CatalogOverlayRow,
  type CatalogRefreshCounts,
  type CatalogRefreshErrorCode,
  type CatalogRefreshPlan,
  type CatalogRefreshRecord,
  type CatalogRegistryDates,
  type CatalogStatus,
  type NotRegistryCount,
  type UpstreamOutcome,
  type UpstreamOutcomeKind,
} from "./data-broker-catalog-refresh";
export type { PrivacyCatalogRepo } from "./repositories/privacy-catalog";
export { checkWording } from "./data-broker-letters";
export {
  brokerForHost,
  matchHit,
  queriesFor,
  UNLISTED_PREFIX,
  runSightings,
  type SearchHit,
  type SearchPort,
  type SearchResult,
  type SentQuery,
  type SightingsReport,
} from "./data-broker-sightings";
export {
  SIGHTING_LABELS,
  SIGHTING_STATUSES,
  type DismissedSighting,
  type PrivacySearch,
  type PrivacySighting,
  type PrivacySightingInput,
  type PrivacySightingsRepo,
  type SightingLabel,
  type SightingStatus,
} from "./repositories/privacy-sightings";
export {
  applyImport,
  planImport,
  readSourceExport,
  type ConflictChoice,
  type ImportChoices,
  type ImportPlan,
  type ImportResult,
  type NotImportedItem,
  type ParsedExport,
  type PlannedLetter,
  type PlannedPerson,
  type PlannedSettings,
  type SourceExport,
} from "./data-broker-import";
export { CONSENTS } from "./data-broker-types";
export type {
  Address as DataBrokerAddress,
  Broker as DataBroker,
  Consent as DataBrokerConsent,
} from "./data-broker-types";
export {
  DEFAULT_PRIVACY_SETTINGS,
  MAX_DAILY_CAP,
  MIN_DAILY_CAP,
} from "./repositories/privacy-settings";
export type { BookSettingsRepo } from "./repositories/book-settings";
export * from "./business-reports";
export * from "./invoice-donations";
export { createDonationsRepo } from "./repositories/invoice-donations";
export type {
  DonatedInvoiceHoursRow,
  DonationRecord,
  DonationReportRow,
  DonationsRepo,
} from "./repositories/invoice-donations";
export * from "./business-finance";
export * from "./business-tax-lines";
export * from "./business-tax";
export * from "./category-move";
export * from "./business-categories";
export type {
  AccountRef,
  BusinessTaxLineRow,
  CategoryMergeRow,
  CategoryMoveRepo,
  PayeeDefaultRow,
  SplitMoveRow,
} from "./repositories/category-move";
export * from "./statements";
export * from "./invoice-xlsx-import";
export * from "./business-action-types";
export * from "./agent-business-tools";
export * from "./business-actions";
export * from "./statement-archive-names";
export * from "./bank-details";
export * from "./agent-bill-tools";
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
  listStatementImports,
  parseStatementFile,
  planStatementImport,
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

export {
  COMMODITY_KINDS,
  COST_BASIS_METHODS,
  DEFAULT_PRICE_SCALE,
  DEFAULT_QUANTITY_SCALE,
  INVESTMENT_ACCOUNT_KINDS,
  PRICE_SOURCES,
  QUANTITY_SCALES,
  QUOTE_SOURCES,
  RETIREMENT_TYPES,
  INVESTMENT_TAX_TREATMENTS,
} from "./investment-types";
export type {
  Commodity,
  CommodityKind,
  CommodityPatch,
  CostBasisMethod,
  HoldingTerm,
  InvestmentAccount,
  InvestmentAccountInput,
  InvestmentAccountKind,
  Lot,
  LotAssignment,
  NewCommodity,
  NewLot,
  NewLotAssignment,
  NewPrice,
  Price,
  PriceSource,
  QuoteSource,
  RetirementType,
  InvestmentTaxTreatment,
} from "./investment-types";
export { divRoundHalfAway, valueCents } from "./money-math";
export {
  BROKERAGE_CASH_NAME,
  INVESTMENT_FEES_PATH,
  INVESTMENT_INCOME_PATHS,
  addHolding,
  brokerageRemoval,
  brokerageRemovals,
  closeBrokerageAccount,
  createBrokerageAccount,
  defaultInvestmentTaxTreatment,
  deleteBrokerageAccount,
  deleteInvestmentTransaction,
  listClosedBrokerages,
  reopenBrokerageAccount,
  holdingTerm,
  holdings,
  investmentInputOf,
  marketValue,
  rebuildLots,
  recordBuy,
  recordCapitalGainDistribution,
  recordDividend,
  recordInterest,
  recordInvestmentFee,
  recordReinvestedDividend,
  recordReturnOfCapital,
  recordSell,
  recordStockSplit,
  replaceInvestmentTransaction,
  snapshotLotChoices,
  transferInKind,
  unrealizedGain,
  updateInvestmentTransaction,
} from "./investments";
export type {
  BrokerageAccount,
  BrokerageAccountInput,
  BuyInput,
  ClosedBrokerage,
  CapitalGainDistributionInput,
  HoldingPosition,
  InvestmentCashInput,
  InvestmentEntry,
  InvestmentInputs,
  InvestmentKind,
  LotChoice,
  LotChoices,
  ReinvestedDividendInput,
  ReturnOfCapitalInput,
  SellInput,
  SellLotChoice,
  StockSplitInput,
  TransferInKindInput,
} from "./investments";
export {
  QUOTE_PROVIDERS,
  decimalToScaled,
  defaultQuoteSource,
  expectedClose,
  freshnessFor,
  isLivePriceSource,
  memoryAttemptLog,
  priceFreshness,
  quoteSettingProblem,
  refreshPrices,
} from "./price-refresh";
export type {
  FetchResult,
  FetchedQuote,
  KeyStatus,
  PriceFreshness,
  PriceQuotePort,
  ProviderUsage,
  QuoteAttempt,
  QuoteFailure,
  QuotePortError,
  QuoteProvider,
  RefreshSkipReason,
  RefreshSummary,
  UsageWindow,
} from "./price-refresh";
export type { CommoditiesRepo } from "./repositories/commodities";
export type { InvestmentAccountsRepo } from "./repositories/investment-accounts";
export type { PricesRepo } from "./repositories/prices";
export type { LotsRepo } from "./repositories/lots";

// Retirement (migration 0037): limits, tags, settings.
export { createContributionLimitsRepo } from "./repositories/contribution-limits";
export type { ContributionLimitsRepo } from "./repositories/contribution-limits";
export { createRetirementTagsRepo } from "./repositories/retirement-tags";
export type { NewTag, RetirementTagsRepo, TagFilter } from "./repositories/retirement-tags";
export {
  CONTRIBUTION_KINDS,
  DEFAULT_RETIREMENT_SETTINGS,
  DISTRIBUTION_KINDS,
  LIMIT_KINDS,
} from "./retirement-types";
export type {
  ContributionKind,
  ContributionLimit,
  DistributionKind,
  HsaCoverage,
  LimitKind,
  RetirementContribution,
  RetirementDistribution,
  RetirementSettings,
  RetirementTag,
  TaggedAmount,
  TransactionTags,
  UntaggedActivity,
} from "./retirement-types";
export {
  formatBp,
  loadRetirementSettings,
  parseTaxRateBp,
  saveRetirementSettings,
} from "./retirement-settings";
export {
  EMPLOYER_CONTRIBUTIONS_PATH,
  afterTaxEstimate,
  allowedContributionKinds,
  checkTaxYear,
  contributionDeadline,
  contributionProgress,
  distributionSummary,
  listRetirementAccounts,
  overLimitWarnings,
  planLabel,
  planTypeOf,
  recordContribution,
  recordDistribution,
  recordRollover,
  removeContributionTag,
  removeDistributionTag,
  tagContribution,
  tagDistribution,
  taxTreatmentTotals,
  untaggedActivity,
  updateContributionTag,
  updateDistributionTag,
} from "./retirement";
export type {
  AfterTaxEstimate,
  ContributionProgress,
  ContributionResult,
  DistributionResult,
  DistributionSummaryRow,
  ProgressGroup,
  ProgressStatus,
  RecordContributionInput,
  RecordDistributionInput,
  RecordRolloverInput,
  RetirementAccountValue,
  RolloverResult,
  TagContributionInput,
  TagDistributionInput,
  TaxTreatmentTotals,
} from "./retirement";

// Precious metals (migration 0038): types, exact math, catalog, product repository.
export { createMetalProductsRepo } from "./repositories/metal-products";
export type { MetalProductsRepo } from "./repositories/metal-products";
export {
  FINENESS_SCALE,
  METALS,
  METAL_FORMS,
  METAL_PREMIUM_KINDS,
  METAL_VALUE_BY,
  PREMIUM_PERCENT_MAX_BP,
  PREMIUM_PERCENT_MIN_BP,
  PREMIUM_PER_PIECE_LIMIT_CENTS,
  SPOT_SYMBOLS,
  WEIGHT_SCALE,
  WEIGHT_UNITS,
  metalOfSpotSymbol,
} from "./metal-types";
export type {
  Fraction,
  Metal,
  MetalForm,
  MetalPremiumKind,
  MetalProduct,
  MetalProductInput,
  MetalValueBy,
  WeightUnit,
} from "./metal-types";
export {
  TROY_OUNCE_GRAMS,
  addFractions,
  fineFromGross,
  fineOunces,
  formatFineness,
  formatOunces,
  meltValueCents,
  parseFineness,
  premiumOf,
  roundFraction,
} from "./metal-math";
export { METAL_CATALOG, defaultProductName, formatMetalWeight } from "./metal-catalog";
export type { MetalCatalogEntry } from "./metal-catalog";
export { currentPrices } from "./current-prices";
export type { CurrentPriceRow, CurrentPrices } from "./current-prices";
export { metalProductValue, premiumValueCents, spotCommodity } from "./metal-valuation";
export {
  DEALER_PRICE_STALE_DAYS,
  METAL_DEALERS,
  dealerSearchQuery,
  isPriceOutOfDate,
  priceAgeDays,
  priceAgeText,
} from "./metal-dealers";
export type { MetalDealer } from "./metal-dealers";
export type { MetalProductValue } from "./metal-valuation";
export {
  addMetalDetails,
  archiveMetalLocation,
  createMetalLocation,
  createMetalProduct,
  ensureMetalSpot,
  listMetalLocations,
  metalLots,
  metalsOverview,
  moveMetal,
  recordMetalBuy,
  setSpotPrice,
  updateMetalLocation,
  updateMetalProduct,
} from "./metals";
export type {
  MetalBuyInput,
  MetalBuyResult,
  MetalDetailsInput,
  MetalLocation,
  MetalLotRow,
  MetalMoveInput,
  MetalPosition,
  MetalProductCreateInput,
  MetalProductPatch,
  MetalProductResult,
  MetalSpotRow,
  MetalTotals,
  MetalsOverview,
} from "./metals";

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
  prices: PricesRepo;
  lots: LotsRepo;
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
  payees: PayeesRepo;
  payeeAliases: PayeeAliasesRepo;
  outlook: BusinessOutlookRepo;
  privacyMembers: PrivacyMembersRepo;
  privacySettings: PrivacySettingsRepo;
  privacyLetters: PrivacyLettersRepo;
  privacyImports: PrivacyImportsRepo;
  privacyReplies: PrivacyRepliesRepo;
  privacyOutlook: PrivacyOutlookRepo;
  privacySightings: PrivacySightingsRepo;
  privacyCatalog: PrivacyCatalogRepo;
  privacyData: PrivacyDataRepo;
  bookSettings: BookSettingsRepo;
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
      prices: createPricesRepo(database),
      lots: createLotsRepo(database),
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
      payees: createPayeesRepo(database, ledger),
      payeeAliases: createPayeeAliasesRepo(database),
      outlook: createBusinessOutlookRepo(database),
      privacyMembers: createPrivacyMembersRepo(database),
      privacySettings: createPrivacySettingsRepo(database),
      privacyLetters: createPrivacyLettersRepo(database),
      privacyImports: createPrivacyImportsRepo(database),
      privacyReplies: createPrivacyRepliesRepo(database),
      privacyOutlook: createPrivacyOutlookRepo(database),
      privacySightings: createPrivacySightingsRepo(database),
      privacyCatalog: createPrivacyCatalogRepo(database),
      privacyData: createPrivacyDataRepo(database),
      bookSettings: createBookSettingsRepo(database),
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
