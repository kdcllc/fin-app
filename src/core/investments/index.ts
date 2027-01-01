/** Investments module (securities, metals, retirement): public core surface. */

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
  recordCashTransfer,
  recordDividend,
  recordInterest,
  recordInvestmentFee,
  recordOpeningPosition,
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
  CashTransferInput,
  OpeningPositionInput,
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
export type { InvestmentAccountsRepo } from "./repositories/investment-accounts";
// Staged imports (module version 2): contract, engine, repository and the parser scaffolds.
export { createInvestmentImportsRepo } from "./repositories/investment-imports";
export type {
  InvestmentImport,
  InvestmentImportsRepo,
  NewInvestmentImport,
  NewInvestmentImportLine,
} from "./repositories/investment-imports";
export {
  IMPORT_PRICE_SCALE,
  IMPORT_QUANTITY_SCALE,
  contentHash,
  csvLineKey,
  fitidLineKey,
  hashedLineKey,
  isRealIsoDate,
  makeStagedLine,
  parseScaledDecimal,
  securityKey,
} from "./import-types";
export type {
  InvestmentImportSource,
  ParsedInvestmentFile,
  StagedInvestmentLine,
  StagedLineKind,
  StagedPosition,
  StagedPrice,
  StagedSecurity,
  StagedSecurityKind,
  UnparsedItem,
} from "./import-types";
export { ImportUnresolvedError, buildReview, commitReview, unresolvedLines } from "./import-engine";
export type {
  BasisResolution,
  ImportCommitResult,
  ImportResolutions,
  ImportReview,
  ReviewLine,
  ReviewSecurity,
  ReviewStatus,
} from "./import-engine";
export { isInvestmentOfx, parseInvestmentOfx, parseInvestmentOfxByAccount } from "./import-ofx";
export {
  INVESTMENT_CSV_ACTIONS,
  INVESTMENT_CSV_COLUMN_FIELDS,
  INVESTMENT_CSV_DATE_FORMATS,
  guessInvestmentAction,
  guessInvestmentCsvMapping,
  investmentCsvHeaderSignature,
  loadInvestmentCsvMapping,
  loadInvestmentCsvMappingChecked,
  normalizeActionWord,
  parseInvestmentCsv,
  parseInvestmentRows,
  saveInvestmentCsvMapping,
  validateInvestmentCsvMapping,
} from "./import-csv";
export type {
  InvestmentCsvAction,
  InvestmentCsvColumns,
  InvestmentCsvDateFormat,
  InvestmentCsvMapping,
  InvestmentCsvNumberStyle,
} from "./import-csv";
export { gnucashInvestmentFiles } from "./import-gnucash";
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
export {
  createInvestmentExportSkipsRepo,
  INVESTMENT_ACCOUNT_SKIP_REASON,
  type InvestmentExportSkipsRepo,
} from "./export-skips";
export { allocation } from "./reports/allocation";
export { capitalGains, capitalGainsCsv } from "./reports/capital-gains";
export { netWorth } from "./reports/net-worth";
export { performance, xirr } from "./reports/performance";
export { assetTypeOf, valueHoldingsAt } from "./reports/valuation";
export { reportCsv } from "./reports/types";
export type {
  AllocationReport,
  AssetType,
  CapitalGainRow,
  CapitalGainsReport,
  CsvColumn,
  NetWorthPoint,
  NetWorthReport,
  PerformancePeriod,
  PerformanceReport,
  PerformanceRow,
  ReportFlag,
  Slice,
  ValuationFlag,
  ValuedHolding,
} from "./reports/types";
export type {
  AccountBalanceAtRow,
  BrokerageCashFlowRow,
  GainAssignmentRow,
  InvestmentReportsRepo,
} from "./repositories/report-queries";
