/** Privacy module (data-broker removal): public core surface. */

export { parseAddressLine, stateCode } from "./data-broker-address";
export type {
  PrivacyMember,
  PrivacyMemberInput,
  PrivacyMembersRepo,
} from "./repositories/privacy-members";
export type {
  PrivacySettings,
  PrivacySettingsInput,
  PrivacySettingsRepo,
} from "./repositories/privacy-settings";
export type {
  PrivacyCustomField,
  PrivacyCustomFieldInput,
  PrivacyCustomFieldsRepo,
} from "./repositories/privacy-custom-fields";
export {
  BUILTIN_PLACEHOLDERS,
  checkCustomKey,
  checkCustomLabel,
  checkCustomValue,
  checkTemplate,
  DEFAULT_LETTER_BODY,
  DEFAULT_LETTER_SUBJECT,
  MAX_CUSTOM_FIELDS_PER_SCOPE,
  TEMPLATE_BODY_MAX_CHARS,
  TEMPLATE_BODY_MAX_LINES,
  TEMPLATE_SUBJECT_MAX_CHARS,
  type TemplateField,
} from "./letter-template";
export {
  previewLetters,
  type LetterPreview,
  type PreviewOptions,
  type PreviewStatus,
} from "./data-broker-preview";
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
export { PrivacyLetterNotFoundError } from "./repositories/privacy-letters";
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
  MAX_MODEL_REPLIES,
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
  loadTemplateSetup,
  type TemplateDraft,
  type TemplateFieldValue,
  type TemplateSetup,
} from "./data-broker-queue";
export {
  isLikelyCloudSyncedPath,
  isSending,
  sendErrorCode,
  sendLetterAgain,
  sendNextLetters,
  sendTestLetter,
  testLetterMessage,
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
  applyCatalogRefreshDetailed,
  type CatalogApplyResult,
  type CatalogApplySkip,
  catalogClashes,
  CATALOG_SOURCE_URL,
  CatalogRefreshError,
  planCatalogRefresh,
  refreshCatalog,
  type CatalogChange,
  type CatalogClash,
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
