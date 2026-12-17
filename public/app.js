import {
  BRIDGE_MODULE_IDS,
  BRIDGE_MODULE_LABELS,
  bridgeActionOutcome,
  bridgeBaselineConfig,
  bridgeConfigPatch,
  bridgeInstanceDraftsFromConfig,
  bridgeStatusView,
  defaultBridgeInstanceDraft,
} from "./bridge-helpers.js";
import {
  CONSOLE_COMMANDS,
  PAGE_TITLES,
  ROBOT_PURPOSES,
  ROOT_KEYS,
  ROOT_TITLES,
  buildPath,
  legacyViewToPath,
  parseRoute,
  routeForSection,
} from "./task-routes.js";

const TOKEN_KEY = "clotho.console.token";
const LEGACY_TOKEN_KEY = "xiaoyu.console.token";
const LEDGER_PAGE_LIMIT = 50;
const BACKUP_UPLOAD_LIMIT_BYTES = 64 * 1024 * 1024;
const PRESET_LABELS = {
  quiet: "安静",
  balanced: "平衡",
  active: "活跃",
};
const MEMORY_TYPE_LABELS = {
  personal: "个人",
  preference: "偏好",
  event: "事件",
  emotion: "情感",
  fact: "事实",
};
const MEMORY_SOURCE_LABELS = {
  auto: "自动",
  tool: "AI 工具",
  manual: "手动",
};

class ApiError extends Error {
  constructor(message, status = 0, code = "") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const state = {
  token: "",
  authInvalid: false,
  serverReachable: false,
  status: null,
  statusUpdatedAt: null,
  config: null,
  configLoaded: false,
  bridgeStatus: null,
  bridgeBaselineInstances: [],
  bridgeDraftSeq: 0,
  memories: [],
  memoriesLoaded: false,
  memoryScopes: [],
  memoryScopeKey: "",
  memoryScope: null,
  memoryMeta: null,
  paused: false,
  transportSnapshot: "",
  transportRestartRequired: false,
  settingsVersion: null,
  settingsMetadata: {},
  settingsPresets: {},
  settingsBaseline: null,
  settingsDraftBaseline: null,
  settingsLocked: false,
  settingsGroup: "model",
  settingsDirty: false,
  presetDraft: null,
  debugStatus: null,
  debugPollTimer: null,
  debugLoadedAt: null,
  ledger: {
    items: [],
    cursor: null,
    nextCursor: null,
    cursors: [],
    pending: false,
    applied: null,
    pageIndex: 0,
    seq: 0,
    lastFailure: null,
    lastLoadedAt: null,
  },
  backups: null,
  backupRequest: null,
  backupPollTimer: null,
  backupUploadResourceId: "",
  consoleSections: {},
  stickers: [],
  stickersLoaded: false,
  stickerMeta: null,
  stickerSearch: "",
  stickerCategory: "all",
  stickerObjectUrls: new Map(),
  stickerLoading: new Map(),
  stickerObserver: null,
  stickerPreviewId: null,
};

const elements = {
  demoBadge: document.querySelector("#demoBadge"),
  mobileDemoBadge: document.querySelector("#mobileDemoBadge"),
  mobilePauseButton: document.querySelector("#mobilePauseButton"),
  sidebar: document.querySelector("#sidebar"),
  drawerScrim: document.querySelector("#drawerScrim"),
  mobileMenuButton: document.querySelector("#mobileMenuButton"),
  drawerCloseButton: document.querySelector("#drawerCloseButton"),
  connectionBadge: document.querySelector("#connectionBadge"),
  serverBadge: document.querySelector("#serverBadge"),
  statusFreshness: document.querySelector("#statusFreshness"),
  sideServer: document.querySelector("#sideServer"),
  sideAi: document.querySelector("#sideAi"),
  sideQq: document.querySelector("#sideQq"),
  sideOnebot: document.querySelector("#sideOnebot"),
  sideQzone: document.querySelector("#sideQzone"),
  pauseToggle: document.querySelector("#pauseToggle"),
  pauseLabel: document.querySelector("#pauseLabel"),
  railReminder: document.querySelector("#railReminder"),
  authNotice: document.querySelector("#authNotice"),
  authNoticeText: document.querySelector("#authNoticeText"),
  tokenLoginForm: document.querySelector("#tokenLoginForm"),
  tokenManualInput: document.querySelector("#tokenManualInput"),
  tokenManualSubmit: document.querySelector("#tokenManualSubmit"),
  globalDebugBanner: document.querySelector("#globalDebugBanner"),
  globalDebugText: document.querySelector("#globalDebugText"),
  globalDebugOpenButton: document.querySelector("#globalDebugOpenButton"),
  globalDebugStopButton: document.querySelector("#globalDebugStopButton"),
  globalRestartBanner: document.querySelector("#globalRestartBanner"),
  globalRestartText: document.querySelector("#globalRestartText"),
  globalReconnectButton: document.querySelector("#globalReconnectButton"),
  navHomeBadge: document.querySelector("#navHomeBadge"),
  navConnectionsBadge: document.querySelector("#navConnectionsBadge"),
  navConfigBadge: document.querySelector("#navConfigBadge"),
  navMaintenanceBadge: document.querySelector("#navMaintenanceBadge"),
  viewTitle: document.querySelector("#viewTitle"),
  topbarSubtitle: document.querySelector("#topbarSubtitle"),
  topbarDraftButton: document.querySelector("#topbarDraftButton"),
  onboardingCard: document.querySelector("#onboardingCard"),
  onboardingProgress: document.querySelector("#onboardingProgress"),
  onboardingToggleButton: document.querySelector("#onboardingToggleButton"),
  onboardingBody: document.querySelector("#onboardingBody"),
  onboardingSteps: document.querySelector("#onboardingSteps"),
  draftActionBar: document.querySelector("#draftActionBar"),
  draftBarText: document.querySelector("#draftBarText"),
  draftBarDiscardButton: document.querySelector("#draftBarDiscardButton"),
  draftBarReviewButton: document.querySelector("#draftBarReviewButton"),
  commandPaletteTrigger: document.querySelector("#commandPaletteTrigger"),
  commandPaletteDialog: document.querySelector("#commandPaletteDialog"),
  commandPaletteInput: document.querySelector("#commandPaletteInput"),
  commandPaletteCloseButton: document.querySelector("#commandPaletteCloseButton"),
  commandPaletteList: document.querySelector("#commandPaletteList"),
  refreshOverviewButton: document.querySelector("#refreshOverviewButton"),
  overviewError: document.querySelector("#overviewError"),
  overviewRhythm: document.querySelector("#overviewRhythm"),
  overviewBudget: document.querySelector("#overviewBudget"),
  overviewActions: document.querySelector("#overviewActions"),
  overviewDebug: document.querySelector("#overviewDebug"),
  overviewBackup: document.querySelector("#overviewBackup"),
  overviewDetails: document.querySelector("#overviewDetails"),
  overviewCapabilityList: document.querySelector("#overviewCapabilityList"),
  overviewServerStatus: document.querySelector("#overviewServerStatus"),
  overviewAiStatus: document.querySelector("#overviewAiStatus"),
  overviewQqStatus: document.querySelector("#overviewQqStatus"),
  overviewOnebotStatus: document.querySelector("#overviewOnebotStatus"),
  overviewQzoneStatus: document.querySelector("#overviewQzoneStatus"),
  overviewPauseStatus: document.querySelector("#overviewPauseStatus"),
  overviewModeStatus: document.querySelector("#overviewModeStatus"),
  qzoneForm: document.querySelector("#qzoneForm"),
  qzoneText: document.querySelector("#qzoneText"),
  qzoneImages: document.querySelector("#qzoneImages"),
  qzoneVisibility: document.querySelector("#qzoneVisibility"),
  qzoneAutoPublishToggle: document.querySelector("#qzoneAutoPublishToggle"),
  qzonePublishButton: document.querySelector("#qzonePublishButton"),
  qzoneLoginButton: document.querySelector("#qzoneLoginButton"),
  qzoneLoginState: document.querySelector("#qzoneLoginState"),
  qzoneResult: document.querySelector("#qzoneResult"),
  qzoneResultBadge: document.querySelector("#qzoneResultBadge"),
  qzoneResultTitle: document.querySelector("#qzoneResultTitle"),
  qzoneResultText: document.querySelector("#qzoneResultText"),
  qzoneResultRaw: document.querySelector("#qzoneResultRaw"),
  memoryForm: document.querySelector("#memoryForm"),
  memoryInput: document.querySelector("#memoryInput"),
  memoryType: document.querySelector("#memoryType"),
  memoryImportance: document.querySelector("#memoryImportance"),
  memoryScope: document.querySelector("#memoryScope"),
  memoryScopeNote: document.querySelector("#memoryScopeNote"),
  memoryMeta: document.querySelector("#memoryMeta"),
  clearMemoriesButton: document.querySelector("#clearMemoriesButton"),
  addMemoryButton: document.querySelector("#addMemoryButton"),
  memoryList: document.querySelector("#memoryList"),
  memoryError: document.querySelector("#memoryError"),
  refreshMemoriesButton: document.querySelector("#refreshMemoriesButton"),
  refreshStickersButton: document.querySelector("#refreshStickersButton"),
  stickerSearch: document.querySelector("#stickerSearch"),
  stickerCategory: document.querySelector("#stickerCategory"),
  openStickerUploadButton: document.querySelector("#openStickerUploadButton"),
  stickerCount: document.querySelector("#stickerCount"),
  stickerRejected: document.querySelector("#stickerRejected"),
  stickerAutoCollectToggle: document.querySelector("#stickerAutoCollectToggle"),
  stickerEnabledToggle: document.querySelector("#stickerEnabledToggle"),
  stickerError: document.querySelector("#stickerError"),
  stickerGrid: document.querySelector("#stickerGrid"),
  stickerEmpty: document.querySelector("#stickerEmpty"),
  stickerUploadDialog: document.querySelector("#stickerUploadDialog"),
  stickerUploadForm: document.querySelector("#stickerUploadForm"),
  stickerUploadFile: document.querySelector("#stickerUploadFile"),
  stickerUploadSummary: document.querySelector("#stickerUploadSummary"),
  stickerUploadTags: document.querySelector("#stickerUploadTags"),
  stickerUploadCategory: document.querySelector("#stickerUploadCategory"),
  stickerUploadSubmit: document.querySelector("#stickerUploadSubmit"),
  closeStickerUploadButton: document.querySelector("#closeStickerUploadButton"),
  cancelStickerUploadButton: document.querySelector("#cancelStickerUploadButton"),
  stickerUploadError: document.querySelector("#stickerUploadError"),
  stickerPreviewDialog: document.querySelector("#stickerPreviewDialog"),
  stickerPreviewImage: document.querySelector("#stickerPreviewImage"),
  stickerPreviewSummary: document.querySelector("#stickerPreviewSummary"),
  stickerPreviewMeta: document.querySelector("#stickerPreviewMeta"),
  stickerPreviewTags: document.querySelector("#stickerPreviewTags"),
  stickerTagEditor: document.querySelector("#stickerTagEditor"),
  stickerTagEditorInput: document.querySelector("#stickerTagEditorInput"),
  stickerTagEditorError: document.querySelector("#stickerTagEditorError"),
  editStickerTagsButton: document.querySelector("#editStickerTagsButton"),
  saveStickerTagsButton: document.querySelector("#saveStickerTagsButton"),
  cancelStickerTagsButton: document.querySelector("#cancelStickerTagsButton"),
  closeStickerPreviewButton: document.querySelector("#closeStickerPreviewButton"),
  deleteStickerFromPreviewButton: document.querySelector("#deleteStickerFromPreviewButton"),
  configForm: document.querySelector("#configForm"),
  configError: document.querySelector("#configError"),
  configSaveState: document.querySelector("#configSaveState"),
  saveConfigButton: document.querySelector("#saveConfigButton"),
  refreshSettingsButton: document.querySelector("#refreshSettingsButton"),
  reconnectNotice: document.querySelector("#reconnectNotice"),
  reconnectAfterSaveButton: document.querySelector("#reconnectAfterSaveButton"),
  personaName: document.querySelector("#personaName"),
  aiBaseUrl: document.querySelector("#aiBaseUrl"),
  aiApiKey: document.querySelector("#aiApiKey"),
  aiModel: document.querySelector("#aiModel"),
  aiReasoningEffort: document.querySelector("#aiReasoningEffort"),
  aiTemperature: document.querySelector("#aiTemperature"),
  aiHistoryMessages: document.querySelector("#aiHistoryMessages"),
  aiSystemPrompt: document.querySelector("#aiSystemPrompt"),
  demoMode: document.querySelector("#demoMode"),
  memoryEnabled: document.querySelector("#memoryEnabled"),
  memoryAutoExtract: document.querySelector("#memoryAutoExtract"),
  memoryMinImportance: document.querySelector("#memoryMinImportance"),
  memoryMaxPerKey: document.querySelector("#memoryMaxPerKey"),
  memoryMaxInjected: document.querySelector("#memoryMaxInjected"),
  memoryJudgeModel: document.querySelector("#memoryJudgeModel"),
  stickerEnabled: document.querySelector("#stickerEnabled"),
  stickerAutoCollect: document.querySelector("#stickerAutoCollect"),
  stickerMaxItems: document.querySelector("#stickerMaxItems"),
  stickerMaxFileSizeMb: document.querySelector("#stickerMaxFileSizeMb"),
  stickerMinCuteScore: document.querySelector("#stickerMinCuteScore"),
  stickerMinInterestingScore: document.querySelector("#stickerMinInterestingScore"),
  stickerProactiveCooldownMinutes: document.querySelector("#stickerProactiveCooldownMinutes"),
  webSearchEnabled: document.querySelector("#webSearchEnabled"),
  webSearchSearchEnabled: document.querySelector("#webSearchSearchEnabled"),
  webSearchFetchEnabled: document.querySelector("#webSearchFetchEnabled"),
  webSearchApiKey: document.querySelector("#webSearchApiKey"),
  webSearchMaxCallsPerTurn: document.querySelector("#webSearchMaxCallsPerTurn"),
  webSearchMaxResults: document.querySelector("#webSearchMaxResults"),
  webSearchMaxContentChars: document.querySelector("#webSearchMaxContentChars"),
  maxToolCallsPerTurn: document.querySelector("#maxToolCallsPerTurn"),
  inputDelayMs: document.querySelector("#inputDelayMs"),
  replyDelayEnabled: document.querySelector("#replyDelayEnabled"),
  replyDelayTypingIndicator: document.querySelector("#replyDelayTypingIndicator"),
  replyDelayBaseMs: document.querySelector("#replyDelayBaseMs"),
  replyDelayMsPerChar: document.querySelector("#replyDelayMsPerChar"),
  replyDelayMaxMs: document.querySelector("#replyDelayMaxMs"),
  chatExitEnabled: document.querySelector("#chatExitEnabled"),
  chatExitIdleMinutes: document.querySelector("#chatExitIdleMinutes"),
  chatExitMinConfidence: document.querySelector("#chatExitMinConfidence"),
  chatExitJudgeModel: document.querySelector("#chatExitJudgeModel"),
  chatExitJudgeTimeoutMs: document.querySelector("#chatExitJudgeTimeoutMs"),
  followUpEnabled: document.querySelector("#followUpEnabled"),
  followUpMinMinutes: document.querySelector("#followUpMinMinutes"),
  followUpMaxMinutes: document.querySelector("#followUpMaxMinutes"),
  followUpQuietStart: document.querySelector("#followUpQuietStart"),
  followUpQuietEnd: document.querySelector("#followUpQuietEnd"),
  followUpTimezone: document.querySelector("#followUpTimezone"),
  followUpRetryDelayMinutes: document.querySelector("#followUpRetryDelayMinutes"),
  qqAppId: document.querySelector("#qqAppId"),
  qqSecret: document.querySelector("#qqSecret"),
  qqEnabled: document.querySelector("#qqEnabled"),
  qqSandbox: document.querySelector("#qqSandbox"),
  onebotUrl: document.querySelector("#onebotUrl"),
  onebotToken: document.querySelector("#onebotToken"),
  onebotEnabled: document.querySelector("#onebotEnabled"),
  bridgeMode: document.querySelector("#bridgeMode"),
  bridgeQzoneInstanceId: document.querySelector("#bridgeQzoneInstanceId"),
  bridgeInstances: document.querySelector("#bridgeInstances"),
  bridgeAddInstance: document.querySelector("#bridgeAddInstance"),
  bridgeModeState: document.querySelector("#bridgeModeState"),
  bridgePanel: document.querySelector("#bridgePanel"),
  connectionsError: document.querySelector("#connectionsError"),
  bridgeStatusNote: document.querySelector("#bridgeStatusNote"),
  bridgeStatusList: document.querySelector("#bridgeStatusList"),
  bridgeModuleList: document.querySelector("#bridgeModuleList"),
  bridgeError: document.querySelector("#bridgeError"),
  refreshBridgeButton: document.querySelector("#refreshBridgeButton"),
  policyAutoActions: document.querySelector("#policyAutoActions"),
  policyPaused: document.querySelector("#policyPaused"),
  policyAllowedUsers: document.querySelector("#policyAllowedUsers"),
  policyAllowedGroups: document.querySelector("#policyAllowedGroups"),
  policyActionUsers: document.querySelector("#policyActionUsers"),
  policyCooldownMs: document.querySelector("#policyCooldownMs"),
  policyMaxActionsPerHour: document.querySelector("#policyMaxActionsPerHour"),
  qzoneEnabled: document.querySelector("#qzoneEnabled"),
  settingsQzoneAutoPublish: document.querySelector("#settingsQzoneAutoPublish"),
  qzoneHeadless: document.querySelector("#qzoneHeadless"),
  qzoneCommentsEnabled: document.querySelector("#qzoneCommentsEnabled"),
  qzoneCommentsDryRun: document.querySelector("#qzoneCommentsDryRun"),
  qzoneCommentsOnlyFriends: document.querySelector("#qzoneCommentsOnlyFriends"),
  qzoneCommentsAiDecide: document.querySelector("#qzoneCommentsAiDecide"),
  qzoneCommentsNestedReplyFallback: document.querySelector("#qzoneCommentsNestedReplyFallback"),
  qzoneCommentsPollMinutes: document.querySelector("#qzoneCommentsPollMinutes"),
  qzoneCommentsActivePollMinutes: document.querySelector("#qzoneCommentsActivePollMinutes"),
  qzoneCommentsActiveWindowMinutes: document.querySelector("#qzoneCommentsActiveWindowMinutes"),
  qzoneCommentsPollJitterPercent: document.querySelector("#qzoneCommentsPollJitterPercent"),
  qzoneCommentsCookieRefreshMinutes: document.querySelector("#qzoneCommentsCookieRefreshMinutes"),
  qzoneCommentsOwnTrackHours: document.querySelector("#qzoneCommentsOwnTrackHours"),
  qzoneCommentsExternalTrackHours: document.querySelector("#qzoneCommentsExternalTrackHours"),
  qzoneCommentsMaxRepliesPerCycle: document.querySelector("#qzoneCommentsMaxRepliesPerCycle"),
  qzoneCommentsMaxRepliesPerHour: document.querySelector("#qzoneCommentsMaxRepliesPerHour"),
  qzoneCommentsDelayMinSeconds: document.querySelector("#qzoneCommentsDelayMinSeconds"),
  qzoneCommentsDelayMaxSeconds: document.querySelector("#qzoneCommentsDelayMaxSeconds"),
  qzoneCommentsMaxReplyChars: document.querySelector("#qzoneCommentsMaxReplyChars"),
  qzoneCommentsAllowedUsers: document.querySelector("#qzoneCommentsAllowedUsers"),
  qzoneCommentsBlockedUsers: document.querySelector("#qzoneCommentsBlockedUsers"),
  qzoneCommentsReplyPrompt: document.querySelector("#qzoneCommentsReplyPrompt"),
  qzoneCommentsStatus: document.querySelector("#qzoneCommentsStatus"),
  qzoneCommentsError: document.querySelector("#qzoneCommentsError"),
  qzoneCommentsPollButton: document.querySelector("#qzoneCommentsPollButton"),
  autonomyEnabled: document.querySelector("#autonomyEnabled"),
  autonomyIntervalMinutes: document.querySelector("#autonomyIntervalMinutes"),
  autonomyPrompt: document.querySelector("#autonomyPrompt"),
  autonomyQuietStart: document.querySelector("#autonomyQuietStart"),
  autonomyQuietEnd: document.querySelector("#autonomyQuietEnd"),
  autonomyTimezone: document.querySelector("#autonomyTimezone"),
  reconnectButton: document.querySelector("#reconnectButton"),
  diagnosticError: document.querySelector("#diagnosticError"),
  diagnosticResult: document.querySelector("#diagnosticResult"),
  refreshBackupsButton: document.querySelector("#refreshBackupsButton"),
  requestBackupButton: document.querySelector("#requestBackupButton"),
  backupRequestState: document.querySelector("#backupRequestState"),
  backupSummary: document.querySelector("#backupSummary"),
  backupError: document.querySelector("#backupError"),
  backupLinesBody: document.querySelector("#backupLinesBody"),
  backupJobsBody: document.querySelector("#backupJobsBody"),
  backupSnapshots: document.querySelector("#backupSnapshots"),
  backupOffsite: document.querySelector("#backupOffsite"),
  backupLastValidation: document.querySelector("#backupLastValidation"),
  backupUploadFiles: document.querySelector("#backupUploadFiles"),
  uploadBackupButton: document.querySelector("#uploadBackupButton"),
  backupUploadNote: document.querySelector("#backupUploadNote"),
  backupUploadError: document.querySelector("#backupUploadError"),
  backupResourceId: document.querySelector("#backupResourceId"),
  validateRestoreButton: document.querySelector("#validateRestoreButton"),
  validateRestoreResult: document.querySelector("#validateRestoreResult"),
  backupCliNote: document.querySelector("#backupCliNote"),
  diagServer: document.querySelector("#diagServer"),
  diagAi: document.querySelector("#diagAi"),
  diagQq: document.querySelector("#diagQq"),
  diagOnebot: document.querySelector("#diagOnebot"),
  diagQzone: document.querySelector("#diagQzone"),
  diagPause: document.querySelector("#diagPause"),
  diagDemo: document.querySelector("#diagDemo"),
  autonomyNextAt: document.querySelector("#autonomyNextAt"),
  autonomyLastStatus: document.querySelector("#autonomyLastStatus"),
  autonomyLastError: document.querySelector("#autonomyLastError"),
  settingsVersion: document.querySelector("#settingsVersion"),
  settingsAdvanced: document.querySelector("#settingsAdvanced"),
  formReviewLink: document.querySelector("#formReviewLink"),
  debugLockNote: document.querySelector("#debugLockNote"),
  presetPreview: document.querySelector("#presetPreview"),
  applyPresetButton: document.querySelector("#applyPresetButton"),
  settingsMetaSummary: document.querySelector("#settingsMetaSummary"),
  debugScope: document.querySelector("#debugScope"),
  debugDurationMinutes: document.querySelector("#debugDurationMinutes"),
  debugIgnoreCost: document.querySelector("#debugIgnoreCost"),
  debugConfirmed: document.querySelector("#debugConfirmed"),
  startDebugButton: document.querySelector("#startDebugButton"),
  updateDebugButton: document.querySelector("#updateDebugButton"),
  stopDebugButton: document.querySelector("#stopDebugButton"),
  debugUpdateNote: document.querySelector("#debugUpdateNote"),
  debugState: document.querySelector("#debugState"),
  debugError: document.querySelector("#debugError"),
  debugDetails: document.querySelector("#debugDetails"),
  debugOverrideBody: document.querySelector("#debugOverrideBody"),
  debugOverrideNote: document.querySelector("#debugOverrideNote"),
  debugOverridesInput: document.querySelector("#debugOverridesInput"),
  identityList: document.querySelector("#identityList"),
  identityReason: document.querySelector("#identityReason"),
  identityDetail: document.querySelector("#identityDetail"),
  identityError: document.querySelector("#identityError"),
  refreshIdentityButton: document.querySelector("#refreshIdentityButton"),
  groupsConsoleList: document.querySelector("#groupsConsoleList"),
  groupsConsoleReason: document.querySelector("#groupsConsoleReason"),
  groupsConsoleDetail: document.querySelector("#groupsConsoleDetail"),
  groupsConsoleError: document.querySelector("#groupsConsoleError"),
  personaList: document.querySelector("#personaList"),
  personaReason: document.querySelector("#personaReason"),
  personaDetail: document.querySelector("#personaDetail"),
  personaError: document.querySelector("#personaError"),
  extensionsConsoleList: document.querySelector("#extensionsConsoleList"),
  extensionsConsoleReason: document.querySelector("#extensionsConsoleReason"),
  extensionsConsoleDetail: document.querySelector("#extensionsConsoleDetail"),
  extensionsConsoleError: document.querySelector("#extensionsConsoleError"),
  refreshExtensionsButton: document.querySelector("#refreshExtensionsButton"),
  ledgerForm: document.querySelector("#ledgerForm"),
  ledgerRouteId: document.querySelector("#ledgerRouteId"),
  ledgerUserId: document.querySelector("#ledgerUserId"),
  ledgerFrom: document.querySelector("#ledgerFrom"),
  ledgerTo: document.querySelector("#ledgerTo"),
  ledgerLimit: document.querySelector("#ledgerLimit"),
  ledgerSubmitButton: document.querySelector("#ledgerSubmitButton"),
  ledgerBody: document.querySelector("#ledgerBody"),
  ledgerEmpty: document.querySelector("#ledgerEmpty"),
  ledgerError: document.querySelector("#ledgerError"),
  ledgerCursorInfo: document.querySelector("#ledgerCursorInfo"),
  ledgerFirstButton: document.querySelector("#ledgerFirstButton"),
  ledgerPrevButton: document.querySelector("#ledgerPrevButton"),
  ledgerNextButton: document.querySelector("#ledgerNextButton"),
  ledgerRefreshButton: document.querySelector("#ledgerRefreshButton"),
  exportLedgerButton: document.querySelector("#exportLedgerButton"),
  ledgerAppliedInfo: document.querySelector("#ledgerAppliedInfo"),
  ledgerDirtyBadge: document.querySelector("#ledgerDirtyBadge"),
  ledgerRetryRow: document.querySelector("#ledgerRetryRow"),
  ledgerRetryButton: document.querySelector("#ledgerRetryButton"),
  ledgerRetryHint: document.querySelector("#ledgerRetryHint"),
  ledgerExportScope: document.querySelector("#ledgerExportScope"),
  settingsDraftState: document.querySelector("#settingsDraftState"),
  discardConfigButton: document.querySelector("#discardConfigButton"),
  settingsGroupHint: document.querySelector("#settingsGroupHint"),
  settingsSearch: document.querySelector("#settingsSearch"),
  settingsSearchResults: document.querySelector("#settingsSearchResults"),
  bridgeStatusFreshness: document.querySelector("#bridgeStatusFreshness"),
  bridgeActionLog: document.querySelector("#bridgeActionLog"),
  overviewProblemConnection: document.querySelector("#overviewProblemConnection"),
  overviewProblemBridge: document.querySelector("#overviewProblemBridge"),
  overviewProblemBackup: document.querySelector("#overviewProblemBackup"),
  toastRegion: document.querySelector("#toastRegion"),
};

// 七工作区任务架构的控件与状态；沿用已有控件与安全契约。
const taskElements = {
  roots: {
    home: document.querySelector("#view-home"),
    connections: document.querySelector("#view-connections"),
    activity: document.querySelector("#view-activity"),
    objects: document.querySelector("#view-objects"),
    config: document.querySelector("#view-config"),
    tools: document.querySelector("#view-tools"),
    maintenance: document.querySelector("#view-maintenance"),
  },
  pages: [...document.querySelectorAll("[data-task-page]")],
  connectionConfigContext: document.querySelector("#connectionConfigContext"),
  connectionConfigFormHost: document.querySelector("#connectionConfigFormHost"),
  connectionDetailPanel: document.querySelector("#connectionDetailPanel"),
  connectionDetailBackButton: document.querySelector("#connectionDetailBackButton"),
  objectsMasterDetail: document.querySelector(".master-detail-objects"),
  openContextProfileButton: document.querySelector("#openContextProfileButton"),
  profileContextHintBar: document.querySelector("#profileContextHintBar"),
  profileContextHint: document.querySelector("#profileContextHint"),
  profileFillSubjectButton: document.querySelector("#profileFillSubjectButton"),
  purposeConfigFormHost: document.querySelector("#purposeConfigFormHost"),
  purposePersonaHost: document.querySelector("#purposePersonaHost"),
  purposeInteractionHost: document.querySelector("#purposeInteractionHost"),
  personaEffectiveHost: document.querySelector("#personaEffectiveHost"),
  profilePanel: document.querySelector("#profilePanel"),
  profileSubjectKey: document.querySelector("#profileSubjectKey"),
  profileReadButton: document.querySelector("#profileReadButton"),
  profileError: document.querySelector("#profileError"),
  profileReason: document.querySelector("#profileReason"),
  profileRendered: document.querySelector("#profileRendered"),
  profileList: document.querySelector("#profileList"),
  profileWriteForm: document.querySelector("#profileWriteForm"),
  profileAction: document.querySelector("#profileAction"),
  profileIngestFields: document.querySelector("#profileIngestFields"),
  profileKind: document.querySelector("#profileKind"),
  profileFieldKey: document.querySelector("#profileFieldKey"),
  profileCategory: document.querySelector("#profileCategory"),
  profileTargetFields: document.querySelector("#profileTargetFields"),
  profileFieldId: document.querySelector("#profileFieldId"),
  profileExpectedRev: document.querySelector("#profileExpectedRev"),
  profileIntentField: document.querySelector("#profileIntentField"),
  profileIntent: document.querySelector("#profileIntent"),
  profileContentFields: document.querySelector("#profileContentFields"),
  profileLabel: document.querySelector("#profileLabel"),
  profileValue: document.querySelector("#profileValue"),
  profileWriteReason: document.querySelector("#profileWriteReason"),
  profileWriteError: document.querySelector("#profileWriteError"),
  profileWriteResult: document.querySelector("#profileWriteResult"),
  profileWriteSubmit: document.querySelector("#profileWriteSubmit"),
  personaDraftPanel: document.querySelector("#personaDraftPanel"),
  personaDraftFilter: document.querySelector("#personaDraftFilter"),
  personaDraftLoadButton: document.querySelector("#personaDraftLoadButton"),
  personaDraftListError: document.querySelector("#personaDraftListError"),
  personaDraftListReason: document.querySelector("#personaDraftListReason"),
  personaDraftList: document.querySelector("#personaDraftList"),
  personaDraftCreateForm: document.querySelector("#personaDraftCreateForm"),
  personaDraftCreateId: document.querySelector("#personaDraftCreateId"),
  personaDraftCreatePersonaId: document.querySelector("#personaDraftCreatePersonaId"),
  personaDraftCreateMaterials: document.querySelector("#personaDraftCreateMaterials"),
  personaDraftCreateError: document.querySelector("#personaDraftCreateError"),
  personaDraftCreateResult: document.querySelector("#personaDraftCreateResult"),
  personaDraftCreateSubmit: document.querySelector("#personaDraftCreateSubmit"),
  personaDraftDetailReason: document.querySelector("#personaDraftDetailReason"),
  personaDraftDetailError: document.querySelector("#personaDraftDetailError"),
  personaDraftFields: document.querySelector("#personaDraftFields"),
  personaDraftMaterialsError: document.querySelector("#personaDraftMaterialsError"),
  personaDraftMaterials: document.querySelector("#personaDraftMaterials"),
  personaDraftEditForm: document.querySelector("#personaDraftEditForm"),
  personaDraftEditPath: document.querySelector("#personaDraftEditPath"),
  personaDraftEditAction: document.querySelector("#personaDraftEditAction"),
  personaDraftEditValue: document.querySelector("#personaDraftEditValue"),
  personaDraftEditExpectedRev: document.querySelector("#personaDraftEditExpectedRev"),
  personaDraftEditError: document.querySelector("#personaDraftEditError"),
  personaDraftEditResult: document.querySelector("#personaDraftEditResult"),
  personaDraftEditSubmit: document.querySelector("#personaDraftEditSubmit"),
  personaDraftApproveForm: document.querySelector("#personaDraftApproveForm"),
  personaDraftApproveExpectedRev: document.querySelector("#personaDraftApproveExpectedRev"),
  personaDraftApproveNote: document.querySelector("#personaDraftApproveNote"),
  personaDraftApproveError: document.querySelector("#personaDraftApproveError"),
  personaDraftApproveResult: document.querySelector("#personaDraftApproveResult"),
  personaDraftApproveSubmit: document.querySelector("#personaDraftApproveSubmit"),
  personaDraftPublishForm: document.querySelector("#personaDraftPublishForm"),
  personaDraftPublishDraftId: document.querySelector("#personaDraftPublishDraftId"),
  personaDraftPublishExpectedVersion: document.querySelector(
    "#personaDraftPublishExpectedVersion",
  ),
  personaDraftPublishExpectedDraftRev: document.querySelector(
    "#personaDraftPublishExpectedDraftRev",
  ),
  personaDraftPublishError: document.querySelector("#personaDraftPublishError"),
  personaDraftPublishResult: document.querySelector("#personaDraftPublishResult"),
  personaDraftPublishSubmit: document.querySelector("#personaDraftPublishSubmit"),
  candidateTasksPanel: document.querySelector("#candidateTasksPanel"),
  refreshCandidateTasksButton: document.querySelector("#refreshCandidateTasksButton"),
  candidateTasksError: document.querySelector("#candidateTasksError"),
  candidateTasksReason: document.querySelector("#candidateTasksReason"),
  candidateTasksList: document.querySelector("#candidateTasksList"),
  purposeSpaceHost: document.querySelector("#purposeSpaceHost"),
  reviewFormHost: document.querySelector("#reviewFormHost"),
  reviewReturnButton: document.querySelector("#reviewReturnButton"),
  connectionsRefreshButton: document.querySelector("#connectionsRefreshButton"),
  connectionsContext: document.querySelector("#connectionsContext"),
  connectionDetailTitle: document.querySelector("#connectionDetailTitle"),
  connectionDetailError: document.querySelector("#connectionDetailError"),
  connectionDetailBody: document.querySelector("#connectionDetailBody"),
  connectionDetailActions: document.querySelector("#connectionDetailActions"),
  activityContextNote: document.querySelector("#activityContextNote"),
  activityContextActions: document.querySelector("#activityContextActions"),
  activityReturnToObjectButton: document.querySelector("#activityReturnToObjectButton"),
  activityOpenMemoryButton: document.querySelector("#activityOpenMemoryButton"),
  activityClearScopeButton: document.querySelector("#activityClearScopeButton"),
  activityDetailContext: document.querySelector("#activityDetailContext"),
  activityDetailError: document.querySelector("#activityDetailError"),
  activityDetailBody: document.querySelector("#activityDetailBody"),
  activityDetailBackButton: document.querySelector("#activityDetailBackButton"),
  objectKind: document.querySelector("#objectKind"),
  objectQuery: document.querySelector("#objectQuery"),
  objectSearchButton: document.querySelector("#objectSearchButton"),
  objectError: document.querySelector("#objectError"),
  objectRetryButton: document.querySelector("#objectRetryButton"),
  objectRetryHint: document.querySelector("#objectRetryHint"),
  objectList: document.querySelector("#objectList"),
  objectEmpty: document.querySelector("#objectEmpty"),
  objectPageInfo: document.querySelector("#objectPageInfo"),
  objectPrevButton: document.querySelector("#objectPrevButton"),
  objectNextButton: document.querySelector("#objectNextButton"),
  objectResetButton: document.querySelector("#objectResetButton"),
  objectDetailTitle: document.querySelector("#objectDetailTitle"),
  objectDetailMeta: document.querySelector("#objectDetailMeta"),
  objectDetailError: document.querySelector("#objectDetailError"),
  objectDetailKindRow: document.querySelector("#objectDetailKindRow"),
  objectDetailBackButton: document.querySelector("#objectDetailBackButton"),
  contextError: document.querySelector("#contextError"),
  contextRetryButton: document.querySelector("#contextRetryButton"),
  contextRetryHint: document.querySelector("#contextRetryHint"),
  contextList: document.querySelector("#contextList"),
  contextEmpty: document.querySelector("#contextEmpty"),
  contextPageInfo: document.querySelector("#contextPageInfo"),
  contextPrevButton: document.querySelector("#contextPrevButton"),
  contextNextButton: document.querySelector("#contextNextButton"),
  contextResetButton: document.querySelector("#contextResetButton"),
  selectedContextPanel: document.querySelector("#selectedContextPanel"),
  selectedContextSummary: document.querySelector("#selectedContextSummary"),
  selectedContextScope: document.querySelector("#selectedContextScope"),
  viewContextActivityButton: document.querySelector("#viewContextActivityButton"),
  openContextMemoryButton: document.querySelector("#openContextMemoryButton"),
  clearContextButton: document.querySelector("#clearContextButton"),
  memoryTargetNote: document.querySelector("#memoryTargetNote"),
  memoryReturnActions: document.querySelector("#memoryReturnActions"),
  memoryReturnToObjectButton: document.querySelector("#memoryReturnToObjectButton"),
  purposeTitle: document.querySelector("#purposeTitle"),
  purposeDescription: document.querySelector("#purposeDescription"),
  purposeContext: document.querySelector("#purposeContext"),
  purposeNav: document.querySelector("#purposeNav"),
  reviewVersion: document.querySelector("#reviewVersion"),
  reviewDraftState: document.querySelector("#reviewDraftState"),
  reviewError: document.querySelector("#reviewError"),
  reviewSummaryText: document.querySelector("#reviewSummaryText"),
  reviewDiff: document.querySelector("#reviewDiff"),
  reviewSecretNote: document.querySelector("#reviewSecretNote"),
  reviewConflictPanel: document.querySelector("#reviewConflictPanel"),
  reviewConflictHint: document.querySelector("#reviewConflictHint"),
  reviewConflictList: document.querySelector("#reviewConflictList"),
  reviewConflictApplyButton: document.querySelector("#reviewConflictApplyButton"),
  reviewConflictRefreshButton: document.querySelector("#reviewConflictRefreshButton"),
  diagnosticsRefreshButton: document.querySelector("#diagnosticsRefreshButton"),
  settingsGroupNav: document.querySelector(".settings-group-nav"),
  settingsSectionLabel: document.querySelector(".settings-section-label"),
};

const REVIEW_SECRET_PATHS = new Set([
  "ai.apiKey",
  "webSearch.apiKey",
  "qq.secret",
  "onebot.token",
]);

const SECRET_PATH_PATTERN = /(apikey|api_key|secret|token|cookie|password)/i;
const MASKED_VALUE = "（写保护字段：不以明文显示）";

const PURPOSE_META = {
  model: {
    title: "基础与模型",
    description: "AI 服务、模型、推理强度、联网搜索、工具调用上限与本地演示模式；密钥留空保持原值。",
    context: "正在编辑：运行模式、模型、联网搜索与工具上限",
  },
  persona: {
    title: "人格与草稿",
    description: "当前生效人格只读快照、人格名称与低频人格工作室草稿；批准不等于发布。",
    context: "正在编辑：人格名称与人格草稿",
  },
  interaction: {
    title: "互动与安全",
    description: "行为预设、自动行动与允许名单、长期记忆、表情库策略、打字延迟、主动离开与回访。",
    context: "正在编辑：互动策略、允许名单与自动行为",
  },
  space: {
    title: "空间与扩展",
    description: "四个已接入扩展开关、QQ 空间策略，以及折叠区内的空间评论轮询与定时空间参数。",
    context: "正在编辑：空间策略与扩展开关",
  },
};

// 字段集的归属只按 legend 匹配一次；未知字段集不会被静默隐藏，而是回到“核对并保存”页提示。
const FIELDSET_PURPOSE_RULES = [
  ["运行模式", "model"],
  ["人格", "persona"],
  ["AI 服务", "model"],
  ["联网搜索", "model"],
  ["工具调用", "model"],
  ["长期记忆", "interaction"],
  ["表情库策略", "interaction"],
  ["表情库", "interaction"],
  ["输入前延迟", "interaction"],
  ["打字延迟", "interaction"],
  ["主动离开聊天", "interaction"],
  ["主动回访", "interaction"],
  ["行为策略与允许名单", "interaction"],
  ["行为策略", "interaction"],
  ["QQ 官方", "connection"],
  ["OneBot", "connection"],
  ["Bridge 平台实例", "connection"],
  ["Bridge 实例", "connection"],
  ["空间评论轮询", "space"],
  ["空间评论", "space"],
  ["QQ 空间", "space"],
  ["定时空间", "space"],
];

const taskState = {
  route: null,
  routeSerial: 0,
  reviewReturnHash: "",
  pendingFocus: null,
  activityScopeSuppressed: false,
  onboardingExpanded: null,
  commandPalette: {
    open: false,
    query: "",
    items: [],
    selectedIndex: 0,
    returnFocus: null,
  },
  objects: {
    kind: "person",
    query: "",
    items: [],
    applied: null,
    nextCursor: null,
    cursors: [],
    cursor: null,
    pageIndex: 0,
    pending: false,
    seq: 0,
    lastFailure: null,
    loadedAt: 0,
  },
  objectSelected: null,
  objectDetail: {
    kind: "",
    objectId: "",
    contexts: [],
    nextCursor: null,
    cursors: [],
    cursor: null,
    pageIndex: 0,
    pending: false,
    seq: 0,
    lastFailure: null,
  },
  selectedContext: null,
  objectReturn: null,
  objectDetailReturn: null,
  contextObject: null,
  activityDetail: {
    recordId: "",
    seq: 0,
    pending: false,
    payload: null,
    error: "",
  },
  activityReturn: null,
  personaEffective: { loading: false, seq: 0, payload: null, error: "" },
  profile: { loading: false, seq: 0, payload: null, error: "", subjectKey: "" },
  profileWrite: { busy: false, error: "", notice: "", action: "ingest" },
  personaDrafts: {
    listLoading: false,
    listSeq: 0,
    listLoaded: false,
    listError: "",
    items: [],
    selectedId: "",
    detailLoading: false,
    detailSeq: 0,
    detailError: "",
    detail: null,
    materialsLoading: false,
    materialsSeq: 0,
    materialsError: "",
    materials: [],
    createBusy: false,
    createError: "",
    createNotice: "",
    editBusy: false,
    editError: "",
    editNotice: "",
    approveBusy: false,
    approveError: "",
    approveNotice: "",
    publishBusy: false,
    publishError: "",
    publishNotice: "",
  },
  candidateTasks: { loading: false, seq: 0, payload: null, error: "" },
  extensions: {
    loading: false,
    seq: 0,
    payload: null,
    items: [],
    error: "",
    actionError: "",
    busyExtensionId: "",
  },
  reviewConflict: null,
  reviewChoices: {},
  reviewFocusPath: "",
  runLoaded: false,
  bootPending: false,
  memoryTarget: null,
  pendingRestore: null,
};

function storeConsoleToken(token) {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // The token can still be used for this page load when storage is unavailable.
  }
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // A stale legacy key must never compete with the new key.
  }
}

function readStoredToken() {
  let current = null;
  try {
    current = sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return "";
  }
  if (current !== null) {
    try {
      sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    } catch {
      // The current key remains authoritative.
    }
    return String(current).trim();
  }
  let legacy = null;
  try {
    legacy = sessionStorage.getItem(LEGACY_TOKEN_KEY);
  } catch {
    return "";
  }
  if (legacy === null) return "";
  const token = String(legacy).trim();
  let migrated = false;
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
    migrated = true;
  } catch {
    // Keep the legacy key when the migrated value cannot be persisted.
  }
  if (migrated) {
    try {
      sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    } catch {
      // Leave the legacy key if removal is unavailable.
    }
  }
  return token;
}

function clearStoredToken() {
  for (const key of [TOKEN_KEY, LEGACY_TOKEN_KEY]) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Keep the in-memory session state.
    }
  }
}

function resolveConsoleToken() {
  const hash = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : "";
  let hashToken = "";

  if (hash) {
    try {
      const params = new URLSearchParams(hash);
      hashToken = String(params.get("token") || "").trim();
      if (hashToken) {
        storeConsoleToken(hashToken);
      }
      if (params.has("token") || hash.startsWith("token=")) {
        try {
          history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}`,
          );
        } catch {
          // Ignore a browser restriction; the token is never inserted into the page.
        }
      }
    } catch {
      if (hash.startsWith("token=")) {
        try {
          history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}`,
          );
        } catch {
          // Ignore a browser restriction.
        }
      }
    }
  }

  if (hashToken) return hashToken;
  return readStoredToken();
}

function safeServerText(value, fallback = "请求失败，请稍后重试。") {
  if (typeof value !== "string" && typeof value !== "number") {
    return fallback;
  }
  let text = String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  if (state.token) {
    text = text.split(state.token).join("[已隐藏]");
    try {
      text = text.split(encodeURIComponent(state.token)).join("[已隐藏]");
    } catch {
      // Ignore a token that cannot be URI encoded.
    }
  }
  for (const input of [
    elements.aiApiKey,
    elements.qqSecret,
    elements.onebotToken,
    elements.webSearchApiKey,
    elements.tokenManualInput,
  ]) {
    const secret = input?.value?.trim();
    if (secret) text = text.split(secret).join("[已隐藏]");
  }
  return (text || fallback).slice(0, 700);
}

function getErrorMessage(error) {
  if (error instanceof ApiError) {
    return safeServerText(error.message, "接口请求失败。");
  }
  return safeServerText(error?.message, "操作失败，请检查本地控制台。");
}

function setNodeText(node, value) {
  if (node) node.textContent = String(value ?? "");
}

function setInlineError(node, message) {
  if (!node) return;
  if (!message) {
    node.textContent = "";
    node.hidden = true;
    return;
  }
  node.textContent = safeServerText(message);
  node.hidden = false;
}

function showToast(message, kind = "info") {
  if (!elements.toastRegion) return;
  const toast = document.createElement("div");
  toast.className = `toast${kind === "error" ? " toast-error" : ""}`;
  toast.textContent = safeServerText(message);
  elements.toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), 3600);
}

function showTokenProblem(message = "控制台 token 缺失、过期或无效，请使用服务端提供的新控制台链接。") {
  state.authInvalid = true;
  state.serverReachable = false;
  elements.authNotice.hidden = false;
  setNodeText(elements.authNoticeText, safeServerText(message, "控制台 token 无效。"));
}

function clearTokenProblem() {
  state.authInvalid = false;
  elements.authNotice.hidden = true;
}

function markTokenInvalid(message) {
  state.token = "";
  clearStoredToken();
  showTokenProblem(message);
  renderStatus();
}

function authHeaders() {
  return {
    Authorization: `Bearer ${state.token}`,
    "Content-Type": "application/json",
  };
}

async function requestResponse(path, options = {}) {
  if (!state.token) {
    showTokenProblem();
    throw new ApiError(
      "控制台 token 缺失、过期或无效，请使用服务端提供的新控制台链接。",
      401,
      "AUTH_REQUIRED",
    );
  }

  let response;
  try {
    response = await fetch(path, {
      ...options,
      credentials: "same-origin",
      headers: authHeaders(),
    });
  } catch {
    throw new ApiError(
      "无法连接本地控制台，请确认服务仍在运行。",
      0,
      "NETWORK_ERROR",
    );
  }

  if (response.status === 401 || response.status === 403) {
    markTokenInvalid(
      "控制台 token 已过期或无效，请使用服务端重新生成的控制台链接。",
    );
  }

  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    let payload = null;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    const serverMessage = [
      payload?.error?.message,
      typeof payload?.error === "string" ? payload.error : "",
      payload?.message,
      payload?.detail,
      payload?.data?.message,
    ].find((value) => typeof value === "string" && value.trim());
    const message =
      response.status === 401 || response.status === 403
        ? "控制台 token 已过期或无效，请使用服务端重新生成的控制台链接。"
        : safeServerText(
            serverMessage,
            `请求失败（HTTP ${response.status}）。`,
          );
    const serverCode = [payload?.code, payload?.error?.code, payload?.data?.code].find(
      (value) => typeof value === "string" && value.trim(),
    );
    throw new ApiError(message, response.status, serverCode || "HTTP_ERROR");
  }

  return response;
}

async function requestJson(path, options = {}) {
  const requestOptions = { ...options };
  if (
    requestOptions.body !== undefined &&
    requestOptions.body !== null &&
    typeof requestOptions.body !== "string" &&
    !(requestOptions.body instanceof Blob)
  ) {
    requestOptions.body = JSON.stringify(requestOptions.body);
  }
  const response = await requestResponse(path, requestOptions);
  if (response.status === 204) return null;

  const raw = await response.text();
  if (!raw.trim()) return null;
  if ((response.headers.get("content-type") || "").includes("application/json")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new ApiError(
        "服务返回了无法解析的 JSON 数据。",
        response.status,
        "BAD_JSON",
      );
    }
  }
  return raw;
}

function setBusy(button, busy) {
  if (button) {
    button.disabled = Boolean(busy);
    button.setAttribute("aria-busy", busy ? "true" : "false");
  }
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

function readPath(object, path) {
  let value = object;
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || !(key in value)) return undefined;
    value = value[key];
  }
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unwrapConfig(payload) {
  const candidate =
    payload?.config ??
    payload?.data?.config ??
    (isPlainObject(payload?.data) ? payload.data : payload);
  return isPlainObject(candidate) ? candidate : {};
}

function unwrapStatus(payload) {
  const candidates = [
    payload?.status,
    payload?.data?.status,
    payload?.data,
    payload,
  ];
  const status = candidates.find(isPlainObject) || {};
  return {
    data: status,
    config: isPlainObject(status.config)
      ? status.config
      : isPlainObject(payload?.config)
        ? payload.config
        : {},
  };
}

function getChannelInfo(statusData, config, key) {
  const aliases = {
    qq: ["qq", "qqOfficial"],
    onebot: ["onebot", "oneBot"],
    qzone: ["qzone"],
  };
  const names = aliases[key] || [key];
  const directFields = {
    qq: ["qqConnected", "qqOfficialConnected"],
    onebot: ["onebotConnected", "oneBotConnected"],
    qzone: ["qzoneConnected", "qzoneLoggedIn"],
  };
  for (const field of directFields[key] || []) {
    if (field in statusData) {
      return { value: statusData[field], kind: "connection" };
    }
  }
  let runtime;
  for (const name of names) {
    runtime = firstDefined(
      readPath(statusData, `adapters.${name}`),
      readPath(statusData, `channels.${name}`),
      readPath(statusData, name),
    );
    if (runtime !== undefined) break;
  }

  if (isPlainObject(runtime)) {
    for (const field of [
      "connected",
      "online",
      "authenticated",
      "ready",
      "loggedIn",
    ]) {
      if (field in runtime) return { value: runtime[field], kind: "connection" };
    }
    if ("status" in runtime) return { value: runtime.status, kind: "status" };
    if ("state" in runtime) return { value: runtime.state, kind: "status" };
    if ("enabled" in runtime) return { value: runtime.enabled, kind: "enabled" };
  } else if (
    typeof runtime === "boolean" ||
    typeof runtime === "string" ||
    typeof runtime === "number"
  ) {
    return { value: runtime, kind: key === "qzone" ? "status" : "connection" };
  }

  let configSection;
  for (const name of names) {
    configSection = config[name];
    if (isPlainObject(configSection)) break;
  }
  if (isPlainObject(configSection) && "enabled" in configSection) {
    return { value: configSection.enabled, kind: "enabled" };
  }
  return { value: undefined, kind: "unknown" };
}

function displayChannel(info) {
  const value = info?.value;
  if (value === undefined || value === null || value === "") return "未知";
  if (typeof value === "boolean") {
    if (info.kind === "enabled") {
      return value ? "已启用，连接未确认" : "未启用";
    }
    return value ? "已连接" : "未连接";
  }

  const stringValue = safeServerText(value, "未知");
  const normalized = stringValue.toLowerCase();
  if (["connected", "online", "ready", "ok", "healthy", "open"].includes(normalized)) {
    return info.kind === "enabled" ? "已启用，连接未确认" : "已连接";
  }
  if (["enabled", "active"].includes(normalized)) return "已启用，连接未确认";
  if (["disabled", "inactive", "off"].includes(normalized)) return "未启用";
  if (
    ["disconnected", "offline", "not_connected", "unavailable", "error", "failed"].includes(
      normalized,
    )
  ) {
    return "未连接";
  }
  return stringValue;
}

function displayAiReady(value) {
  if (value === undefined || value === null) return "未知";
  if (typeof value === "boolean") return value ? "已就绪" : "未就绪";
  const text = safeServerText(value, "未知").toLowerCase();
  if (["ready", "configured", "ok", "true"].includes(text)) return "已就绪";
  if (["missing", "unconfigured", "false", "none"].includes(text)) return "未就绪";
  return safeServerText(value, "未知");
}

function statusClass(value) {
  if (value === true) return "is-ok";
  if (value === false) return "is-danger";
  const normalized = String(value || "").toLowerCase();
  if (normalized.includes("未确认") || normalized.includes("暂停") || normalized.includes("演示")) {
    return "is-warn";
  }
  if (["未连接", "未就绪", "未启用"].some((text) => normalized.includes(text))) {
    return "is-danger";
  }
  if (["已连接", "已就绪", "已启用", "运行中", "运行时"].some((text) => normalized.includes(text))) {
    return "is-ok";
  }
  return "";
}

function renderStatus() {
  const status = state.status;
  const serverText = state.serverReachable ? "已连接" : "未连接";
  const aiText = displayAiReady(status?.aiReady);
  const qqText = displayChannel(status?.qq);
  const onebotText = displayChannel(status?.onebot);
  const qzoneText = displayChannel(status?.qzone);
  const demo = status?.demo;
  const demoText = demo === true ? "本地演示" : demo === false ? "运行时" : "未知";
  const pauseText =
    status?.paused === true
      ? "已暂停"
      : status?.paused === false
        ? "运行中"
        : "未知";
  const autonomy = status?.autonomy || {};
  const nextAt = safeServerText(autonomy.nextAt, "未返回");
  const lastStatus = safeServerText(autonomy.lastStatus, "未返回");
  const lastError = safeServerText(autonomy.lastError, "未返回");

  setNodeText(elements.sideServer, serverText);
  setNodeText(elements.sideAi, aiText);
  setNodeText(elements.sideQq, qqText);
  setNodeText(elements.sideOnebot, onebotText);
  setNodeText(elements.sideQzone, qzoneText);
  setNodeText(elements.diagServer, serverText);
  setNodeText(elements.diagAi, aiText);
  setNodeText(elements.diagQq, qqText);
  setNodeText(elements.diagOnebot, onebotText);
  setNodeText(elements.diagQzone, qzoneText);
  setNodeText(elements.diagPause, pauseText);
  setNodeText(elements.diagDemo, demoText);
  setNodeText(elements.autonomyNextAt, nextAt);
  setNodeText(elements.autonomyLastStatus, lastStatus);
  setNodeText(elements.autonomyLastError, lastError);

  const overviewStatusEntries = [
    [elements.overviewServerStatus, serverText],
    [elements.overviewAiStatus, aiText],
    [elements.overviewQqStatus, qqText],
    [elements.overviewOnebotStatus, onebotText],
    [elements.overviewQzoneStatus, qzoneText],
    [elements.overviewPauseStatus, pauseText],
    [elements.overviewModeStatus, demoText],
  ];
  for (const [node, value] of overviewStatusEntries) {
    setNodeText(node, value);
    if (!node) continue;
    node.className = `status-value ${statusClass(value)}`.trim();
  }

  setNodeText(elements.connectionBadge, state.serverReachable ? "已连接" : "未连接");
  setNodeText(elements.serverBadge, state.serverReachable ? "控制台已连接" : "未连接");
  setNodeText(elements.demoBadge, demoText);
  setNodeText(elements.mobileDemoBadge, demoText);
  elements.connectionBadge.className = `badge ${state.serverReachable ? "is-ok" : "badge-neutral"}`;
  elements.serverBadge.className = `badge ${state.serverReachable ? "is-ok" : "badge-neutral"}`;
  const demoBadgeClass = `badge ${demo === true ? "badge-demo" : demo === false ? "is-ok" : "badge-neutral"}`;
  if (elements.demoBadge) elements.demoBadge.className = demoBadgeClass;
  if (elements.mobileDemoBadge) elements.mobileDemoBadge.className = demoBadgeClass;

  elements.pauseToggle.checked = Boolean(status?.paused);
  state.paused = Boolean(status?.paused);
  setNodeText(
    elements.pauseLabel,
    status ? pauseText : "当前未知",
  );
  if (!state.settingsDirty && elements.policyPaused) {
    elements.policyPaused.checked = Boolean(status?.paused);
  }
  elements.mobilePauseButton.setAttribute(
    "aria-pressed",
    state.paused ? "true" : "false",
  );
  elements.mobilePauseButton.setAttribute(
    "aria-label",
    state.paused ? "恢复机器人" : "暂停机器人",
  );
  elements.mobilePauseButton.title = state.paused ? "恢复机器人" : "暂停机器人";

  const statusMappings = [
    [elements.sideServer, serverText],
    [elements.sideAi, aiText],
    [elements.sideQq, qqText],
    [elements.sideOnebot, onebotText],
    [elements.sideQzone, qzoneText],
  ];
  for (const [node, value] of statusMappings) {
    if (!node) continue;
    node.classList.remove("is-ok", "is-warn", "is-danger");
    const className = statusClass(value);
    if (className) node.classList.add(className);
  }

  if (!state.token || state.authInvalid) {
    setNodeText(elements.railReminder, "等待有效控制台链接或手动粘贴口令");
  } else if (!state.serverReachable) {
    setNodeText(elements.railReminder, "控制台暂不可达");
  } else if (status?.paused) {
    setNodeText(elements.railReminder, "机器人已暂停");
  } else if (demo === true) {
    setNodeText(elements.railReminder, "本地演示模式");
  } else {
    setNodeText(elements.railReminder, "本地服务运行中");
  }
  renderOverviewProblems();
  renderOnboarding();
  renderNavBadges();
  renderGlobalBanners();
}

function extractStatus(payload) {
  const { data, config } = unwrapStatus(payload);
  const demo = firstDefined(data.demo, config.demo);
  const policy = firstDefined(data.policy, config.policy);
  const paused = firstDefined(
    data.paused,
    readPath(data, "policy.paused"),
    readPath(config, "policy.paused"),
    isPlainObject(policy) ? policy.paused : undefined,
  );
  const aiReady = firstDefined(
    data.aiReady,
    data.aiKeyReady,
    data.aiKeyConfigured,
    data.apiKeyReady,
    data.apiKeyConfigured,
    readPath(data, "ai.ready"),
    readPath(data, "ai.keyReady"),
    readPath(data, "ai.configured"),
    readPath(data, "ai.apiKeyConfigured"),
    readPath(config, "ai.apiKeyReady"),
    readPath(config, "ai.apiKeyConfigured"),
    readPath(config, "ai.apiKeySet"),
  );
  return {
    demo: typeof demo === "boolean" ? demo : undefined,
    paused: typeof paused === "boolean" ? paused : undefined,
    aiReady,
    qq: getChannelInfo(data, config, "qq"),
    onebot: getChannelInfo(data, config, "onebot"),
    qzone: getChannelInfo(data, config, "qzone"),
    autonomy: isPlainObject(data.autonomy) ? data.autonomy : {},
    raw: data,
  };
}

async function loadStatus({ notify = false } = {}) {
  if (!state.token) {
    showTokenProblem();
    renderStatus();
    return false;
  }
  setNodeText(elements.statusFreshness, "检查中");
  try {
    const payload = await requestJson("/api/status", { method: "GET" });
    state.status = extractStatus(payload);
    state.serverReachable = true;
    state.statusUpdatedAt = new Date();
    clearTokenProblem();
    setNodeText(elements.statusFreshness, "刚刚更新");
    renderStatus();
    if (notify) showToast("状态已刷新。");
    return true;
  } catch (error) {
    state.serverReachable = false;
    state.status = null;
    state.statusUpdatedAt = null;
    setNodeText(elements.statusFreshness, "读取失败");
    renderStatus();
    if (notify || error?.status === 401 || error?.status === 403) {
      showToast(getErrorMessage(error), "error");
    }
    return false;
  }
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string" || typeof item === "number")
    .map((item) => String(item).trim())
    .filter(Boolean);
}

function fillConfigForm(config) {
  state.settingsDraftBaseline = null;
  state.config = config;
  state.configLoaded = true;
  setNodeText(elements.configSaveState, "配置已载入");
  setInlineError(elements.configError, "");

  const personaName = firstDefined(
    readPath(config, "persona.name"),
    readPath(config, "personality.name"),
    config.name,
  );
  elements.personaName.value = String(personaName || "");
  elements.aiBaseUrl.value = String(firstDefined(readPath(config, "ai.baseUrl"), "") || "");
  elements.aiApiKey.value = "";
  elements.aiModel.value = String(firstDefined(readPath(config, "ai.model"), "") || "");
  const reasoningEffort = String(
    firstDefined(readPath(config, "ai.reasoningEffort"), "high") || "high",
  );
  elements.aiReasoningEffort.value = ["low", "high", "max"].includes(reasoningEffort)
    ? reasoningEffort
    : "high";
  elements.aiTemperature.value = String(
    firstDefined(readPath(config, "ai.temperature"), "") ?? "",
  );
  elements.aiHistoryMessages.value = String(
    firstDefined(readPath(config, "ai.historyMessages"), 30) ?? "",
  );
  elements.aiSystemPrompt.value = String(
    firstDefined(readPath(config, "ai.systemPrompt"), "") || "",
  );
  elements.demoMode.checked = Boolean(readPath(config, "demo"));
  elements.memoryEnabled.checked = readPath(config, "memory.enabled") !== false;
  elements.memoryAutoExtract.checked = readPath(config, "memory.autoExtract") !== false;
  elements.memoryMinImportance.value = String(
    firstDefined(readPath(config, "memory.minImportance"), 7) ?? "",
  );
  elements.memoryMaxPerKey.value = String(
    firstDefined(readPath(config, "memory.maxPerKey"), 50) ?? "",
  );
  elements.memoryMaxInjected.value = String(
    firstDefined(readPath(config, "memory.maxInjected"), 10) ?? "",
  );
  elements.memoryJudgeModel.value = String(
    firstDefined(readPath(config, "memory.judgeModel"), "") || "",
  );
  elements.stickerEnabled.checked = readPath(config, "stickers.enabled") !== false;
  elements.stickerAutoCollect.checked =
    readPath(config, "stickers.autoCollect") !== false;
  elements.stickerMaxItems.value = String(
    firstDefined(readPath(config, "stickers.maxItems"), 1000) ?? "",
  );
  const maxFileSizeBytes = Number(
    firstDefined(readPath(config, "stickers.maxFileSizeBytes"), 4 * 1024 * 1024),
  );
  elements.stickerMaxFileSizeMb.value = String(
    Number.isFinite(maxFileSizeBytes) ? maxFileSizeBytes / (1024 * 1024) : 4,
  );
  elements.stickerMinCuteScore.value = String(
    firstDefined(readPath(config, "stickers.minCuteScore"), 0.6) ?? "",
  );
  elements.stickerMinInterestingScore.value = String(
    firstDefined(readPath(config, "stickers.minInterestingScore"), 0.75) ?? "",
  );
  elements.stickerProactiveCooldownMinutes.value = String(
    firstDefined(readPath(config, "stickers.proactiveCooldownMinutes"), 5) ?? "",
  );
  elements.webSearchEnabled.checked = readPath(config, "webSearch.enabled") !== false;
  elements.webSearchSearchEnabled.checked =
    readPath(config, "webSearch.searchEnabled") !== false;
  elements.webSearchFetchEnabled.checked =
    readPath(config, "webSearch.fetchEnabled") !== false;
  elements.webSearchApiKey.value = "";
  elements.webSearchMaxCallsPerTurn.value = String(
    firstDefined(readPath(config, "webSearch.maxCallsPerTurn"), 4) ?? "",
  );
  elements.webSearchMaxResults.value = String(
    firstDefined(readPath(config, "webSearch.maxResults"), 5) ?? "",
  );
  elements.webSearchMaxContentChars.value = String(
    firstDefined(readPath(config, "webSearch.maxContentChars"), 6000) ?? "",
  );
  elements.maxToolCallsPerTurn.value = String(
    firstDefined(readPath(config, "maxToolCallsPerTurn"), 6) ?? "",
  );
  elements.replyDelayEnabled.checked = readPath(config, "replyDelay.enabled") !== false;
  elements.replyDelayTypingIndicator.checked =
    readPath(config, "replyDelay.typingIndicator") !== false;
  elements.inputDelayMs.value = String(
    firstDefined(readPath(config, "inputDelayMs"), 2000) ?? "",
  );
  elements.replyDelayBaseMs.value = String(
    firstDefined(readPath(config, "replyDelay.baseMs"), 500) ?? "",
  );
  elements.replyDelayMsPerChar.value = String(
    firstDefined(readPath(config, "replyDelay.msPerChar"), 120) ?? "",
  );
  elements.replyDelayMaxMs.value = String(
    firstDefined(readPath(config, "replyDelay.maxMs"), 0) ?? "",
  );
  elements.chatExitEnabled.checked = readPath(config, "chatExit.enabled") !== false;
  elements.chatExitIdleMinutes.value = String(
    firstDefined(readPath(config, "chatExit.idleMinutes"), 10) ?? "",
  );
  elements.chatExitMinConfidence.value = String(
    firstDefined(readPath(config, "chatExit.minConfidence"), 0.75) ?? "",
  );
  elements.chatExitJudgeModel.value = String(
    firstDefined(readPath(config, "chatExit.judgeModel"), "") || "",
  );
  elements.chatExitJudgeTimeoutMs.value = String(
    firstDefined(readPath(config, "chatExit.judgeTimeoutMs"), 10000) ?? "",
  );
  elements.followUpEnabled.checked = readPath(config, "followUp.enabled") !== false;
  elements.followUpMinMinutes.value = String(
    firstDefined(readPath(config, "followUp.minMinutes"), 5) ?? "",
  );
  elements.followUpMaxMinutes.value = String(
    firstDefined(readPath(config, "followUp.maxMinutes"), 1440) ?? "",
  );
  elements.followUpQuietStart.value = String(
    firstDefined(readPath(config, "followUp.quietHours.start"), 23) ?? "",
  );
  elements.followUpQuietEnd.value = String(
    firstDefined(readPath(config, "followUp.quietHours.end"), 8) ?? "",
  );
  elements.followUpTimezone.value = String(
    firstDefined(readPath(config, "followUp.timezone"), "Asia/Shanghai") || "",
  );
  elements.followUpRetryDelayMinutes.value = String(
    firstDefined(readPath(config, "followUp.retryDelayMinutes"), 5) ?? "",
  );
  elements.qqAppId.value = String(firstDefined(readPath(config, "qq.appId"), "") || "");
  elements.qqSecret.value = "";
  elements.qqEnabled.checked = Boolean(readPath(config, "qq.enabled"));
  elements.qqSandbox.checked = Boolean(readPath(config, "qq.sandbox"));
  elements.onebotUrl.value = String(
    firstDefined(readPath(config, "onebot.url"), "") || "",
  );
  elements.onebotToken.value = "";
  elements.onebotEnabled.checked = Boolean(readPath(config, "onebot.enabled"));
  elements.policyAutoActions.checked = Boolean(readPath(config, "policy.autoActions"));
  elements.policyPaused.checked = Boolean(readPath(config, "policy.paused"));
  elements.policyAllowedUsers.value = normalizeStringArray(
    readPath(config, "policy.allowedUsers"),
  ).join("\n");
  elements.policyAllowedGroups.value = normalizeStringArray(
    readPath(config, "policy.allowedGroups"),
  ).join("\n");
  elements.policyActionUsers.value = normalizeStringArray(
    readPath(config, "policy.actionUsers"),
  ).join("\n");
  elements.policyCooldownMs.value = String(
    firstDefined(readPath(config, "policy.cooldownMs"), "") ?? "",
  );
  elements.policyMaxActionsPerHour.value = String(
    firstDefined(readPath(config, "policy.maxActionsPerHour"), "") ?? "",
  );
  elements.qzoneEnabled.checked = Boolean(readPath(config, "qzone.enabled"));
  elements.settingsQzoneAutoPublish.checked = Boolean(
    readPath(config, "qzone.autoPublish"),
  );
  elements.qzoneAutoPublishToggle.checked = Boolean(
    readPath(config, "qzone.autoPublish"),
  );
  elements.qzoneHeadless.checked = Boolean(readPath(config, "qzone.headless"));
  elements.qzoneCommentsEnabled.checked = readPath(config, "qzoneComments.enabled") === true;
  elements.qzoneCommentsDryRun.checked = readPath(config, "qzoneComments.dryRun") !== false;
  elements.qzoneCommentsOnlyFriends.checked =
    readPath(config, "qzoneComments.onlyFriends") !== false;
  elements.qzoneCommentsAiDecide.checked =
    readPath(config, "qzoneComments.aiDecide") !== false;
  elements.qzoneCommentsNestedReplyFallback.checked =
    readPath(config, "qzoneComments.nestedReplyFallback") === true;
  for (const [element, key, fallback] of [
    [elements.qzoneCommentsPollMinutes, "pollMinutes", 5],
    [elements.qzoneCommentsActivePollMinutes, "activePollMinutes", 2],
    [elements.qzoneCommentsActiveWindowMinutes, "activeWindowMinutes", 60],
    [elements.qzoneCommentsPollJitterPercent, "pollJitterPercent", 20],
    [elements.qzoneCommentsCookieRefreshMinutes, "cookieRefreshMinutes", 10],
    [elements.qzoneCommentsOwnTrackHours, "ownTrackHours", 168],
    [elements.qzoneCommentsExternalTrackHours, "externalTrackHours", 72],
    [elements.qzoneCommentsMaxRepliesPerCycle, "maxRepliesPerCycle", 3],
    [elements.qzoneCommentsMaxRepliesPerHour, "maxRepliesPerHour", 6],
    [elements.qzoneCommentsDelayMinSeconds, "delayMinSeconds", 5],
    [elements.qzoneCommentsDelayMaxSeconds, "delayMaxSeconds", 20],
    [elements.qzoneCommentsMaxReplyChars, "maxReplyChars", 60],
  ]) {
    element.value = String(
      firstDefined(readPath(config, `qzoneComments.${key}`), fallback) ?? "",
    );
  }
  elements.qzoneCommentsAllowedUsers.value = formatList(
    readPath(config, "qzoneComments.allowedUsers"),
  );
  elements.qzoneCommentsBlockedUsers.value = formatList(
    readPath(config, "qzoneComments.blockedUsers"),
  );
  elements.qzoneCommentsReplyPrompt.value = String(
    firstDefined(readPath(config, "qzoneComments.replyPrompt"), "") || "",
  );
  elements.autonomyEnabled.checked = Boolean(readPath(config, "autonomy.enabled"));
  elements.autonomyIntervalMinutes.value = String(
    firstDefined(readPath(config, "autonomy.intervalMinutes"), "") ?? "",
  );
  elements.autonomyPrompt.value = String(
    firstDefined(readPath(config, "autonomy.prompt"), "") || "",
  );
  elements.autonomyQuietStart.value = String(
    firstDefined(readPath(config, "autonomy.quietHours.start"), "") ?? "",
  );
  elements.autonomyQuietEnd.value = String(
    firstDefined(readPath(config, "autonomy.quietHours.end"), "") ?? "",
  );
  elements.autonomyTimezone.value = String(
    firstDefined(readPath(config, "autonomy.timezone"), "") || "",
  );
  fillBridgeEditor(readPath(config, "bridges"));
  state.transportSnapshot = transportSnapshotFromForm();
}

function fillBridgeEditor(bridges) {
  const source = isPlainObject(bridges) ? bridges : {};
  state.bridgeBaselineInstances = Array.isArray(source.instances)
    ? source.instances
    : [];
  state.bridgeDraftSeq = 0;
  elements.bridgeMode.value = source.mode === "managed" ? "managed" : "legacy";
  elements.bridgeQzoneInstanceId.value = String(source.qzoneInstanceId ?? "");
  elements.bridgeInstances.replaceChildren();
  for (const draft of bridgeInstanceDraftsFromConfig(source)) {
    const seq = Number.parseInt(
      String(draft.instanceId).replace(/^bridge-/, ""),
      10,
    );
    if (Number.isSafeInteger(seq) && seq > state.bridgeDraftSeq) {
      state.bridgeDraftSeq = seq;
    }
    elements.bridgeInstances.append(createBridgeInstanceRow(draft));
  }
}

function bridgeInput(field, type = "text", value = "", placeholder = "") {
  const input = document.createElement("input");
  input.type = type;
  input.dataset.bridgeField = field;
  input.value = value;
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function bridgeFieldLabel(labelText, control, className = "field") {
  const label = document.createElement("label");
  label.className = className;
  const span = document.createElement("span");
  span.textContent = labelText;
  label.append(span, control);
  return label;
}

function createBridgeInstanceRow(draft) {
  const row = document.createElement("div");
  row.className = "bridge-instance-editor";
  row.dataset.bridgeInstance = "true";
  row.dataset.baseInstanceId = draft.baseInstanceId || draft.instanceId || "";

  const head = document.createElement("div");
  head.className = "form-grid";
  const moduleSelect = document.createElement("select");
  moduleSelect.dataset.bridgeField = "moduleId";
  for (const moduleId of BRIDGE_MODULE_IDS) {
    const option = document.createElement("option");
    option.value = moduleId;
    option.textContent = BRIDGE_MODULE_LABELS[moduleId];
    moduleSelect.append(option);
  }
  moduleSelect.value = draft.moduleId;
  head.append(
    bridgeFieldLabel(
      "实例 ID",
      bridgeInput(
        "instanceId",
        "text",
        draft.instanceId,
        "实例 ID（必填且唯一）",
      ),
    ),
    bridgeFieldLabel("实现模块", moduleSelect),
  );
  row.append(head);

  const body = document.createElement("div");
  body.className = "form-grid";
  body.append(
    bridgeFieldLabel(
      "WebSocket URL",
      bridgeInput("url", "url", draft.url, "ws:// 或 wss://"),
      "field field-wide",
    ),
    bridgeFieldLabel(
      "Token（留空保持原值）",
      bridgeInput("token", "password", "", "留空保持不变"),
    ),
    bridgeFieldLabel(
      "期望账号 ID",
      bridgeInput(
        "expectedAccountId",
        "text",
        draft.expectedAccountId,
        "留空表示只按实际登录核验",
      ),
    ),
    bridgeFieldLabel(
      "命名空间",
      bridgeInput("namespace", "text", draft.namespace, "default"),
    ),
  );
  row.append(body);

  const enabled = bridgeInput("enabled", "checkbox");
  enabled.checked = draft.enabled === true;
  row.append(
    bridgeFieldLabel(
      "声明启用（保存后由既有 reconcile 尝试对齐）",
      enabled,
      "checkbox-row",
    ),
  );

  const actions = document.createElement("div");
  actions.className = "action-row";
  const remove = document.createElement("button");
  remove.className = "small-button danger-button";
  remove.type = "button";
  remove.textContent = "移除实例";
  remove.addEventListener("click", () => {
    row.remove();
    markSettingsDirty();
  });
  actions.append(remove);
  row.append(actions);
  return row;
}

function collectBridgeInstanceDrafts() {
  return [...elements.bridgeInstances.querySelectorAll("[data-bridge-instance]")].map(
    (row) => {
      const field = (name) =>
        row.querySelector(`[data-bridge-field="${name}"]`);
      const value = (name) => field(name)?.value ?? "";
      return {
        baseInstanceId: row.dataset.baseInstanceId || "",
        instanceId: value("instanceId"),
        moduleId: value("moduleId"),
        enabled: Boolean(field("enabled")?.checked),
        namespace: value("namespace"),
        url: value("url"),
        token: value("token"),
        expectedAccountId: value("expectedAccountId"),
      };
    },
  );
}

function nextBridgeInstanceId() {
  const used = new Set(
    collectBridgeInstanceDrafts().map((draft) => draft.instanceId),
  );
  let seq = Math.max(1, state.bridgeDraftSeq + 1);
  while (used.has(`bridge-${seq}`)) seq += 1;
  state.bridgeDraftSeq = seq;
  return `bridge-${seq}`;
}

function addBridgeInstanceRow() {
  const draft = defaultBridgeInstanceDraft(0);
  draft.instanceId = nextBridgeInstanceId();
  elements.bridgeInstances.append(createBridgeInstanceRow(draft));
  markSettingsDirty();
  showToast("已添加默认关闭的 Bridge 实例；保存前不会启动。");
}

function normalizeBridgeBaseline(config) {
  if (!isPlainObject(config)) return config;
  const bridges = isPlainObject(config.bridges) ? config.bridges : {};
  return { ...config, bridges: bridgeBaselineConfig(bridges) };
}

async function loadBridgeStatus({ notify = false } = {}) {
  if (!state.token) return false;
  try {
    const payload = await requestJson("/api/bridges");
    state.bridgeStatus = isPlainObject(payload) ? payload : {};
    state.bridgeStatusLoadedAt = Date.now();
    renderBridgeStatus();
    if (payload?.ok === false) {
      setInlineError(
        elements.bridgeError,
        String(payload.reason ?? "Bridge 状态不可用"),
      );
    } else {
      setInlineError(elements.bridgeError, "");
    }
    if (notify) showToast("Bridge 状态已刷新。");
    return true;
  } catch (error) {
    state.bridgeStatus = {
      ok: false,
      available: false,
      reason: getErrorMessage(error),
    };
    state.bridgeStatusLoadedAt = Date.now();
    renderBridgeStatus();
    setInlineError(elements.bridgeError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

function createBridgeModuleRow(module) {
  const card = document.createElement("div");
  card.className = "console-item";
  const title = document.createElement("strong");
  title.textContent = `${module.label}（${module.moduleId}）· ${
    module.implemented ? "已实现" : "未实现"
  }${module.legacy ? " · 旧兼容" : ""}`;
  card.append(title);
  const evidence = document.createElement("p");
  evidence.className = "field-note";
  evidence.textContent = `证据：${module.evidenceText}`;
  card.append(evidence);
  for (const capability of module.capabilityLines) {
    const line = document.createElement("p");
    line.className = "field-note";
    line.textContent = capability.line;
    card.append(line);
  }
  if (module.note) {
    const note = document.createElement("p");
    note.className = "field-note";
    note.textContent = module.note;
    card.append(note);
  }
  return card;
}

const bridgeActionStatusNodes = new Map();
const bridgeActionResults = new Map();

function renderBridgeActionResult(instanceId) {
  const entry = bridgeActionStatusNodes.get(instanceId);
  if (!entry) return;
  const result = bridgeActionResults.get(instanceId);
  entry.status.hidden = !result;
  entry.status.className = `field-note bridge-action-status${result?.tone ? ` is-${result.tone}` : ""}`;
  entry.status.textContent = result?.message ?? "";
  for (const button of entry.buttons) button.disabled = result?.pending === true;
}

function bridgeFactLine(label, value, tone = "") {
  const line = document.createElement("p");
  line.className = `bridge-fact${tone ? ` is-${tone}` : ""}`;
  const term = document.createElement("span");
  term.className = "bridge-fact-label";
  term.textContent = label;
  const detail = document.createElement("span");
  detail.className = "bridge-fact-value";
  detail.textContent = value;
  line.append(term, detail);
  return line;
}

function bridgeTransportFact(row) {
  if (row.transportConnected) {
    const self = row.selfId ? ` · selfId ${row.selfId}` : "";
    return `已连接${self} · 代次 ${row.connectionGeneration}`;
  }
  return `未连接 · 代次 ${row.connectionGeneration}`;
}

function bridgeAccountFact(row) {
  if (row.accountMismatch) {
    return `不匹配 · expected ${row.expectedId || "未设置"} · observed ${
      row.observedId || "未知"
    }`;
  }
  if (row.accountVerified) {
    return `已确认 · ${row.observedId || row.expectedId || "账号已对上"}`;
  }
  return `${row.accountVerification} · expected ${
    row.expectedId || "未设置"
  } · observed ${row.observedId || "未知"}`;
}

function bridgeOwnerFact(row) {
  if (row.owner) return "本实例";
  return "本实例未持有";
}

function bridgeStateFact(row) {
  const parts = [row.running ? "运行中" : "未运行", row.ready ? "就绪" : "未就绪"];
  if (row.fenced) parts.push("已 fence");
  if (row.declaredEnabled && !row.running) parts.push("声明启用但未运行");
  if (!row.declaredEnabled && row.running) parts.push("配置未启用但仍在运行");
  return `${row.state} · ${parts.join(" · ")}`;
}

function createBridgeStatusRow(row) {
  const card = document.createElement("div");
  const isSelected =
    taskState.route?.page === "connections-detail" &&
    String(taskState.route?.params?.connectionId ?? "") === row.instanceId;
  card.className = `console-item bridge-instance${isSelected ? " is-selected" : ""}`;
  card.dataset.connectionId = row.instanceId;
  const detailPath = buildPath({
    root: "connections",
    page: "connections-detail",
    params: { connectionId: row.instanceId },
  });
  card.addEventListener("click", (event) => {
    if (typeof event?.target?.closest === "function" && event.target.closest("a, button")) {
      return;
    }
    if (row.instanceId) routeTo(detailPath);
  });
  const title = document.createElement("strong");
  title.textContent = `${row.label}（${row.instanceId}）`;
  card.append(title);

  card.append(
    bridgeFactLine("配置声明", row.declaredEnabled ? "已启用" : "未启用"),
    bridgeFactLine(
      "连接",
      bridgeTransportFact(row),
      row.transportConnected ? "" : row.declaredEnabled ? "warn" : "",
    ),
    bridgeFactLine(
      "账号核验",
      bridgeAccountFact(row),
      row.accountMismatch ? "danger" : row.accountVerified ? "ok" : "",
    ),
    bridgeFactLine(
      "当前 owner",
      bridgeOwnerFact(row),
      row.owner ? "ok" : "",
    ),
    bridgeFactLine(
      "运行状态",
      bridgeStateFact(row),
      row.declaredEnabled && !row.running ? "warn" : "",
    ),
  );

  if (row.errorText) {
    const error = document.createElement("p");
    error.className = "field-note is-danger";
    error.textContent = `最后错误：${row.errorText}`;
    card.append(error);
  }
  if (row.actionHint) {
    const hint = document.createElement("p");
    hint.className = "field-note";
    hint.textContent = row.actionHint;
    card.append(hint);
  }
  for (const capability of row.capabilityLines) {
    const line = document.createElement("p");
    line.className = "field-note";
    line.textContent = `${capability.line} · 证据 ${capability.evidenceText}`;
    card.append(line);
  }
  const detailLink = document.createElement("a");
  detailLink.className = "small-button";
  detailLink.href = detailPath;
  detailLink.textContent = "查看详情";
  card.append(detailLink);
  if (row.managementAvailable) {
    const actions = document.createElement("div");
    actions.className = "action-row";
    const buttons = [];
    for (const [action, label] of [
      ["start", "启动"],
      ["stop", "停止"],
      ["switch", "切换到此实例"],
    ]) {
      const button = document.createElement("button");
      button.className = "small-button";
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => {
        runBridgeAction(row.instanceId, action);
      });
      buttons.push(button);
      actions.append(button);
    }
    const status = document.createElement("p");
    status.className = "field-note bridge-action-status";
    status.setAttribute("role", "status");
    status.hidden = true;
    bridgeActionStatusNodes.set(row.instanceId, { status, buttons });
    renderBridgeActionResult(row.instanceId);
    actions.append(status);
    card.append(actions);
  }
  return card;
}

function bridgeTargetDescription(instanceId) {
  const parts = [`实例 ${instanceId}`];
  let draft = null;
  try {
    draft =
      bridgeInstanceDraftsFromConfig(
        state.settingsBaseline?.bridges ?? state.config?.bridges ?? {},
      ).find((item) => item.instanceId === instanceId) ?? null;
  } catch {
    draft = null;
  }
  if (draft?.moduleId) parts.push(`模块 ${draft.moduleId}`);
  if (draft?.expectedAccountId) parts.push(`期望账号 ${draft.expectedAccountId}`);
  return parts.join(" · ");
}

const BRIDGE_ACTION_EFFECTS = {
  start: "这会尝试连接后端并可能切换投递方；未就绪时不会显示成功。",
  stop: "这会停止该实例的连接，之后需要手动重新启动。",
  switch: "这会把投递方切到该实例，切换后仍需重新核验就绪与账号持有者。",
};

function appendBridgeActionLog(text, tone = "") {
  const log = elements.bridgeActionLog;
  if (!log) return;
  log.hidden = false;
  const entry = document.createElement("p");
  entry.className = `bridge-action-log-entry${tone === "danger" ? " is-danger" : ""}`;
  entry.textContent = `${new Date().toLocaleTimeString("zh-CN")} · ${text}`;
  if (typeof log.prepend === "function") log.prepend(entry);
  else log.append(entry);
  while (typeof log.childElementCount === "number" && log.childElementCount > 6) {
    if (typeof log.lastElementChild?.remove !== "function") break;
    log.lastElementChild.remove();
  }
}

function renderBridgeStatus() {
  const view = bridgeStatusView(state.bridgeStatus);
  setNodeText(elements.bridgeStatusNote, view.note);
  const mode = state.bridgeStatus?.status?.mode ?? state.bridgeStatus?.mode;
  const modeParts = [
    mode === "managed" ? "managed（多实例）" : mode === "legacy" ? "legacy（旧 OneBot 配置）" : "运行模式未返回",
  ];
  if (mode && view.configuredMode && view.configuredMode !== mode) {
    modeParts.push(`配置为 ${view.configuredMode}，需手动重启服务后生效`);
  } else if (view.requiresRestart) {
    modeParts.push("改模式或传输后需手动重启服务");
  }
  setNodeText(elements.bridgeModeState, modeParts.join(" · "));
  if (elements.bridgeModeState) {
    elements.bridgeModeState.className = view.requiresRestart ? "is-warning" : "";
  }
  setInlineError(elements.bridgeError, view.globalError || "");
  bridgeActionStatusNodes.clear();
  elements.bridgeStatusList.replaceChildren();
  for (const row of view.rows) {
    elements.bridgeStatusList.append(createBridgeStatusRow(row));
  }
  if (!view.rows.length) {
    const empty = document.createElement("p");
    empty.className = "field-note";
    empty.textContent =
      mode === "managed"
        ? "没有实例。添加实例时默认关闭；保存后仍需显式启动。"
        : mode === "legacy"
          ? "legacy 模式没有独立实例状态。"
          : "未取得实例状态，可刷新重试。";
    elements.bridgeStatusList.append(empty);
  }
  elements.bridgeModuleList.replaceChildren();
  for (const module of view.modules) {
    elements.bridgeModuleList.append(createBridgeModuleRow(module));
  }
  if (!view.modules.length) {
    const empty = document.createElement("p");
    empty.className = "field-note";
    empty.textContent =
      "模块清单不可用；不会用 NapCat 能力替代未知模块。";
    elements.bridgeModuleList.append(empty);
  }
  setNodeText(
    elements.bridgeStatusFreshness,
    state.bridgeStatusLoadedAt
      ? `读取于 ${new Date(state.bridgeStatusLoadedAt).toLocaleTimeString("zh-CN")}；仅代表上一次读取，启动/停止/切换后会自动重读，不假装实时。`
      : "尚未读取运行状态。",
  );
  renderOverviewProblems();
  syncTaskViewsFromBridgeStatus();
}

async function runBridgeAction(instanceId, action) {
  const label =
    action === "start" ? "启动" : action === "stop" ? "停止" : "切换";
  if (bridgeActionResults.get(instanceId)?.pending) return;
  const target = bridgeTargetDescription(instanceId);
  if (typeof window.confirm === "function") {
    const confirmed = window.confirm(
      `即将对「${target}」执行「${label}」。${BRIDGE_ACTION_EFFECTS[action] ?? ""}\n\n确认只作用于这个实例；失败或结果未知时不会自动重发。`,
    );
    if (!confirmed) {
      appendBridgeActionLog(`已取消${label} · ${target}`);
      return;
    }
  }
  appendBridgeActionLog(`开始${label} · ${target}（等待服务端结果，不自动重发）`);
  bridgeActionResults.set(instanceId, { pending: true, message: `正在${label}…` });
  renderBridgeActionResult(instanceId);
  let result;
  try {
    const body = {};
    if (action === "switch") {
      const expected = String(savedExpectedAccountId(instanceId) ?? "").trim();
      if (expected) body.expectedAccountId = expected;
    }
    const payload = await requestJson(
      `/api/bridges/instances/${encodeURIComponent(instanceId)}/${action}`,
      { method: "POST", body },
    );
    const outcome = bridgeActionOutcome(action, payload);
    result = {
      tone: outcome.ok ? (outcome.level === "warning" ? "warning" : "success") : "danger",
      message: outcome.message,
    };
    await loadBridgeStatus();
  } catch (error) {
    result = { tone: "danger", message: `${label}失败：${getErrorMessage(error)}` };
  } finally {
    bridgeActionResults.set(instanceId, result);
    appendBridgeActionLog(
      `${label} · ${target}：${result?.message ?? "未返回结果"}`,
      result?.tone === "danger" ? "danger" : "",
    );
    if (!bridgeActionStatusNodes.has(instanceId) && result) {
      showToast(result.message, result.tone === "danger" ? "error" : undefined);
    }
    renderBridgeActionResult(instanceId);
  }
}

async function loadSettings({ notify = false, preserveDraft = false } = {}) {
  if (!state.token) return false;
  try {
    const payload = await requestJson("/api/settings");
    applySettingsPayload(payload, { preserveDraft });
    loadQzoneCommentsStatus().catch(() => {});
    if (notify) showToast("设置已读取。");
    return true;
  } catch (error) {
    if (!preserveDraft) state.configLoaded = false;
    setInlineError(elements.configError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

function formatQzoneCommentStatus(status) {
  if (!status || typeof status !== "object") return "状态不可用";
  const time = (value) => {
    const parsed = Date.parse(value ?? "");
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString("zh-CN") : "未运行";
  };
  const modeLabels = { active: "活跃", backoff: "退避", idle: "空闲" };
  const mode = modeLabels[status.pollMode] ?? status.pollMode ?? "unknown";
  const interval = Number(status.effectivePollMinutes);
  const lastActivity = status.lastActivityAt ? time(status.lastActivityAt) : "无";
  const parts = [
    status.enabled ? "已开启" : "已关闭",
    status.dryRun ? "只检测" : "会发送",
    `Cookie:${status.cookie ?? "unknown"}`,
    `轮询:${mode}${Number.isFinite(interval) ? ` ${interval} 分钟` : ""}`,
    `上次:${time(status.lastPollAt)}`,
    `下次:${time(status.nextPollAt)}`,
    `最近活动:${lastActivity}`,
    `跟踪:${Number(status.trackedPosts ?? 0)} 条`,
    `已见:${Number(status.commentsSeen ?? 0)}`,
    `已回:${Number(status.replies ?? 0)}`,
    `外部评论:${Number(status.externalComments ?? 0)}`,
  ];
  if (Number(status.dryRunComments ?? 0) > 0) {
    parts.push(`dryRun:${Number(status.dryRunComments)}`);
  }
  const last = status.lastPollResult;
  if (last && Number.isFinite(Number(last.comments))) {
    parts.push(
      `本次:评论${Number(last.comments)}/新${Number(last.newComments ?? 0)}/回复${Number(last.replied ?? 0)}`,
    );
  }
  if (status.lastError) parts.push(`错误:${status.lastError}`);
  return parts.join(" · ");
}

async function loadQzoneCommentsStatus({ notify = false } = {}) {
  if (!state.token) return false;
  try {
    const payload = await requestJson("/api/qzone/comments/status", {
      method: "GET",
    });
    setNodeText(elements.qzoneCommentsStatus, formatQzoneCommentStatus(payload));
    setInlineError(elements.qzoneCommentsError, payload.lastError ?? "");
    if (notify) showToast("空间评论状态已刷新。");
    return true;
  } catch (error) {
    setInlineError(elements.qzoneCommentsError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

async function pollQzoneComments() {
  if (!state.token) return;
  const button = elements.qzoneCommentsPollButton;
  button.disabled = true;
  setInlineError(elements.qzoneCommentsError, "");
  try {
    const payload = await requestJson("/api/qzone/comments/poll", {
      method: "POST",
    });
    const result = payload.result ?? {};
    setNodeText(
      elements.qzoneCommentsStatus,
      formatQzoneCommentStatus(payload.status ?? payload),
    );
    const summary = Number.isFinite(Number(result.comments))
      ? `评论 ${Number(result.comments)}，新 ${Number(result.newComments ?? 0)}，dryRun ${Number(result.dryRun ?? 0)}，回复 ${Number(result.replied ?? 0)}`
      : "";
    showToast(
      payload.ok
        ? `空间评论检查完成${summary ? `：${summary}` : "。"}`
        : `空间评论检查未完成${result.reason ? `：${result.reason}` : "。"}`,
    );
    await loadQzoneCommentsStatus();
  } catch (error) {
    setInlineError(elements.qzoneCommentsError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    button.disabled = false;
  }
}

function formatList(value) {
  return Array.isArray(value) ? value.map(String).join("\n") : "";
}

function parseListInput(value) {
  const values = String(value || "")
    .split(/[,\n，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(values)];
}

function numberValue(input) {
  if (!input.value.trim()) return undefined;
  const value = Number(input.value);
  return Number.isFinite(value) ? value : undefined;
}

function collectConfigPatch() {
  const ai = {
    baseUrl: elements.aiBaseUrl.value.trim(),
    model: elements.aiModel.value.trim(),
    systemPrompt: elements.aiSystemPrompt.value,
    temperature: numberValue(elements.aiTemperature),
    reasoningEffort: elements.aiReasoningEffort.value,
    historyMessages: numberValue(elements.aiHistoryMessages),
  };
  if (elements.aiApiKey.value.trim()) ai.apiKey = elements.aiApiKey.value.trim();

  const qq = {
    appId: elements.qqAppId.value.trim(),
    enabled: elements.qqEnabled.checked,
    sandbox: elements.qqSandbox.checked,
  };
  if (elements.qqSecret.value.trim()) qq.secret = elements.qqSecret.value.trim();

  const onebot = {
    url: elements.onebotUrl.value.trim(),
    enabled: elements.onebotEnabled.checked,
  };
  if (elements.onebotToken.value.trim()) {
    onebot.token = elements.onebotToken.value.trim();
  }

  const policy = {
    autoActions: elements.policyAutoActions.checked,
    paused: elements.policyPaused.checked,
    allowedUsers: parseListInput(elements.policyAllowedUsers.value),
    allowedGroups: parseListInput(elements.policyAllowedGroups.value),
    actionUsers: parseListInput(elements.policyActionUsers.value),
    cooldownMs: numberValue(elements.policyCooldownMs),
    maxActionsPerHour: numberValue(elements.policyMaxActionsPerHour),
  };

  const stickerMaxFileSizeMb = numberValue(elements.stickerMaxFileSizeMb);
  return {
    demo: elements.demoMode.checked,
    inputDelayMs: numberValue(elements.inputDelayMs),
    maxToolCallsPerTurn: numberValue(elements.maxToolCallsPerTurn),
    persona: { name: elements.personaName.value.trim() },
    ai,
    stickers: {
      enabled: elements.stickerEnabled.checked,
      autoCollect: elements.stickerAutoCollect.checked,
      maxItems: numberValue(elements.stickerMaxItems),
      maxFileSizeBytes: Number.isFinite(stickerMaxFileSizeMb)
        ? Math.round(stickerMaxFileSizeMb * 1024 * 1024)
        : undefined,
      minCuteScore: numberValue(elements.stickerMinCuteScore),
      minInterestingScore: numberValue(elements.stickerMinInterestingScore),
      proactiveCooldownMinutes: numberValue(
        elements.stickerProactiveCooldownMinutes,
      ),
    },
    webSearch: {
      enabled: elements.webSearchEnabled.checked,
      searchEnabled: elements.webSearchSearchEnabled.checked,
      fetchEnabled: elements.webSearchFetchEnabled.checked,
      ...(elements.webSearchApiKey.value.trim()
        ? { apiKey: elements.webSearchApiKey.value.trim() }
        : {}),
      maxCallsPerTurn: numberValue(elements.webSearchMaxCallsPerTurn),
      maxResults: numberValue(elements.webSearchMaxResults),
      maxContentChars: numberValue(elements.webSearchMaxContentChars),
    },
    memory: {
      enabled: elements.memoryEnabled.checked,
      autoExtract: elements.memoryAutoExtract.checked,
      minImportance: numberValue(elements.memoryMinImportance),
      maxPerKey: numberValue(elements.memoryMaxPerKey),
      maxInjected: numberValue(elements.memoryMaxInjected),
      judgeModel: elements.memoryJudgeModel.value.trim(),
    },
    replyDelay: {
      enabled: elements.replyDelayEnabled.checked,
      typingIndicator: elements.replyDelayTypingIndicator.checked,
      baseMs: numberValue(elements.replyDelayBaseMs),
      msPerChar: numberValue(elements.replyDelayMsPerChar),
      maxMs: numberValue(elements.replyDelayMaxMs),
    },
    chatExit: {
      enabled: elements.chatExitEnabled.checked,
      idleMinutes: numberValue(elements.chatExitIdleMinutes),
      minConfidence: numberValue(elements.chatExitMinConfidence),
      judgeModel: elements.chatExitJudgeModel.value.trim(),
      judgeTimeoutMs: numberValue(elements.chatExitJudgeTimeoutMs),
    },
    followUp: {
      enabled: elements.followUpEnabled.checked,
      minMinutes: numberValue(elements.followUpMinMinutes),
      maxMinutes: numberValue(elements.followUpMaxMinutes),
      quietHours: {
        start: numberValue(elements.followUpQuietStart),
        end: numberValue(elements.followUpQuietEnd),
      },
      timezone: elements.followUpTimezone.value.trim(),
      retryDelayMinutes: numberValue(elements.followUpRetryDelayMinutes),
    },
    qq,
    onebot,
    bridges: bridgeConfigPatch(
      {
        mode: elements.bridgeMode.value,
        qzoneInstanceId: elements.bridgeQzoneInstanceId.value.trim(),
      },
      collectBridgeInstanceDrafts(),
      state.bridgeBaselineInstances,
    ),
    policy,
    qzone: {
      enabled: elements.qzoneEnabled.checked,
      autoPublish: elements.settingsQzoneAutoPublish.checked,
      headless: elements.qzoneHeadless.checked,
    },
    qzoneComments: {
      enabled: elements.qzoneCommentsEnabled.checked,
      dryRun: elements.qzoneCommentsDryRun.checked,
      onlyFriends: elements.qzoneCommentsOnlyFriends.checked,
      aiDecide: elements.qzoneCommentsAiDecide.checked,
      nestedReplyFallback: elements.qzoneCommentsNestedReplyFallback.checked,
      pollMinutes: numberValue(elements.qzoneCommentsPollMinutes),
      activePollMinutes: numberValue(elements.qzoneCommentsActivePollMinutes),
      activeWindowMinutes: numberValue(elements.qzoneCommentsActiveWindowMinutes),
      pollJitterPercent: numberValue(elements.qzoneCommentsPollJitterPercent),
      cookieRefreshMinutes: numberValue(elements.qzoneCommentsCookieRefreshMinutes),
      ownTrackHours: numberValue(elements.qzoneCommentsOwnTrackHours),
      externalTrackHours: numberValue(elements.qzoneCommentsExternalTrackHours),
      maxRepliesPerCycle: numberValue(elements.qzoneCommentsMaxRepliesPerCycle),
      maxRepliesPerHour: numberValue(elements.qzoneCommentsMaxRepliesPerHour),
      delayMinSeconds: numberValue(elements.qzoneCommentsDelayMinSeconds),
      delayMaxSeconds: numberValue(elements.qzoneCommentsDelayMaxSeconds),
      maxReplyChars: numberValue(elements.qzoneCommentsMaxReplyChars),
      allowedUsers: parseListInput(elements.qzoneCommentsAllowedUsers.value),
      blockedUsers: parseListInput(elements.qzoneCommentsBlockedUsers.value),
      replyPrompt: elements.qzoneCommentsReplyPrompt.value,
    },
    autonomy: {
      enabled: elements.autonomyEnabled.checked,
      intervalMinutes: numberValue(elements.autonomyIntervalMinutes),
      prompt: elements.autonomyPrompt.value,
      quietHours: {
        start: numberValue(elements.autonomyQuietStart),
        end: numberValue(elements.autonomyQuietEnd),
      },
      timezone: elements.autonomyTimezone.value.trim(),
    },
  };
}

function transportSnapshotFromForm() {
  return JSON.stringify({
    aiBaseUrl: elements.aiBaseUrl.value.trim(),
    qqAppId: elements.qqAppId.value.trim(),
    qqEnabled: elements.qqEnabled.checked,
    qqSandbox: elements.qqSandbox.checked,
    onebotUrl: elements.onebotUrl.value.trim(),
    onebotEnabled: elements.onebotEnabled.checked,
  });
}

function deepMerge(base, patch) {
  const result = Array.isArray(base) ? [...base] : { ...(isPlainObject(base) ? base : {}) };
  for (const [key, value] of Object.entries(isPlainObject(patch) ? patch : {})) {
    result[key] =
      isPlainObject(value) && isPlainObject(result[key])
        ? deepMerge(result[key], value)
        : value;
  }
  return result;
}

function flattenConfig(value, prefix = "", target = new Map()) {
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(child)) flattenConfig(child, path, target);
      else target.set(path, child);
    }
    return target;
  }
  if (prefix) target.set(prefix, value);
  return target;
}

function diffConfig(baseline, next) {
  const patch = {};
  const base = flattenConfig(baseline ?? {});
  for (const [path, value] of flattenConfig(next ?? {})) {
    if (JSON.stringify(base.get(path)) !== JSON.stringify(value)) {
      setPathValue(patch, path, value);
    }
  }
  return patch;
}

function setPathValue(target, path, value) {
  const keys = String(path).split(".");
  let cursor = target;
  keys.forEach((key, index) => {
    if (index === keys.length - 1) {
      cursor[key] = value;
      return;
    }
    if (!isPlainObject(cursor[key])) cursor[key] = {};
    cursor = cursor[key];
  });
  return target;
}

function normalizeMetadata(value) {
  const entries = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isPlainObject(item) && typeof item.path === "string" && item.path) {
        entries.push({ ...item, path: item.path });
      }
    }
  } else if (isPlainObject(value)) {
    for (const [path, item] of Object.entries(value)) {
      if (isPlainObject(item)) entries.push({ ...item, path: item.path || path });
    }
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

function formatPathLabel(path) {
  return String(path)
    .split(".")
    .map((segment) => segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2"))
    .join(" · ");
}

function formatMetaValue(value) {
  if (value === undefined || value === null || value === "") return "—";
  if (Array.isArray(value)) return value.map((item) => formatMetaValue(item)).join(" / ");
  if (isPlainObject(value)) return JSON.stringify(value).slice(0, 160);
  return String(value).slice(0, 160);
}

function renderSettingsVersion() {
  setNodeText(
    elements.settingsVersion,
    state.settingsVersion === null
      ? "配置版本未知，保存前会先读取一次"
      : `配置版本 ${state.settingsVersion}`,
  );
}

function renderSettingsMeta() {
  renderSettingsVersion();
  const container = elements.settingsMetaSummary;
  if (!container) return;
  container.replaceChildren();
  const entries = state.settingsMetadata;
  if (!entries.length) {
    const note = document.createElement("p");
    note.className = "field-note";
    note.textContent = "服务未返回字段元数据；保存仍会携带 expectedVersion 与变更差异。";
    container.append(note);
    return;
  }
  const groups = new Map();
  for (const item of entries) {
    const key = item.effectiveAt || "未说明生效时机";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item.path);
  }
  for (const [effect, paths] of groups) {
    const block = document.createElement("div");
    block.className = "meta-group";
    const heading = document.createElement("strong");
    heading.textContent = `${effect}（${paths.length} 项）`;
    const list = document.createElement("p");
    list.className = "field-note";
    list.textContent = paths.map((path) => formatPathLabel(path)).join("、");
    block.append(heading, list);
    container.append(block);
  }
  const table = document.createElement("table");
  table.className = "data-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["字段", "类型", "默认", "范围", "生效时机", "临时覆盖", "秘密"]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);
  const body = document.createElement("tbody");
  for (const item of entries) {
    const row = document.createElement("tr");
    const values = [
      formatPathLabel(item.path),
      item.type ?? "—",
      formatMetaValue(item.default),
      formatMetaValue(item.range),
      item.effectiveAt ?? "—",
      item.debugOverridable ? "允许" : "不允许",
      item.secret ? "是" : "否",
    ];
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
  table.append(head, body);
  const tableWrap = document.createElement("div");
  tableWrap.className = "table-wrap";
  tableWrap.append(table);
  container.append(tableWrap);
}

const SETTINGS_GROUPS = {
  connection: {
    label: "连接与账号",
    hint: "AI、QQ 与 OneBot 的地址和凭据，以及 Bridge 实例配置。保存只写配置，不会连接、启动或切换实例。",
  },
  model: {
    label: "模型与回复",
    hint: "选择模型、思考强度与回复风格，并决定历史、联网搜索和工具调用的范围。",
  },
  auto: {
    label: "自动行为",
    hint: "记忆、表情与延迟、主动离开和回访都属于自动行为；修改后按字段说明决定生效时机。",
  },
  runtime: {
    label: "显示与运行",
    hint: "演示模式、暂停、自动行动白名单与 QQ 空间属于运行开关；配置保存不等于实例已启动。",
  },
};

const SETTINGS_FIELD_INDEX = [
  ["persona.name", "personaName", "人格名称", "model"],
  ["ai.baseUrl", "aiBaseUrl", "AI 服务地址", "model"],
  ["ai.apiKey", "aiApiKey", "AI 服务密钥", "model"],
  ["ai.model", "aiModel", "模型名称", "model"],
  ["ai.reasoningEffort", "aiReasoningEffort", "思考强度", "model"],
  ["ai.temperature", "aiTemperature", "回复随机度", "model"],
  ["ai.historyMessages", "aiHistoryMessages", "注入历史条数", "model"],
  ["ai.systemPrompt", "aiSystemPrompt", "系统提示词", "model"],
  ["webSearch.enabled", "webSearchEnabled", "启用联网搜索", "model"],
  ["webSearch.searchEnabled", "webSearchSearchEnabled", "启用搜索", "model"],
  ["webSearch.fetchEnabled", "webSearchFetchEnabled", "启用抓取", "model"],
  ["webSearch.apiKey", "webSearchApiKey", "搜索服务密钥", "model"],
  ["webSearch.maxCallsPerTurn", "webSearchMaxCallsPerTurn", "每轮搜索上限", "model"],
  ["webSearch.maxResults", "webSearchMaxResults", "搜索结果条数", "model"],
  ["webSearch.maxContentChars", "webSearchMaxContentChars", "单页正文上限", "model"],
  ["maxToolCallsPerTurn", "maxToolCallsPerTurn", "每轮最多工具调用", "model"],
  ["memory.enabled", "memoryEnabled", "启用长期记忆", "auto"],
  ["memory.autoExtract", "memoryAutoExtract", "自动提取记忆", "auto"],
  ["memory.minImportance", "memoryMinImportance", "最低重要度", "auto"],
  ["memory.maxPerKey", "memoryMaxPerKey", "单库上限", "auto"],
  ["memory.maxInjected", "memoryMaxInjected", "注入条数", "auto"],
  ["memory.judgeModel", "memoryJudgeModel", "记忆判断模型", "auto"],
  ["stickers.enabled", "stickerEnabled", "启用表情库", "auto"],
  ["stickers.autoCollect", "stickerAutoCollect", "自动收藏表情", "auto"],
  ["stickers.maxItems", "stickerMaxItems", "图库上限", "auto"],
  ["stickers.maxFileSizeBytes", "stickerMaxFileSizeMb", "单张表情上限", "auto"],
  ["stickers.minCuteScore", "stickerMinCuteScore", "可爱阈值", "auto"],
  ["stickers.minInterestingScore", "stickerMinInterestingScore", "有趣阈值", "auto"],
  ["stickers.proactiveCooldownMinutes", "stickerProactiveCooldownMinutes", "主动发表情间隔", "auto"],
  ["inputDelayMs", "inputDelayMs", "输入前延迟", "auto"],
  ["replyDelay.enabled", "replyDelayEnabled", "启用打字延迟", "auto"],
  ["replyDelay.typingIndicator", "replyDelayTypingIndicator", "显示正在输入", "auto"],
  ["replyDelay.baseMs", "replyDelayBaseMs", "基础延迟", "auto"],
  ["replyDelay.msPerChar", "replyDelayMsPerChar", "每字延迟", "auto"],
  ["replyDelay.maxMs", "replyDelayMaxMs", "最大延迟", "auto"],
  ["chatExit.enabled", "chatExitEnabled", "启用私聊结束判断", "auto"],
  ["chatExit.idleMinutes", "chatExitIdleMinutes", "无回复终止", "auto"],
  ["chatExit.minConfidence", "chatExitMinConfidence", "最低置信度", "auto"],
  ["chatExit.judgeModel", "chatExitJudgeModel", "结束判断模型", "auto"],
  ["chatExit.judgeTimeoutMs", "chatExitJudgeTimeoutMs", "判断超时", "auto"],
  ["followUp.enabled", "followUpEnabled", "启用主动回访", "auto"],
  ["followUp.minMinutes", "followUpMinMinutes", "最短回访", "auto"],
  ["followUp.maxMinutes", "followUpMaxMinutes", "最长回访", "auto"],
  ["followUp.quietHours.start", "followUpQuietStart", "安静时段开始", "auto"],
  ["followUp.quietHours.end", "followUpQuietEnd", "安静时段结束", "auto"],
  ["followUp.timezone", "followUpTimezone", "回访时区", "auto"],
  ["followUp.retryDelayMinutes", "followUpRetryDelayMinutes", "失败重试间隔", "auto"],
  ["qq.appId", "qqAppId", "QQ 应用 App ID", "connection"],
  ["qq.secret", "qqSecret", "QQ 应用 Secret", "connection"],
  ["qq.enabled", "qqEnabled", "启用 QQ 官方连接", "connection"],
  ["qq.sandbox", "qqSandbox", "QQ 沙箱环境", "connection"],
  ["onebot.url", "onebotUrl", "OneBot WebSocket 地址", "connection"],
  ["onebot.token", "onebotToken", "OneBot 访问 Token", "connection"],
  ["onebot.enabled", "onebotEnabled", "启用 OneBot 连接", "connection"],
  ["bridges.mode", "bridgeMode", "Bridge 配置模式", "connection"],
  ["bridges.qzoneInstanceId", "bridgeQzoneInstanceId", "空间实例 ID", "connection"],
  ["bridges.instances", "bridgeInstancesFieldset", "Bridge 平台实例", "connection"],
  ["demo", "demoMode", "演示模式", "runtime"],
  ["policy.autoActions", "policyAutoActions", "允许自动行动", "runtime"],
  ["policy.paused", "policyPaused", "暂停机器人", "runtime"],
  ["policy.allowedUsers", "policyAllowedUsers", "允许的用户", "runtime"],
  ["policy.allowedGroups", "policyAllowedGroups", "允许的群", "runtime"],
  ["policy.actionUsers", "policyActionUsers", "允许执行动作的用户", "runtime"],
  ["policy.cooldownMs", "policyCooldownMs", "动作冷却时间", "runtime"],
  ["policy.maxActionsPerHour", "policyMaxActionsPerHour", "每小时动作上限", "runtime"],
  ["qzone.enabled", "qzoneEnabled", "启用空间能力", "runtime"],
  ["qzone.autoPublish", "settingsQzoneAutoPublish", "允许空间发布", "runtime"],
  ["qzone.headless", "qzoneHeadless", "空间 Headless", "runtime"],
  ["qzoneComments.enabled", "qzoneCommentsEnabled", "启用空间评论回复", "advanced"],
  ["qzoneComments.dryRun", "qzoneCommentsDryRun", "空间评论只检测不回复", "advanced"],
  ["qzoneComments.onlyFriends", "qzoneCommentsOnlyFriends", "空间评论只回复好友", "advanced"],
  ["qzoneComments.aiDecide", "qzoneCommentsAiDecide", "AI 可决定不回复", "advanced"],
  ["qzoneComments.nestedReplyFallback", "qzoneCommentsNestedReplyFallback", "楼中楼失败时回退", "advanced"],
  ["qzoneComments.pollMinutes", "qzoneCommentsPollMinutes", "空间评论空闲轮询间隔", "advanced"],
  ["qzoneComments.activePollMinutes", "qzoneCommentsActivePollMinutes", "空间评论活跃轮询间隔", "advanced"],
  ["qzoneComments.activeWindowMinutes", "qzoneCommentsActiveWindowMinutes", "空间评论活跃窗口", "advanced"],
  ["qzoneComments.pollJitterPercent", "qzoneCommentsPollJitterPercent", "空间评论轮询抖动", "advanced"],
  ["qzoneComments.cookieRefreshMinutes", "qzoneCommentsCookieRefreshMinutes", "空间评论 Cookie 刷新间隔", "advanced"],
  ["qzoneComments.ownTrackHours", "qzoneCommentsOwnTrackHours", "空间评论自己说说跟踪", "advanced"],
  ["qzoneComments.externalTrackHours", "qzoneCommentsExternalTrackHours", "空间评论外部说说跟踪", "advanced"],
  ["qzoneComments.maxRepliesPerCycle", "qzoneCommentsMaxRepliesPerCycle", "空间评论每轮回复上限", "advanced"],
  ["qzoneComments.maxRepliesPerHour", "qzoneCommentsMaxRepliesPerHour", "空间评论每小时回复上限", "advanced"],
  ["qzoneComments.delayMinSeconds", "qzoneCommentsDelayMinSeconds", "空间评论最短延迟", "advanced"],
  ["qzoneComments.delayMaxSeconds", "qzoneCommentsDelayMaxSeconds", "空间评论最长延迟", "advanced"],
  ["qzoneComments.maxReplyChars", "qzoneCommentsMaxReplyChars", "空间评论回复最长字数", "advanced"],
  ["qzoneComments.allowedUsers", "qzoneCommentsAllowedUsers", "空间评论额外允许用户", "advanced"],
  ["qzoneComments.blockedUsers", "qzoneCommentsBlockedUsers", "空间评论黑名单用户", "advanced"],
  ["qzoneComments.replyPrompt", "qzoneCommentsReplyPrompt", "空间评论提示词", "advanced"],
  ["autonomy.enabled", "autonomyEnabled", "启用定时空间", "advanced"],
  ["autonomy.intervalMinutes", "autonomyIntervalMinutes", "定时空间间隔", "advanced"],
  ["autonomy.prompt", "autonomyPrompt", "定时空间提示词", "advanced"],
  ["autonomy.quietHours.start", "autonomyQuietStart", "定时空间安静时段开始", "advanced"],
  ["autonomy.quietHours.end", "autonomyQuietEnd", "定时空间安静时段结束", "advanced"],
  ["autonomy.timezone", "autonomyTimezone", "定时空间时区", "advanced"],
];

function applySettingsGroup(group, { focus = false } = {}) {
  const key = SETTINGS_GROUPS[group] ? group : "model";
  state.settingsGroup = key;
  for (const tab of document.querySelectorAll("[data-settings-group-tab]")) {
    const active = tab.dataset?.settingsGroupTab === key;
    if (typeof tab.classList?.toggle === "function") {
      tab.classList.toggle("is-active", active);
    }
    tab.setAttribute?.("aria-selected", active ? "true" : "false");
  }
  // 任务页按用途显示字段集；旧的分组 tab 只保留状态，不再直接控制 hidden，
  // 否则会把“用途编辑”里应显示的字段一起藏掉。在核对页（全部字段）仍让
  // 分组 tab 只作为分区过滤，便于逐段检查；高级设置与无分组字段始终显示。
  const form = elements.configForm;
  if (
    form &&
    taskElements.reviewFormHost &&
    form.parentElement === taskElements.reviewFormHost
  ) {
    for (const fieldset of form.querySelectorAll("fieldset")) {
      const fieldGroup = fieldset.dataset?.settingsGroup;
      fieldset.hidden = Boolean(fieldGroup) && fieldGroup !== key;
    }
  }
  setNodeText(elements.settingsGroupHint, SETTINGS_GROUPS[key].hint);
  if (focus) {
    const target = document.querySelector(
      `[data-settings-group-tab="${key}"]`,
    );
    target?.focus?.();
  }
}

function purposeForConfigPath(path) {
  const key = String(path ?? "");
  if (key === "persona.name" || key.startsWith("persona.")) return "persona";
  if (
    key === "demo" ||
    key.startsWith("ai.") ||
    key.startsWith("webSearch.") ||
    key === "maxToolCallsPerTurn"
  ) {
    return "model";
  }
  if (key.startsWith("qq.") || key.startsWith("onebot.") || key.startsWith("bridges.")) {
    return "connection";
  }
  if (
    key.startsWith("qzone.") ||
    key.startsWith("qzoneComments.") ||
    key.startsWith("autonomy.")
  ) {
    return "space";
  }
  if (
    key.startsWith("policy.") ||
    key.startsWith("memory.") ||
    key.startsWith("stickers.") ||
    key === "inputDelayMs" ||
    key.startsWith("replyDelay.") ||
    key.startsWith("chatExit.") ||
    key.startsWith("followUp.")
  ) {
    return "interaction";
  }
  return "";
}

function purposeLabel(purpose) {
  const labels = {
    connection: "连接配置",
    model: "基础与模型",
    persona: "人格与草稿",
    interaction: "互动与安全",
    space: "空间与扩展",
  };
  return labels[purpose] ?? "配置";
}

function routeForConfigPurpose(purpose) {
  if (purpose === "connection") return "#/connections/config";
  if (ROBOT_PURPOSES.includes(purpose)) return `#/config/${purpose}`;
  return "#/config/review";
}

function jumpToConfigField(path) {
  const entry = SETTINGS_FIELD_INDEX.find((item) => item[0] === path);
  if (entry) {
    activateSettingsSearchResult({
      id: entry[1],
      path: entry[0],
      label: entry[2],
      group: entry[3],
    });
    return;
  }
  const purpose = purposeForConfigPath(path);
  routeTo(routeForConfigPurpose(purpose));
}

function activateSettingsSearchResult(item) {
  if (elements.settingsSearchResults) {
    elements.settingsSearchResults.hidden = true;
  }
  const node = document.getElementById(item.id);
  const fieldset =
    node && typeof node.closest === "function" ? node.closest("fieldset") : null;
  const purpose = fieldset?.dataset?.purpose || purposeForConfigPath(item.path);
  const target = routeForConfigPurpose(purpose);
  const openAdvanced =
    item.group === "advanced" ||
    String(item.path ?? "").startsWith("qzoneComments.") ||
    String(item.path ?? "").startsWith("autonomy.");
  navigateAndFocus(target, `#${item.id}`, { openAdvanced, announce: true });
}

function renderSettingsSearch(query) {
  const container = elements.settingsSearchResults;
  if (!container) return;
  container.replaceChildren();
  const text = String(query ?? "").trim().toLowerCase();
  if (!text) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const matches = SETTINGS_FIELD_INDEX.filter(
    (item) =>
      item[0].toLowerCase().includes(text) ||
      item[2].toLowerCase().includes(text),
  ).slice(0, 12);
  if (!matches.length) {
    const empty = document.createElement("span");
    empty.className = "field-note";
    empty.textContent = `没有匹配“${query}”的字段；试试中文用途或技术键的一部分。`;
    container.append(empty);
    return;
  }
  for (const item of matches) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "settings-search-result";
    const label = document.createElement("strong");
    label.textContent = item[2];
    const path = document.createElement("code");
    path.textContent = item[0];
    const group = document.createElement("span");
    group.textContent = purposeLabel(purposeForConfigPath(item[0]));
    button.append(label, path, group);
    button.addEventListener("click", () => {
      activateSettingsSearchResult({
        id: item[1],
        path: item[0],
        label: item[2],
        group: item[3],
      });
    });
    container.append(button);
  }
}

function renderSettingsDraftState() {
  if (!elements.settingsDraftState) return;
  let text;
  if (state.settingsLocked) text = "调试会话中：持久设置只读";
  else if (!state.configLoaded) text = "尚未读取设置";
  else if (state.settingsDirty) text = "正在编辑：草稿未保存";
  else text = "已保存：与服务端版本一致";
  setNodeText(elements.settingsDraftState, text);
  if (elements.discardConfigButton) {
    elements.discardConfigButton.disabled = !(state.settingsDirty && !state.settingsLocked);
  }
  renderPurposeDraftBanner();
  renderReviewPanel();
  renderDraftBar();
  renderNavBadges();
}

function discardSettingsDraft() {
  if (!state.settingsDirty) return;
  const canConfirm = typeof window !== "undefined" && typeof window.confirm === "function";
  if (canConfirm && !window.confirm("放弃所有未保存的设置修改，恢复为上次读取的配置？")) {
    return;
  }
  if (!isPlainObject(state.settingsBaseline)) {
    showToast("没有可恢复的已保存配置。", "error");
    return;
  }
  fillConfigForm(state.settingsBaseline);
  state.settingsDraftBaseline = state.settingsBaseline;
  state.settingsDirty = false;
  taskState.reviewConflict = null;
  taskState.reviewChoices = {};
  setNodeText(elements.configSaveState, "已放弃草稿，恢复为上次读取的配置");
  renderSettingsDraftState();
  applySettingsGroup(state.settingsGroup);
  showToast("未保存的修改已放弃。");
}

function renderOverviewProblems() {
  const status = state.status;
  if (!status) {
    setNodeText(elements.overviewProblemConnection, "尚未读取 AI / QQ / OneBot 状态");
  } else {
    const notes = [];
    const aiText = displayAiReady(status.aiReady);
    if (aiText === "未就绪") notes.push("AI Key 未就绪，聊天不会使用真实模型");
    else if (aiText === "未知") notes.push("AI Key 状态未知");
    for (const [label, value] of [
      ["QQ", displayChannel(status.qq)],
      ["OneBot", displayChannel(status.onebot)],
    ]) {
      if (!value) continue;
      if (/未连接|未确认|不可用/.test(value)) notes.push(`${label} ${value}`);
    }
    setNodeText(
      elements.overviewProblemConnection,
      notes.length ? `需要确认：${notes.join("；")}` : "AI / QQ / OneBot 未报告明确问题；未连接或未知仍以状态区为准",
    );
  }

  const bridge = state.bridgeStatus;
  if (!bridge) {
    setNodeText(elements.overviewProblemBridge, "尚未读取 Bridge 运行状态");
  } else {
    const view = bridgeStatusView(bridge);
    if (!view.available || bridge.ok === false) {
      setNodeText(
        elements.overviewProblemBridge,
        view.globalError || bridge.reason
          ? `未读取到实例状态：${safeServerText(view.globalError || bridge.reason)}`
          : "Bridge 运行状态不可用",
      );
    } else if (view.requiresRestart) {
      setNodeText(
        elements.overviewProblemBridge,
        `配置已保存为 ${view.configuredMode} 模式，当前仍以 ${view.mode} 模式运行；请手动重启服务后生效。`,
      );
    } else if (!view.rows.length) {
      setNodeText(
        elements.overviewProblemBridge,
        view.mode === "managed"
          ? "managed 模式没有配置 Bridge 实例；需要时在“连接配置”添加并保存，再显式启动。"
          : "当前为 legacy 模式，沿用 OneBot 旧配置。",
      );
    } else {
      const declared = view.rows.filter((item) => item.declaredEnabled);
      const notReady = declared.filter((item) => !item.ready);
      const mismatches = view.rows.filter((item) => item.accountMismatch);
      const parts = [`共 ${view.rows.length} 个实例`, `配置声明启用 ${declared.length} 个`];
      if (notReady.length) parts.push(`其中 ${notReady.length} 个未就绪`);
      if (mismatches.length) parts.push(`${mismatches.length} 个账号核验不一致`);
      setNodeText(
        elements.overviewProblemBridge,
        `${parts.join("，")}；运行启停与切换请在“连接”页逐项确认。`,
      );
    }
  }

  if (!state.backups) {
    setNodeText(
      elements.overviewProblemBackup,
      "备份创建与恢复前验证在维护页逐项读取；总览不做推断",
    );
  } else {
    const failed = failedBackupLineCount(state.backups);
    setNodeText(
      elements.overviewProblemBackup,
      failed
        ? `${failed} 条备份线路报告上次存在错误；打开维护页查看原因与下一步。`
        : "已读取备份线路状态；创建与验证仍需在维护页显式操作",
    );
  }
}

function renderPresetPreview() {
  const target = elements.presetPreview;
  const draft = state.presetDraft;
  const entries = draft ? flattenConfig(draft.patch) : new Map();
  if (elements.applyPresetButton) {
    elements.applyPresetButton.disabled =
      state.settingsLocked || !draft || entries.size === 0;
  }
  if (!target) return;
  if (!draft) {
    target.textContent = "选择一个预设查看将要修改的字段；预览不会保存，也不会跳过 expectedVersion。";
    return;
  }
  if (!entries.size) {
    target.textContent = `预设「${PRESET_LABELS[draft.name] ?? draft.name}」没有可应用的字段。`;
    return;
  }
  const lines = [`预设「${PRESET_LABELS[draft.name] ?? draft.name}」预览（尚未保存）：`];
  for (const [path, value] of entries) {
    lines.push(`${formatPathLabel(path)} → ${formatMetaValue(value)}`);
  }
  target.textContent = lines.join("\n");
}

function previewPreset(name) {
  setInlineError(elements.configError, "");
  const patch = state.settingsPresets?.[name];
  if (!isPlainObject(patch) || !Object.keys(patch).length) {
    setInlineError(
      elements.configError,
      `服务未返回「${PRESET_LABELS[name] ?? name}」预设的可预览内容。`,
    );
    return;
  }
  state.presetDraft = { name, patch };
  renderPresetPreview();
  showToast(`已预览「${PRESET_LABELS[name] ?? name}」预设，尚未保存。`);
}

function applyPresetToForm() {
  const draft = state.presetDraft;
  if (!draft) {
    setInlineError(elements.configError, "请先选择一个预设并查看预览。");
    return;
  }
  const base = isPlainObject(state.settingsBaseline) ? state.settingsBaseline : state.config;
  fillConfigForm(deepMerge(isPlainObject(base) ? base : {}, draft.patch));
  markSettingsDirty();
  showToast("预览值已填入表单；仍需点击“保存设置”才会提交。");
}

function markSettingsDirty() {
  state.settingsDirty = true;
  setNodeText(
    elements.configSaveState,
    "有未保存的修改（切换分组或普通页内导航不会丢失）",
  );
  renderSettingsDraftState();
}

function applySettingsPayload(payload, { preserveDraft = false } = {}) {
  const data = isPlainObject(payload) ? payload : {};
  if (typeof data.version === "number" || (typeof data.version === "string" && data.version.trim())) {
    state.settingsVersion = data.version;
  }
  if (isPlainObject(data.config)) {
    const keepDraft = preserveDraft && state.settingsDirty;
    state.config = data.config;
    state.settingsBaseline = normalizeBridgeBaseline(data.config);
    state.configLoaded = true;
    if (!keepDraft) {
      fillConfigForm(data.config);
      state.settingsDirty = false;
      taskState.reviewConflict = null;
      taskState.reviewChoices = {};
    }
  }
  state.settingsMetadata = normalizeMetadata(data.metadata ?? state.settingsMetadata);
  state.settingsPresets = isPlainObject(data.presets) ? data.presets : {};
  renderSettingsMeta();
  renderPresetPreview();
  renderDebugStatus();
  renderSettingsDraftState();
  renderOnboarding();
}

async function patchSettings(patch, { successMessage = "设置已保存" } = {}) {
  if (state.settingsVersion === null) await loadSettings();
  if (state.settingsVersion === null) {
    setInlineError(elements.configError, "无法读取当前配置版本，已取消提交。");
    throw new ApiError("无法读取当前配置版本，已取消提交。", 0, "VERSION_UNAVAILABLE");
  }
  const response = await requestJson("/api/settings", {
    method: "PATCH",
    body: { expectedVersion: state.settingsVersion, patch },
  });
  applySettingsPayload(response, { preserveDraft: true });
  if (successMessage) showToast(successMessage);
  return response;
}

async function saveSettings(options = {}) {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  setInlineError(elements.configError, "");
  elements.reconnectNotice.hidden = true;
  if (state.settingsVersion === null) await loadSettings();
  if (state.settingsVersion === null) {
    setInlineError(elements.configError, "无法读取当前配置版本，未提交修改。");
    return;
  }
  if (taskState.reviewConflict?.entries?.length) {
    const message =
      "还有未解决的配置冲突：原草稿已保留，请在「配置 → 核对并保存」逐字段选择后再保存。";
    setInlineError(elements.configError, message);
    setNodeText(elements.configSaveState, "存在未解决的冲突");
    showToast(message, "error");
    routeTo("#/config/review");
    return;
  }

  const nextConfig = collectConfigPatch();
  // A refreshed server baseline does not change the values still in the draft form.
  const edits = diffConfig(state.settingsDraftBaseline ?? state.settingsBaseline ?? {}, nextConfig);
  const patch = diffConfig(state.settingsBaseline ?? {}, edits);
  if (!Object.keys(patch).length) {
    setNodeText(elements.configSaveState, "没有需要保存的修改");
    showToast("没有需要保存的修改。");
    return;
  }

  const transportSecretsTouched = Boolean(
    elements.qqSecret.value.trim() || elements.onebotToken.value.trim(),
  );
  const nextTransportSnapshot = transportSnapshotFromForm();
  const transportChanged =
    transportSecretsTouched ||
    (Boolean(state.transportSnapshot) &&
      state.transportSnapshot !== nextTransportSnapshot);

  setBusy(elements.saveConfigButton, true);
  setNodeText(elements.configSaveState, "正在保存");
  try {
    const response = await requestJson("/api/settings", {
      method: "PATCH",
      body: { expectedVersion: state.settingsVersion, patch },
    });
    applySettingsPayload(response);
    const needsRestart =
      transportChanged || response?.transportRestartRequired === true;
    state.transportRestartRequired = needsRestart;
    setNodeText(
      elements.configSaveState,
      `已保存（版本 ${state.settingsVersion ?? "未知"}）${needsRestart ? " · 连接设置需重启生效" : ""}`,
    );
    elements.reconnectNotice.hidden = !needsRestart;
    renderGlobalBanners();
    renderNavBadges();
    showToast("设置已保存。");
    await Promise.allSettled([
      loadStatus(),
      loadQzoneCommentsStatus(),
      loadBridgeStatus(),
    ]);
    if (taskState.route?.page === "connections-config") {
      routeTo("#/connections");
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      try {
        const fresh = await requestJson("/api/settings");
        if (
          !isPlainObject(fresh?.config) ||
          !(typeof fresh.version === "number" ||
            (typeof fresh.version === "string" && fresh.version.trim()))
        ) {
          throw new Error("服务端未返回完整的设置与版本");
        }
        state.settingsDraftBaseline ??= state.settingsBaseline ?? {};
        state.settingsVersion = fresh.version;
        state.settingsBaseline = normalizeBridgeBaseline(fresh.config);
        state.bridgeBaselineInstances = state.settingsBaseline.bridges?.instances ?? [];
        state.settingsMetadata = normalizeMetadata(
          fresh?.metadata ?? state.settingsMetadata,
        );
        state.settingsPresets = isPlainObject(fresh?.presets)
          ? fresh.presets
          : state.settingsPresets;
        const entries = conflictEntries(state.settingsBaseline, nextConfig);
        taskState.reviewConflict = entries.length ? { entries } : null;
        taskState.reviewChoices = {};
        renderSettingsMeta();
        renderPresetPreview();
        renderSettingsDraftState();
        renderReviewPanel();
        if (!entries.length && options?.conflictRetry !== true) {
          setNodeText(
            elements.configSaveState,
            "服务端已更新其他字段；已刷新基线，正在按新基线重试一次",
          );
          await saveSettings({ conflictRetry: true });
          return;
        }
        if (entries.length) {
          setNodeText(
            elements.configSaveState,
            `冲突：草稿保留，${entries.length} 个字段等待逐项选择`,
          );
          setInlineError(
            elements.configError,
            "配置已被其他页面修改（409）。原始基线与你的草稿都已保留，服务端最新值没有覆盖草稿；请逐字段选择「保留我的」或「采用新的」，未改字段会保留服务端最新值。",
          );
          showToast("保存冲突；请在核对页逐字段选择后再次保存。", "error");
          routeTo("#/config/review");
          return;
        }
        setNodeText(
          elements.configSaveState,
          "服务端已更新无关字段；草稿未变，请再次保存",
        );
        showToast("服务端已更新其他字段；草稿未覆盖，请再次保存。", "error");
        routeTo("#/config/review");
      } catch (refreshError) {
        setNodeText(elements.configSaveState, "冲突：无法读取最新配置");
        setInlineError(
          elements.configError,
          `保存冲突后读取最新配置失败：${getErrorMessage(refreshError)}`,
        );
        showToast("保存冲突；读取最新配置失败，未自动覆盖草稿。", "error");
      }
    } else {
      setNodeText(elements.configSaveState, "保存失败");
      setInlineError(elements.configError, getErrorMessage(error));
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    setBusy(elements.saveConfigButton, false);
  }
}

async function changePause(checked) {
  if (!state.token) {
    elements.pauseToggle.checked = state.paused;
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  elements.pauseToggle.disabled = true;
  if (elements.mobilePauseButton) elements.mobilePauseButton.disabled = true;
  setInlineError(elements.configError, "");
  try {
    if (state.settingsVersion === null) {
      await loadSettings({ preserveDraft: true });
    }
    const expectedVersion = Number(state.settingsVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new ApiError(
        "无法读取当前配置版本，已取消暂停切换。",
        0,
        "VERSION_UNAVAILABLE",
      );
    }
    await requestJson("/api/pause", {
      method: "POST",
      body: { paused: Boolean(checked), expectedVersion },
    });
    state.paused = Boolean(checked);
    if (elements.policyPaused) elements.policyPaused.checked = Boolean(checked);
    showToast(checked ? "机器人已暂停。" : "机器人已恢复。");
    await Promise.allSettled([
      loadStatus(),
      loadSettings({ preserveDraft: true }),
    ]);
  } catch (error) {
    elements.pauseToggle.checked = state.paused;
    if (error instanceof ApiError && error.status === 409) {
      await loadSettings({ preserveDraft: true });
      showToast("暂停状态保存冲突，已刷新最新配置版本，请重试。", "error");
    } else {
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    elements.pauseToggle.disabled = false;
    if (elements.mobilePauseButton) elements.mobilePauseButton.disabled = false;
  }
}

function summarizeValue(value, fallback = "—") {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) {
    const parts = value.map((item) => summarizeValue(item, "")).filter(Boolean);
    return parts.length ? parts.join("、") : fallback;
  }
  if (isPlainObject(value)) {
    const parts = [];
    for (const [key, child] of Object.entries(value)) {
      parts.push(`${formatPathLabel(key)}=${summarizeValue(child, "—")}`);
    }
    return parts.length ? parts.join("；") : fallback;
  }
  return String(value).slice(0, 400);
}

function runtimeLines(value) {
  if (value === undefined || value === null) return [];
  if (isPlainObject(value)) {
    return [...flattenConfig(value)].map(
      ([path, child]) => `${formatPathLabel(path)}：${summarizeValue(child)}`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => `${index + 1}. ${summarizeValue(item)}`);
  }
  return [summarizeValue(value)];
}

function capabilityEntries(value) {
  const entries = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item) {
        entries.push({ name: item, available: true, reason: "" });
      } else if (isPlainObject(item)) {
        const name = firstDefined(item.name, item.id, item.label, "");
        if (name) {
          entries.push({
            name: String(name),
            available: item.available !== false,
            reason: item.reason ?? item.unavailableReason ?? "",
          });
        }
      }
    }
    return entries;
  }
  if (isPlainObject(value)) {
    for (const [name, item] of Object.entries(value)) {
      if (isPlainObject(item)) {
        entries.push({
          name,
          available: item.available !== false,
          reason: item.reason ?? "",
        });
      } else {
        entries.push({ name, available: item !== false, reason: "" });
      }
    }
  }
  return entries;
}

function renderCapabilityList(capabilities) {
  const container = elements.overviewCapabilityList;
  if (!container) return;
  container.replaceChildren();
  const entries = capabilityEntries(capabilities);
  if (!entries.length) {
    const note = document.createElement("li");
    note.className = "field-note";
    note.textContent = "服务未返回能力与原因说明。";
    container.append(note);
    return;
  }
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = entry.available === false ? "is-danger" : "is-ok";
    const name = document.createElement("strong");
    name.textContent = `${entry.name} `;
    const stateText = document.createElement("span");
    stateText.textContent =
      entry.available === false
        ? `不可用${entry.reason ? `：${safeServerText(entry.reason, "")}` : "（服务未说明原因）"}`
        : "可用";
    item.append(name, stateText);
    container.append(item);
  }
}

function renderRuntime(payload) {
  const data = isPlainObject(payload) ? payload : {};
  setNodeText(
    elements.overviewRhythm,
    runtimeLines(data.rhythm).join("\n") || "服务未返回节奏信息。",
  );
  setNodeText(
    elements.overviewBudget,
    runtimeLines(data.budget).join("\n") || "服务未返回预算信息。",
  );
  setNodeText(
    elements.overviewActions,
    runtimeLines(data.actions ?? data.actionQueue).join("\n") || "服务未返回动作队列信息。",
  );
  setNodeText(
    elements.overviewDebug,
    runtimeLines(data.debug).join("\n") || "服务未返回调试信息。",
  );
  setNodeText(
    elements.overviewBackup,
    runtimeLines(data.backup).join("\n") || "服务未返回备份信息。",
  );
  const details = elements.overviewDetails;
  if (details) {
    details.replaceChildren();
    const rows = [...flattenConfig(data)]
      .filter(([path]) => !["ok", "available", "capabilities"].includes(path))
      .slice(0, 60);
    if (!rows.length) {
      const dd = document.createElement("dd");
      dd.className = "field-note";
      dd.textContent = "服务未返回运行明细。";
      details.append(dd);
    }
    for (const [path, value] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = formatPathLabel(path);
      const dd = document.createElement("dd");
      dd.textContent = summarizeValue(value);
      details.append(dt, dd);
    }
  }
  renderCapabilityList(data.capabilities);
  if (
    isPlainObject(data.debug) &&
    (data.debug.active === true || isPlainObject(data.debug.session)) &&
    !state.debugLoadedAt
  ) {
    loadDebugStatus().catch(() => {});
  }
  if (data.available === false) {
    setInlineError(
      elements.overviewError,
      safeServerText(data.reason, "运行概览不可用，服务未说明原因。"),
    );
  }
}

async function loadRuntime({ notify = false } = {}) {
  if (!state.token) return false;
  setInlineError(elements.overviewError, "");
  try {
    const payload = await requestJson("/api/runtime");
    renderRuntime(payload);
    if (notify) showToast("运行状态已刷新。");
    return true;
  } catch (error) {
    setInlineError(elements.overviewError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

function consoleItemText(item) {
  if (item === undefined || item === null) return "";
  if (typeof item === "string" || typeof item === "number") return String(item);
  if (Array.isArray(item)) return item.map((child) => consoleItemText(child)).join("、");
  if (isPlainObject(item)) {
    const title = firstDefined(item.title, item.name, item.label, item.id, "");
    const detail = firstDefined(item.detail, item.description, item.summary, item.status, "");
    const parts = [];
    if (title) parts.push(String(title));
    if (detail && String(detail) !== String(title)) parts.push(String(detail));
    if (!parts.length) parts.push(summarizeValue(item));
    return parts.join(" — ");
  }
  return String(item);
}

function renderConsoleSection(listNode, reasonNode, detailNode, section) {
  const data = isPlainObject(section) ? section : {};
  if (listNode) listNode.replaceChildren();
  setNodeText(detailNode, safeServerText(data.detail, ""));
  if (data.available === false) {
    setNodeText(
      reasonNode,
      safeServerText(data.reason, "该分区当前不可用，服务未说明原因。"),
    );
    if (reasonNode) reasonNode.hidden = false;
    return;
  }
  setNodeText(reasonNode, "");
  if (reasonNode) reasonNode.hidden = true;
  if (!listNode) return;
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "console-empty field-note";
    empty.textContent = safeServerText(data.detail, "暂无数据。");
    listNode.append(empty);
    return;
  }
  for (const item of items) {
    const entry = document.createElement("div");
    entry.className = "console-item";
    entry.textContent = safeServerText(consoleItemText(item), "条目内容不可显示。");
    listNode.append(entry);
  }
}

function applyConsoleSections(sections) {
  const data = isPlainObject(sections) ? sections : {};
  state.consoleSections = data;
  renderConsoleSection(
    elements.identityList,
    elements.identityReason,
    elements.identityDetail,
    data.identities,
  );
  renderConsoleSection(
    elements.groupsConsoleList,
    elements.groupsConsoleReason,
    elements.groupsConsoleDetail,
    data.groups,
  );
  renderConsoleSection(
    elements.personaList,
    elements.personaReason,
    elements.personaDetail,
    data.persona,
  );
}

const EXTENSION_STATUS_LABELS = {
  ready: "就绪",
  unavailable: "不可用",
  off: "已关闭",
};

const EXTENSION_TOGGLE_IDS = new Set([
  "vector",
  "qzone-space",
  "media-input",
  "media-generation",
]);

function extensionCostText(cost) {
  if (!isPlainObject(cost)) return "费用未返回";
  if (cost.paid === false) {
    return cost.known === false ? "费用未知" : "免费（未启用付费 provider）";
  }
  if (cost.known !== true) return "含未知价格，费用未知（不按 0 计）";
  const micros = Number(cost.micros);
  if (!Number.isFinite(micros) || micros < 0) return "费用未知（不按 0 计）";
  const currency = cost.currency
    ? ` ${safeServerText(String(cost.currency), "")}`
    : "";
  const pricing = cost.pricing
    ? `（${safeServerText(String(cost.pricing), "计费方式未知")}）`
    : "";
  return `${Number.isFinite(micros) ? micros : 0} micros${currency}${pricing}`;
}

function renderExtensions() {
  const listNode = elements.extensionsConsoleList;
  if (!listNode) return;
  const snapshot = taskState.extensions;
  const detailNode = elements.extensionsConsoleDetail;
  setNodeText(
    detailNode,
    "来自统一 API /api/console/extensions 的扩展能力清单；只有 vector、qzone-space、media-input、media-generation 四个已知扩展可以启用或停用（保存既有配置开关，不代表扩展运行时已启动），其余条目保持只读；费用与降级只按服务端返回原样展示。",
  );
  setInlineError(elements.extensionsConsoleError, snapshot.actionError || snapshot.error);
  setNodeText(
    elements.extensionsConsoleReason,
    snapshot.error && !snapshot.payload
      ? "扩展能力列表不可用；未显示或推断任何扩展状态。"
      : "",
  );
  listNode.replaceChildren();
  if (snapshot.loading && !snapshot.items.length) {
    listNode.append(
      createEmptyState("正在读取扩展能力", "只展示服务端实际装配结果与缺失原因。"),
    );
    return;
  }
  if (!snapshot.items.length) {
    listNode.append(
      createEmptyState(
        snapshot.error ? "无法读取扩展能力" : "没有扩展条目",
        snapshot.error || "服务端未返回任何扩展条目。",
      ),
    );
    return;
  }
  for (const item of snapshot.items) {
    const entry = document.createElement("article");
    entry.className = "console-item extension-item";
    const heading = document.createElement("strong");
    heading.textContent = safeServerText(
      firstDefined(item.id, item.kind, "未命名扩展"),
      "未命名扩展",
    );
    const status = document.createElement("span");
    status.className = "memory-badge";
    const statusText =
      EXTENSION_STATUS_LABELS[item.status] ??
      (item.available === true
        ? "就绪"
        : item.enabled === true
          ? "不可用"
          : "已关闭");
    status.textContent = statusText;
    entry.append(heading, status);
    const lines = [
      `能力类型：${safeServerText(item.kind ?? "未返回", "未返回")}`,
      `启用：${item.enabled === true ? "是" : "否"} · 可用：${item.available === true ? "是" : "否"}`,
      `原因：${safeServerText(item.reason ?? "未返回", "未返回")}`,
      `费用：${extensionCostText(item.cost)}`,
      `降级：${safeServerText(item.degrade ?? "未返回", "未返回")}`,
    ];
    if (typeof item.message === "string" && item.message.trim()) {
      lines.push(`说明：${safeServerText(item.message, "")}`);
    }
    for (const line of lines) {
      const paragraph = document.createElement("p");
      paragraph.className = "field-note";
      paragraph.textContent = line;
      entry.append(paragraph);
    }
    if (typeof item.id === "string" && EXTENSION_TOGGLE_IDS.has(item.id)) {
      const actionLabel = item.enabled === true ? "停用" : "启用";
      const isBusy = snapshot.busyExtensionId === item.id;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "small-button";
      button.textContent = isBusy ? "处理中…" : actionLabel;
      button.disabled = Boolean(snapshot.busyExtensionId);
      button.setAttribute(
        "aria-label",
        isBusy ? `正在${actionLabel}扩展 ${item.id}` : `${actionLabel}扩展 ${item.id}`,
      );
      button.setAttribute("aria-busy", isBusy ? "true" : "false");
      button.title = isBusy
        ? `正在${actionLabel}扩展 ${item.id}`
        : `${actionLabel}扩展 ${item.id}`;
      button.addEventListener("click", () => {
        toggleExtension(item);
      });
      entry.append(button);
    }
    listNode.append(entry);
  }
}

function extensionToggleRefusal() {
  if (state.settingsDirty) {
    return "有未保存的设置草稿，已拒绝扩展启停；请先保存或放弃设置修改。";
  }
  if (state.settingsLocked) {
    return "配置当前被 debug 会话锁定，已拒绝扩展启停；请先停止 debug。";
  }
  if (taskState.reviewConflict?.entries?.length) {
    return "还有未解决的配置冲突，已拒绝扩展启停；请先在核对页逐字段选择后再试。";
  }
  return "";
}

async function toggleExtension(item) {
  const snapshot = taskState.extensions;
  if (
    !isPlainObject(item) ||
    typeof item.id !== "string" ||
    !EXTENSION_TOGGLE_IDS.has(item.id)
  ) {
    return;
  }
  if (snapshot.busyExtensionId) {
    showToast("正在处理另一个扩展切换，请稍候。", "error");
    return;
  }
  const refusal = extensionToggleRefusal();
  if (refusal) {
    snapshot.actionError = refusal;
    renderExtensions();
    showToast(refusal, "error");
    return;
  }
  const extensionId = item.id;
  const enabled = !item.enabled;
  const actionLabel = item.enabled === true ? "停用" : "启用";
  snapshot.actionError = "";
  snapshot.busyExtensionId = extensionId;
  renderExtensions();
  try {
    if (state.settingsVersion === null) {
      await loadSettings();
      const nextRefusal = extensionToggleRefusal();
      if (nextRefusal) {
        snapshot.actionError = nextRefusal;
        showToast(nextRefusal, "error");
        return;
      }
      if (state.settingsVersion === null) {
        const message = "无法读取当前配置版本，已取消扩展启停。";
        snapshot.actionError = message;
        showToast(message, "error");
        return;
      }
    }
    const payload = await requestJson("/api/console/extensions", {
      method: "PATCH",
      body: {
        expectedVersion: state.settingsVersion,
        extensionId,
        enabled,
      },
    });
    if (typeof payload?.version !== "number" || !Number.isFinite(payload.version)) {
      const message =
        "扩展启停配置已提交，但服务未返回有效版本；已重新读取设置与扩展列表。";
      await loadSettings();
      await loadExtensions();
      snapshot.actionError = message;
      showToast(message, "error");
      return;
    }
    state.settingsVersion = payload.version;
    await loadSettings();
    await loadExtensions();
    snapshot.actionError = "";
    showToast(`已保存扩展 ${extensionId} 的${actionLabel}配置。`);
  } catch (error) {
    const code = error instanceof ApiError ? error.code : "";
    const status = error instanceof ApiError ? error.status : 0;
    let message;
    if (code === "VERSION_CONFLICT") {
      const draftRemains =
        state.settingsDirty || Boolean(taskState.reviewConflict?.entries?.length);
      let refreshed = false;
      if (!draftRemains) {
        refreshed = await loadSettings();
        await loadExtensions();
      }
      message = draftRemains
        ? "配置版本已过期（VERSION_CONFLICT）：扩展启停未应用。未保存的设置草稿已保留，请先处理草稿后重试。"
        : refreshed
          ? "配置版本已过期（VERSION_CONFLICT）：扩展启停未应用；已刷新设置版本与扩展列表，请确认后重试。"
          : "配置版本已过期（VERSION_CONFLICT）：扩展启停未应用；刷新设置失败，请稍后重试。";
    } else if (
      code === "DEBUG_CONFIG_LOCKED" ||
      code === "VALIDATION_ERROR" ||
      status === 400
    ) {
      message = `扩展启停未提交：${getErrorMessage(error)}`;
    } else if (
      status === 503 ||
      code === "EXTENSION_UNAVAILABLE" ||
      code === "NETWORK_ERROR" ||
      status === 0
    ) {
      message = `扩展启停失败，已保留当前列表，可稍后重试：${getErrorMessage(error)}`;
    } else {
      message = `扩展启停失败，已保留当前列表：${getErrorMessage(error)}`;
    }
    snapshot.actionError = message;
    renderExtensions();
    showToast(message, "error");
  } finally {
    snapshot.busyExtensionId = "";
    renderExtensions();
  }
}

async function loadExtensions({ notify = false } = {}) {
  if (!state.token) return false;
  const snapshot = taskState.extensions;
  snapshot.seq += 1;
  const seq = snapshot.seq;
  snapshot.loading = true;
  snapshot.error = "";
  snapshot.actionError = "";
  renderExtensions();
  try {
    const payload = await requestJson("/api/console/extensions", {
      method: "GET",
    });
    if (seq !== snapshot.seq) return false;
    if (!Array.isArray(payload?.extensions)) {
      throw new ApiError(
        "扩展能力服务返回结果无效",
        503,
        "EXTENSION_UNAVAILABLE",
      );
    }
    snapshot.items = payload.extensions.filter(isPlainObject);
    snapshot.payload = payload;
    snapshot.error = "";
    if (notify) showToast("扩展能力已刷新。");
    return true;
  } catch (error) {
    if (seq !== snapshot.seq) return false;
    const code = error instanceof ApiError ? error.code : "";
    const message = getErrorMessage(error);
    snapshot.error =
      code === "EXTENSION_UNAVAILABLE" || error?.status === 503
        ? `扩展能力视图不可用：${message}`
        : message;
    if (notify) showToast(snapshot.error, "error");
    return false;
  } finally {
    if (seq === snapshot.seq) {
      snapshot.loading = false;
      renderExtensions();
    }
  }
}

async function loadConsole({ notify = false } = {}) {
  if (!state.token) return false;
  for (const node of [
    elements.identityError,
    elements.groupsConsoleError,
    elements.personaError,
  ]) {
    setInlineError(node, "");
  }
  try {
    const payload = await requestJson("/api/console");
    applyConsoleSections(payload?.sections);
    if (notify) showToast("控制台分区已刷新。");
    return true;
  } catch (error) {
    const message = getErrorMessage(error);
    for (const node of [
      elements.identityError,
      elements.groupsConsoleError,
      elements.personaError,
    ]) {
      setInlineError(node, message);
    }
    if (notify) showToast(message, "error");
    return false;
  }
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function createEmptyState(title, description) {
  const wrapper = document.createElement("div");
  wrapper.className = "empty-state";
  const content = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = title;
  const paragraph = document.createElement("p");
  paragraph.textContent = description;
  content.append(strong, paragraph);
  wrapper.append(content);
  return wrapper;
}

function createTable(labels) {
  const table = document.createElement("table");
  table.className = "data-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of labels) {
    const cell = document.createElement("th");
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);
  const body = document.createElement("tbody");
  table.append(head, body);
  return { table, body };
}

function appendTableRow(body, values) {
  const row = document.createElement("tr");
  for (const value of values) {
    const cell = document.createElement("td");
    cell.textContent = String(value ?? "");
    row.append(cell);
  }
  body.append(row);
  return row;
}

function toIsoOrEmpty(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function collectLedgerConditions() {
  const rawLimit = Number.parseInt(elements.ledgerLimit?.value ?? "", 10);
  return {
    routeId: elements.ledgerRouteId?.value?.trim() ?? "",
    userId: elements.ledgerUserId?.value?.trim() ?? "",
    from: toIsoOrEmpty(elements.ledgerFrom?.value),
    to: toIsoOrEmpty(elements.ledgerTo?.value),
    limit: Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 200)
      : LEDGER_PAGE_LIMIT,
  };
}

function ledgerConditionsLabel(conditions) {
  const data = conditions ?? {};
  const parts = [];
  if (data.routeId) parts.push(`路线 ${data.routeId}`);
  if (data.userId) parts.push(`用户 ${data.userId}`);
  if (data.from) parts.push(`从 ${formatTime(data.from)}`);
  if (data.to) parts.push(`到 ${formatTime(data.to)}`);
  parts.push(`每页 ${data.limit ?? LEDGER_PAGE_LIMIT}`);
  return parts.join(" · ");
}

function ledgerQueryParams(conditions, cursor) {
  const params = new URLSearchParams();
  const data = conditions ?? state.ledger.applied ?? collectLedgerConditions();
  if (data.routeId) params.set("routeId", data.routeId);
  if (data.userId) params.set("userId", data.userId);
  if (data.from) params.set("from", data.from);
  if (data.to) params.set("to", data.to);
  params.set("limit", String(data.limit ?? LEDGER_PAGE_LIMIT));
  if (cursor) params.set("cursor", cursor);
  return params;
}

function renderLedgerRow(item) {
  const data = isPlainObject(item) ? item : {};
  const retracted = data.retracted === true;
  const row = document.createElement("tr");
  if (retracted) row.className = "is-retracted";
  const values = [
    formatTime(data.occurredAt) || "—",
    safeServerText(data.routeId, "—"),
    safeServerText(data.userId, "—"),
    safeServerText(data.role, "—"),
    safeServerText(data.source, "—"),
    retracted ? "已撤回（正文不返回）" : safeServerText(data.body, "（无正文）"),
  ];
  for (const value of values) {
    const cell = document.createElement("td");
    cell.textContent = value;
    row.append(cell);
  }
  const detailCell = document.createElement("td");
  const recordId = data.recordId ?? data.id ?? "";
  if (recordId) {
    const detailButton = document.createElement("button");
    detailButton.type = "button";
    detailButton.className = "small-button";
    detailButton.dataset.recordId = String(recordId);
    detailButton.textContent = "查看详情";
    detailButton.addEventListener("click", () => openActivityDetail(String(recordId)));
    detailCell.append(detailButton);
  } else {
    detailCell.textContent = "—";
  }
  row.append(detailCell);
  return row;
}

function syncLedgerControls() {
  const pending = state.ledger.pending;
  if (elements.ledgerNextButton) {
    elements.ledgerNextButton.disabled = pending || !state.ledger.nextCursor;
  }
  if (elements.ledgerPrevButton) {
    elements.ledgerPrevButton.disabled = pending || state.ledger.cursors.length === 0;
  }
  if (elements.ledgerFirstButton) {
    elements.ledgerFirstButton.disabled =
      pending || (state.ledger.cursor === null && state.ledger.cursors.length === 0);
  }
  if (elements.ledgerSubmitButton) elements.ledgerSubmitButton.disabled = pending;
  if (elements.ledgerRefreshButton) elements.ledgerRefreshButton.disabled = pending;
}

function ledgerConditionsEqual(left, right) {
  if (!left || !right) return false;
  return (
    String(left.routeId ?? "") === String(right.routeId ?? "") &&
    String(left.userId ?? "") === String(right.userId ?? "") &&
    String(left.from ?? "") === String(right.from ?? "") &&
    String(left.to ?? "") === String(right.to ?? "") &&
    Number(left.limit ?? LEDGER_PAGE_LIMIT) === Number(right.limit ?? LEDGER_PAGE_LIMIT)
  );
}

function syncLedgerDirtyBadge() {
  if (!elements.ledgerDirtyBadge) return;
  if (!state.ledger.applied) {
    elements.ledgerDirtyBadge.hidden = true;
    return;
  }
  const current = collectLedgerConditions();
  elements.ledgerDirtyBadge.hidden = ledgerConditionsEqual(current, state.ledger.applied);
}

function renderLedgerPage(payload) {
  const data = isPlainObject(payload) ? payload : {};
  const items = Array.isArray(data.items) ? data.items : [];
  state.ledger.items = items;
  state.ledger.nextCursor =
    typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
  const body = elements.ledgerBody;
  if (body) {
    body.replaceChildren();
    for (const item of items) body.append(renderLedgerRow(item));
  }
  if (elements.ledgerEmpty) elements.ledgerEmpty.hidden = items.length > 0;
  if (elements.ledgerRetryRow) elements.ledgerRetryRow.hidden = true;
  syncLedgerControls();
  const page = state.ledger.pageIndex + 1;
  const parts = [`第 ${page} 页`, `本页 ${items.length} 条`];
  parts.push(state.ledger.nextCursor ? "还有下一页" : "已到当前查询末页");
  setNodeText(elements.ledgerCursorInfo, parts.join(" · "));
  const conditions = ledgerConditionsLabel(state.ledger.applied);
  setNodeText(
    elements.ledgerAppliedInfo,
    `当前显示：第 ${page} 页 · ${conditions}。修改上方条件后点“应用筛选”才会从第一页应用新条件。`,
  );
  setNodeText(
    elements.ledgerExportScope,
    `导出范围：第 ${page} 页（${conditions}，${state.ledger.cursor ? `游标 ${state.ledger.cursor}` : "第一页"}）。服务端记录可能继续变化，不承诺不可变快照；撤回正文与秘密不会包含在导出中。`,
  );
  syncLedgerDirtyBadge();
  updateActivityContextNote();
}

function ledgerIntent(kind) {
  const ledger = state.ledger;
  const applied = ledger.applied ?? collectLedgerConditions();
  if (kind === "new") {
    return {
      action: "按新条件从第一页查询",
      conditions: collectLedgerConditions(),
      cursor: null,
      pageIndex: 0,
      stackAfter: [],
    };
  }
  if (kind === "first") {
    return {
      action: "回到第一页",
      conditions: applied,
      cursor: null,
      pageIndex: 0,
      stackAfter: [],
    };
  }
  if (kind === "next") {
    if (!ledger.nextCursor) {
      showToast("已经到当前查询的最后一页。");
      return null;
    }
    return {
      action: "查看下一页",
      conditions: applied,
      cursor: ledger.nextCursor,
      pageIndex: ledger.pageIndex + 1,
      stackAfter: [...ledger.cursors, ledger.cursor],
    };
  }
  if (kind === "prev") {
    if (!ledger.cursors.length) return null;
    return {
      action: "回到上一页",
      conditions: applied,
      cursor: ledger.cursors[ledger.cursors.length - 1] ?? null,
      pageIndex: Math.max(ledger.pageIndex - 1, 0),
      stackAfter: ledger.cursors.slice(0, -1),
    };
  }
  return {
    action: "刷新当前页",
    conditions: applied,
    cursor: ledger.cursor,
    pageIndex: ledger.pageIndex,
    stackAfter: ledger.cursors,
  };
}

async function loadLedger(kind = "refresh", { notify = false } = {}) {
  if (!state.token) return false;
  // 仅新条件查询可以打断旧请求；同页操作仍须阻止重复事件。
  if (state.ledger.pending && kind !== "new") return false;
  const intent = typeof kind === "object" && kind !== null ? kind : ledgerIntent(kind);
  if (!intent) return false;
  const seq = state.ledger.seq + 1;
  state.ledger.seq = seq;
  state.ledger.pending = true;
  syncLedgerControls();
  setInlineError(elements.ledgerError, "");
  if (elements.ledgerRetryRow) elements.ledgerRetryRow.hidden = true;
  try {
    const params = ledgerQueryParams(intent.conditions, intent.cursor);
    const payload = await requestJson(`/api/ledger?${params.toString()}`);
    if (seq !== state.ledger.seq) return false;
    state.ledger.applied = intent.conditions;
    state.ledger.cursor = intent.cursor;
    state.ledger.cursors = Array.isArray(intent.stackAfter) ? intent.stackAfter : [];
    state.ledger.pageIndex = intent.pageIndex ?? 0;
    state.ledger.lastFailure = null;
    state.ledger.lastLoadedAt = Date.now();
    renderLedgerPage(payload);
    if (notify) showToast(`${intent.action}完成。`);
    return true;
  } catch (error) {
    if (seq !== state.ledger.seq) return false;
    const message = getErrorMessage(error);
    state.ledger.lastFailure = { ...intent };
    setInlineError(elements.ledgerError, message);
    if (elements.ledgerRetryRow) elements.ledgerRetryRow.hidden = false;
    setNodeText(
      elements.ledgerRetryHint,
      `${intent.action}失败；已显示页与位置保持不变，可重试同一请求。`,
    );
    if (notify) showToast(message, "error");
    return false;
  } finally {
    if (seq === state.ledger.seq) {
      state.ledger.pending = false;
      syncLedgerControls();
    }
  }
}

function ledgerGoToFirstPage() {
  loadLedger("first");
}

function ledgerNextPage() {
  loadLedger("next");
}

function ledgerPreviousPage() {
  loadLedger("prev");
}

function ledgerRetryLastAction() {
  const failed = state.ledger.lastFailure;
  if (!failed) return;
  loadLedger({ ...failed }, { notify: true });
}

function ledgerFileName() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `ledger-${stamp}.json`;
}

async function exportLedger() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  if (!state.ledger.applied) {
    setInlineError(elements.ledgerError, "请先查询记录，再导出当前显示页。");
    showToast("请先查询；导出只使用已显示页的条件与游标。", "error");
    return;
  }
  setInlineError(elements.ledgerError, "");
  setBusy(elements.exportLedgerButton, true);
  const conditions = state.ledger.applied;
  const page = state.ledger.pageIndex + 1;
  try {
    const params = ledgerQueryParams(conditions, state.ledger.cursor);
    const response = await requestResponse(`/api/ledger/export?${params.toString()}`, {
      method: "GET",
    });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = ledgerFileName();
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast(
      `已导出第 ${page} 页（${ledgerConditionsLabel(conditions)}）；服务端记录可能继续变化，不作为不可变快照。`,
    );
  } catch (error) {
    setInlineError(elements.ledgerError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.exportLedgerButton, false);
  }
}

const BACKUP_LINE_LABELS = { interval: "半小时线", daily: "每日线", monthly: "每月线" };

function backupLineEntries(status) {
  const lines = isPlainObject(status?.lines) ? status.lines : {};
  return ["interval", "daily", "monthly"].map((key) => ({
    key,
    label: BACKUP_LINE_LABELS[key] ?? key,
    data: isPlainObject(lines[key]) ? lines[key] : null,
  }));
}

function failedBackupLineCount(status) {
  if (!isPlainObject(status)) return 0;
  return backupLineEntries(status).filter(
    (line) => Boolean(line.data?.lastError) || line.data?.lastSuccess === false,
  ).length;
}

function backupLineSuccessSnapshot(status) {
  const snapshot = {};
  for (const line of backupLineEntries(status)) {
    snapshot[line.key] = line.data?.lastSuccess ?? null;
  }
  return snapshot;
}

function renderBackups(payload) {
  const data = isPlainObject(payload) ? payload : {};
  state.backups = data;
  setNodeText(
    elements.backupSummary,
    `${data.enabled === true ? "备份已启用" : data.enabled === false ? "备份未启用" : "备份启用状态未返回"} · 时区 ${safeServerText(data.timezone, "服务未返回")} · 自动任务与手动请求分开记录`,
  );

  const linesBody = elements.backupLinesBody;
  if (linesBody) {
    linesBody.replaceChildren();
    const { table, body } = createTable(["线路", "保留", "最近成功", "下次计划", "最近错误"]);
    for (const line of backupLineEntries(data)) {
      if (!line.data) {
        appendTableRow(body, [line.label, "—", "服务未返回该线路状态", "—", "—"]);
        continue;
      }
      appendTableRow(body, [
        line.label,
        line.data.keep ?? "—",
        formatTime(line.data.lastSuccess) || "尚无成功记录",
        formatTime(line.data.nextAt) || "—",
        line.data.lastError ? safeServerText(line.data.lastError, "有错误") : "无",
      ]);
    }
    linesBody.append(table);
  }

  const jobsBody = elements.backupJobsBody;
  if (jobsBody) {
    jobsBody.replaceChildren();
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    if (!jobs.length) {
      const note = document.createElement("p");
      note.className = "field-note";
      note.textContent = "服务未返回备份任务记录。";
      jobsBody.append(note);
    } else {
      const { table, body } = createTable(["任务", "状态", "创建", "完成", "错误", "快照"]);
      for (const job of jobs) {
        if (!isPlainObject(job)) continue;
        appendTableRow(body, [
          safeServerText(job.jobId, "—"),
          safeServerText(job.state, "—"),
          formatTime(job.createdAt) || "—",
          formatTime(job.completedAt) || "—",
          job.error ? safeServerText(job.error, "有错误") : "无",
          safeServerText(job.snapshotId, "—"),
        ]);
      }
      jobsBody.append(table);
    }
  }

  const snapshots = elements.backupSnapshots;
  if (snapshots) {
    snapshots.replaceChildren();
    const items = Array.isArray(data.snapshots) ? data.snapshots : [];
    if (!items.length) {
      const note = document.createElement("p");
      note.className = "field-note";
      note.textContent = "服务未返回快照列表。";
      snapshots.append(note);
    } else {
      const list = document.createElement("ul");
      list.className = "console-list";
      for (const item of items) {
        const entry = document.createElement("li");
        entry.className = "console-item";
        entry.textContent = safeServerText(summarizeValue(item), "快照信息不可显示。");
        list.append(entry);
      }
      snapshots.append(list);
    }
  }

  const offsite = elements.backupOffsite;
  if (offsite) {
    const info = isPlainObject(data.offsite) ? data.offsite : {};
    const configured = info.configured === true;
    offsite.className = configured ? "field-note is-available" : "field-note is-unavailable";
    offsite.textContent = configured
      ? `异地状态：${safeServerText(summarizeValue(info), "已配置")}`
      : "异地备份：未配置（不会在网页内启用，也不视为已保护）。";
  }

  setNodeText(
    elements.backupLastValidation,
    data.lastRestoreValidation
      ? `最近恢复验证：${summarizeValue(data.lastRestoreValidation)}`
      : "最近恢复验证：服务未返回记录。",
  );
  reconcileBackupRequest(data);
  renderOverviewProblems();
  renderNavBadges();
}

async function loadBackups({ notify = false } = {}) {
  if (!state.token) return false;
  setInlineError(elements.backupError, "");
  try {
    const payload = await requestJson("/api/backups");
    renderBackups(payload);
    if (notify) showToast("备份状态已刷新。");
    return true;
  } catch (error) {
    setInlineError(elements.backupError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

function stopBackupPolling() {
  if (state.backupPollTimer) {
    window.clearTimeout(state.backupPollTimer);
    state.backupPollTimer = null;
  }
}

function scheduleBackupPoll() {
  stopBackupPolling();
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    state.backupPollTimer = null;
    await loadBackups();
    const request = state.backupRequest;
    if (!request || request.finished) return;
    if (attempts >= 40) {
      setNodeText(
        elements.backupRequestState,
        "请求已受理，但轮询窗口内没有收到最终完成状态；请以上方任务与线路状态为准，不视为成功。",
      );
      return;
    }
    state.backupPollTimer = window.setTimeout(tick, 3000);
  };
  state.backupPollTimer = window.setTimeout(tick, 1500);
}

function reconcileBackupRequest(status) {
  const request = state.backupRequest;
  if (!request || request.finished) return;
  const jobs = Array.isArray(status?.jobs) ? status.jobs : [];
  const job = request.jobId
    ? jobs.find((entry) => isPlainObject(entry) && entry.jobId === request.jobId)
    : null;
  if (job) {
    if (job.state === "completed") {
      request.finished = true;
      stopBackupPolling();
      setNodeText(
        elements.backupRequestState,
        `备份任务已完成（jobId ${safeServerText(job.jobId, "—")}${
          job.snapshotId ? `，快照 ${safeServerText(job.snapshotId, "—")}` : ""
        }）。`,
      );
      showToast("备份任务已完成。");
    } else if (job.state === "failed") {
      request.finished = true;
      stopBackupPolling();
      setInlineError(elements.backupError, safeServerText(job.error, "备份任务以失败状态结束。"));
      setNodeText(
        elements.backupRequestState,
        `备份任务失败（jobId ${safeServerText(job.jobId, "—")}）；失败不会清理旧副本。`,
      );
      showToast("备份任务失败，旧副本保留。", "error");
    } else {
      setNodeText(
        elements.backupRequestState,
        `备份任务状态：${safeServerText(job.state, "未知")}（jobId ${safeServerText(job.jobId, "—")}），等待真实完成。`,
      );
    }
    return;
  }
  const after = backupLineSuccessSnapshot(status);
  const changed = Object.keys(after).filter(
    (key) => after[key] && after[key] !== request.before[key],
  );
  if (changed.length) {
    request.finished = true;
    stopBackupPolling();
    const labels = changed
      .map(
        (key) =>
          `${BACKUP_LINE_LABELS[key] ?? key}（${formatTime(after[key]) || safeServerText(after[key], "已更新")}）`,
      )
      .join("、");
    setNodeText(elements.backupRequestState, `备份写入已完成，线路最近成功时间：${labels}。`);
    showToast("备份已完成。");
    return;
  }
  setNodeText(
    elements.backupRequestState,
    "请求已受理，但服务尚未显示该请求的完成记录；在收到真实完成状态前不会显示成功。",
  );
}

async function requestBackup() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  if (state.backupRequest && !state.backupRequest.finished) {
    showToast("已有备份请求在等待真实完成状态。");
    return;
  }
  setInlineError(elements.backupError, "");
  setBusy(elements.requestBackupButton, true);
  try {
    if (!state.backups) await loadBackups();
    const payload = await requestJson("/api/backup", { method: "POST", body: {} });
    const request = isPlainObject(payload?.request) ? payload.request : {};
    state.backupRequest = {
      acceptedAt: Date.now(),
      jobId: typeof request.jobId === "string" ? request.jobId : null,
      before: backupLineSuccessSnapshot(state.backups),
      finished: false,
    };
    setNodeText(
      elements.backupRequestState,
      "手动备份请求已受理（202）。只有服务返回真实完成状态、或线路最近成功时间确实更新后，才会显示成功。",
    );
    scheduleBackupPoll();
  } catch (error) {
    setInlineError(elements.backupError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.requestBackupButton, false);
  }
}

function stripTopLevelDirectory(path) {
  const parts = String(path ?? "")
    .split("/")
    .filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? "";
  return parts.slice(1).join("/");
}

async function readFileAsBase64(file) {
  const dataUrl = await readFileAsDataUrl(file);
  const comma = String(dataUrl).indexOf(",");
  return comma >= 0 ? String(dataUrl).slice(comma + 1) : "";
}

function previewBackupUploadSelection() {
  setInlineError(elements.backupUploadError, "");
  const files = Array.from(elements.backupUploadFiles?.files ?? []);
  if (!files.length) {
    setNodeText(elements.backupUploadNote, "尚未选择或上传目录。");
    return;
  }
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  const totalMiB = (totalBytes / 1024 / 1024).toFixed(2);
  if (totalBytes > BACKUP_UPLOAD_LIMIT_BYTES) {
    setNodeText(
      elements.backupUploadNote,
      `已选择 ${files.length} 个文件，共 ${totalMiB} MiB（超过 64 MiB 受控上传上限，请改用维护 CLI）。`,
    );
    setInlineError(
      elements.backupUploadError,
      `选中文件共 ${totalMiB} MiB，超过 64 MiB 的受控上传上限（Base64 编码后体积还会增大约三分之一）。请改用维护 CLI 在服务器侧上传。`,
    );
    return;
  }
  setNodeText(
    elements.backupUploadNote,
    `已选择 ${files.length} 个文件，共 ${totalMiB} MiB；尚未上传，请点击“上传载荷”获取受控 resourceId。`,
  );
}

async function uploadBackupResource() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  setInlineError(elements.backupUploadError, "");
  const files = Array.from(elements.backupUploadFiles?.files ?? []);
  if (!files.length) {
    setInlineError(elements.backupUploadError, "请先选择一个备份目录或文件；网页只做受控上传，不执行恢复。");
    return;
  }
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  if (totalBytes > BACKUP_UPLOAD_LIMIT_BYTES) {
    setInlineError(
      elements.backupUploadError,
      `选中文件共 ${(totalBytes / 1024 / 1024).toFixed(1)} MiB，超过 64 MiB 的受控上传上限（Base64 编码后体积还会增大约三分之一）。请改用维护 CLI 在服务器侧上传。`,
    );
    return;
  }
  setBusy(elements.uploadBackupButton, true);
  try {
    const entries = [];
    for (const file of files) {
      const relative = file.webkitRelativePath || file.name;
      entries.push({
        path: stripTopLevelDirectory(relative),
        name: file.name,
        size: file.size,
        data: await readFileAsBase64(file),
      });
    }
    const payload = await requestJson("/api/backup/uploads", {
      method: "POST",
      body: { files: entries },
    });
    const resourceId = typeof payload?.resourceId === "string" ? payload.resourceId : "";
    state.backupUploadResourceId = resourceId;
    if (elements.backupResourceId) elements.backupResourceId.value = resourceId;
    setNodeText(
      elements.backupUploadNote,
      resourceId
        ? `已上传为资源 ${safeServerText(resourceId, "—")}；可填入下方 resourceId 做校验，网页不会执行恢复。`
        : "服务未返回 resourceId，无法继续校验。",
    );
    if (!resourceId) {
      setInlineError(elements.backupUploadError, "服务未返回 resourceId。");
    } else {
      showToast("备份资源已上传。");
    }
  } catch (error) {
    setInlineError(elements.backupUploadError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.uploadBackupButton, false);
  }
}

function renderRestoreValidation(payload) {
  const target = elements.validateRestoreResult;
  if (!target) return;
  target.replaceChildren();
  const data = isPlainObject(payload) ? payload : {};
  // server.js 用 {ok:true, result:<manager.validate()>} 包一层传输结果；判定与
  // 错误明细必须取自内层 result.ok/valid/summary/errors，外层 ok 只代表 HTTP 成功。
  const result = isPlainObject(data.result) ? data.result : data;
  const verdict = firstDefined(result.valid, result.ok, null);
  const line = document.createElement("p");
  line.className = "field-note";
  line.textContent =
    verdict === true
      ? "校验结果：服务返回通过（正式恢复仍只能用 CLI 执行）。"
      : verdict === false
        ? "校验结果：服务返回未通过（详见以下字段）。"
        : "校验结果：服务未返回明确的通过/失败标记，以下为服务实际返回字段。";
  target.append(line);

  const summary = isPlainObject(result.summary) ? result.summary : null;
  if (summary) {
    for (const [path, value] of flattenConfig(summary)) {
      const row = document.createElement("p");
      row.className = "field-note";
      row.textContent = `清单${formatPathLabel(path)}：${summarizeValue(value)}`;
      target.append(row);
    }
  }

  const errors = Array.isArray(result.errors) ? result.errors : [];
  for (const item of errors) {
    if (!isPlainObject(item)) continue;
    const row = document.createElement("p");
    row.className = "field-note";
    row.textContent = `校验错误 ${safeServerText(item.code, "UNKNOWN")}：${safeServerText(item.message, "未说明")}`;
    target.append(row);
  }

  const details = { ...result };
  delete details.summary;
  delete details.errors;
  for (const [path, value] of flattenConfig(details)) {
    const row = document.createElement("p");
    row.className = "field-note";
    row.textContent = `${formatPathLabel(path)}：${summarizeValue(value)}`;
    target.append(row);
  }
}

async function validateRestoreResource() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  const resourceId = (elements.backupResourceId?.value ?? "").trim();
  if (!resourceId) {
    setInlineError(elements.backupUploadError, "需要 resourceId 才能调用校验接口。");
    return;
  }
  setInlineError(elements.backupUploadError, "");
  setBusy(elements.validateRestoreButton, true);
  try {
    const payload = await requestJson("/api/restore/validate", {
      method: "POST",
      body: { resourceId },
    });
    renderRestoreValidation(payload);
  } catch (error) {
    setInlineError(elements.backupUploadError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.validateRestoreButton, false);
  }
}

const DEBUG_POLL_MS = 5000;

function extractDebugStatus(payload) {
  const data = isPlainObject(payload) ? payload : {};
  const session = isPlainObject(data.session)
    ? data.session
    : isPlainObject(data.current)
      ? data.current
      : null;
  return {
    available: data.available !== false,
    reason: data.reason ?? "",
    session,
    active: Boolean(session),
    closing: Boolean(data.closing ?? session?.closing),
    version: firstDefined(data.version, session?.version, null),
    raw: data,
  };
}

function debugIsActive(status) {
  return Boolean(status?.session);
}

function debugOverrideRows(status) {
  const overrides = isPlainObject(status?.session?.overrides)
    ? status.session.overrides
    : {};
  const normalValues = flattenConfig(state.settingsBaseline ?? {});
  const rows = [];
  for (const [path, value] of flattenConfig(overrides)) {
    rows.push({
      path,
      normal: normalValues.get(path),
      temporary: value,
      effective: value,
    });
  }
  return rows;
}

function setSettingsLocked(locked) {
  state.settingsLocked = locked;
  if (elements.debugLockNote) elements.debugLockNote.hidden = !locked;
  if (elements.configForm) {
    for (const control of elements.configForm.querySelectorAll("input, select, textarea")) {
      if (control.dataset?.debugAllow === "true") continue;
      control.disabled = locked;
    }
  }
  if (elements.saveConfigButton) elements.saveConfigButton.disabled = locked;
  if (elements.discardConfigButton) {
    elements.discardConfigButton.disabled = !(state.settingsDirty && !locked);
  }
  for (const button of document.querySelectorAll("[data-preset]")) {
    button.disabled = locked;
  }
  renderPresetPreview();
  renderDraftBar();
}

function renderDebugStatus() {
  const status = state.debugStatus;
  const active = debugIsActive(status);
  if (!status) {
    setNodeText(elements.debugState, "尚未读取调试状态。");
  } else if (!status.available) {
    setNodeText(
      elements.debugState,
      `调试能力当前不可用：${safeServerText(status.reason, "服务未说明原因。")}`,
    );
  } else if (status.session) {
    const session = status.session;
    setNodeText(
      elements.debugState,
      `调试会话进行中${status.closing ? "（正在撤销）" : ""}：范围 ${safeServerText(
        firstDefined(session.scope, session.id, "未知"),
        "未知",
      )}；到期 ${formatTime(session.expiry) || "服务未返回"}；版本 ${
        status.version ?? "服务未返回"
      }。关闭网页不会停止调试。`,
    );
  } else {
    setNodeText(elements.debugState, "当前没有调试会话；普通设置显示的是正常持久值。");
  }

  const details = elements.debugDetails;
  if (details) {
    details.replaceChildren();
    const rows = [...flattenConfig(status?.raw ?? {})].filter(
      ([path]) => path !== "ok" && path !== "reason",
    );
    if (!rows.length) {
      const dd = document.createElement("dd");
      dd.className = "field-note";
      dd.textContent = "服务未返回调试明细。";
      details.append(dd);
    }
    for (const [path, value] of rows.slice(0, 60)) {
      const dt = document.createElement("dt");
      dt.textContent = formatPathLabel(path);
      const dd = document.createElement("dd");
      dd.textContent = summarizeValue(value);
      details.append(dt, dd);
    }
  }

  const overrideBody = elements.debugOverrideBody;
  if (overrideBody) {
    overrideBody.replaceChildren();
    const rows = debugOverrideRows(status);
    if (!rows.length) {
      const note = document.createElement("p");
      note.className = "field-note";
      note.textContent = active
        ? "该调试会话没有覆盖任何字段；普通设置栏显示的是正常持久值。"
        : "没有调试覆盖；普通设置显示的是正常持久值。";
      overrideBody.append(note);
    } else {
      const { table, body } = createTable(["字段", "正常值", "临时值", "有效值"]);
      for (const row of rows) {
        appendTableRow(body, [
          formatPathLabel(row.path),
          summarizeValue(row.normal),
          summarizeValue(row.temporary),
          summarizeValue(row.effective),
        ]);
      }
      overrideBody.append(table);
    }
  }

  setSettingsLocked(active);
  if (elements.stopDebugButton) elements.stopDebugButton.disabled = !status?.session;
  if (elements.startDebugButton) {
    elements.startDebugButton.disabled =
      !elements.debugConfirmed?.checked ||
      Boolean(status?.session) ||
      status?.available === false;
  }
  if (elements.updateDebugButton) {
    // 只有存在活动会话且不在撤销中时才允许带版本更新；普通设置仍只读。
    elements.updateDebugButton.disabled =
      !status?.session || status?.closing === true || status?.available === false;
  }
  renderGlobalBanners();
  renderNavBadges();
}

function ensureDebugPolling() {
  const active = debugIsActive(state.debugStatus);
  if (active && !state.debugPollTimer) {
    state.debugPollTimer = window.setInterval(() => {
      loadDebugStatus();
    }, DEBUG_POLL_MS);
  } else if (!active && state.debugPollTimer) {
    window.clearInterval(state.debugPollTimer);
    state.debugPollTimer = null;
  }
}

async function loadDebugStatus({ notify = false } = {}) {
  if (!state.token) return false;
  setInlineError(elements.debugError, "");
  try {
    const payload = await requestJson("/api/debug/status");
    state.debugStatus = extractDebugStatus(payload);
    state.debugLoadedAt = Date.now();
    renderDebugStatus();
    ensureDebugPolling();
    if (notify) showToast("调试状态已刷新。");
    return true;
  } catch (error) {
    setInlineError(elements.debugError, getErrorMessage(error));
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

async function startDebug() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  setInlineError(elements.debugError, "");
  const scope = (elements.debugScope?.value ?? "").trim();
  const duration = Number.parseInt(elements.debugDurationMinutes?.value ?? "", 10);
  if (!scope) {
    setInlineError(elements.debugError, "请填写调试范围（scope），例如 ai.model 或 stickers。");
    return;
  }
  if (!Number.isFinite(duration) || duration < 1) {
    setInlineError(elements.debugError, "调试期限必须是不小于 1 分钟的整数。");
    return;
  }
  if (!elements.debugConfirmed?.checked) {
    setInlineError(elements.debugError, "需要先勾选“已了解费用与外发风险”，后端也会校验 confirmed。");
    return;
  }
  const rawOverrides = (elements.debugOverridesInput?.value ?? "").trim();
  let overrides = {};
  if (rawOverrides) {
    try {
      overrides = JSON.parse(rawOverrides);
    } catch {
      setInlineError(elements.debugError, "临时覆盖必须是合法 JSON 对象。");
      return;
    }
    if (!isPlainObject(overrides)) {
      setInlineError(elements.debugError, "临时覆盖必须是 JSON 对象，例如 {\"ai\":{\"temperature\":0.2}}。");
      return;
    }
  }
  setBusy(elements.startDebugButton, true);
  try {
    const payload = await requestJson("/api/debug/start", {
      method: "POST",
      body: {
        scope,
        durationMinutes: duration,
        ignoreCost: Boolean(elements.debugIgnoreCost?.checked),
        overrides,
        confirmed: true,
      },
    });
    state.debugStatus = extractDebugStatus(payload);
    renderDebugStatus();
    ensureDebugPolling();
    showToast("调试会话已开始；关闭网页不会停止，需在此停止或等待到期。");
  } catch (error) {
    setInlineError(elements.debugError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.startDebugButton, false);
    renderDebugStatus();
  }
}

async function updateDebugSession() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  const status = state.debugStatus;
  const session = status?.session;
  if (!session) {
    setInlineError(elements.debugError, "当前没有可更新的调试会话。");
    return;
  }
  if (status?.closing === true) {
    setInlineError(elements.debugError, "调试会话正在撤销，暂不能更新；停止仍可用。");
    return;
  }
  const version = Number.isInteger(status?.version) ? status.version : null;
  if (version === null) {
    setInlineError(
      elements.debugError,
      "服务未返回当前调试会话版本，无法安全更新；请先刷新状态。",
    );
    return;
  }
  const sessionId = firstDefined(session.sessionId, session.id, "");
  if (!sessionId) {
    setInlineError(elements.debugError, "服务未返回调试会话 id，无法调用更新接口。");
    return;
  }
  const rawOverrides = (elements.debugOverridesInput?.value ?? "").trim();
  let overrides = {};
  if (rawOverrides) {
    try {
      overrides = JSON.parse(rawOverrides);
    } catch {
      setInlineError(elements.debugError, "临时覆盖必须是合法 JSON 对象。");
      return;
    }
    if (!isPlainObject(overrides)) {
      setInlineError(elements.debugError, "临时覆盖必须是 JSON 对象，例如 {\"ai\":{\"temperature\":0.2}}。");
      return;
    }
  }
  setInlineError(elements.debugError, "");
  setBusy(elements.updateDebugButton, true);
  try {
    await requestJson(`/api/debug/${encodeURIComponent(String(sessionId))}`, {
      method: "PATCH",
      body: {
        expectedVersion: version,
        overrides,
        ignoreCost: Boolean(elements.debugIgnoreCost?.checked),
      },
    });
    const refreshed = await loadDebugStatus();
    if (!refreshed) return;
    showToast("调试临时覆盖已更新；普通设置仍只读，直到调试停止或到期。");
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      const message = getErrorMessage(error);
      const refreshed = await loadDebugStatus();
      if (refreshed) {
        // 版本冲突时不重发、不覆盖新值；刷新后让用户确认再试。
        setInlineError(
          elements.debugError,
          `${message} 已刷新调试状态；新值未被覆盖，请确认版本后重试。`,
        );
      }
    } else {
      setInlineError(elements.debugError, getErrorMessage(error));
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    setBusy(elements.updateDebugButton, false);
    renderDebugStatus();
  }
}

async function wait(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function stopDebug() {
  const session = state.debugStatus?.session;
  if (!session) {
    showToast("当前没有调试会话。");
    return;
  }
  const id = firstDefined(session.id, session.sessionId, "");
  if (!id) {
    setInlineError(elements.debugError, "服务未返回调试会话 id，无法调用停止接口。");
    return;
  }
  if (
    !window.confirm(
      "停止临时调试？只会撤销临时覆盖；已经发生的发送与费用不会回滚，在途请求也不会被取消。",
    )
  ) {
    return;
  }
  setInlineError(elements.debugError, "");
  setBusy(elements.stopDebugButton, true);
  setBusy(elements.globalDebugStopButton, true);
  try {
    await requestJson(`/api/debug/${encodeURIComponent(String(id))}/stop`, {
      method: "POST",
    });
    setNodeText(
      elements.debugState,
      "已请求停止，等待服务确认撤销完成；在途回执与已经产生的费用不会回滚。",
    );
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await wait(1000);
      const ok = await loadDebugStatus();
      if (!ok) return;
      if (!state.debugStatus?.session) {
        setNodeText(elements.debugState, "调试会话已撤销，临时覆盖已清除。");
        showToast("调试会话已停止。");
        return;
      }
    }
    setNodeText(
      elements.debugState,
      "停止请求已发出，但服务仍显示调试会话存在；未确认撤销完成前不显示成功。",
    );
  } catch (error) {
    setInlineError(elements.debugError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.stopDebugButton, false);
    setBusy(elements.globalDebugStopButton, false);
    renderDebugStatus();
  }
}

function formatMemoryTime(value) {
  const timestamp = String(value ?? "");
  const date = new Date(timestamp);
  if (!timestamp || Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function renderMemoryScopes() {
  if (!elements.memoryScope) return;
  elements.memoryScope.replaceChildren();
  if (!state.memoryScopes.length) {
    const option = document.createElement("option");
    option.textContent = "暂无记忆范围";
    option.value = "";
    elements.memoryScope.append(option);
    elements.memoryScope.disabled = true;
    return;
  }
  for (const scope of state.memoryScopes) {
    const option = document.createElement("option");
    option.value = scope.key;
    option.textContent = `${scope.label} · ${scope.count} 条`;
    option.selected = scope.key === state.memoryScopeKey;
    elements.memoryScope.append(option);
  }
  elements.memoryScope.disabled = state.memoryScopes.length <= 1;
}

function renderMemorySummary() {
  const hasScope = Boolean(state.memoryScopeKey);
  if (elements.memoryMeta) {
    const count = state.memoryMeta?.count ?? state.memories.length;
    const max = state.memoryMeta?.maxPerKey;
    elements.memoryMeta.textContent = !hasScope
      ? "尚未选定会话记忆范围"
      : max === undefined || max === null
        ? `当前范围 ${count} 条记忆`
        : `当前范围 ${count} / ${max} 条记忆`;
  }
  if (elements.clearMemoriesButton) {
    elements.clearMemoriesButton.disabled = !hasScope || !state.memories.length;
  }
  if (elements.addMemoryButton) {
    elements.addMemoryButton.disabled = !hasScope;
  }
  if (elements.refreshMemoriesButton) {
    elements.refreshMemoriesButton.disabled = !hasScope;
  }
  if (elements.memoryScopeNote) {
    if (!hasScope) {
      elements.memoryScopeNote.textContent =
        "请先在左侧选择对象并在「对象与会话」选定一个带可靠 scopeKey 的会话；页面不会默认回落到第一个范围。";
      return;
    }
    const scope = state.memoryScope;
    const kindText =
      scope?.kind === "group"
        ? "群内共享：这份记忆会影响该群所有成员的对话。"
        : scope?.kind === "identity"
          ? "身份绑定共享：同一绑定身份下的会话会共用这份记忆。"
          : "仅当前账号的私聊会使用这份记忆。";
    const autoText =
      state.memoryMeta?.autoExtract === false
        ? "自动提取已关闭。"
        : "自动提取已开启。";
    elements.memoryScopeNote.textContent = `${kindText} ${autoText}`;
  }
}

function renderMemories() {
  elements.memoryList.replaceChildren();
  renderMemoryScopes();
  renderMemorySummary();
  if (!state.memoryScopeKey) {
    elements.memoryList.append(
      createEmptyState(
        "请先选择对象与会话",
        "请先在左侧对象目录选择人物或群，并在「对象与会话」选定一个带可靠 scopeKey 的会话后再读取或添加记忆。",
      ),
    );
    return;
  }
  if (!state.memoriesLoaded) {
    elements.memoryList.append(
      createEmptyState("正在读取记忆", "稍候片刻，本地数据会显示在这里。"),
    );
    return;
  }
  if (!state.memories.length) {
    elements.memoryList.append(
      createEmptyState("当前范围还没有记忆", "聊天中的重要信息会自动出现在这里。"),
    );
    return;
  }

  for (const memory of state.memories) {
    const item = document.createElement("article");
    item.className = "memory-card";
    const head = document.createElement("div");
    head.className = "memory-card-head";
    const meta = document.createElement("div");
    meta.className = "badge-row";
    const type = document.createElement("span");
    type.className = "status-pill";
    type.textContent = MEMORY_TYPE_LABELS[memory.type] ?? "事实";
    const importance = document.createElement("span");
    importance.className = "status-pill";
    importance.textContent = `重要度 ${memory.importance ?? 5}`;
    const source = document.createElement("span");
    source.className = "status-pill";
    source.textContent = MEMORY_SOURCE_LABELS[memory.source] ?? "手动";
    const createdAt = document.createElement("time");
    const timestamp = formatMemoryTime(memory.updatedAt ?? memory.createdAt);
    createdAt.textContent = timestamp;
    createdAt.dateTime = String(memory.updatedAt ?? memory.createdAt ?? "");
    meta.append(type, importance, source, createdAt);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "small-button danger-button";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", "删除这条记忆");
    remove.title = "删除这条记忆";
    remove.disabled = !memory.id;
    remove.addEventListener("click", () => deleteMemory(memory));
    head.append(meta, remove);

    const text = document.createElement("p");
    text.textContent = String(memory.text ?? "");
    item.append(head, text);
    elements.memoryList.append(item);
  }
}

function extractMemories(payload) {
  const value =
    payload?.memories ??
    payload?.data?.memories ??
    (Array.isArray(payload?.data) ? payload.data : payload);
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (memory) =>
        isPlainObject(memory) &&
        (typeof memory.id === "string" ||
          typeof memory.id === "number" ||
          (typeof memory.memoryId === "string" && memory.memoryId)) &&
        typeof memory.text === "string",
    )
    .map((memory) => ({ ...memory, id: memory.id ?? memory.memoryId }));
}

function extractMemoryScopes(payload) {
  const value = payload?.scopes ?? payload?.data?.scopes;
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (scope) =>
        isPlainObject(scope) &&
        typeof scope.key === "string" &&
        scope.key &&
        typeof scope.label === "string" &&
        scope.label,
    )
    .map((scope) => ({
      ...scope,
      count: Number(scope.count ?? 0),
    }));
}

async function loadMemories({ notify = false, key = state.memoryScopeKey } = {}) {
  if (!state.token) {
    state.memoriesLoaded = false;
    renderMemories();
    return false;
  }
  try {
    const query = key ? `?key=${encodeURIComponent(key)}` : "";
    const payload = await requestJson(`/api/console/memory${query}`, { method: "GET" });
    state.memories = extractMemories(payload);
    state.memoryScopes = extractMemoryScopes(payload);
    state.memoryScopeKey = String(payload?.key ?? key ?? "");
    state.memoryScope = isPlainObject(payload?.scope)
      ? payload.scope
      : state.memoryScopes.find((scope) => scope.key === state.memoryScopeKey) ?? null;
    state.memoryMeta = {
      count: Number(payload?.count ?? state.memories.length),
      maxPerKey: payload?.maxPerKey,
      maxInjected: payload?.maxInjected,
      enabled: payload?.enabled !== false,
      autoExtract: payload?.autoExtract !== false,
    };
    state.memoriesLoaded = true;
    setInlineError(elements.memoryError, "");
    renderMemories();
    if (notify) showToast("记忆已刷新。");
    return true;
  } catch (error) {
    state.memoriesLoaded = false;
    state.memories = [];
    state.memoryScopes = [];
    state.memoryMeta = null;
    setInlineError(elements.memoryError, getErrorMessage(error));
    renderMemories();
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

async function switchMemoryScope() {
  if (!elements.memoryScope?.value) return;
  state.memoryScopeKey = elements.memoryScope.value;
  state.memoriesLoaded = false;
  renderMemories();
  await loadMemories({ key: state.memoryScopeKey });
}

async function addMemory() {
  if (!state.memoryScopeKey) {
    const message = "尚未选定明确的会话 scopeKey，无法保存记忆；请先从对象详情选择会话。";
    setInlineError(elements.memoryError, message);
    showToast(message, "error");
    return;
  }
  const text = elements.memoryInput.value.trim();
  if (!text) {
    showToast("记忆内容不能为空。", "error");
    elements.memoryInput.focus();
    return;
  }
  const importance = Number(elements.memoryImportance?.value ?? 8);
  if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
    showToast("重要度必须是 1–10 的整数。", "error");
    elements.memoryImportance?.focus();
    return;
  }
  setBusy(elements.addMemoryButton, true);
  setInlineError(elements.memoryError, "");
  try {
    await requestJson("/api/console/memory", {
      method: "POST",
      body: {
        key: state.memoryScopeKey || undefined,
        text,
        type: elements.memoryType?.value ?? "fact",
        importance,
      },
    });
    elements.memoryInput.value = "";
    showToast("记忆已保存。");
    await loadMemories({ key: state.memoryScopeKey });
  } catch (error) {
    setInlineError(elements.memoryError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    setBusy(elements.addMemoryButton, false);
    if (elements.addMemoryButton) {
      elements.addMemoryButton.disabled = !state.memoryScopeKey;
    }
  }
}

async function deleteMemory(memory) {
  if (!memory?.id) return;
  const confirmed = window.confirm("删除这条长期记忆？");
  if (!confirmed) return;
  setInlineError(elements.memoryError, "");
  try {
    const query = state.memoryScopeKey
      ? `?key=${encodeURIComponent(state.memoryScopeKey)}`
      : "";
    await requestJson(`/api/console/memory/${encodeURIComponent(String(memory.id))}${query}`, {
      method: "DELETE",
    });
    showToast("记忆已删除。");
    await loadMemories({ key: state.memoryScopeKey });
  } catch (error) {
    setInlineError(elements.memoryError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  }
}

async function clearMemories() {
  if (!state.memoryScopeKey) return;
  const label = state.memoryScope?.label ?? "当前范围";
  const confirmed = window.confirm(`清空「${label}」的全部长期记忆？此操作不可撤销。`);
  if (!confirmed) return;
  setInlineError(elements.memoryError, "");
  setBusy(elements.clearMemoriesButton, true);
  try {
    await requestJson(
      `/api/console/memory?key=${encodeURIComponent(state.memoryScopeKey)}`,
      { method: "DELETE" },
    );
    showToast("当前范围的记忆已清空。");
    await loadMemories({ key: state.memoryScopeKey });
  } catch (error) {
    setInlineError(elements.memoryError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    elements.clearMemoriesButton.setAttribute("aria-busy", "false");
    elements.clearMemoriesButton.disabled = !state.memoryScopeKey || !state.memories.length;
  }
}

function normalizeStickerItem(item) {
  if (!isPlainObject(item) || typeof item.id !== "string" || !item.id) return null;
  return {
    id: item.id,
    summary: typeof item.summary === "string" && item.summary ? item.summary : "一张表情包",
    tags: Array.isArray(item.tags)
      ? item.tags.filter((tag) => typeof tag === "string" && tag).slice(0, 8)
      : [],
    category: item.category === "interesting" ? "interesting" : "cute",
    cuteness: Number(item.cuteness) || 0,
    interestingness: Number(item.interestingness) || 0,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
    lastUsedAt: typeof item.lastUsedAt === "string" ? item.lastUsedAt : null,
    useCount: Number.isFinite(Number(item.useCount)) ? Number(item.useCount) : 0,
    size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
    contentType: typeof item.contentType === "string" ? item.contentType : "",
  };
}

function stickerCategoryLabel(category) {
  return category === "interesting" ? "有趣" : "可爱";
}

function revokeStickerObjectUrls() {
  for (const url of state.stickerObjectUrls.values()) {
    URL.revokeObjectURL(url);
  }
  state.stickerObjectUrls.clear();
  state.stickerLoading.clear();
}

async function loadStickers({ notify = false } = {}) {
  if (!state.token) {
    state.stickersLoaded = false;
    state.stickers = [];
    state.stickerMeta = null;
    renderStickers();
    return false;
  }
  try {
    const payload = await requestJson("/api/stickers", { method: "GET" });
    const data = isPlainObject(payload?.data) ? payload.data : payload ?? {};
    if (elements.stickerPreviewDialog.open) elements.stickerPreviewDialog.close();
    revokeStickerObjectUrls();
    state.stickers = (Array.isArray(data.items) ? data.items : [])
      .map(normalizeStickerItem)
      .filter(Boolean);
    state.stickerMeta = {
      count: Number(data.count ?? state.stickers.length),
      maxItems: Number.isFinite(Number(data.maxItems)) ? Number(data.maxItems) : null,
      maxFileSizeBytes: Number.isFinite(Number(data.maxFileSizeBytes))
        ? Number(data.maxFileSizeBytes)
        : 4 * 1024 * 1024,
      enabled: data.enabled !== false,
      autoCollect: data.autoCollect !== false,
      rejected: Number(data.rejected ?? 0),
    };
    state.stickersLoaded = true;
    setInlineError(elements.stickerError, "");
    renderStickers();
    if (notify) showToast("表情库已刷新。");
    return true;
  } catch (error) {
    state.stickersLoaded = false;
    state.stickers = [];
    state.stickerMeta = null;
    revokeStickerObjectUrls();
    setInlineError(elements.stickerError, getErrorMessage(error));
    renderStickers();
    if (notify) showToast(getErrorMessage(error), "error");
    return false;
  }
}

function stickerMatches(item) {
  if (state.stickerCategory !== "all" && item.category !== state.stickerCategory) {
    return false;
  }
  const query = state.stickerSearch.trim().toLowerCase();
  if (!query) return true;
  return [item.summary, ...item.tags].join(" ").toLowerCase().includes(query);
}

function renderStickerEmpty(title, description) {
  elements.stickerEmpty.hidden = false;
  elements.stickerEmpty.replaceChildren(createEmptyState(title, description));
}

function renderStickers() {
  if (!elements.stickerGrid) return;
  state.stickerObserver?.disconnect();
  state.stickerObserver = null;
  elements.stickerGrid.replaceChildren();

  const meta = state.stickerMeta;
  const total = state.stickers.length;
  setNodeText(
    elements.stickerCount,
    meta?.maxItems ? `已收藏 ${total} / ${meta.maxItems} 张` : `已收藏 ${total} 张`,
  );
  if (meta?.rejected > 0) {
    elements.stickerRejected.hidden = false;
    setNodeText(elements.stickerRejected, `已拒绝 ${meta.rejected} 个`);
  } else {
    elements.stickerRejected.hidden = true;
    setNodeText(elements.stickerRejected, "");
  }
  if (elements.stickerAutoCollectToggle) {
    elements.stickerAutoCollectToggle.checked = meta?.autoCollect !== false;
  }
  if (elements.stickerEnabledToggle) {
    elements.stickerEnabledToggle.checked = meta?.enabled !== false;
  }

  if (!state.stickersLoaded) {
    renderStickerEmpty("正在读取表情库", "稍等一下，收藏的图片会显示在这里。");
    return;
  }
  if (!state.stickers.length) {
    renderStickerEmpty(
      "还没有收藏表情",
      "发几个可爱的表情包给机器人，审核通过后就会出现在这里；也可以手动上传。",
    );
    return;
  }

  const visible = state.stickers.filter(stickerMatches);
  if (!visible.length) {
    renderStickerEmpty("没有匹配的表情", "换个关键词或分类试试。");
    return;
  }

  elements.stickerEmpty.hidden = true;
  elements.stickerEmpty.replaceChildren();
  for (const item of visible) {
    elements.stickerGrid.append(renderStickerCard(item));
  }
}

function renderStickerCard(item) {
  const card = document.createElement("article");
  card.className = "sticker-card";
  const thumbButton = document.createElement("button");
  thumbButton.type = "button";
  thumbButton.className = "sticker-thumb";
  thumbButton.setAttribute("aria-label", `预览 ${item.summary}`);
  const image = document.createElement("img");
  image.alt = item.summary;
  image.decoding = "async";
  image.loading = "lazy";
  const existing = state.stickerObjectUrls.get(item.id);
  if (existing) {
    image.src = existing;
    image.classList.add("is-loaded");
  } else {
    image.dataset.stickerId = item.id;
    image.classList.add("is-loading");
    observeStickerImage(image);
  }
  thumbButton.append(image);
  thumbButton.addEventListener("click", () => openStickerPreview(item.id));

  const summary = document.createElement("p");
  summary.className = "sticker-summary";
  summary.textContent = item.summary;

  const tags = document.createElement("div");
  tags.className = "sticker-tags";
  for (const tag of item.tags) {
    const tagButton = document.createElement("button");
    tagButton.type = "button";
    tagButton.className = "sticker-tag";
    tagButton.textContent = tag;
    tagButton.addEventListener("click", () => {
      elements.stickerSearch.value = tag;
      state.stickerSearch = tag;
      renderStickers();
    });
    tags.append(tagButton);
  }

  const footer = document.createElement("div");
  footer.className = "section-label-row";
  const metadata = document.createElement("span");
  metadata.className = "field-note";
  metadata.textContent = `${stickerCategoryLabel(item.category)} · 使用 ${item.useCount} 次`;
  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "small-button danger-button";
  deleteButton.textContent = "删除";
  deleteButton.addEventListener("click", () => deleteSticker(item.id));
  footer.append(metadata, deleteButton);
  card.append(thumbButton, summary, tags, footer);
  return card;
}

function observeStickerImage(image) {
  if (typeof IntersectionObserver !== "function") {
    loadStickerImage(image);
    return;
  }
  if (!state.stickerObserver) {
    state.stickerObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          state.stickerObserver?.unobserve(entry.target);
          loadStickerImage(entry.target);
        }
      },
      { rootMargin: "200px" },
    );
  }
  state.stickerObserver.observe(image);
}

async function ensureStickerImageUrl(id) {
  if (state.stickerObjectUrls.has(id)) return state.stickerObjectUrls.get(id);
  if (state.stickerLoading.has(id)) return state.stickerLoading.get(id);
  const promise = (async () => {
    const response = await requestResponse(`/api/stickers/${encodeURIComponent(id)}/image`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    state.stickerObjectUrls.set(id, url);
    return url;
  })();
  state.stickerLoading.set(id, promise);
  try {
    return await promise;
  } finally {
    state.stickerLoading.delete(id);
  }
}

async function loadStickerImage(image) {
  const id = image.dataset.stickerId;
  if (!id) return;
  try {
    const url = await ensureStickerImageUrl(id);
    if (image.dataset.stickerId !== id) return;
    image.src = url;
    image.classList.remove("is-loading");
    image.classList.add("is-loaded");
  } catch {
    image.classList.remove("is-loading");
    image.classList.add("is-error");
    image.alt = "图片加载失败";
  }
}

async function openStickerPreview(id) {
  const item = state.stickers.find((entry) => entry.id === id);
  if (!item) return;
  state.stickerPreviewId = id;
  resetStickerTagEditor();
  setNodeText(elements.stickerPreviewSummary, item.summary);
  const lastUsed = item.lastUsedAt ? ` · 最近 ${formatTime(item.lastUsedAt)}` : "";
  setNodeText(
    elements.stickerPreviewMeta,
    `${stickerCategoryLabel(item.category)} · 使用 ${item.useCount} 次${lastUsed}`,
  );
  renderStickerPreviewTags(item);
  elements.stickerPreviewImage.removeAttribute("src");
  try {
    const url = await ensureStickerImageUrl(id);
    elements.stickerPreviewImage.src = url;
  } catch {
    showToast("表情图片加载失败。", "error");
  }
  if (!elements.stickerPreviewDialog.open) {
    elements.stickerPreviewDialog.showModal();
  }
}

function renderStickerPreviewTags(item) {
  elements.stickerPreviewTags.replaceChildren();
  for (const tag of item.tags) {
    const tagNode = document.createElement("span");
    tagNode.className = "sticker-tag";
    tagNode.textContent = tag;
    elements.stickerPreviewTags.append(tagNode);
  }
}

function resetStickerTagEditor() {
  if (!elements.stickerTagEditor) return;
  elements.stickerTagEditor.hidden = true;
  elements.stickerTagEditorInput.value = "";
  setInlineError(elements.stickerTagEditorError, "");
}

function openStickerTagEditor() {
  const item = state.stickers.find((entry) => entry.id === state.stickerPreviewId);
  if (!item) return;
  elements.stickerTagEditorInput.value = item.tags.join(", ");
  setInlineError(elements.stickerTagEditorError, "");
  elements.stickerTagEditor.hidden = false;
  elements.stickerTagEditorInput.focus();
  elements.stickerTagEditorInput.select();
}

async function saveStickerTags() {
  const id = state.stickerPreviewId;
  const item = state.stickers.find((entry) => entry.id === id);
  if (!id || !item) return;
  const tags = parseListInput(elements.stickerTagEditorInput.value);
  if (!tags.length) {
    setInlineError(elements.stickerTagEditorError, "至少填写一个标签。");
    return;
  }
  if (tags.length > 8) {
    setInlineError(elements.stickerTagEditorError, "最多填写 8 个标签。");
    return;
  }
  setBusy(elements.saveStickerTagsButton, true);
  setInlineError(elements.stickerTagEditorError, "");
  try {
    await requestJson(`/api/stickers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: { tags },
    });
    item.tags = tags;
    renderStickerPreviewTags(item);
    renderStickers();
    resetStickerTagEditor();
    showToast("表情标签已保存。");
  } catch (error) {
    setInlineError(elements.stickerTagEditorError, getErrorMessage(error));
  } finally {
    setBusy(elements.saveStickerTagsButton, false);
  }
}

function closeStickerPreview() {
  state.stickerPreviewId = null;
  resetStickerTagEditor();
  if (elements.stickerPreviewDialog.open) elements.stickerPreviewDialog.close();
}

function closeStickerUpload() {
  if (elements.stickerUploadDialog.open) elements.stickerUploadDialog.close();
}

function openStickerUpload() {
  elements.stickerUploadForm.reset();
  setInlineError(elements.stickerUploadError, "");
  elements.stickerUploadDialog.showModal();
}

async function deleteSticker(id) {
  if (!id) return;
  if (!window.confirm("从本地表情库删除这张表情？")) return;
  try {
    await requestJson(`/api/stickers/${encodeURIComponent(id)}`, { method: "DELETE" });
    const url = state.stickerObjectUrls.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      state.stickerObjectUrls.delete(id);
    }
    if (state.stickerPreviewId === id) closeStickerPreview();
    showToast("表情已删除。");
    await loadStickers();
  } catch (error) {
    setInlineError(elements.stickerError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadSticker() {
  const file = elements.stickerUploadFile.files?.[0];
  if (!file) {
    setInlineError(elements.stickerUploadError, "先选择一张图片。");
    return;
  }
  const allowed = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  if (!allowed.has(file.type)) {
    setInlineError(elements.stickerUploadError, "只支持 PNG、JPEG、GIF、WebP。");
    return;
  }
  const maxBytes = Number(state.stickerMeta?.maxFileSizeBytes ?? 4 * 1024 * 1024);
  if (file.size > maxBytes) {
    setInlineError(
      elements.stickerUploadError,
      `图片不能超过 ${Math.round(maxBytes / 1024 / 1024)} MB。`,
    );
    return;
  }
  const tags = parseListInput(elements.stickerUploadTags.value);
  if (!tags.length) {
    setInlineError(elements.stickerUploadError, "请自己填写至少一个标签。");
    elements.stickerUploadTags.focus();
    return;
  }
  if (tags.length > 8) {
    setInlineError(elements.stickerUploadError, "最多填写 8 个标签。");
    elements.stickerUploadTags.focus();
    return;
  }
  setBusy(elements.stickerUploadSubmit, true);
  setInlineError(elements.stickerUploadError, "");
  try {
    const data = await readFileAsDataUrl(file);
    await requestJson("/api/stickers/upload", {
      method: "POST",
      body: {
        fileName: file.name,
        data,
        summary: elements.stickerUploadSummary.value.trim(),
        tags,
        category: elements.stickerUploadCategory.value,
      },
    });
    closeStickerUpload();
    showToast("表情已上传。");
    await loadStickers();
  } catch (error) {
    setInlineError(elements.stickerUploadError, getErrorMessage(error));
  } finally {
    setBusy(elements.stickerUploadSubmit, false);
  }
}

async function updateStickerConfig(name, checked, input) {
  if (!state.token) {
    input.checked = !checked;
    showTokenProblem();
    return;
  }
  if (state.settingsLocked) {
    input.checked = !checked;
    showToast("调试会话进行中，表情库开关只读。", "error");
    return;
  }
  input.disabled = true;
  try {
    await patchSettings(
      { stickers: { [name]: checked } },
      {
        successMessage:
          name === "autoCollect"
            ? checked
              ? "已开启自动收藏。"
              : "已关闭自动收藏。"
            : checked
              ? "表情库已启用。"
              : "表情库已关闭。",
      },
    );
    await loadStickers();
  } catch (error) {
    input.checked = !checked;
    if (error instanceof ApiError && error.status === 409) {
      await loadSettings();
      showToast("开关保存冲突，已重新读取最新配置。", "error");
    } else {
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    input.disabled = false;
  }
}

function isHttpsUrl(value) {
  try {
    return new URL(String(value)).protocol === "https:";
  } catch {
    return false;
  }
}

function parseQzoneImages() {
  const lines = elements.qzoneImages.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const invalid = lines.filter((line) => !isHttpsUrl(line));
  return {
    images: [...new Set(lines.filter((line) => isHttpsUrl(line)))],
    invalid,
  };
}

function showQzoneResult(rawStatus, message = "") {
  const raw = String(rawStatus || "").trim();
  const normalized = raw.toLowerCase();
  const mappings = {
    sent: {
      zh: "已发送",
      description: "接口返回了明确的成功状态。",
      tone: "sent",
    },
    blocked: {
      zh: "被阻止",
      description: "当前策略或服务端阻止了这次发布。",
      tone: "warning",
    },
    failed: {
      zh: "失败",
      description: "发布未成功。",
      tone: "danger",
    },
    unknown: {
      zh: "结果不明",
      description: "无法确认发布结果，不会自动重发。请先在 QQ 空间核对。",
      tone: "warning",
    },
    duplicate: {
      zh: "重复请求",
      description: "相同内容已有记录，不会自动重发。",
      tone: "warning",
    },
  };
  const mapped = mappings[normalized];
  const status = raw || "unknown";
  const details = mapped || {
    zh: "未确认",
    description: "服务响应缺少明确的发布状态，不能视为成功。",
    tone: "warning",
  };

  elements.qzoneResult.hidden = false;
  const pillTone =
    details.tone === "sent"
      ? "status-pill-ok"
      : details.tone === "danger"
        ? "status-pill-danger"
        : "status-pill-warn";
  elements.qzoneResultBadge.className = `status-pill ${pillTone}`;
  setNodeText(elements.qzoneResultBadge, `${status} · ${details.zh}`);
  setNodeText(elements.qzoneResultTitle, details.zh);
  const messageText = safeServerText(message, "");
  setNodeText(
    elements.qzoneResultText,
    messageText
      ? `${details.description} ${messageText}`
      : details.description,
  );
  elements.qzoneResultRaw.hidden = !raw;
  setNodeText(elements.qzoneResultRaw, raw ? `status: ${status}` : "");
}

async function publishQzone() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  const text = elements.qzoneText.value.trim();
  const { images, invalid } = parseQzoneImages();
  if (invalid.length) {
    showQzoneResult(
      "failed",
      `图片地址必须是 HTTPS，共 ${invalid.length} 行无效。`,
    );
    return;
  }
  if (!text) {
    showQzoneResult("failed", "空间正文不能为空。");
    return;
  }

  setBusy(elements.qzonePublishButton, true);
  try {
    const payload = await requestJson("/api/qzone/publish", {
      method: "POST",
      body: {
        text,
        images,
        ugcRight: Number(elements.qzoneVisibility.value),
      },
    });
    const result =
      payload?.result ??
      payload?.data?.result ??
      (isPlainObject(payload?.data) ? payload.data : payload) ??
      {};
    const rawStatus = firstDefined(result.status, "", "");
    const message = firstDefined(result.message, result.reason, "");
    showQzoneResult(rawStatus, message);
  } catch (error) {
    showQzoneResult("failed", getErrorMessage(error));
  } finally {
    setBusy(elements.qzonePublishButton, false);
  }
}

async function loginQzone() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  setBusy(elements.qzoneLoginButton, true);
  elements.qzoneLoginState.hidden = false;
  setNodeText(elements.qzoneLoginState, "正在请求登录结果…");
  try {
    const payload = await requestJson("/api/qzone/login", { method: "POST" });
    const result =
      payload?.result ??
      payload?.data?.result ??
      (isPlainObject(payload?.data) ? payload.data : payload) ??
      {};
    const rawStatus = firstDefined(result.status, "");
    const message = firstDefined(result.message, result.prompt, "");
    const statusText = rawStatus
      ? `登录请求返回：${safeServerText(rawStatus, "未知")}`
      : "登录请求已返回，但没有明确状态。";
    const messageText = safeServerText(message, "");
    setNodeText(
      elements.qzoneLoginState,
      messageText ? `${statusText} ${messageText}` : statusText,
    );
  } catch (error) {
    setNodeText(elements.qzoneLoginState, getErrorMessage(error));
  } finally {
    setBusy(elements.qzoneLoginButton, false);
  }
}

async function updateQzoneAutoPublish(checked) {
  if (!state.token) {
    elements.qzoneAutoPublishToggle.checked = !checked;
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  if (state.settingsLocked) {
    elements.qzoneAutoPublishToggle.checked = !checked;
    showToast("调试会话进行中，空间发布开关只读。", "error");
    return;
  }
  elements.qzoneAutoPublishToggle.disabled = true;
  try {
    await patchSettings(
      { qzone: { autoPublish: checked } },
      { successMessage: checked ? "已允许空间手动发布和模型发布。" : "已关闭所有空间发布。" },
    );
    elements.settingsQzoneAutoPublish.checked = checked;
  } catch (error) {
    elements.qzoneAutoPublishToggle.checked = !checked;
    if (error instanceof ApiError && error.status === 409) {
      await loadSettings();
      showToast("空间发布开关保存冲突，已重新读取最新配置。", "error");
    } else {
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    elements.qzoneAutoPublishToggle.disabled = false;
  }
}

function displayOperation(title, text) {
  elements.diagnosticResult.hidden = false;
  elements.diagnosticResult.replaceChildren();
  const heading = document.createElement("strong");
  heading.textContent = title;
  const paragraph = document.createElement("span");
  paragraph.textContent = safeServerText(text, "操作已完成，服务未返回详细说明。");
  elements.diagnosticResult.append(heading, paragraph);
}

async function reconnect() {
  if (!state.token) {
    showTokenProblem();
    showToast("需要有效的控制台 token。", "error");
    return;
  }
  setInlineError(elements.diagnosticError, "");
  const buttons = [
    elements.reconnectButton,
    elements.reconnectAfterSaveButton,
    elements.globalReconnectButton,
  ];
  buttons.forEach((button) => setBusy(button, true));
  try {
    const payload = await requestJson("/api/reconnect", { method: "POST" });
    const result =
      payload?.result ??
      payload?.data?.result ??
      (isPlainObject(payload?.data) ? payload.data : payload) ??
      {};
    const status = firstDefined(result.status, "");
    const message = firstDefined(result.message, "");
    const title = status
      ? `重连请求返回 ${safeServerText(status, "未知状态")}`
      : "重连请求已返回";
    displayOperation(
      title,
      safeServerText(message, "服务未返回明确连接结果，请查看状态。"),
    );
    state.transportRestartRequired = false;
    elements.reconnectNotice.hidden = true;
    renderGlobalBanners();
    renderNavBadges();
    showToast(title);
    await Promise.allSettled([loadStatus(), loadBridgeStatus()]);
  } catch (error) {
    setInlineError(elements.diagnosticError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    buttons.forEach((button) => setBusy(button, false));
  }
}

async function loadDiagnosticsPage() {
  await Promise.allSettled([
    loadStatus(),
    loadRuntime(),
    loadBackups(),
    loadCandidateTasks(),
  ]);
}

function focusTarget(node, announce = false) {
  if (!node || typeof node.focus !== "function") return false;
  node.focus();
  if (announce) showToast("已定位到对应区域。");
  return true;
}

function navigateAndFocus(
  path,
  selector = "",
  { openAdvanced = false, announce = false } = {},
) {
  const target = buildPath(parseRoute(path || "#/home"));
  const current = taskState.route
    ? buildPath(taskState.route)
    : buildPath(parseRoute(window.location.hash || "#/home"));
  if (target !== current) {
    taskState.pendingFocus = selector
      ? { selector, openAdvanced, announce }
      : null;
    routeTo(target);
    return;
  }
  if (openAdvanced && elements.settingsAdvanced) {
    elements.settingsAdvanced.open = true;
  }
  if (selector) {
    goToSection(selector, announce, { allowRoute: false });
  }
}

function goToSection(selector, announce = false, { allowRoute = true } = {}) {
  if (!selector) return false;
  if (allowRoute) {
    const routed =
      typeof routeForSection === "function" ? routeForSection(selector) : "";
    if (routed) {
      const current = taskState.route
        ? buildPath(taskState.route)
        : buildPath(parseRoute(window.location.hash || "#/home"));
      if (routed !== current) {
        taskState.pendingFocus = { selector, openAdvanced: false, announce };
        routeTo(routed);
        return true;
      }
    }
  }
  const node = document.querySelector(selector);
  if (!node) return false;
  if (typeof node.closest === "function") {
    const groupField = node.closest("[data-settings-group]");
    const group = groupField?.dataset?.settingsGroup;
    if (group && group !== state.settingsGroup) {
      applySettingsGroup(group);
    }
    const panel = node.closest("details");
    if (panel && !panel.open) panel.open = true;
  }
  if (!focusTarget(node, announce)) return false;
  if (typeof node.scrollIntoView === "function") {
    node.scrollIntoView({ block: "center" });
  }
  return true;
}

function goToView(name, section = "") {
  if (!name) return;
  const path = typeof legacyViewToPath === "function" ? legacyViewToPath(name) : "";
  navigateAndFocus(path || "#/home", section, { announce: Boolean(section) });
}

const drawerMedia =
  typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 900px)")
    : null;

function drawerIsOpen() {
  return Boolean(
    document.body && document.body.classList.contains("drawer-open"),
  );
}

function openDrawer() {
  if (drawerMedia && !drawerMedia.matches) return;
  document.body.classList.add("drawer-open");
  elements.sidebar.classList.add("is-open");
  elements.drawerScrim.hidden = false;
  elements.mobileMenuButton.setAttribute("aria-expanded", "true");
  const first = elements.sidebar.querySelector(".nav-item");
  if (first) first.focus();
}

function closeDrawer({ restoreFocus = true } = {}) {
  if (!drawerIsOpen()) return;
  document.body.classList.remove("drawer-open");
  elements.sidebar.classList.remove("is-open");
  elements.drawerScrim.hidden = true;
  elements.mobileMenuButton.setAttribute("aria-expanded", "false");
  if (restoreFocus) elements.mobileMenuButton.focus();
}

function toggleDrawer() {
  if (drawerIsOpen()) {
    closeDrawer();
  } else {
    openDrawer();
  }
}

function handleDrawerKeydown(event) {
  if (event.key === "Escape" && drawerIsOpen()) {
    event.preventDefault();
    closeDrawer();
    return;
  }
  if (event.key !== "Tab" || !drawerIsOpen()) return;
  const focusable = elements.sidebar.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function activateView(name) {
  const path = typeof legacyViewToPath === "function" ? legacyViewToPath(name) : "";
  if (path) routeTo(path);
}

// ---------- 七工作区任务架构：路由、全局栏、首次引导与命令面板 ----------

function taskPage(key) {
  return document.querySelector(`[data-task-page="${key}"]`);
}

function insertAfter(node, anchor) {
  if (!node || !anchor) return;
  const parent = anchor.parentElement;
  if (typeof anchor.after === "function") {
    anchor.after(node);
    return;
  }
  if (parent && typeof parent.insertBefore === "function") {
    parent.insertBefore(node, anchor.nextSibling ?? null);
    return;
  }
  if (parent) parent.append(node);
}

function fieldsetPurpose(fieldset) {
  if (fieldset.dataset?.purpose) return fieldset.dataset.purpose;
  const legend = fieldset.querySelector("legend");
  const text = `${legend?.textContent ?? ""} ${fieldset.id ?? ""}`;
  for (const [keyword, purpose] of FIELDSET_PURPOSE_RULES) {
    if (text.includes(keyword)) return purpose;
  }
  return "";
}

const TOPBAR_SUBTITLES = {
  home: "实时运行与首次配置",
  "connections-status": "实例声明、连接状态与账号核验",
  "connections-config": "编辑 QQ 官方、OneBot 与 Bridge 实例",
  "connections-detail": "实例连接详情与显式操作",
  "activity-list": "已授权活动时间线与当前页导出",
  "activity-detail": "按服务端授权重新读取记录详情",
  "objects-directory": "查找人物与群，显式选择会话范围",
  "objects-detail": "选定平台账号与会话范围",
  "objects-memory": "按明确 scopeKey 管理会话长期记忆",
  "objects-profile": "读取与手动修订对象画像",
  "config-editor": "跨分组共享内存草稿，统一核对后保存",
  "config-review": "核对全部差异、处理 409 冲突并按版本保存",
  "tools-stickers": "本地表情库浏览、标签编辑与手动上传",
  "tools-qzone": "QQ 空间登录、发布与评论轮询检查",
  "maintenance-diagnostics": "服务快照、定时状态与只读候选门禁",
  "maintenance-debug": "内存临时覆盖会话与版本化更新",
  "maintenance-backup": "三线备份状态、受控上传与恢复前只读验证",
};

const SUBTAB_BY_PAGE = {
  "connections-status": "connections-status",
  "connections-detail": "connections-status",
  "connections-config": "connections-config",
  "objects-directory": "objects-detail",
  "objects-detail": "objects-detail",
  "objects-memory": "objects-memory",
  "objects-profile": "objects-profile",
  "config-review": "config-review",
  "tools-stickers": "tools-stickers",
  "tools-qzone": "tools-qzone",
  "maintenance-diagnostics": "maintenance-diagnostics",
  "maintenance-debug": "maintenance-debug",
  "maintenance-backup": "maintenance-backup",
};

function visibleTaskPageForRoute(route) {
  if (!route) return "home";
  if (route.page === "connections-detail") return "connections-status";
  if (route.page === "objects-directory") return "objects-detail";
  return route.page;
}

function setNavBadge(node, text, tone = "") {
  if (!node) return;
  if (!text) {
    node.hidden = true;
    node.textContent = "";
    node.className = "nav-pill";
    return;
  }
  node.hidden = false;
  node.textContent = String(text);
  node.className = tone ? `nav-pill nav-pill-${tone}` : "nav-pill";
}

function renderNavBadges() {
  const status = state.status;
  if (status?.paused === true) {
    setNavBadge(elements.navHomeBadge, "暂停", "warn");
  } else if (status?.demo === true) {
    setNavBadge(elements.navHomeBadge, "演示", "warn");
  } else if (status && displayAiReady(status.aiReady) === "未就绪") {
    setNavBadge(elements.navHomeBadge, "!", "danger");
  } else {
    setNavBadge(elements.navHomeBadge, "");
  }

  const bridgeView = state.bridgeStatus ? bridgeStatusView(state.bridgeStatus) : null;
  if (bridgeView?.requiresRestart) {
    setNavBadge(elements.navConnectionsBadge, "重启", "warn");
  } else if (bridgeView && bridgeView.available) {
    const mismatches = bridgeView.rows.filter((row) => row.accountMismatch).length;
    const notReady = bridgeView.rows.filter((row) => row.declaredEnabled && !row.ready).length;
    if (mismatches > 0) {
      setNavBadge(elements.navConnectionsBadge, "异常", "danger");
    } else if (notReady > 0) {
      setNavBadge(elements.navConnectionsBadge, String(notReady), "warn");
    } else {
      setNavBadge(elements.navConnectionsBadge, "");
    }
  } else {
    setNavBadge(elements.navConnectionsBadge, "");
  }

  const conflictCount = taskState.reviewConflict?.entries?.length ?? 0;
  if (conflictCount > 0) {
    setNavBadge(elements.navConfigBadge, "冲突", "danger");
  } else if (state.settingsDirty) {
    const count = state.configLoaded ? reviewEntries().length : 0;
    setNavBadge(elements.navConfigBadge, count > 0 ? String(count) : "草稿", "warn");
  } else {
    setNavBadge(elements.navConfigBadge, "");
  }

  const failedBackups = failedBackupLineCount(state.backups);
  if (debugIsActive(state.debugStatus)) {
    setNavBadge(elements.navMaintenanceBadge, "调试", "warn");
  } else if (failedBackups > 0) {
    setNavBadge(elements.navMaintenanceBadge, String(failedBackups), "danger");
  } else {
    setNavBadge(elements.navMaintenanceBadge, "");
  }
}

function renderGlobalBanners() {
  const debugActive = debugIsActive(state.debugStatus);
  if (elements.globalDebugBanner) {
    elements.globalDebugBanner.hidden = !debugActive;
    if (debugActive) {
      const session = state.debugStatus.session;
      const scope = safeServerText(firstDefined(session?.scope, session?.id, "未知"), "未知");
      const version = state.debugStatus.version ?? "未知";
      const closing = state.debugStatus.closing ? "（正在撤销）" : "";
      setNodeText(
        elements.globalDebugText,
        `临时调试会话进行中${closing}：范围 ${scope} · 版本 ${version}，普通持久配置暂时只读（全局暂停仍可用）。`,
      );
      if (elements.globalDebugStopButton) {
        elements.globalDebugStopButton.disabled = Boolean(state.debugStatus.closing);
      }
    }
  }

  const bridgeView = state.bridgeStatus ? bridgeStatusView(state.bridgeStatus) : null;
  const bridgeRestart = Boolean(bridgeView?.requiresRestart);
  const showRestart = Boolean(state.transportRestartRequired || bridgeRestart);
  if (elements.globalRestartBanner) {
    elements.globalRestartBanner.hidden = !showRestart;
    if (showRestart) {
      const text = bridgeRestart
        ? `Bridge 模式已保存为 ${bridgeView.configuredMode}，当前进程仍以 ${bridgeView.mode} 运行；请手动重启服务后生效。`
        : "连接或传输配置已更新，需立即重连或手动重启服务后生效。";
      setNodeText(elements.globalRestartText, text);
      if (elements.globalReconnectButton) {
        elements.globalReconnectButton.hidden =
          bridgeRestart && !state.transportRestartRequired;
      }
    }
  }
}

function affectedSectionLabels(entries) {
  const labels = [];
  for (const entry of entries) {
    const label = purposeLabel(purposeForConfigPath(entry.path));
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels;
}

function openConfigReview() {
  const current = taskState.route ? buildPath(taskState.route) : "";
  if (current && current !== "#/config/review") {
    taskState.reviewReturnHash = current;
  }
  routeTo("#/config/review");
}

function renderDraftBar() {
  const conflictCount = taskState.reviewConflict?.entries?.length ?? 0;
  const visible = Boolean(state.settingsDirty || conflictCount > 0);
  if (elements.draftActionBar) elements.draftActionBar.hidden = !visible;
  if (elements.topbarDraftButton) elements.topbarDraftButton.hidden = !visible;
  document.body?.classList?.toggle("has-draft-bar", visible);
  if (!visible) return;
  const entries = state.configLoaded ? reviewEntries() : [];
  const groups = affectedSectionLabels(entries);
  const groupsText = groups.length ? `（${groups.slice(0, 3).join("、")}${groups.length > 3 ? " 等" : ""}）` : "";
  if (conflictCount > 0) {
    setNodeText(
      elements.draftBarText,
      `保存冲突（409）：${conflictCount} 个字段待逐项选择；原草稿已保留`,
    );
    setNodeText(elements.draftBarReviewButton, "处理冲突");
    setNodeText(elements.topbarDraftButton, `处理冲突（${conflictCount}）`);
  } else if (entries.length > 0) {
    setNodeText(
      elements.draftBarText,
      `有 ${entries.length} 项未保存配置变更${groupsText}`,
    );
    setNodeText(elements.draftBarReviewButton, "核对并保存");
    setNodeText(elements.topbarDraftButton, `未保存变更（${entries.length}）`);
  } else {
    setNodeText(elements.draftBarText, "有未保存的配置草稿编辑");
    setNodeText(elements.draftBarReviewButton, "核对并保存");
    setNodeText(elements.topbarDraftButton, "核对未保存变更");
  }
  if (elements.draftBarDiscardButton) {
    elements.draftBarDiscardButton.disabled = state.settingsLocked || !state.settingsDirty;
  }
}

function onboardingStepsModel() {
  const status = state.status;
  const authDone = Boolean(state.serverReachable && state.token && !state.authInvalid);
  const aiText = displayAiReady(status?.aiReady);
  const aiDone = aiText === "已就绪";

  const bridgeView = state.bridgeStatus ? bridgeStatusView(state.bridgeStatus) : null;
  const bridgeReady = Boolean(bridgeView?.rows?.some((row) => row.ready));
  const onebotReady = displayChannel(status?.onebot) === "已连接";
  const qqReady = displayChannel(status?.qq) === "已连接";
  const channelDone = bridgeReady || onebotReady || qqReady;

  const savedPolicy = state.settingsBaseline?.policy ?? state.config?.policy ?? null;
  const allowedUsers = normalizeStringArray(savedPolicy?.allowedUsers);
  const allowedGroups = normalizeStringArray(savedPolicy?.allowedGroups);
  const policyDone =
    state.configLoaded && (allowedUsers.length > 0 || allowedGroups.length > 0);

  const demoDone = status?.demo === false;

  return [
    {
      id: "auth",
      title: "本地控制台连接与口令",
      description: "确认本机 127.0.0.1 服务可达且当前会话持有有效控制台 token。",
      done: authDone,
      statusText: authDone
        ? "已连接"
        : !state.token || state.authInvalid
          ? "缺少有效口令"
          : "待连接",
      actionLabel: authDone ? "查看快照" : "输入口令",
      onAction: () => {
        if (!authDone && elements.tokenManualInput) {
          elements.authNotice.hidden = false;
          elements.tokenManualInput.focus();
          return;
        }
        routeTo("#/maintenance/diagnostics");
      },
    },
    {
      id: "model",
      title: "模型接口就绪",
      description: "在基础与模型页填写 AI Base URL、模型名与 API Key 并保存。",
      done: aiDone,
      statusText: status ? aiText : "尚未读取",
      actionLabel: "配置模型与 Key",
      onAction: () => {
        navigateAndFocus("#/config/model", "#aiApiKey");
      },
    },
    {
      id: "channel",
      title: "账号 / 通道连接就绪",
      description: "配置 QQ 官方或 OneBot / Bridge 实例，保存后在连接页显式启动并确认就绪。",
      done: channelDone,
      statusText: channelDone
        ? "已有通道就绪"
        : !status && !state.bridgeStatus
          ? "尚未读取"
          : "尚未就绪",
      actionLabel: "前往连接",
      onAction: () => routeTo("#/connections"),
    },
    {
      id: "policy",
      title: "互动允许名单与基础策略",
      description: "在互动与安全页设置允许的用户或允许的群，限定机器人回应范围。",
      done: policyDone,
      statusText: !state.configLoaded
        ? "尚未读取"
        : policyDone
          ? `${allowedUsers.length} 用户 · ${allowedGroups.length} 群`
          : "允许名单为空",
      actionLabel: "配置允许名单",
      onAction: () => {
        navigateAndFocus("#/config/interaction", "#policyAllowedUsers");
      },
    },
    {
      id: "demo",
      title: "退出演示模式",
      description: "演示模式不调用真实模型也不外发；准备就绪后关闭本地演示模式并重启。",
      done: demoDone,
      statusText:
        status?.demo === false
          ? "正式运行时"
          : status?.demo === true
            ? "当前为本地演示"
            : "尚未读取",
      actionLabel: "切换运行模式",
      onAction: () => {
        navigateAndFocus("#/config/model", "#demoMode");
      },
    },
  ];
}

function renderOnboarding() {
  const card = elements.onboardingCard;
  const list = elements.onboardingSteps;
  if (!card || !list) return;
  const steps = onboardingStepsModel();
  const completed = steps.filter((step) => step.done).length;
  const allDone = completed === steps.length;
  const expanded =
    taskState.onboardingExpanded === null ? !allDone : Boolean(taskState.onboardingExpanded);

  card.classList.toggle("is-complete", allDone);
  if (elements.onboardingProgress) {
    elements.onboardingProgress.textContent =
      !state.status && !state.configLoaded && !state.bridgeStatus
        ? "检查中"
        : `已完成 ${completed} / ${steps.length}`;
    elements.onboardingProgress.className = `status-pill${allDone ? " status-pill-ok" : ""}`;
  }
  if (elements.onboardingBody) elements.onboardingBody.hidden = !expanded;
  if (elements.onboardingToggleButton) {
    elements.onboardingToggleButton.textContent = expanded ? "收起" : "展开";
    elements.onboardingToggleButton.setAttribute(
      "aria-expanded",
      expanded ? "true" : "false",
    );
  }

  list.replaceChildren();
  const firstPendingIndex = steps.findIndex((step) => !step.done);
  steps.forEach((step, index) => {
    const li = document.createElement("li");
    li.className = `onboarding-step${step.done ? " is-done" : index === firstPendingIndex ? " is-current" : ""}`;

    const main = document.createElement("div");
    main.className = "onboarding-step-main";
    const idx = document.createElement("span");
    idx.className = "onboarding-step-index";
    idx.textContent = step.done ? "✓" : String(index + 1);
    const copy = document.createElement("div");
    copy.className = "onboarding-step-copy";
    const strong = document.createElement("strong");
    strong.textContent = step.title;
    const desc = document.createElement("span");
    desc.textContent = step.description;
    copy.append(strong, desc);
    main.append(idx, copy);

    const meta = document.createElement("div");
    meta.className = "onboarding-step-meta";
    const pill = document.createElement("span");
    pill.className = `status-pill${step.done ? " status-pill-ok" : ""}`;
    pill.textContent = step.statusText;
    const action = document.createElement("button");
    action.type = "button";
    action.className = step.done ? "small-button" : "small-button primary-button";
    action.textContent = step.actionLabel;
    action.addEventListener("click", step.onAction);
    meta.append(pill, action);

    li.append(main, meta);
    list.append(li);
  });
}

function buildCommandPaletteItems(query) {
  const text = String(query ?? "").trim().toLowerCase();
  const navMatches = CONSOLE_COMMANDS.filter((item) => {
    if (!text) return true;
    const haystack = `${item.label} ${item.section} ${item.keywords ?? ""} ${item.route}`.toLowerCase();
    return haystack.includes(text);
  }).map((item) => ({
    id: item.id,
    label: item.label,
    sublabel: item.route,
    section: item.section,
    route: item.route,
    focusSelector: item.focusSelector || "",
  }));

  if (!text) return navMatches;

  const fieldMatches = SETTINGS_FIELD_INDEX.filter(
    (entry) =>
      entry[0].toLowerCase().includes(text) ||
      entry[2].toLowerCase().includes(text),
  )
    .slice(0, 12)
    .map((entry) => ({
      id: `field-${entry[1]}`,
      label: entry[2],
      sublabel: entry[0],
      section: purposeLabel(purposeForConfigPath(entry[0])),
      fieldItem: {
        id: entry[1],
        path: entry[0],
        label: entry[2],
        group: entry[3],
      },
    }));

  return [...navMatches, ...fieldMatches].slice(0, 24);
}

function renderCommandPalette(query = taskState.commandPalette.query) {
  const list = elements.commandPaletteList;
  if (!list) return;
  const palette = taskState.commandPalette;
  palette.query = String(query ?? "");
  palette.items = buildCommandPaletteItems(palette.query);
  if (palette.selectedIndex >= palette.items.length) {
    palette.selectedIndex = Math.max(0, palette.items.length - 1);
  }
  if (palette.selectedIndex < 0) palette.selectedIndex = 0;

  list.replaceChildren();
  if (!palette.items.length) {
    elements.commandPaletteInput?.removeAttribute?.("aria-activedescendant");
    const empty = document.createElement("p");
    empty.className = "field-note";
    empty.textContent = "没有匹配的页面或设置字段；换个关键词试试。";
    list.append(empty);
    return;
  }

  palette.items.forEach((item, index) => {
    const selected = index === palette.selectedIndex;
    const optionId = `cmd-option-${index}`;
    const button = document.createElement("button");
    button.id = optionId;
    button.type = "button";
    button.className = `cmd-item${selected ? " is-selected" : ""}`;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.dataset.cmdIndex = String(index);

    const copy = document.createElement("span");
    const strong = document.createElement("strong");
    strong.textContent = item.label;
    copy.append(strong);
    if (item.sublabel) {
      const small = document.createElement("small");
      small.textContent = item.sublabel;
      copy.append(small);
    }
    const section = document.createElement("span");
    section.className = "cmd-section";
    section.textContent = item.section;

    button.append(copy, section);
    button.addEventListener("click", () => executeCommandPaletteItem(item));
    list.append(button);
  });
  if (elements.commandPaletteInput) {
    elements.commandPaletteInput.setAttribute(
      "aria-expanded",
      palette.open ? "true" : "false",
    );
    elements.commandPaletteInput.setAttribute(
      "aria-activedescendant",
      `cmd-option-${palette.selectedIndex}`,
    );
  }
}

function openCommandPalette() {
  const dialog = elements.commandPaletteDialog;
  if (!dialog) return;
  const palette = taskState.commandPalette;
  palette.returnFocus = document.activeElement ?? null;
  palette.open = true;
  palette.selectedIndex = 0;
  if (elements.commandPaletteInput) {
    elements.commandPaletteInput.value = "";
    elements.commandPaletteInput.setAttribute("aria-expanded", "true");
  }
  renderCommandPalette("");
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
        dialog.hidden = false;
      }
    }
  } else {
    dialog.setAttribute("open", "");
    dialog.hidden = false;
  }
  elements.commandPaletteInput?.focus?.();
}

function closeCommandPalette({ restoreFocus = true } = {}) {
  const dialog = elements.commandPaletteDialog;
  const palette = taskState.commandPalette;
  palette.open = false;
  if (elements.commandPaletteInput) {
    elements.commandPaletteInput.setAttribute("aria-expanded", "false");
    elements.commandPaletteInput.removeAttribute("aria-activedescendant");
  }
  if (dialog) {
    if (typeof dialog.close === "function" && dialog.open) {
      try {
        dialog.close();
      } catch {
        dialog.removeAttribute("open");
      }
    } else {
      dialog.removeAttribute("open");
    }
  }
  if (restoreFocus && typeof palette.returnFocus?.focus === "function") {
    palette.returnFocus.focus();
  }
  palette.returnFocus = null;
}

function executeCommandPaletteItem(item) {
  if (!item) return;
  closeCommandPalette({ restoreFocus: false });
  if (item.fieldItem) {
    activateSettingsSearchResult(item.fieldItem);
    return;
  }
  if (item.route) {
    navigateAndFocus(item.route, item.focusSelector || "");
  }
}

function handleGlobalKeydown(event) {
  const key = String(event?.key ?? "");
  if ((event?.ctrlKey || event?.metaKey) && key.toLowerCase() === "k") {
    event.preventDefault();
    if (taskState.commandPalette.open) closeCommandPalette();
    else openCommandPalette();
    return;
  }
  if (key === "Escape" && taskState.commandPalette.open) {
    event.preventDefault();
    closeCommandPalette();
    return;
  }
  handleDrawerKeydown(event);
}

async function bootAuthenticatedData() {
  if (!state.token) {
    taskState.bootPending = false;
    showTokenProblem();
    renderOnboarding();
    return false;
  }
  clearTokenProblem();
  const statusLoaded = await loadStatus();
  if (!statusLoaded && state.authInvalid) {
    taskState.bootPending = false;
    return false;
  }
  taskState.bootPending = false;
  await Promise.allSettled([loadRuntime(), loadSettings(), loadBridgeStatus()]);
  taskState.runLoaded = true;
  renderOnboarding();
  renderGlobalBanners();
  renderNavBadges();
  renderDraftBar();
  loadPageData(taskState.route);
  return true;
}

async function submitManualTokenLogin() {
  const candidate = String(elements.tokenManualInput?.value ?? "").trim();
  if (elements.tokenManualInput) elements.tokenManualInput.value = "";
  if (!candidate) {
    showToast("请先粘贴控制台启动终端打印的 token。", "error");
    elements.tokenManualInput?.focus?.();
    return;
  }
  storeConsoleToken(candidate);
  state.token = candidate;
  state.authInvalid = false;
  setBusy(elements.tokenManualSubmit, true);
  try {
    const ok = await bootAuthenticatedData();
    if (ok) showToast("已连接到本地控制台。");
  } finally {
    setBusy(elements.tokenManualSubmit, false);
  }
}

function placeConfigForm(route) {
  const form = elements.configForm;
  if (!form || !route) return;
  let host = null;
  let purpose = "";
  let showAll = false;
  if (route.page === "connections-config") {
    host = taskElements.connectionConfigFormHost;
    purpose = "connection";
  } else if (route.page === "config-editor") {
    host = taskElements.purposeConfigFormHost;
    purpose = ROBOT_PURPOSES.includes(route.params?.purpose)
      ? route.params.purpose
      : "model";
  } else if (route.page === "config-review") {
    host = taskElements.reviewFormHost;
    showAll = true;
  }
  if (!host) return;
  if (form.parentElement !== host) host.append(form);
  for (const fieldset of form.querySelectorAll("fieldset")) {
    const resolved = fieldsetPurpose(fieldset);
    if (!fieldset.dataset.purpose && resolved) {
      fieldset.dataset.purpose = resolved;
    }
    fieldset.hidden = showAll ? false : (fieldset.dataset.purpose || resolved) !== purpose;
  }
  if (elements.settingsAdvanced) {
    elements.settingsAdvanced.hidden = !(showAll || purpose === "space");
  }
  if (taskElements.settingsGroupNav) {
    taskElements.settingsGroupNav.hidden = !showAll;
  }
  if (taskElements.settingsSectionLabel) {
    taskElements.settingsSectionLabel.hidden = !showAll;
  }
  if (elements.settingsGroupHint) {
    elements.settingsGroupHint.hidden = !showAll;
  }
  if (elements.formReviewLink) {
    elements.formReviewLink.hidden = showAll;
  }
  if (showAll) applySettingsGroup(state.settingsGroup);
}

function routeTo(path, { replace = false } = {}) {
  const target = path || "#/home";
  if (window.location.hash === target) {
    applyRoute();
    return;
  }
  if (replace) {
    window.history.replaceState(null, "", target);
    applyRoute();
  } else {
    window.location.hash = target;
  }
}

function focusPageHeading(root, pageName = "") {
  const visiblePage = visibleTaskPageForRoute({ page: pageName });
  const activePage = visiblePage
    ? root?.querySelector(`[data-task-page="${String(visiblePage)}"]`)
    : null;
  const heading =
    activePage?.querySelector(".workspace-head h2, .pane-head h3") ??
    root?.querySelector(".workspace-head h2");
  if (!heading || typeof heading.focus !== "function") return;
  heading.setAttribute("tabindex", "-1");
  heading.focus({ preventScroll: true });
}

function restorePagePosition(route) {
  const restore = taskState.pendingRestore;
  if (!restore || restore.page !== route.page) return;
  taskState.pendingRestore = null;
  const root = taskElements.roots[route.root];
  const run = () => {
    if (root) root.scrollTop = restore.scrollTop ?? 0;
    if (restore.focusId) {
      const scope = root || document;
      const nodes =
        typeof scope.querySelectorAll === "function"
          ? scope.querySelectorAll("[data-record-id],[data-object-id],[data-context-id]")
          : [];
      const target = [...nodes].find(
        (node) =>
          node.dataset.recordId === restore.focusId ||
          node.dataset.objectId === restore.focusId ||
          node.dataset.contextId === restore.focusId,
      );
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
      }
    }
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else run();
}

function syncObjectsDetailSubtabHref(route = taskState.route) {
  const link = document.querySelector('.subtab-link[data-subtab="objects-detail"]');
  if (!link) return;
  const routeObjectId =
    route?.page === "objects-detail" ? String(route.params?.objectId ?? "") : "";
  const routeKind =
    route?.page === "objects-detail"
      ? (route.params?.kind === "group" ? "group" : "person")
      : taskState.objectDetail.kind;
  const objectId = routeObjectId || taskState.objectDetail.objectId;
  link.href = objectId
    ? buildPath({
        root: "objects",
        page: "objects-detail",
        params: { kind: routeObjectId ? routeKind : taskState.objectDetail.kind, objectId },
      })
    : "#/objects";
}

function syncTaskSubnav(route) {
  syncObjectsDetailSubtabHref(route);
  const activeSubtab = SUBTAB_BY_PAGE[route.page] ?? "";
  for (const link of document.querySelectorAll(".subtab-link[data-subtab]")) {
    const active = Boolean(activeSubtab) && link.dataset.subtab === activeSubtab;
    link.classList.toggle("is-active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (taskElements.purposeNav) {
    const activePurpose =
      route.page === "config-editor"
        ? (ROBOT_PURPOSES.includes(route.params?.purpose) ? route.params.purpose : "model")
        : "";
    for (const button of taskElements.purposeNav.querySelectorAll("[data-purpose]")) {
      const active = Boolean(activePurpose) && button.dataset.purpose === activePurpose;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }
}

function syncMasterDetailState(route) {
  if (elements.bridgePanel) {
    const connectionOpen = route.page === "connections-detail";
    elements.bridgePanel.classList.toggle("is-detail-open", connectionOpen);
    if (taskElements.connectionDetailBackButton) {
      taskElements.connectionDetailBackButton.hidden = !connectionOpen;
    }
    const selectedId = connectionOpen ? String(route.params?.connectionId ?? "") : "";
    if (elements.bridgeStatusList && typeof elements.bridgeStatusList.querySelectorAll === "function") {
      for (const item of elements.bridgeStatusList.querySelectorAll("[data-connection-id]")) {
        item.classList.toggle("is-selected", Boolean(selectedId) && item.dataset.connectionId === selectedId);
      }
    }
  }
  if (taskElements.objectsMasterDetail) {
    const objectsDetailOpen =
      route.page === "objects-detail" ||
      route.page === "objects-memory" ||
      route.page === "objects-profile";
    taskElements.objectsMasterDetail.classList.toggle("is-detail-open", objectsDetailOpen);
  }
  if (taskElements.objectDetailBackButton) {
    const activeObjectId =
      route.page === "objects-detail"
        ? String(route.params?.objectId ?? "")
        : taskState.objectDetail.objectId;
    taskElements.objectDetailBackButton.hidden =
      route.page === "objects-directory" || !activeObjectId;
  }
}

function resetConnectionDetailPlaceholder() {
  setInlineError(taskElements.connectionDetailError, "");
  setNodeText(taskElements.connectionDetailTitle, "选择左侧实例查看详情");
  if (taskElements.connectionDetailBody) {
    const note = document.createElement("p");
    note.className = "field-note";
    note.textContent =
      "从左侧选择一个实例以查看连接状态、账号核验、当前 owner、能力证据并执行启动、停止或切换。";
    taskElements.connectionDetailBody.replaceChildren(note);
  }
  if (taskElements.connectionDetailActions) {
    taskElements.connectionDetailActions.replaceChildren();
    for (const old of taskElements.connectionDetailActions.parentElement?.querySelectorAll(".connection-detail-note") ?? []) {
      old.remove();
    }
  }
}

function applyRoute() {
  const raw = window.location.hash || "#/home";
  if (raw === "#mainContent") {
    document.getElementById("mainContent")?.focus?.();
    if (taskState.route) {
      window.history.replaceState(null, "", buildPath(taskState.route));
    }
    return;
  }
  const route = parseRoute(raw);
  const canonical = buildPath(route);
  if (raw !== canonical) {
    window.history.replaceState(null, "", canonical);
  }
  if (drawerIsOpen()) closeDrawer({ restoreFocus: false });
  const previousRoute = taskState.route;
  if (
    route.page === "config-review" &&
    previousRoute &&
    previousRoute.page !== "config-review"
  ) {
    taskState.reviewReturnHash = buildPath(previousRoute);
  }
  taskState.route = route;
  taskState.routeSerial += 1;
  const root = taskElements.roots[route.root];
  if (!root) return;
  const visiblePage = visibleTaskPageForRoute(route);
  for (const page of taskElements.pages) {
    const active = page.dataset.taskPage === visiblePage;
    page.hidden = !active;
    page.classList.toggle("is-active", active);
  }
  for (const key of ROOT_KEYS) {
    const node = taskElements.roots[key];
    if (!node) continue;
    const active = key === route.root;
    node.hidden = !active;
    node.classList.toggle("is-active", active);
    const button = document.querySelector(`#nav-${key}`);
    if (!button) continue;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  let title = PAGE_TITLES[route.page] ?? ROOT_TITLES[route.root];
  let subtitle = TOPBAR_SUBTITLES[route.page] ?? "";
  if (route.page === "config-editor") {
    const purpose = ROBOT_PURPOSES.includes(route.params?.purpose)
      ? route.params.purpose
      : "model";
    title = `配置 · ${PURPOSE_META[purpose].title}`;
    subtitle = PURPOSE_META[purpose].description;
  }
  setNodeText(elements.viewTitle, title);
  setNodeText(elements.topbarSubtitle, subtitle);
  document.title = `${title} · bot-clotho 本地控制台`;
  if (document.body?.dataset) {
    document.body.dataset.taskRoot = route.root;
    document.body.dataset.taskPage = route.page;
  }
  syncTaskSubnav(route);
  syncMasterDetailState(route);
  placeConfigForm(route);
  loadPageData(route);
  renderDraftBar();
  const pendingFocus = taskState.pendingFocus;
  taskState.pendingFocus = null;
  const restoring = taskState.pendingRestore?.page === route.page;
  if (!restoring && !pendingFocus && root) {
    root.scrollTop = 0;
  }
  restorePagePosition(route);
  if (pendingFocus) {
    const runFocus = () => {
      if (pendingFocus.openAdvanced && elements.settingsAdvanced) {
        elements.settingsAdvanced.open = true;
      }
      goToSection(pendingFocus.selector, Boolean(pendingFocus.announce), {
        allowRoute: false,
      });
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(runFocus);
    } else {
      runFocus();
    }
  } else if (!restoring) {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => focusPageHeading(root, route.page));
    } else {
      focusPageHeading(root, route.page);
    }
  }
}

function loadPageData(route) {
  if (!route) return;
  if (taskState.bootPending) return;
  if (!state.token || state.authInvalid) return;
  switch (route.page) {
    case "home":
      if (!state.statusUpdatedAt) loadStatus();
      if (!taskState.runLoaded) {
        taskState.runLoaded = true;
        loadRuntime();
      }
      if (!state.bridgeStatus) loadBridgeStatus();
      renderOnboarding();
      break;
    case "connections-status":
      loadBridgeStatus();
      resetConnectionDetailPlaceholder();
      break;
    case "connections-config":
      if (!state.configLoaded) loadSettings();
      loadBridgeStatus();
      renderPurposeDraftBanner();
      break;
    case "connections-detail":
      if (!state.bridgeStatus) loadBridgeStatus();
      renderConnectionDetail(String(route.params?.connectionId ?? ""));
      break;
    case "activity-list":
      updateActivityContextNote();
      syncLedgerDirtyBadge();
      if (!state.ledger.lastLoadedAt && !state.ledger.pending) loadLedger("new");
      break;
    case "activity-detail":
      loadActivityDetail(String(route.params?.recordId ?? ""));
      break;
    case "objects-directory":
      if (!taskState.objects.loadedAt && !taskState.objects.pending) {
        loadConsole();
        loadObjects("new");
      }
      if (!taskState.objectDetail.objectId) {
        renderObjectDetailHeader();
      }
      break;
    case "objects-detail":
      loadConsole();
      if (!taskState.objects.loadedAt && !taskState.objects.pending) {
        loadObjects("new");
      }
      ensureObjectDetail(
        String(route.params?.kind ?? ""),
        String(route.params?.objectId ?? ""),
      );
      break;
    case "objects-memory":
      if (!taskState.objects.loadedAt && !taskState.objects.pending) {
        loadObjects("new");
      }
      prepareMemoryTarget();
      break;
    case "objects-profile":
      if (!taskState.objects.loadedAt && !taskState.objects.pending) {
        loadObjects("new");
      }
      renderProfileContextHint();
      renderProfile();
      renderProfileWrite();
      break;
    case "config-editor":
      if (!state.configLoaded) loadSettings();
      renderPurposePage(String(route.params?.purpose ?? "model"));
      break;
    case "config-review":
      if (!state.configLoaded) loadSettings();
      renderReviewPanel();
      break;
    case "tools-stickers":
      loadStickers();
      break;
    case "tools-qzone":
      if (!state.configLoaded) loadSettings();
      loadQzoneCommentsStatus();
      break;
    case "maintenance-diagnostics":
      loadDiagnosticsPage();
      break;
    case "maintenance-debug":
      loadDebugStatus();
      break;
    case "maintenance-backup":
      loadBackups();
      break;
    default:
      break;
  }
}

function renderConnectionsContext() {
  const host = taskElements.connectionsContext;
  if (!host) return;
  const view = bridgeStatusView(state.bridgeStatus);
  if (!view.available) {
    setNodeText(host, `连接接口不可用：${view.globalError || "服务端未返回运行状态"}`);
    return;
  }
  const rows = Array.isArray(view.rows) ? view.rows : [];
  const running = rows.filter((row) => row.running).length;
  const ready = rows.filter((row) => row.ready).length;
  setNodeText(
    host,
    `已返回 ${rows.length} 个实例：运行 ${running} 个，就绪 ${ready} 个。配置、运行与核验分开；保存配置不等于启用或启动。` +
      (view.requiresRestart ? " 配置变更需要重启后生效。" : ""),
  );
}

function savedExpectedAccountId(instanceId) {
  const bridges = state.settingsBaseline?.bridges ?? state.config?.bridges ?? {};
  const instances = Array.isArray(bridges.instances) ? bridges.instances : [];
  const found = instances.find((instance) => instance.instanceId === instanceId);
  return String(
    found?.verification?.expectedAccountId ??
      found?.accountBinding?.botAccountId ??
      "",
  ).trim();
}

function factLine(term, value) {
  const line = document.createElement("p");
  line.className = "bridge-fact";
  const strong = document.createElement("span");
  strong.className = "bridge-fact-label";
  strong.textContent = term;
  const span = document.createElement("span");
  span.className = "bridge-fact-value";
  span.textContent = value;
  line.append(strong, span);
  return line;
}

function renderConnectionDetail(instanceId) {
  const body = taskElements.connectionDetailBody;
  if (!body) return;
  body.replaceChildren();
  setInlineError(taskElements.connectionDetailError, "");
  const view = bridgeStatusView(state.bridgeStatus);
  const row = (view.rows ?? []).find((item) => item.instanceId === instanceId);
  setNodeText(
    taskElements.connectionDetailTitle,
    instanceId ? `实例 ${instanceId}` : "未指定实例",
  );
  if (!instanceId) {
    setInlineError(taskElements.connectionDetailError, "缺少实例 ID，无法查看详情。");
    return;
  }
  if (!view.available) {
    setInlineError(
      taskElements.connectionDetailError,
      `连接运行状态不可用：${view.globalError || "未返回可用状态"}`,
    );
  }
  if (!row) {
    body.append(
      factLine("实例", instanceId),
      factLine("运行状态", view.available ? "服务端未返回该实例" : "未知（状态不可用）"),
      factLine("说明", "配置中的声明不等于已启用；保存后需按启动动作单独确认。"),
    );
    if (taskElements.connectionDetailActions) {
      taskElements.connectionDetailActions.replaceChildren();
    }
    return;
  }
  const connected =
    row.transportConnected === true
      ? "已连接"
      : row.transportConnected === false
        ? "未连接"
        : "未知（服务端未返回）";
  const ready = row.ready === true ? "已就绪" : row.running ? "运行中，未就绪" : "未运行";
  const verified = row.accountMismatch
    ? `不一致（期望 ${row.expectedId || "未设置"}，实际 ${row.observedId || "未知"}）`
    : row.accountVerified === true
      ? "已核验"
      : row.accountVerification
        ? safeServerText(String(row.accountVerification))
        : "未知";
  const ownerLabel =
    row.owner === true ? "本实例持有" : row.owner === false ? "非当前持有者" : "未知";
  body.append(
    factLine("平台模块", `${row.moduleId || "未声明"}（${row.label || "未返回显示名"}）`),
    factLine("配置声明", row.declaredEnabled ? "声明启用" : "声明关闭（默认）"),
    factLine("连接", connected),
    factLine("账号核验", verified),
    factLine("运行状态", ready),
    factLine("当前 owner", ownerLabel),
    factLine("服务端状态", row.state || "未返回"),
    factLine("防重复 fencing", row.fenced ? "已 fencing" : "未返回"),
  );
  if (row.errorText) {
    const errorLine = document.createElement("p");
    errorLine.className = "field-note is-danger";
    errorLine.textContent = `最后错误：${safeServerText(row.errorText)}`;
    body.append(errorLine);
  }
  for (const line of row.capabilityLines ?? []) {
    const summary =
      typeof line === "string"
        ? line
        : typeof line?.line === "string"
          ? line.line
          : String(line ?? "");
    const evidence = line?.evidenceText
      ? ` · 证据 ${safeServerText(line.evidenceText, "")}`
      : "";
    body.append(factLine("能力", `${safeServerText(summary, "未知")}${evidence}`));
  }
  const outcome = bridgeActionResults.get(instanceId);
  if (outcome?.message) {
    const feedback = document.createElement("p");
    feedback.className = `field-note${outcome.tone === "danger" ? " is-danger" : ""}`;
    feedback.setAttribute("role", "status");
    feedback.textContent = outcome.message;
    body.append(feedback);
  }
  const actions = taskElements.connectionDetailActions;
  if (actions) {
    actions.replaceChildren();
    const start = document.createElement("button");
    start.type = "button";
    start.className = "secondary-button";
    start.textContent = "启动";
    start.disabled = Boolean(outcome?.pending) || !row.managementAvailable || row.running;
    start.addEventListener("click", () => actOnConnection(instanceId, "start"));
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "secondary-button";
    stop.textContent = "停止";
    stop.disabled = Boolean(outcome?.pending) || !row.managementAvailable || !row.running;
    stop.addEventListener("click", () => actOnConnection(instanceId, "stop"));
    const expected = savedExpectedAccountId(instanceId);
    const switchButton = document.createElement("button");
    switchButton.type = "button";
    switchButton.className = "secondary-button";
    switchButton.textContent = "切换到此实例";
    switchButton.disabled = Boolean(outcome?.pending) || !row.managementAvailable || !expected;
    switchButton.title = expected
      ? `已保存期望账号 ${expected}`
      : "已保存配置缺少期望账号，无法切换投递方";
    switchButton.addEventListener("click", () => actOnConnection(instanceId, "switch"));
    start.dataset.connectionAction = "start";
    stop.dataset.connectionAction = "stop";
    switchButton.dataset.connectionAction = "switch";
    actions.append(start, stop, switchButton);
    for (const old of actions.parentElement?.querySelectorAll(".connection-detail-note") ??
      []) {
      old.remove();
    }
    const note = document.createElement("p");
    note.className = "field-note connection-detail-note";
    note.textContent =
      "启动/停止/切换沿用原确认与回执；动作成功只表示服务端受理，不等于账号已核验或 ready。";
    insertAfter(note, actions);
  }
}

async function actOnConnection(instanceId, action) {
  const trigger = document.activeElement;
  const request = runBridgeAction(instanceId, action);
  renderConnectionDetail(instanceId);
  await request;
  renderConnectionDetail(instanceId);
  const route = taskState.route;
  if (
    route?.page === "connections-detail" &&
    String(route.params?.connectionId ?? "") === instanceId &&
    (document.activeElement === trigger || document.activeElement === document.body)
  ) {
    const replacement = taskElements.connectionDetailActions?.querySelector(
      `[data-connection-action="${action}"]`,
    );
    if (replacement && !replacement.disabled) replacement.focus();
    else focusPageHeading(taskElements.roots.connections, "connections-detail");
  }
}

function updateActivityContextNote() {
  const note = taskElements.activityContextNote;
  const context = taskState.activityScopeSuppressed ? null : taskState.selectedContext;
  const canReturn = Boolean(taskState.objectDetail.objectId);
  const applied = state.ledger.applied;
  const hasFilterScope = Boolean(
    applied?.routeId ||
      applied?.userId ||
      applied?.from ||
      applied?.to ||
      elements.ledgerRouteId?.value?.trim() ||
      elements.ledgerUserId?.value?.trim(),
  );
  if (taskElements.activityContextActions) {
    taskElements.activityContextActions.hidden = !context && !canReturn && !hasFilterScope;
  }
  if (taskElements.activityReturnToObjectButton) {
    taskElements.activityReturnToObjectButton.hidden = !canReturn;
  }
  if (taskElements.activityOpenMemoryButton) {
    taskElements.activityOpenMemoryButton.hidden = !context;
    taskElements.activityOpenMemoryButton.disabled = !context?.scopeKey;
  }
  if (taskElements.activityClearScopeButton) {
    taskElements.activityClearScopeButton.hidden = !context && !hasFilterScope;
  }
  if (!note) return;
  const prefix = context
    ? `来自对象详情：${safeServerText(String(context.displayLabel || context.contextId))}。`
    : "";
  if (!applied) {
    setNodeText(note, `${prefix}正在查看：全部已授权活动（尚未执行查询）。`);
    return;
  }
  setNodeText(
    note,
    `${prefix}已应用条件：${ledgerConditionsLabel(applied)}。导出和翻页都基于这组条件；详情每次重新授权读取。`,
  );
}

function clearActivityScope() {
  taskState.activityScopeSuppressed = true;
  if (elements.ledgerRouteId) elements.ledgerRouteId.value = "";
  if (elements.ledgerUserId) elements.ledgerUserId.value = "";
  if (elements.ledgerFrom) elements.ledgerFrom.value = "";
  if (elements.ledgerTo) elements.ledgerTo.value = "";
  syncLedgerDirtyBadge();
  updateActivityContextNote();
  loadLedger("new", { notify: true });
}

function openActivityDetail(recordId) {
  if (!recordId) return;
  const root = taskElements.roots.activity;
  taskState.activityReturn = {
    scrollTop: root ? root.scrollTop : 0,
    recordId,
  };
  routeTo(
    buildPath({ root: "activity", page: "activity-detail", params: { recordId } }),
  );
}

function returnToActivityList() {
  const back = taskState.activityReturn;
  taskState.pendingRestore = back
    ? {
        page: "activity-list",
        root: "activity",
        scrollTop: back.scrollTop,
        focusId: back.recordId,
      }
    : null;
  routeTo("#/activity");
}

async function loadActivityDetail(recordId) {
  const detail = taskState.activityDetail;
  if (!recordId) return;
  if (detail.pending && detail.recordId === recordId) return;
  if (detail.recordId !== recordId) {
    detail.payload = null;
    detail.error = "";
  }
  detail.recordId = recordId;
  detail.pending = true;
  detail.seq += 1;
  const seq = detail.seq;
  detail.error = "";
  renderActivityDetail();
  try {
    const payload = await requestJson(
      `/api/console/activity/${encodeURIComponent(recordId)}`,
    );
    if (seq !== detail.seq) return;
    detail.payload = payload?.item ?? payload?.data?.item ?? null;
    detail.error = detail.payload ? "" : "服务端未返回可展示的活动记录。";
  } catch (error) {
    if (seq !== detail.seq) return;
    detail.payload = null;
    detail.error = getErrorMessage(error);
  } finally {
    if (seq === detail.seq) {
      detail.pending = false;
      renderActivityDetail();
    }
  }
}

function renderDeliveryTable(deliveries) {
  const wrapper = document.createElement("div");
  wrapper.className = "table-wrap timeline-deliveries";
  const table = document.createElement("table");
  table.className = "data-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["投递", "类型", "状态", "尝试", "错误码"]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);
  const body = document.createElement("tbody");
  for (const delivery of deliveries) {
    const row = document.createElement("tr");
    const attempts = Array.isArray(delivery.attempts) ? delivery.attempts : [];
    const attemptText = attempts
      .map(
        (attempt) =>
          `第${attempt.attemptNo ?? "?"}次 ${attempt.status ?? "未知"}${attempt.errorCode ? `（${attempt.errorCode}）` : ""}`,
      )
      .join("；");
    for (const value of [
      delivery.id ?? "未返回",
      delivery.kind ?? "未返回",
      delivery.status ?? "未返回",
      attemptText || "未返回尝试",
      attempts.map((attempt) => attempt.errorCode).filter(Boolean).join("；") || "—",
    ]) {
      const cell = document.createElement("td");
      cell.textContent = safeServerText(String(value));
      row.append(cell);
    }
    body.append(row);
  }
  table.append(head, body);
  wrapper.append(table);
  return wrapper;
}

function renderActivityDetail() {
  const body = taskElements.activityDetailBody;
  if (!body) return;
  const detail = taskState.activityDetail;
  setInlineError(taskElements.activityDetailError, detail.error ?? "");
  if (detail.pending && !detail.payload) {
    body.replaceChildren(
      createEmptyState(
        "正在读取活动详情",
        "详情需要重新向后端授权并读取，不能只依赖列表缓存。",
      ),
    );
    return;
  }
  if (!detail.payload) {
    body.replaceChildren(
      createEmptyState("无法显示活动详情", detail.error || "服务端未返回该记录。"),
    );
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "secondary-button";
    retry.textContent = "重试同一详情请求";
    retry.addEventListener("click", () => loadActivityDetail(detail.recordId));
    body.append(retry);
    return;
  }
  const item = detail.payload;
  const meta = document.createElement("div");
  meta.className = "timeline-detail-meta";
  const facts = [
    ["记录 ID", item.recordId ?? detail.recordId],
    ["路线 routeId", item.routeId ?? "未返回"],
    ["用户 userId", item.userId ?? "未返回"],
    ["时间", item.occurredAt ? String(item.occurredAt) : "未返回"],
    ["角色", item.role ?? "未返回"],
    ["来源", item.source ?? "未返回"],
    ["来源状态", item.sourceStatus ?? "未返回"],
    ["撤回", item.retracted ? "已撤回（正文不可用）" : "未撤回"],
  ];
  for (const [term, value] of facts) {
    meta.append(factLine(term, safeServerText(String(value))));
  }
  const bodyBlock = document.createElement("div");
  bodyBlock.className = "timeline-detail-body";
  if (item.retracted) {
    bodyBlock.textContent = "已撤回：服务端不返回正文，原始 audit 也不用于复活正文。";
  } else if (item.body === null || item.body === undefined || item.body === "") {
    bodyBlock.textContent = "正文不可用（可能为墓碑或未保留正文）。";
  } else {
    const pre = document.createElement("pre");
    pre.textContent = safeServerText(String(item.body));
    bodyBlock.append(pre);
  }
  const deliveryTitle = document.createElement("h4");
  deliveryTitle.textContent = "投递与尝试（白名单字段）";
  const deliveryHost = document.createElement("div");
  if (Array.isArray(item.deliveries)) {
    if (item.deliveries.length) deliveryHost.append(renderDeliveryTable(item.deliveries));
    else deliveryHost.append(createEmptyState("没有投递记录", "该活动没有返回投递明细。"));
  } else {
    deliveryHost.append(
      createEmptyState("未返回投递明细", "服务端未提供 deliveries 字段。"),
    );
  }
  const note = document.createElement("p");
  note.className = "field-note";
  note.textContent =
    "详情请求每次都会重新做授权与读取；列表缓存不能替代这次请求。投递 unknown 不会被重放。";
  body.replaceChildren(meta, bodyBlock, deliveryTitle, deliveryHost, note);
}

async function loadPersonaEffective() {
  const snapshot = taskState.personaEffective;
  snapshot.seq += 1;
  snapshot.loading = true;
  snapshot.error = "";
  const seq = snapshot.seq;
  renderPersonaEffective();
  try {
    const payload = await requestJson("/api/console/persona");
    if (seq !== snapshot.seq) return;
    snapshot.payload = payload;
  } catch (error) {
    if (seq !== snapshot.seq) return;
    snapshot.payload = null;
    snapshot.error = getErrorMessage(error);
  } finally {
    if (seq === snapshot.seq) {
      snapshot.loading = false;
      renderPersonaEffective();
    }
  }
}

function renderPersonaEffective() {
  const host = taskElements.personaEffectiveHost;
  if (!host) return;
  const snapshot = taskState.personaEffective;
  host.replaceChildren();
  const title = document.createElement("h3");
  title.textContent = "当前生效人格（只读快照）";
  host.append(title);
  if (snapshot.loading && !snapshot.payload) {
    host.append(createEmptyState("正在读取", "来源以服务端实际加载结果为准。"));
    return;
  }
  if (snapshot.error) {
    host.append(
      createEmptyState(
        "无法读取生效人格",
        `${snapshot.error}；旧只读视图仍可查看来源列表，但不得据此推断当前 Prompt。`,
      ),
    );
    return;
  }
  const payload = snapshot.payload;
  if (!payload) return;
  if (payload.available === false) {
    host.append(createEmptyState("人格快照不可用", payload.reason || "服务端未返回原因。"));
    return;
  }
  host.append(
    factLine("名称", payload.name ?? "未返回"),
    factLine("来源", payload.source ?? "未返回"),
    factLine("包", payload.package ?? "未返回"),
    factLine("包是否加载", payload.packageLoaded ? "已加载" : "未返回或未加载"),
    factLine("配置版本", payload.configVersion ?? "未返回"),
  );
  const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
  if (warnings.length) {
    const list = document.createElement("ul");
    for (const warning of warnings) {
      const item = document.createElement("li");
      item.textContent = safeServerText(String(warning));
      list.append(item);
    }
    host.append(list);
  }
  if (payload.promptSummary) {
    const summary = document.createElement("pre");
    summary.className = "prompt-summary";
    summary.textContent = safeServerText(String(payload.promptSummary));
    host.append(summary);
  }
  const note = document.createElement("p");
  note.className = "field-note";
  note.textContent =
    "此快照只读；人格名称等持久字段在下方配置中编辑，保存不等于下一次对话立即生效。";
  host.append(note);
}

function renderProfile() {
  const snapshot = taskState.profile;
  setInlineError(taskElements.profileError, snapshot.error);
  const renderedHost = taskElements.profileRendered;
  const listNode = taskElements.profileList;
  if (renderedHost) renderedHost.replaceChildren();
  if (listNode) listNode.replaceChildren();
  if (!listNode) return;
  if (snapshot.loading) {
    setNodeText(taskElements.profileReason, "");
    listNode.append(
      createEmptyState("正在读取用户画像", "按主体键读取服务端当前可见的字段。"),
    );
    return;
  }
  if (snapshot.error) {
    setNodeText(taskElements.profileReason, "读取失败；未显示画像内容。");
    listNode.append(createEmptyState("无法读取用户画像", snapshot.error));
    return;
  }
  const payload = snapshot.payload;
  if (!payload) {
    setNodeText(taskElements.profileReason, "");
    listNode.append(
      createEmptyState(
        "尚未读取用户画像",
        "输入主体键并点击“读取画像”；写入请展开下方写入区并显式填写 rev。",
      ),
    );
    return;
  }
  const fields = Array.isArray(payload.fields)
    ? payload.fields.filter(isPlainObject)
    : [];
  const stale = Array.isArray(payload.snapshot?.staleFieldIds)
    ? payload.snapshot.staleFieldIds
    : [];
  const rendered =
    typeof payload.rendered === "string" ? payload.rendered.trim() : "";
  setNodeText(
    taskElements.profileReason,
    `主体键：${snapshot.subjectKey} · 字段 ${fields.length} 条${stale.length ? ` · 失效来源字段 ${stale.length} 条` : ""}。下方写入区可提交变更，写入需显式填写 rev。`,
  );
  if (rendered && renderedHost) {
    const block = document.createElement("pre");
    block.className = "prompt-summary";
    block.textContent = safeServerText(rendered, "");
    renderedHost.append(block);
  }
  if (!fields.length) {
    listNode.append(
      createEmptyState(
        "没有可显示的画像字段",
        stale.length
          ? "服务端返回的字段因来源失效或证据不足不可用。"
          : "该主体键当前没有可见画像字段。",
      ),
    );
    return;
  }
  for (const field of fields) {
    const entry = document.createElement("article");
    entry.className = "console-item";
    const title = document.createElement("strong");
    title.textContent = safeServerText(
      firstDefined(field.label, field.fieldKey, field.fieldId, "未命名字段"),
      "未命名字段",
    );
    entry.append(title);
    const meta = document.createElement("span");
    meta.className = "memory-badge";
    meta.textContent = `${safeServerText(field.kind ?? "未返回", "未返回")} · ${safeServerText(field.validity ?? "未返回", "未返回")}`;
    entry.append(meta);
    const identity = document.createElement("p");
    identity.className = "field-note profile-field-identity";
    identity.textContent = `fieldId：${safeServerText(field.fieldId ?? "未返回", "未返回")} · rev：${safeServerText(field.rev ?? "未返回", "未返回")}`;
    entry.append(identity);
    const value = document.createElement("p");
    value.textContent = safeServerText(field.value ?? "未返回", "未返回");
    entry.append(value);
    listNode.append(entry);
  }
}

async function loadProfile() {
  const snapshot = taskState.profile;
  const input = taskElements.profileSubjectKey;
  const subjectKey = String(input?.value ?? "").trim();
  snapshot.subjectKey = subjectKey;
  if (!subjectKey) {
    snapshot.error = "请输入主体键（例如 user:123）。";
    snapshot.payload = null;
    snapshot.loading = false;
    renderProfile();
    input?.focus?.();
    return;
  }
  if (snapshot.loading) return;
  snapshot.seq += 1;
  const seq = snapshot.seq;
  snapshot.loading = true;
  snapshot.error = "";
  snapshot.payload = null;
  setBusy(taskElements.profileReadButton, true);
  renderProfile();
  try {
    const payload = await requestJson(
      `/api/console/profiles?subjectKey=${encodeURIComponent(subjectKey)}`,
      { method: "GET" },
    );
    if (seq !== snapshot.seq) return;
    if (!isPlainObject(payload)) {
      throw new ApiError("用户画像返回格式无效。", 502, "BAD_PAYLOAD");
    }
    snapshot.payload = payload;
  } catch (error) {
    if (seq !== snapshot.seq) return;
    snapshot.payload = null;
    snapshot.error = getErrorMessage(error);
  } finally {
    if (seq === snapshot.seq) {
      snapshot.loading = false;
      setBusy(taskElements.profileReadButton, false);
      renderProfile();
    }
  }
}

const PROFILE_WRITE_ACTION_VALUES = new Set(["ingest", "correct", "forget"]);
const PROFILE_KIND_VALUES = new Set(["personal", "member", "group", "impression"]);
const PROFILE_CATEGORY_VALUES = new Set(["self_report", "observation", "impression"]);
const PROFILE_INTENT_VALUES = new Set([
  "confirm",
  "correct",
  "change",
  "wrong",
  "retract",
  "forget",
  "misattributed",
  "ambiguous",
]);
const PROFILE_RETRACT_INTENTS = new Set(["retract", "forget"]);

function renderProfileWrite() {
  const snapshot = taskState.profileWrite;
  setInlineError(taskElements.profileWriteError, snapshot.error);
  const resultNode = taskElements.profileWriteResult;
  if (resultNode) {
    resultNode.textContent = snapshot.notice;
    resultNode.hidden = !snapshot.notice;
  }
  const domAction = String(taskElements.profileAction?.value ?? "").trim();
  const action = PROFILE_WRITE_ACTION_VALUES.has(domAction)
    ? domAction
    : PROFILE_WRITE_ACTION_VALUES.has(snapshot.action)
      ? snapshot.action
      : "ingest";
  if (taskElements.profileIngestFields) {
    taskElements.profileIngestFields.hidden = action !== "ingest";
  }
  if (taskElements.profileTargetFields) {
    taskElements.profileTargetFields.hidden = action === "ingest";
  }
  if (taskElements.profileContentFields) {
    taskElements.profileContentFields.hidden = action === "forget";
  }
  if (taskElements.profileIntentField) {
    taskElements.profileIntentField.hidden = action !== "correct";
  }
  setBusy(taskElements.profileWriteSubmit, snapshot.busy);
  setBusy(taskElements.profileAction, snapshot.busy);
}

function buildProfileWritePayload() {
  const action = String(taskElements.profileAction?.value ?? "").trim();
  if (!PROFILE_WRITE_ACTION_VALUES.has(action)) {
    return { error: "请选择画像操作（ingest、correct 或 forget）。" };
  }
  const reason = String(taskElements.profileWriteReason?.value ?? "").trim();
  const label = String(taskElements.profileLabel?.value ?? "").trim();
  const value = String(taskElements.profileValue?.value ?? "").trim();
  if (action === "ingest") {
    const subjectKey = String(taskElements.profileSubjectKey?.value ?? "").trim();
    if (!subjectKey) {
      return { error: "请先在上方读取区填写主体键（例如 user:123）。" };
    }
    const kind = String(taskElements.profileKind?.value ?? "").trim();
    if (!PROFILE_KIND_VALUES.has(kind)) {
      return { error: "请选择有效的 kind。" };
    }
    const fieldKey = String(taskElements.profileFieldKey?.value ?? "").trim();
    if (!fieldKey) {
      return { error: "请填写 fieldKey。" };
    }
    const category = String(taskElements.profileCategory?.value ?? "").trim();
    if (!PROFILE_CATEGORY_VALUES.has(category)) {
      return { error: "请选择有效的 category。" };
    }
    const payload = { action, kind, subjectKey, fieldKey, category };
    if (label) payload.label = label;
    if (value) payload.value = value;
    if (reason) payload.reason = reason;
    return { payload };
  }
  const fieldId = String(taskElements.profileFieldId?.value ?? "").trim();
  if (!fieldId) {
    return { error: "请填写 fieldId（见画像列表中的 fieldId）。" };
  }
  const expectedRevRaw = String(taskElements.profileExpectedRev?.value ?? "").trim();
  const expectedRev = Number(expectedRevRaw);
  if (
    !/^\d+$/.test(expectedRevRaw) ||
    !Number.isSafeInteger(expectedRev) ||
    expectedRev < 1
  ) {
    return {
      error: "expectedRev 必须是正整数；请先读取画像，再按列表中的 rev 手动填写。",
    };
  }
  if (action === "forget") {
    const payload = { action, fieldId, expectedRev };
    if (reason) payload.reason = reason;
    return { payload };
  }
  const intent = String(taskElements.profileIntent?.value ?? "").trim();
  if (!PROFILE_INTENT_VALUES.has(intent)) {
    return { error: "请选择有效的 intent。" };
  }
  const payload = { action, fieldId, expectedRev, intent };
  if (label) payload.label = label;
  if (value) payload.value = value;
  if (reason) payload.reason = reason;
  return { payload };
}

function profileWriteConfirmation(payload) {
  if (payload.action === "forget") {
    return `确认遗忘画像字段？fieldId=${payload.fieldId} · expectedRev=${payload.expectedRev}。该操作会写入服务端画像。`;
  }
  if (
    payload.action === "correct" &&
    PROFILE_RETRACT_INTENTS.has(payload.intent)
  ) {
    return `确认撤回画像字段？fieldId=${payload.fieldId} · expectedRev=${payload.expectedRev} · intent=${payload.intent}。该操作会写入服务端画像。`;
  }
  return "";
}

function profileWriteResultText(payload) {
  const parts = ["outcome", "fieldId", "rev", "status"].map((key) => {
    const value = payload[key];
    const text =
      value === null || value === undefined || value === ""
        ? "未返回"
        : safeServerText(value, "未返回");
    return `${key}=${text}`;
  });
  return `写入结果：${parts.join(" · ")}。`;
}

async function submitProfileWrite() {
  const snapshot = taskState.profileWrite;
  if (snapshot.busy) return;
  const built = buildProfileWritePayload();
  if (built.error) {
    snapshot.error = built.error;
    snapshot.notice = "";
    renderProfileWrite();
    return;
  }
  const payload = built.payload;
  snapshot.action = payload.action;
  const confirmation = profileWriteConfirmation(payload);
  if (confirmation) {
    if (typeof window.confirm !== "function") {
      snapshot.error = "当前环境无法显示确认对话框，未提交画像变更。";
      snapshot.notice = "";
      renderProfileWrite();
      return;
    }
    if (!window.confirm(confirmation)) {
      snapshot.error = "";
      snapshot.notice = "已取消提交，未发送画像变更。";
      renderProfileWrite();
      return;
    }
  }
  snapshot.busy = true;
  snapshot.error = "";
  snapshot.notice = "";
  renderProfileWrite();
  try {
    const response = await requestJson("/api/console/profiles", {
      method: "POST",
      body: payload,
    });
    if (!isPlainObject(response)) {
      throw new ApiError("画像写入返回格式无效。", 502, "BAD_PAYLOAD");
    }
    snapshot.notice = profileWriteResultText(response);
    await loadProfile();
  } catch (error) {
    snapshot.notice = "";
    let message = getErrorMessage(error);
    if (error instanceof ApiError && error.status === 409) {
      message = `${message}（表单已保留；请重新读取画像核对最新 rev 后再提交。）`;
    }
    snapshot.error = message;
  } finally {
    snapshot.busy = false;
    renderProfileWrite();
  }
}

const PERSONA_DRAFT_EDIT_ACTIONS = new Set(["accept", "reject", "unknown", "edit"]);

function personaDraftText(value, fallback = "未返回") {
  if (value === undefined || value === null || value === "") return fallback;
  const text =
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
      ? String(value)
      : summarizeValue(value, fallback);
  return safeServerText(text, fallback);
}

function personaDraftErrorMessage(error) {
  let message = getErrorMessage(error);
  if (error instanceof ApiError && error.code) {
    const code = safeServerText(error.code, "");
    if (code && !message.includes(code)) message = `${message}（code=${code}）`;
  }
  return message;
}

function personaDraftFailureText(error) {
  let message = personaDraftErrorMessage(error);
  if (error instanceof ApiError && error.status === 409) {
    message += "（已保留当前输入与选择；请重新读取当前草稿核对最新版本后再提交，不会自动覆盖或重试。）";
  }
  return message;
}

function personaDraftResponseObject(payload, label) {
  if (!isPlainObject(payload)) {
    throw new ApiError(`${label}返回格式无效。`, 502, "BAD_PAYLOAD");
  }
  if (payload.ok === false) {
    const rawMessage = firstDefined(
      payload.message,
      typeof payload.error === "string" ? payload.error : "",
      `${label}失败。`,
    );
    const code =
      typeof payload.code === "string" && payload.code.trim()
        ? payload.code
        : "DRAFT_FAILED";
    throw new ApiError(safeServerText(rawMessage, `${label}失败。`), 400, code);
  }
  if (payload.ok !== true) {
    throw new ApiError(`${label}返回格式无效。`, 502, "BAD_PAYLOAD");
  }
  return payload;
}

function personaDraftObjectFromPayload(payload, label) {
  const object = personaDraftResponseObject(payload, label);
  if (
    typeof object.id !== "string" ||
    !object.id.trim() ||
    !Number.isSafeInteger(object.draftRev) ||
    object.draftRev < 1 ||
    !Array.isArray(object.fields)
  ) {
    throw new ApiError(`${label}返回格式无效。`, 502, "BAD_PAYLOAD");
  }
  return object;
}

function personaDraftListFromPayload(payload) {
  const object = personaDraftResponseObject(payload, "草稿列表");
  if (!Array.isArray(object.value)) {
    throw new ApiError("草稿列表返回格式无效。", 502, "BAD_PAYLOAD");
  }
  return object.value.filter(isPlainObject);
}

function personaDraftMaterialsFromPayload(payload) {
  const object = personaDraftResponseObject(payload, "草稿素材");
  if (!Array.isArray(object.value)) {
    throw new ApiError("草稿素材返回格式无效。", 502, "BAD_PAYLOAD");
  }
  return object.value.filter(isPlainObject);
}

function personaDraftResultText(label, payload, note = "") {
  const parts = [];
  for (const key of ["id", "draftId", "draftRev", "state", "contentHash"]) {
    const value = payload[key];
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${key}=${personaDraftText(value)}`);
  }
  const summary = parts.length ? parts.join(" · ") : "服务端已返回成功";
  return `${label}：${summary}。${note}`;
}

function parsePersonaDraftExpectedRev(input) {
  const raw = String(input?.value ?? "").trim();
  if (!/^\d+$/.test(raw)) {
    return {
      error: "expectedRev 必须是正整数；请重新读取草稿并按当前 draftRev 手动填写。",
    };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return {
      error: "expectedRev 必须是正整数；请重新读取草稿并按当前 draftRev 手动填写。",
    };
  }
  return { value };
}

function parsePersonaDraftExpectedVersion(input) {
  const raw = String(input?.value ?? "").trim();
  const error =
    "expectedVersion 必须是非负整数；新人格填 0，已有人格请按当前生效版本手动填写。";
  if (!/^\d+$/.test(raw)) return { error };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return { error };
  return { value };
}

function parsePersonaDraftPublishExpectedDraftRev(input) {
  const raw = String(input?.value ?? "").trim();
  if (!raw) return {};
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    return { error: "expectedDraftRev 必须是正整数；留空则不发送该字段。" };
  }
  return { value };
}

function buildPersonaDraftPublishPayload() {
  const snapshot = taskState.personaDrafts;
  const draftId = String(snapshot.selectedId ?? "").trim();
  if (!draftId) {
    return {
      error: "当前未选择草稿，请先从草稿列表选择要发布的草稿。",
    };
  }
  const expectedVersion = parsePersonaDraftExpectedVersion(
    taskElements.personaDraftPublishExpectedVersion,
  );
  if (expectedVersion.error) return { error: expectedVersion.error };
  const expectedDraftRev = parsePersonaDraftPublishExpectedDraftRev(
    taskElements.personaDraftPublishExpectedDraftRev,
  );
  if (expectedDraftRev.error) return { error: expectedDraftRev.error };
  const payload = { draftId, expectedVersion: expectedVersion.value };
  if (expectedDraftRev.value !== undefined) {
    payload.expectedDraftRev = expectedDraftRev.value;
  }
  return { draftId, payload };
}

function personaDraftPublishFromPayload(payload) {
  const object = personaDraftResponseObject(payload, "发布草稿");
  const valid =
    typeof object.personaId === "string" &&
    Boolean(object.personaId.trim()) &&
    typeof object.draftId === "string" &&
    Boolean(object.draftId.trim()) &&
    Number.isSafeInteger(object.packageRev) &&
    object.packageRev >= 1 &&
    Number.isSafeInteger(object.draftRev) &&
    object.draftRev >= 1 &&
    Number.isSafeInteger(object.previousVersion) &&
    object.previousVersion >= 0;
  if (!valid) {
    throw new ApiError("发布草稿返回格式无效。", 502, "BAD_PAYLOAD");
  }
  return object;
}

function personaDraftPublishResultText(payload) {
  const createdPersona =
    typeof payload.createdPersona === "boolean"
      ? payload.createdPersona
        ? "是"
        : "否"
      : "未返回";
  const parts = [
    `createdPersona=${createdPersona}`,
    `personaId=${personaDraftText(payload.personaId)}`,
    `packageId=${personaDraftText(payload.packageId)}`,
    `packageRev=${personaDraftText(payload.packageRev)}`,
    `previousVersion=${personaDraftText(payload.previousVersion)}`,
    `draftId=${personaDraftText(payload.draftId)}`,
    `draftRev=${personaDraftText(payload.draftRev)}`,
  ];
  return `草稿已发布：${parts.join(" · ")}。已发起当前生效人格与草稿列表刷新；发布不会自动执行其他操作，请以上方只读快照为准。`;
}

function setPersonaDraftResult(node, text) {
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
}

function personaDraftDetailText(draft) {
  const lines = [
    `id=${personaDraftText(draft.id)}`,
    `personaId=${personaDraftText(draft.personaId)}`,
    `baseRev=${personaDraftText(draft.baseRev)}`,
    `draftRev=${personaDraftText(draft.draftRev)}`,
    `state=${personaDraftText(draft.state)}`,
    `packageId=${personaDraftText(draft.packageId)}`,
    `createdAt=${personaDraftText(draft.createdAt)}`,
    `updatedAt=${personaDraftText(draft.updatedAt)}`,
  ];
  const fields = Array.isArray(draft.fields)
    ? draft.fields.filter(isPlainObject)
    : [];
  lines.push(`fields=${fields.length}`);
  if (!fields.length) {
    lines.push("（该草稿没有字段）");
    return lines.join("\n");
  }
  fields.forEach((field, index) => {
    const parts = [];
    const preferred = ["path", "value", "origin", "decision"];
    for (const key of preferred) {
      if (Object.prototype.hasOwnProperty.call(field, key)) {
        parts.push(`${key}=${personaDraftText(field[key], "未返回")}`);
      }
    }
    for (const key of Object.keys(field)) {
      if (preferred.includes(key)) continue;
      parts.push(`${key}=${personaDraftText(field[key], "未返回")}`);
    }
    lines.push(`[${index + 1}] ${parts.join(" · ")}`);
  });
  return lines.join("\n");
}

function renderPersonaDraftList() {
  const snapshot = taskState.personaDrafts;
  const listNode = taskElements.personaDraftList;
  setInlineError(taskElements.personaDraftListError, snapshot.listError);
  if (!listNode) return;
  listNode.replaceChildren();
  if (snapshot.listLoading) {
    setNodeText(taskElements.personaDraftListReason, "正在读取草稿列表…");
    listNode.append(
      createEmptyState(
        "正在读取人格草稿",
        "列表只返回摘要，不包含草稿正文。",
      ),
    );
    return;
  }
  if (snapshot.listError && !snapshot.listLoaded) {
    setNodeText(taskElements.personaDraftListReason, "读取失败；未显示草稿列表。");
    listNode.append(createEmptyState("无法读取人格草稿", snapshot.listError));
    return;
  }
  if (!snapshot.listLoaded) {
    setNodeText(taskElements.personaDraftListReason, "");
    listNode.append(
      createEmptyState(
        "尚未读取人格草稿",
        "展开本面板或点击“读取草稿列表”读取已有草稿；也可以在下方创建草稿。",
      ),
    );
    return;
  }
  if (!snapshot.items.length) {
    setNodeText(
      taskElements.personaDraftListReason,
      snapshot.listError ? "列表刷新失败，保留上一次成功结果（当前为空）。" : "当前没有人格草稿。",
    );
    listNode.append(
      createEmptyState(
        "没有草稿",
        "可在下方创建草稿；创建不会自动发布。",
      ),
    );
    return;
  }
  setNodeText(
    taskElements.personaDraftListReason,
    snapshot.listError
      ? "列表刷新失败，以下为上一次成功读取的草稿。"
      : snapshot.selectedId
        ? `已选择草稿：${safeServerText(snapshot.selectedId)}`
        : "",
  );
  for (const item of snapshot.items) {
    const draftId =
      typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
    const entry = document.createElement("article");
    entry.className = "console-item persona-draft-item";
    const header = document.createElement("div");
    header.className = "persona-draft-item-head";
    const title = document.createElement("strong");
    title.textContent = draftId ? safeServerText(draftId) : "（缺少草稿 ID）";
    const badge = document.createElement("span");
    badge.className = "persona-draft-badge";
    badge.textContent = personaDraftText(item.state, "状态未返回");
    header.append(title, badge);
    entry.append(header);
    const facts = document.createElement("p");
    facts.className = "persona-draft-facts";
    facts.textContent = [
      `personaId=${personaDraftText(item.personaId)}`,
      `baseRev=${personaDraftText(item.baseRev)}`,
      `draftRev=${personaDraftText(item.draftRev)}`,
      `updatedAt=${personaDraftText(item.updatedAt)}`,
    ].join(" · ");
    entry.append(facts);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary-button small-button";
    button.textContent =
      draftId && draftId === snapshot.selectedId
        ? "已选中（重新读取）"
        : "选择并读取详情/素材";
    if (draftId) {
      button.setAttribute(
        "aria-label",
        `选择草稿 ${safeServerText(draftId)} 并读取详情与素材`,
      );
      button.addEventListener("click", () => {
        selectPersonaDraft(draftId);
      });
    } else {
      button.disabled = true;
      button.setAttribute("aria-disabled", "true");
    }
    entry.append(button);
    listNode.append(entry);
  }
}

function renderPersonaDraftDetail() {
  const snapshot = taskState.personaDrafts;
  setInlineError(taskElements.personaDraftDetailError, snapshot.detailError);
  setInlineError(taskElements.personaDraftMaterialsError, snapshot.materialsError);
  const selectedId = snapshot.selectedId;
  setNodeText(
    taskElements.personaDraftDetailReason,
    selectedId ? `已选择草稿：${safeServerText(selectedId)}` : "",
  );
  const fieldsNode = taskElements.personaDraftFields;
  if (fieldsNode) {
    if (!selectedId) {
      fieldsNode.textContent = "尚未选择草稿。请先从上方草稿列表选择。";
    } else if (snapshot.detailLoading) {
      fieldsNode.textContent = "正在读取草稿详情…";
    } else if (snapshot.detailError) {
      fieldsNode.textContent = "读取失败；未显示草稿详情。";
    } else if (snapshot.detail) {
      fieldsNode.textContent = personaDraftDetailText(snapshot.detail);
    } else {
      fieldsNode.textContent = "尚未读取草稿详情。";
    }
  }
  const materialsNode = taskElements.personaDraftMaterials;
  if (!materialsNode) return;
  materialsNode.replaceChildren();
  if (!selectedId) {
    materialsNode.append(
      createEmptyState("尚未选择草稿", "从上方草稿列表选择后，会读取详情与素材。"),
    );
    return;
  }
  if (snapshot.materialsLoading) {
    materialsNode.append(
      createEmptyState("正在读取草稿素材", "素材正文只按所选草稿读取。"),
    );
    return;
  }
  if (snapshot.materialsError) {
    materialsNode.append(
      createEmptyState("无法读取草稿素材", snapshot.materialsError),
    );
    return;
  }
  if (!snapshot.materials.length) {
    materialsNode.append(
      createEmptyState("暂无素材", "该草稿没有返回素材内容。"),
    );
    return;
  }
  for (const material of snapshot.materials) {
    const entry = document.createElement("article");
    entry.className = "console-item persona-draft-material";
    const header = document.createElement("div");
    header.className = "persona-draft-item-head";
    const title = document.createElement("strong");
    title.textContent = personaDraftText(material.id, "（素材缺少 ID）");
    const kind = document.createElement("span");
    kind.className = "persona-draft-badge";
    kind.textContent = personaDraftText(material.kind, "kind 未返回");
    header.append(title, kind);
    entry.append(header);
    const content = document.createElement("pre");
    content.className = "persona-draft-material-content";
    content.textContent = safeServerText(material.content, "（空素材）");
    entry.append(content);
    const createdAt = document.createElement("p");
    createdAt.className = "persona-draft-facts";
    createdAt.textContent = `createdAt=${personaDraftText(material.createdAt)}`;
    entry.append(createdAt);
    materialsNode.append(entry);
  }
}

function renderPersonaDrafts() {
  const snapshot = taskState.personaDrafts;
  renderPersonaDraftList();
  renderPersonaDraftDetail();
  setInlineError(taskElements.personaDraftCreateError, snapshot.createError);
  setPersonaDraftResult(taskElements.personaDraftCreateResult, snapshot.createNotice);
  setBusy(taskElements.personaDraftCreateSubmit, snapshot.createBusy);
  setInlineError(taskElements.personaDraftEditError, snapshot.editError);
  setPersonaDraftResult(taskElements.personaDraftEditResult, snapshot.editNotice);
  setBusy(taskElements.personaDraftEditSubmit, snapshot.editBusy);
  setBusy(taskElements.personaDraftEditAction, snapshot.editBusy);
  setInlineError(taskElements.personaDraftApproveError, snapshot.approveError);
  setPersonaDraftResult(
    taskElements.personaDraftApproveResult,
    snapshot.approveNotice,
  );
  setBusy(taskElements.personaDraftApproveSubmit, snapshot.approveBusy);
  setInlineError(taskElements.personaDraftPublishError, snapshot.publishError);
  setPersonaDraftResult(
    taskElements.personaDraftPublishResult,
    snapshot.publishNotice,
  );
  setBusy(taskElements.personaDraftPublishSubmit, snapshot.publishBusy);
  const publishDraftId = taskElements.personaDraftPublishDraftId;
  if (publishDraftId) {
    publishDraftId.value = snapshot.selectedId
      ? personaDraftText(snapshot.selectedId)
      : "";
  }
  setBusy(taskElements.personaDraftLoadButton, snapshot.listLoading);
}

async function loadPersonaDraftList() {
  const snapshot = taskState.personaDrafts;
  if (snapshot.listLoading) return;
  const filter = String(taskElements.personaDraftFilter?.value ?? "").trim();
  snapshot.listLoading = true;
  snapshot.listError = "";
  snapshot.listSeq += 1;
  const seq = snapshot.listSeq;
  renderPersonaDrafts();
  try {
    const path = filter
      ? `/api/console/persona/drafts?personaId=${encodeURIComponent(filter)}`
      : "/api/console/persona/drafts";
    const response = await requestJson(path, { method: "GET" });
    const items = personaDraftListFromPayload(response);
    if (seq !== snapshot.listSeq) return;
    snapshot.items = items;
    snapshot.listLoaded = true;
  } catch (error) {
    if (seq !== snapshot.listSeq) return;
    snapshot.listError = personaDraftErrorMessage(error);
    if (!snapshot.listLoaded) snapshot.items = [];
  } finally {
    if (seq === snapshot.listSeq) {
      snapshot.listLoading = false;
      renderPersonaDrafts();
    }
  }
}

async function selectPersonaDraft(rawId) {
  const snapshot = taskState.personaDrafts;
  const draftId = String(rawId ?? "").trim();
  if (!draftId) {
    snapshot.detailError = "缺少草稿 ID，无法读取。";
    renderPersonaDrafts();
    return;
  }
  if (snapshot.selectedId !== draftId) {
    snapshot.editError = "";
    snapshot.editNotice = "";
    snapshot.approveError = "";
    snapshot.approveNotice = "";
    snapshot.publishError = "";
    snapshot.publishNotice = "";
  }
  snapshot.selectedId = draftId;
  snapshot.detailLoading = true;
  snapshot.detailError = "";
  snapshot.detail = null;
  snapshot.materialsLoading = true;
  snapshot.materialsError = "";
  snapshot.materials = [];
  snapshot.detailSeq += 1;
  snapshot.materialsSeq += 1;
  const detailSeq = snapshot.detailSeq;
  const materialsSeq = snapshot.materialsSeq;
  renderPersonaDrafts();
  const encodedId = encodeURIComponent(draftId);
  await Promise.all([
    (async () => {
      try {
        const response = await requestJson(
          `/api/console/persona/drafts/${encodedId}`,
          { method: "GET" },
        );
        const draft = personaDraftObjectFromPayload(response, "草稿详情");
        if (detailSeq !== snapshot.detailSeq) return;
        snapshot.detail = draft;
      } catch (error) {
        if (detailSeq !== snapshot.detailSeq) return;
        snapshot.detail = null;
        snapshot.detailError = personaDraftErrorMessage(error);
      } finally {
        if (detailSeq === snapshot.detailSeq) {
          snapshot.detailLoading = false;
          renderPersonaDrafts();
        }
      }
    })(),
    (async () => {
      try {
        const response = await requestJson(
          `/api/console/persona/drafts/${encodedId}/materials`,
          { method: "GET" },
        );
        const materials = personaDraftMaterialsFromPayload(response);
        if (materialsSeq !== snapshot.materialsSeq) return;
        snapshot.materials = materials;
      } catch (error) {
        if (materialsSeq !== snapshot.materialsSeq) return;
        snapshot.materials = [];
        snapshot.materialsError = personaDraftErrorMessage(error);
      } finally {
        if (materialsSeq === snapshot.materialsSeq) {
          snapshot.materialsLoading = false;
          renderPersonaDrafts();
        }
      }
    })(),
  ]);
}

async function submitPersonaDraftCreate() {
  const snapshot = taskState.personaDrafts;
  if (snapshot.createBusy) return;
  const draftId = String(taskElements.personaDraftCreateId?.value ?? "").trim();
  const personaId = String(
    taskElements.personaDraftCreatePersonaId?.value ?? "",
  ).trim();
  const materials = String(
    taskElements.personaDraftCreateMaterials?.value ?? "",
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const payload = {};
  if (draftId) payload.id = draftId;
  if (personaId) payload.personaId = personaId;
  if (materials.length) payload.materials = materials;
  snapshot.createBusy = true;
  snapshot.createError = "";
  snapshot.createNotice = "";
  renderPersonaDrafts();
  try {
    const response = await requestJson("/api/console/persona/drafts", {
      method: "POST",
      body: payload,
    });
    const created = personaDraftObjectFromPayload(response, "创建草稿");
    const newId = String(created.id).trim();
    snapshot.createNotice = personaDraftResultText(
      "草稿已创建",
      created,
      "创建不会自动发布。",
    );
    await loadPersonaDraftList();
    await selectPersonaDraft(newId);
  } catch (error) {
    snapshot.createNotice = "";
    snapshot.createError = personaDraftFailureText(error);
  } finally {
    snapshot.createBusy = false;
    renderPersonaDrafts();
  }
}

function buildPersonaDraftEditPayload() {
  const snapshot = taskState.personaDrafts;
  const draftId = String(snapshot.selectedId ?? "").trim();
  if (!draftId) {
    return { error: "请先从草稿列表选择要编辑的草稿。" };
  }
  const path = String(taskElements.personaDraftEditPath?.value ?? "").trim();
  if (!path) return { error: "请填写要处理的字段 path。" };
  const action = String(taskElements.personaDraftEditAction?.value ?? "").trim();
  if (!PERSONA_DRAFT_EDIT_ACTIONS.has(action)) {
    return {
      error: "请选择有效的 action（accept / reject / unknown / edit）。",
    };
  }
  const value = String(taskElements.personaDraftEditValue?.value ?? "");
  if (action === "edit" && !value.trim()) {
    return { error: "action 为 edit 时 value 必填。" };
  }
  const expectedRev = parsePersonaDraftExpectedRev(
    taskElements.personaDraftEditExpectedRev,
  );
  if (expectedRev.error) return { error: expectedRev.error };
  const edit = { path, action };
  if (action === "edit") edit.value = value;
  return {
    draftId,
    payload: { expectedRev: expectedRev.value, edits: [edit] },
  };
}

async function submitPersonaDraftEdit() {
  const snapshot = taskState.personaDrafts;
  if (snapshot.editBusy) return;
  const built = buildPersonaDraftEditPayload();
  if (built.error) {
    snapshot.editError = built.error;
    snapshot.editNotice = "";
    renderPersonaDrafts();
    return;
  }
  snapshot.editBusy = true;
  snapshot.editError = "";
  snapshot.editNotice = "";
  renderPersonaDrafts();
  try {
    const response = await requestJson(
      `/api/console/persona/drafts/${encodeURIComponent(built.draftId)}`,
      { method: "PATCH", body: built.payload },
    );
    const updated = personaDraftObjectFromPayload(response, "编辑草稿");
    snapshot.editNotice = personaDraftResultText(
      "单条编辑已提交",
      updated,
      "后续仍需人工批准；不会自动发布。",
    );
    await loadPersonaDraftList();
    await selectPersonaDraft(built.draftId);
  } catch (error) {
    snapshot.editNotice = "";
    snapshot.editError = personaDraftFailureText(error);
  } finally {
    snapshot.editBusy = false;
    renderPersonaDrafts();
  }
}

async function submitPersonaDraftApprove() {
  const snapshot = taskState.personaDrafts;
  if (snapshot.approveBusy) return;
  const draftId = String(snapshot.selectedId ?? "").trim();
  if (!draftId) {
    snapshot.approveError = "请先从草稿列表选择要批准的草稿。";
    snapshot.approveNotice = "";
    renderPersonaDrafts();
    return;
  }
  const expectedRev = parsePersonaDraftExpectedRev(
    taskElements.personaDraftApproveExpectedRev,
  );
  if (expectedRev.error) {
    snapshot.approveError = expectedRev.error;
    snapshot.approveNotice = "";
    renderPersonaDrafts();
    return;
  }
  const note = String(taskElements.personaDraftApproveNote?.value ?? "").trim();
  const payload = { expectedRev: expectedRev.value };
  if (note) payload.note = note;
  if (typeof window.confirm !== "function") {
    snapshot.approveError = "当前环境无法显示确认对话框，未提交批准。";
    snapshot.approveNotice = "";
    renderPersonaDrafts();
    return;
  }
  const confirmation = `确认批准人格草稿？draftId=${safeServerText(draftId)} · expectedRev=${expectedRev.value}。批准只是草稿批准，不等于 publish，不会自动发布会话人格。`;
  let confirmed = false;
  try {
    confirmed = Boolean(window.confirm(confirmation));
  } catch {
    snapshot.approveError = "当前环境无法显示确认对话框，未提交批准。";
    snapshot.approveNotice = "";
    renderPersonaDrafts();
    return;
  }
  if (!confirmed) {
    snapshot.approveError = "";
    snapshot.approveNotice = "已取消批准，未发送请求。";
    renderPersonaDrafts();
    return;
  }
  snapshot.approveBusy = true;
  snapshot.approveError = "";
  snapshot.approveNotice = "";
  renderPersonaDrafts();
  try {
    const response = await requestJson(
      `/api/console/persona/drafts/${encodeURIComponent(draftId)}/approve`,
      { method: "POST", body: payload },
    );
    const result = personaDraftResponseObject(response, "批准草稿");
    const resultId = firstDefined(result.id, result.draftId);
    if (
      typeof resultId !== "string" ||
      !resultId.trim() ||
      typeof result.state !== "string" ||
      !result.state.trim() ||
      !Number.isSafeInteger(result.draftRev) ||
      result.draftRev < 1
    ) {
      throw new ApiError("批准草稿返回格式无效。", 502, "BAD_PAYLOAD");
    }
    snapshot.approveNotice = personaDraftResultText(
      "草稿已批准",
      result,
      "批准不等于 publish，不会自动发布会话人格。",
    );
    await loadPersonaDraftList();
    await selectPersonaDraft(draftId);
  } catch (error) {
    snapshot.approveNotice = "";
    snapshot.approveError = personaDraftFailureText(error);
  } finally {
    snapshot.approveBusy = false;
    renderPersonaDrafts();
  }
}

async function submitPersonaDraftPublish() {
  const snapshot = taskState.personaDrafts;
  if (snapshot.publishBusy) return;
  const built = buildPersonaDraftPublishPayload();
  if (built.error) {
    snapshot.publishError = built.error;
    snapshot.publishNotice = "";
    renderPersonaDrafts();
    return;
  }
  if (typeof window.confirm !== "function") {
    snapshot.publishError = "当前环境无法显示确认对话框，未提交发布。";
    snapshot.publishNotice = "";
    renderPersonaDrafts();
    return;
  }
  const draftRevPart =
    built.payload.expectedDraftRev !== undefined
      ? ` · expectedDraftRev=${built.payload.expectedDraftRev}`
      : "";
  const confirmation = `确认发布已批准人格草稿？draftId=${safeServerText(built.draftId)} · expectedVersion=${built.payload.expectedVersion}${draftRevPart}。发布会改变当前生效人格；请确认草稿已批准且版本无误，发布后不会自动执行其他操作。`;
  let confirmed = false;
  try {
    confirmed = Boolean(window.confirm(confirmation));
  } catch {
    snapshot.publishError = "当前环境无法显示确认对话框，未提交发布。";
    snapshot.publishNotice = "";
    renderPersonaDrafts();
    return;
  }
  if (!confirmed) {
    snapshot.publishError = "";
    snapshot.publishNotice = "已取消发布，未发送请求。";
    renderPersonaDrafts();
    return;
  }
  snapshot.publishBusy = true;
  snapshot.publishError = "";
  snapshot.publishNotice = "";
  renderPersonaDrafts();
  try {
    const response = await requestJson("/api/console/persona", {
      method: "POST",
      body: built.payload,
    });
    const result = personaDraftPublishFromPayload(response);
    snapshot.publishNotice = personaDraftPublishResultText(result);
    await loadPersonaEffective();
    await loadPersonaDraftList();
    await selectPersonaDraft(built.draftId);
  } catch (error) {
    snapshot.publishNotice = "";
    snapshot.publishError = personaDraftFailureText(error);
  } finally {
    snapshot.publishBusy = false;
    renderPersonaDrafts();
  }
}

function candidateLabel(candidate) {
  if (typeof candidate === "string" || typeof candidate === "number") {
    return safeServerText(candidate, "未返回候选");
  }
  if (isPlainObject(candidate)) {
    const label = firstDefined(
      candidate.id,
      candidate.candidateId,
      candidate.title,
      candidate.label,
      candidate.kind,
      "",
    );
    if (label !== "" && label !== null && label !== undefined) {
      return safeServerText(String(label), "未返回候选");
    }
    return safeServerText(summarizeValue(candidate), "未返回候选");
  }
  return "未返回候选";
}

function renderCandidateTasks() {
  const snapshot = taskState.candidateTasks;
  setInlineError(taskElements.candidateTasksError, snapshot.error);
  const listNode = taskElements.candidateTasksList;
  if (!listNode) return;
  listNode.replaceChildren();
  if (snapshot.loading && !snapshot.payload) {
    setNodeText(taskElements.candidateTasksReason, "");
    listNode.append(
      createEmptyState("正在读取候选任务", "只读取生产者与门禁结果，不执行任何任务。"),
    );
    return;
  }
  const payload = snapshot.payload;
  if (!payload) {
    setNodeText(taskElements.candidateTasksReason, "");
    listNode.append(
      createEmptyState(
        snapshot.error ? "无法读取候选任务" : "尚未读取候选任务",
        snapshot.error
          ? "请查看上方错误信息；此面板没有执行、发送或取消入口。"
          : "点击“刷新候选任务”读取只读视图。",
      ),
    );
    return;
  }
  const producers = Array.isArray(payload.producers)
    ? payload.producers.filter(isPlainObject)
    : [];
  const atText =
    typeof payload.at === "string"
      ? safeServerText(formatTime(payload.at) || payload.at, "")
      : "";
  setNodeText(
    taskElements.candidateTasksReason,
    `只读视图${atText ? ` · 生成时间 ${atText}` : ""} · 生产者 ${producers.length} 个。此面板不执行、不发送、不取消任何任务。`,
  );
  if (!producers.length) {
    listNode.append(
      createEmptyState("没有候选生产者", "服务端未返回候选生产者。"),
    );
    return;
  }
  for (const producer of producers) {
    const section = document.createElement("article");
    section.className = "console-item";
    const heading = document.createElement("strong");
    heading.textContent = `生产者 ${safeServerText(producer.producerId ?? "未返回", "未返回")}`;
    section.append(heading);
    const produced = Number(producer.produced ?? 0);
    const summary = document.createElement("p");
    summary.className = "field-note";
    summary.textContent = `能力：${safeServerText(producer.capability ?? "未返回", "未返回")} · 产出：${Number.isFinite(produced) ? produced : 0}`;
    section.append(summary);
    if (isPlainObject(producer.error)) {
      const errorLine = document.createElement("p");
      errorLine.className = "field-note";
      errorLine.textContent = `读取失败：${safeServerText(producer.error.code ?? "UNKNOWN", "UNKNOWN")} · ${safeServerText(producer.error.message ?? "未返回原因", "未返回原因")}`;
      section.append(errorLine);
    }
    const candidates = Array.isArray(producer.candidates)
      ? producer.candidates.filter(isPlainObject)
      : [];
    if (!candidates.length) {
      const empty = document.createElement("p");
      empty.className = "field-note";
      empty.textContent = "没有候选条目。";
      section.append(empty);
    }
    for (const candidate of candidates) {
      const block = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = `候选：${candidateLabel(candidate.candidate)}`;
      block.append(title);
      const verdict = document.createElement("span");
      verdict.className = "memory-badge";
      verdict.textContent =
        candidate.allowed === true
          ? "allowed=true（仅只读门禁）"
          : "allowed=false（不允许）";
      block.append(verdict);
      const reason = document.createElement("p");
      reason.textContent = `原因：${safeServerText(candidate.reason ?? candidate.code ?? "未返回原因", "未返回原因")}`;
      block.append(reason);
      if (typeof candidate.code === "string" && candidate.code) {
        const code = document.createElement("p");
        code.className = "field-note";
        code.textContent = `代码：${safeServerText(candidate.code, "")}`;
        block.append(code);
      }
      section.append(block);
    }
    listNode.append(section);
  }
}

async function loadCandidateTasks({ notify = false } = {}) {
  if (!state.token) return false;
  const snapshot = taskState.candidateTasks;
  snapshot.seq += 1;
  const seq = snapshot.seq;
  snapshot.loading = true;
  snapshot.error = "";
  renderCandidateTasks();
  try {
    const payload = await requestJson("/api/console/tasks", { method: "GET" });
    if (seq !== snapshot.seq) return false;
    if (!isPlainObject(payload)) {
      throw new ApiError("候选任务只读视图返回格式无效。", 502, "BAD_PAYLOAD");
    }
    snapshot.payload = payload;
  } catch (error) {
    if (seq !== snapshot.seq) return false;
    const code = error instanceof ApiError ? error.code : "";
    const message = getErrorMessage(error);
    snapshot.error =
      code === "CANDIDATE_UNAVAILABLE" || error?.status === 503
        ? `候选任务只读视图不可用：${message}`
        : message;
  } finally {
    if (seq === snapshot.seq) {
      snapshot.loading = false;
      renderCandidateTasks();
    }
  }
  if (seq !== snapshot.seq) return false;
  if (snapshot.error) {
    if (notify) showToast(snapshot.error, "error");
    return false;
  }
  if (notify) showToast("候选任务已刷新。");
  return true;
}

function renderMemoryTargetNote() {
  if (taskElements.memoryReturnActions) {
    taskElements.memoryReturnActions.hidden = !taskState.objectDetail.objectId;
  }
  const note = taskElements.memoryTargetNote;
  if (!note) return;
  const target = taskState.memoryTarget;
  if (target) {
    setNodeText(
      note,
      `当前会话：${target.label} · route ${target.routeId || "未返回"} · scope ${target.scopeKey}。记忆读写只针对这个明确 scope。`,
    );
  } else {
    setNodeText(
      note,
      "尚未从对象详情选择会话。没有明确 scopeKey 时不能记忆，页面不会默认选第一个会话。",
    );
  }
}

function prepareMemoryTarget() {
  renderMemoryTargetNote();
  const context = taskState.selectedContext;
  if (!context || !context.scopeKey) {
    taskState.memoryTarget = null;
    if (state.memoryScopeKey !== null || state.memoriesLoaded) {
      state.memoryScopeKey = null;
      state.memoryScope = null;
      state.memories = [];
      state.memoriesLoaded = false;
      state.memoryScopes = [];
      state.memoryMeta = null;
    }
    renderMemories();
    renderMemoryTargetNote();
    return;
  }
  taskState.memoryTarget = {
    routeId: context.routeId ?? "",
    userId: context.userId ?? "",
    scopeKey: context.scopeKey,
    label: context.displayLabel || context.contextId,
  };
  renderMemoryTargetNote();
  if (state.memoryScopeKey !== context.scopeKey || !state.memoriesLoaded) {
    loadMemories({ key: context.scopeKey });
  }
}


// ---------- 会话与对象：目录、显式上下文与活动跳转 ----------

const OBJECT_PAGE_LIMIT = 20;

function objectKindLabel(kind) {
  return kind === "group" ? "群" : "人物";
}

function contextKindLabel(kind) {
  if (kind === "group") return "群聊";
  if (kind === "qzone_thread") return "空间会话";
  if (kind === "private") return "私聊";
  return kind || "未知类型";
}

function selectedObjectKind() {
  return taskElements.objectKind?.value === "group" ? "group" : "person";
}

function selectedObjectQuery() {
  return taskElements.objectQuery ? taskElements.objectQuery.value.trim() : "";
}

function objectsEndpoint(query, cursor) {
  const params = new URLSearchParams();
  params.set("kind", query.kind);
  if (query.q) params.set("q", query.q);
  params.set("limit", String(OBJECT_PAGE_LIMIT));
  if (cursor) params.set("cursor", cursor);
  return `/api/console/objects?${params.toString()}`;
}

function objectsIntent(kind) {
  const list = taskState.objects;
  if (kind === "new") {
    return {
      applied: { kind: selectedObjectKind(), q: selectedObjectQuery() },
      cursor: "",
      pageIndex: 0,
      cursors: [""],
    };
  }
  if (kind === "next") {
    if (!list.nextCursor) return null;
    return {
      applied: list.applied,
      cursor: list.nextCursor,
      pageIndex: list.pageIndex + 1,
      cursors: [...list.cursors, list.nextCursor],
    };
  }
  if (kind === "prev") {
    if (list.pageIndex <= 0) return null;
    const pageIndex = list.pageIndex - 1;
    return {
      applied: list.applied,
      cursor: list.cursors[pageIndex] ?? "",
      pageIndex,
      cursors: list.cursors.slice(0, pageIndex + 1),
    };
  }
  const applied = list.applied ?? { kind: selectedObjectKind(), q: selectedObjectQuery() };
  return {
    applied,
    cursor: list.cursor ?? "",
    pageIndex: list.pageIndex,
    cursors: [...list.cursors],
  };
}

function describeObjectAppearance(label) {
  const list = taskState.objects;
  return `${label} · 第 ${list.pageIndex + 1} 页`;
}

async function loadObjects(kind, { notify = false, intent: retryIntent = null } = {}) {
  const list = taskState.objects;
  // 新查询可以打断在途的旧请求：seq 校验保证旧响应不覆盖新结果。
  const intent = retryIntent ?? objectsIntent(kind);
  if (!intent) return;
  if (!state.token) {
    setInlineError(taskElements.objectError, "需要控制台令牌才能查询对象目录。");
    return;
  }
  list.pending = true;
  list.seq += 1;
  const seq = list.seq;
  setInlineError(taskElements.objectError, "");
  if (taskElements.objectRetryButton) taskElements.objectRetryButton.hidden = true;
  if (taskElements.objectPrevButton) taskElements.objectPrevButton.disabled = true;
  if (taskElements.objectNextButton) taskElements.objectNextButton.disabled = true;
  if (taskElements.objectResetButton) taskElements.objectResetButton.disabled = true;
  try {
    const payload = await requestJson(objectsEndpoint(intent.applied, intent.cursor));
    if (seq !== list.seq) return;
    list.items = Array.isArray(payload?.items) ? payload.items : [];
    list.nextCursor =
      typeof payload?.nextCursor === "string" && payload.nextCursor ? payload.nextCursor : "";
    list.applied = intent.applied;
    list.cursor = intent.cursor;
    list.pageIndex = intent.pageIndex;
    list.cursors = intent.cursors;
    list.loadedAt = Date.now();
    list.lastFailure = null;
    renderObjects();
    if (notify) showToast(kind === "new" ? "已按条件重新查询对象。" : "已更新对象目录。");
  } catch (error) {
    if (seq !== list.seq) return;
    list.lastFailure = { kind, intent };
    const message = getErrorMessage(error);
    setInlineError(taskElements.objectError, `对象目录查询失败：${message}`);
    if (taskElements.objectRetryButton) taskElements.objectRetryButton.hidden = false;
    setNodeText(
      taskElements.objectRetryHint,
      list.loadedAt
        ? `已保留上次成功的目录与页位；可重试同一请求（${objectKindLabel(intent.applied.kind)} · ${intent.applied.q || "全部"} · 第 ${intent.pageIndex + 1} 页）。`
        : "首次查询失败；可重试同一请求。",
    );
    if (!list.loadedAt) {
      if (taskElements.objectEmpty) taskElements.objectEmpty.hidden = false;
      setNodeText(taskElements.objectPageInfo, "尚未成功查询");
    }
  } finally {
    if (seq === list.seq) {
      list.pending = false;
      renderObjectPager();
    }
  }
}

function renderObjectPager() {
  const list = taskState.objects;
  for (const button of [taskElements.objectPrevButton, taskElements.objectNextButton, taskElements.objectResetButton]) {
    if (button) button.disabled = list.pending;
  }
  if (taskElements.objectPrevButton) taskElements.objectPrevButton.disabled = list.pending || list.pageIndex <= 0;
  if (taskElements.objectNextButton) taskElements.objectNextButton.disabled = list.pending || !list.nextCursor;
  if (taskElements.objectResetButton) taskElements.objectResetButton.disabled = list.pending;
}

function renderObjects() {
  const host = taskElements.objectList;
  if (!host) return;
  const list = taskState.objects;
  host.replaceChildren();
  for (const item of list.items) {
    const button = document.createElement("button");
    button.type = "button";
    const isSelected = taskState.objectDetail.objectId === item.objectId;
    button.className = `console-item object-item${isSelected ? " is-selected" : ""}`;
    button.dataset.objectId = item.objectId;
    const title = document.createElement("strong");
    title.textContent = safeServerText(String(item.displayLabel ?? item.objectId));
    const meta = document.createElement("p");
    meta.className = "field-note";
    meta.textContent = `${objectKindLabel(item.kind)} · ${item.objectId} · 状态 ${safeServerText(String(item.status ?? "未返回"))}`;
    button.append(title, meta);
    button.addEventListener("click", () => {
      taskState.pendingRestore = null;
      taskState.objectReturn = {
        applied: taskState.objects.applied,
        scrollTop: taskElements.roots.objects?.scrollTop ?? 0,
            focusId: item.objectId,
      };
      taskState.objectDetailReturn = null;
      routeTo(
        buildPath({
          root: "objects",
          page: "objects-detail",
          params: { kind: item.kind, objectId: item.objectId },
        }),
      );
    });
    host.append(button);
  }
  if (taskElements.objectEmpty) taskElements.objectEmpty.hidden = list.items.length > 0;
  setNodeText(
    taskElements.objectPageInfo,
    list.loadedAt
      ? `已访问第 ${list.pageIndex + 1} 页 · 本页 ${list.items.length} 条${list.nextCursor ? " · 还有下一页" : " · 没有更多页"}（不显示总页数）`
      : "尚未查询",
  );
  renderObjectPager();
}

function renderObjectDetailHeader() {
  const detail = taskState.objectDetail;
  const listed = taskState.objects.items.find((item) => item.objectId === detail.objectId);
  setNodeText(
    taskElements.objectDetailTitle,
    detail.objectId
      ? `${listed?.displayLabel ?? detail.objectId}`
      : "请先从左侧选择人物或群",
  );
  setNodeText(
    taskElements.objectDetailMeta,
    detail.objectId
      ? `${objectKindLabel(detail.kind)} · ${detail.objectId}${listed ? ` · 目录状态 ${listed.status ?? "未返回"}` : " · 目录未列出该对象"}`
      : "选中对象后，在此显式选择一个平台账号与会话范围，再查看活动或管理记忆。",
  );
  if (taskElements.objectList && typeof taskElements.objectList.querySelectorAll === "function") {
    for (const item of taskElements.objectList.querySelectorAll("[data-object-id]")) {
      item.classList.toggle(
        "is-selected",
        Boolean(detail.objectId) && item.dataset.objectId === detail.objectId,
      );
    }
  }
  if (taskElements.objectDetailBackButton) {
    taskElements.objectDetailBackButton.hidden =
      !detail.objectId || taskState.route?.page === "objects-directory";
  }
  syncObjectsDetailSubtabHref();
  setInlineError(taskElements.objectDetailError, "");
  if (taskElements.objectDetailKindRow) {
    const routeKind = taskState.route?.params?.kind;
    taskElements.objectDetailKindRow.hidden = Boolean(routeKind);
    for (const button of taskElements.objectDetailKindRow.querySelectorAll("[data-object-kind]")) {
      const active = button.dataset.objectKind === detail.kind;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }
}

function ensureObjectDetail(kind, objectId) {
  const detail = taskState.objectDetail;
  const wanted = kind === "group" ? "group" : "person";
  if (!objectId) {
    detail.objectId = "";
    detail.contexts = [];
    detail.loadedAt = 0;
    renderObjectDetailHeader();
    renderObjectContexts();
    renderSelectedContext();
    setInlineError(taskElements.objectDetailError, "缺少对象 ID，无法查询会话上下文。");
    return;
  }
  if (detail.kind !== wanted || detail.objectId !== objectId) {
    detail.kind = wanted;
    detail.objectId = objectId;
    detail.contexts = [];
    detail.nextCursor = "";
    detail.cursor = "";
    detail.cursors = [""];
    detail.pageIndex = 0;
    detail.pending = false;
    detail.lastFailure = null;
    detail.loadedAt = 0;
    detail.seq += 1;
    taskState.selectedContext = null;
    taskState.contextObject = null;
    taskState.memoryTarget = null;
    taskState.objectDetailReturn = null;
    renderObjectDetailHeader();
    renderObjectContexts();
    renderSelectedContext();
    renderMemoryTargetNote();
    loadObjectContexts("new");
    return;
  }
  renderObjectDetailHeader();
  renderObjectContexts();
  renderSelectedContext();
  if (!detail.loadedAt) loadObjectContexts("new");
}

function contextsIntent(kind) {
  const detail = taskState.objectDetail;
  if (kind === "new") return { cursor: "", pageIndex: 0, cursors: [""] };
  if (kind === "next") {
    if (!detail.nextCursor) return null;
    return {
      cursor: detail.nextCursor,
      pageIndex: detail.pageIndex + 1,
      cursors: [...detail.cursors, detail.nextCursor],
    };
  }
  if (kind === "prev") {
    if (detail.pageIndex <= 0) return null;
    const pageIndex = detail.pageIndex - 1;
    return {
      cursor: detail.cursors[pageIndex] ?? "",
      pageIndex,
      cursors: detail.cursors.slice(0, pageIndex + 1),
    };
  }
  return {
    cursor: detail.cursor ?? "",
    pageIndex: detail.pageIndex,
    cursors: [...detail.cursors],
  };
}

async function loadObjectContexts(kind) {
  const detail = taskState.objectDetail;
  if (!detail.objectId || detail.pending) return;
  const intent = contextsIntent(kind);
  if (!intent) return;
  if (!state.token) {
    setInlineError(taskElements.contextError, "需要控制台令牌才能读取会话上下文。");
    return;
  }
  detail.pending = true;
  detail.seq += 1;
  const seq = detail.seq;
  setInlineError(taskElements.contextError, "");
  if (taskElements.contextRetryButton) taskElements.contextRetryButton.hidden = true;
  const params = new URLSearchParams();
  params.set("kind", detail.kind);
  params.set("limit", String(OBJECT_PAGE_LIMIT));
  if (intent.cursor) params.set("cursor", intent.cursor);
  try {
    const payload = await requestJson(
      `/api/console/objects/${encodeURIComponent(detail.objectId)}/contexts?${params.toString()}`,
    );
    if (seq !== detail.seq) return;
    detail.contexts = Array.isArray(payload?.items) ? payload.items : [];
    detail.nextCursor =
      typeof payload?.nextCursor === "string" && payload.nextCursor ? payload.nextCursor : "";
    detail.cursor = intent.cursor;
    detail.pageIndex = intent.pageIndex;
    detail.cursors = intent.cursors;
    detail.loadedAt = Date.now();
    detail.lastFailure = null;
    renderObjectContexts();
  } catch (error) {
    if (seq !== detail.seq) return;
    detail.lastFailure = { kind, intent };
    setInlineError(taskElements.contextError, `会话上下文读取失败：${getErrorMessage(error)}`);
    if (taskElements.contextRetryButton) taskElements.contextRetryButton.hidden = false;
    setNodeText(
      taskElements.contextRetryHint,
      detail.loadedAt
        ? `已保留上次成功结果；可重试同一请求（第 ${intent.pageIndex + 1} 页）。`
        : "首次读取失败；可重试同一请求。",
    );
    renderContextPager();
  } finally {
    if (seq === detail.seq) {
      detail.pending = false;
      renderObjectContexts();
    }
  }
}

function renderContextPager() {
  const detail = taskState.objectDetail;
  if (taskElements.contextPrevButton) {
    taskElements.contextPrevButton.disabled = detail.pending || detail.pageIndex <= 0;
  }
  if (taskElements.contextNextButton) {
    taskElements.contextNextButton.disabled = detail.pending || !detail.nextCursor;
  }
  if (taskElements.contextResetButton) {
    taskElements.contextResetButton.disabled = detail.pending;
  }
}

function renderObjectContexts() {
  const host = taskElements.contextList;
  if (!host) return;
  const detail = taskState.objectDetail;
  host.replaceChildren();
  for (const context of detail.contexts) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "console-item context-item";
    button.dataset.contextId = context.contextId;
    const selected = taskState.selectedContext?.contextId === context.contextId;
    if (selected) button.classList.add("is-active");
    const title = document.createElement("strong");
    title.textContent = safeServerText(
      String(context.displayLabel || `${contextKindLabel(context.kind)} ${context.contextId}`),
    );
    const meta = document.createElement("p");
    meta.className = "field-note";
    const parts = [
      contextKindLabel(context.kind),
      `route ${context.routeId || "未返回"}`,
      context.platform ? `平台 ${context.platform}` : "",
      context.namespace ? `namespace ${context.namespace}` : "",
      context.botAccountId ? `bot ${context.botAccountId}` : "",
      context.userId ? `user ${context.userId}` : "",
      context.scopeKey ? `scope ${context.scopeKey}` : "无可靠 scopeKey（不可写记忆）",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");
    button.append(title, meta);
    button.addEventListener("click", () => selectContext(context));
    host.append(button);
  }
  if (taskElements.contextEmpty) {
    taskElements.contextEmpty.hidden = detail.contexts.length > 0 || !detail.loadedAt;
  }
  setNodeText(
    taskElements.contextPageInfo,
    detail.loadedAt
      ? `已访问第 ${detail.pageIndex + 1} 页 · 本页 ${detail.contexts.length} 个会话${detail.nextCursor ? " · 还有下一页" : " · 没有更多页"}`
      : "尚未读取",
  );
  renderContextPager();
}

function rememberObjectDetailReturn(context = taskState.selectedContext) {
  const detail = taskState.objectDetail;
  if (!detail.objectId) return;
  taskState.objectDetailReturn = {
    kind: detail.kind,
    objectId: detail.objectId,
    scrollTop: taskElements.roots.objects?.scrollTop ?? 0,
        focusId: taskState.contextObject?.contextId || context?.contextId || "",
  };
}

function returnToObjectDirectory() {
  const saved = taskState.objectReturn;
  if (saved) {
    const applied = saved.applied ?? {
      kind: selectedObjectKind(),
      q: selectedObjectQuery(),
    };
    if (taskElements.objectKind) taskElements.objectKind.value = applied.kind ?? "person";
    if (taskElements.objectQuery) taskElements.objectQuery.value = applied.q ?? "";
    taskState.pendingRestore = {
      page: "objects-directory",
      root: "objects",
      scrollTop: saved.scrollTop,
      focusId: saved.focusId,
    };
  }
  routeTo("#/objects");
}

function returnToObjectDetail() {
  const saved = taskState.objectDetailReturn;
  if (!saved) return;
  taskState.pendingRestore = {
    page: "objects-detail",
    root: "objects",
    scrollTop: saved.scrollTop,
    focusId: saved.focusId,
  };
  routeTo(
    buildPath({
      root: "objects",
      page: "objects-detail",
      params: { kind: saved.kind, objectId: saved.objectId },
    }),
  );
}

function selectContext(context) {
  taskState.selectedContext = context;
  taskState.activityScopeSuppressed = false;
  taskState.contextObject = {
    kind: taskState.objectDetail.kind,
    objectId: taskState.objectDetail.objectId,
    contextId: context.contextId,
  };
  taskState.memoryTarget = context.scopeKey
    ? {
        routeId: context.routeId ?? "",
        userId: context.userId ?? "",
        scopeKey: context.scopeKey,
        label: context.displayLabel || context.contextId,
      }
    : null;
  renderMemoryTargetNote();
  renderObjectContexts();
  renderSelectedContext();
  renderProfileContextHint();
}

function suggestedProfileSubjectKey() {
  const context = taskState.selectedContext;
  const detail = taskState.objectDetail;
  if (context) {
    if (typeof context.subjectKey === "string" && context.subjectKey.trim()) {
      return context.subjectKey.trim();
    }
    if (context.kind === "group") {
      const groupId = String(
        firstDefined(context.groupId, detail.kind === "group" ? detail.objectId : "", ""),
      ).trim();
      if (groupId) {
        return groupId.startsWith("group:") ? groupId : `group:${groupId}`;
      }
    }
    if (context.userId) {
      const userId = String(context.userId).trim();
      if (userId) {
        return userId.startsWith("user:") ? userId : `user:${userId}`;
      }
    }
  }
  if (detail.objectId) {
    const id = String(detail.objectId).trim();
    if (!id) return "";
    if (id.startsWith("user:") || id.startsWith("group:")) return id;
    return detail.kind === "group" ? `group:${id}` : `user:${id}`;
  }
  return "";
}

function renderProfileContextHint() {
  const bar = taskElements.profileContextHintBar;
  if (!bar) return;
  const hintKey = suggestedProfileSubjectKey();
  bar.hidden = !hintKey;
  if (!hintKey) return;
  const contextLabel = taskState.selectedContext?.displayLabel
    ? `（${safeServerText(String(taskState.selectedContext.displayLabel))}）`
    : "";
  setNodeText(
    taskElements.profileContextHint,
    `当前已选对象${contextLabel}的参考主体键：${hintKey}（仅填入主体键，不自动读取，也不自动填写 expectedRev）`,
  );
}

function fillProfileSubjectFromContext() {
  const hintKey = suggestedProfileSubjectKey();
  if (!hintKey || !taskElements.profileSubjectKey) return;
  taskElements.profileSubjectKey.value = hintKey;
  taskElements.profileSubjectKey.focus?.();
  showToast(`已填入参考主体键 ${hintKey}；expectedRev 仍需按列表手动填写。`);
}

function openSelectedContextProfile() {
  if (taskState.route?.page === "objects-detail") {
    rememberObjectDetailReturn(taskState.selectedContext);
  }
  routeTo("#/objects/profile");
  renderProfileContextHint();
}

function renderSelectedContext() {
  const panel = taskElements.selectedContextPanel;
  const context = taskState.selectedContext;
  if (!panel) return;
  panel.hidden = !context;
  if (!context) {
    if (taskElements.viewContextActivityButton) {
      taskElements.viewContextActivityButton.disabled = true;
    }
    if (taskElements.openContextMemoryButton) {
      taskElements.openContextMemoryButton.disabled = true;
    }
    if (taskElements.openContextProfileButton) {
      taskElements.openContextProfileButton.disabled = !suggestedProfileSubjectKey();
    }
    return;
  }
  setNodeText(
    taskElements.selectedContextSummary,
    `${safeServerText(String(context.displayLabel || context.contextId))} · ${contextKindLabel(context.kind)} · route ${context.routeId || "未返回"}`,
  );
  setNodeText(
    taskElements.selectedContextScope,
    context.scopeKey
      ? `scope ${context.scopeKey}；活动和记忆都会显式使用这个 scope。`
      : "服务端未返回可靠 scopeKey；可以查看该会话活动，但不能写记忆。",
  );
  if (taskElements.viewContextActivityButton) {
    taskElements.viewContextActivityButton.disabled = !context.routeId;
  }
  if (taskElements.openContextMemoryButton) {
    taskElements.openContextMemoryButton.disabled = !context.scopeKey;
  }
  if (taskElements.openContextProfileButton) {
    taskElements.openContextProfileButton.disabled = false;
  }
}

function viewSelectedContextActivity() {
  const context = taskState.selectedContext;
  if (!context?.routeId) return;
  taskState.activityScopeSuppressed = false;
  rememberObjectDetailReturn(context);
  if (elements.ledgerRouteId) elements.ledgerRouteId.value = context.routeId;
  if (elements.ledgerUserId) elements.ledgerUserId.value = context.userId ?? "";
  if (elements.ledgerFrom) elements.ledgerFrom.value = "";
  if (elements.ledgerTo) elements.ledgerTo.value = "";
  routeTo("#/activity");
  loadLedger("new");
}

function openSelectedContextMemory() {
  const context = taskState.selectedContext;
  if (!context?.scopeKey) return;
  if (taskState.route?.page === "objects-detail") {
    rememberObjectDetailReturn(context);
  }
  taskState.memoryTarget = {
    routeId: context.routeId ?? "",
    userId: context.userId ?? "",
    scopeKey: context.scopeKey,
    label: context.displayLabel || context.contextId,
  };
  routeTo("#/objects/memory");
  renderMemoryTargetNote();
}

function clearSelectedContext() {
  taskState.selectedContext = null;
  taskState.contextObject = null;
  taskState.memoryTarget = null;
  taskState.objectDetailReturn = null;
  renderSelectedContext();
  renderObjectContexts();
  renderMemoryTargetNote();
  renderProfileContextHint();
}

function resetObjectDirectory() {
  if (taskElements.objectQuery) taskElements.objectQuery.value = "";
  setInlineError(taskElements.objectError, "");
  loadObjects("new");
}

function resetObjectContexts() {
  taskState.selectedContext = null;
  taskState.contextObject = null;
  taskState.memoryTarget = null;
  taskState.objectDetailReturn = null;
  renderSelectedContext();
  renderMemoryTargetNote();
  renderProfileContextHint();
  loadObjectContexts("new");
}

// ---------- 配置：分组编辑、生效人格与统一核对 ----------

function renderPurposePage(purpose) {
  const safePurpose = ROBOT_PURPOSES.includes(purpose) ? purpose : "model";
  const meta = PURPOSE_META[safePurpose];
  setNodeText(taskElements.purposeTitle, meta.title);
  setNodeText(taskElements.purposeDescription, meta.description);
  setNodeText(taskElements.purposeContext, meta.context);
  if (taskElements.purposeNav) {
    for (const button of taskElements.purposeNav.querySelectorAll("[data-purpose]")) {
      const active = button.dataset.purpose === safePurpose;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }
  if (taskElements.purposePersonaHost) {
    taskElements.purposePersonaHost.hidden = safePurpose !== "persona";
  }
  if (taskElements.purposeInteractionHost) {
    taskElements.purposeInteractionHost.hidden = safePurpose !== "interaction";
    if (safePurpose === "interaction") renderPresetPreview();
  }
  if (taskElements.purposeSpaceHost) {
    taskElements.purposeSpaceHost.hidden = safePurpose !== "space";
    if (safePurpose === "space" && state.token) loadExtensions();
  }
  if (taskElements.personaEffectiveHost) {
    taskElements.personaEffectiveHost.hidden = safePurpose !== "persona";
    if (safePurpose === "persona" && state.token) {
      loadPersonaEffective();
      if (!state.consoleSections?.persona) loadConsole();
    }
  }
  if (taskElements.personaDraftPanel) {
    taskElements.personaDraftPanel.hidden = safePurpose !== "persona";
    if (safePurpose === "persona") {
      renderPersonaDrafts();
      const snapshot = taskState.personaDrafts;
      if (
        taskElements.personaDraftPanel.open &&
        state.token &&
        !snapshot.listLoaded &&
        !snapshot.listLoading
      ) {
        loadPersonaDraftList();
      }
    }
  }
  renderPurposeDraftBanner();
}

function renderPurposeDraftBanner() {
  const route = taskState.route;
  if (!route) return;
  const dirty = state.settingsDirty
    ? "草稿有未保存的修改"
    : state.configLoaded
      ? "草稿与已保存值一致"
      : "配置尚未读取";
  const locked = state.settingsLocked ? "；调试会话中持久设置只读" : "";
  if (route.page === "config-editor") {
    const purpose = ROBOT_PURPOSES.includes(route.params?.purpose)
      ? route.params.purpose
      : "model";
    setNodeText(
      taskElements.purposeContext,
      `${PURPOSE_META[purpose].context} · ${dirty}${locked}`,
    );
  } else if (route.page === "connections-config") {
    setNodeText(
      taskElements.connectionConfigContext,
      `正在配置：QQ 官方、OneBot 与 Bridge 实例（与其他配置共用同一份内存草稿）。${dirty}${locked}`,
    );
  }
}

function settingsFieldMap() {
  const map = new Map();
  for (const [path, elementId, label] of SETTINGS_FIELD_INDEX) {
    map.set(path, { elementId, label });
  }
  return map;
}

function isSecretConfigPath(path) {
  if (REVIEW_SECRET_PATHS.has(path)) return true;
  return SECRET_PATH_PATTERN.test(path);
}

function formatConfigValue(value, { secret = false } = {}) {
  if (secret) return MASKED_VALUE;
  if (value === undefined) return "（服务端未返回）";
  if (value === null) return "（空）";
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (Array.isArray(value)) return value.length ? value.map(String).join("、") : "（空列表）";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function draftDiffSnapshot() {
  const draft = collectConfigPatch();
  const draftBase = state.settingsDraftBaseline ?? state.settingsBaseline ?? {};
  const edits = diffConfig(draftBase, draft);
  const patch = diffConfig(state.settingsBaseline ?? {}, edits);
  return {
    draft,
    edits,
    patch,
    editsFlat: flattenConfig(edits),
    draftFlat: flattenConfig(draft),
    serverFlat: flattenConfig(state.settingsBaseline ?? {}),
  };
}

function reviewEntries() {
  const { editsFlat, draftFlat, serverFlat } = draftDiffSnapshot();
  const fields = settingsFieldMap();
  const entries = [];
  for (const [path, value] of editsFlat) {
    entries.push({
      path,
      label: fields.get(path)?.label ?? formatPathLabel(path),
      draftValue: value,
      serverValue: serverFlat.get(path),
      secret: isSecretConfigPath(path),
    });
  }
  return entries;
}

function renderReviewPanel() {
  const host = taskElements.reviewDiff;
  if (!host) return;
  setNodeText(
    taskElements.reviewVersion,
    state.settingsVersion ? `配置版本 ${state.settingsVersion}` : "配置版本未知",
  );
  setNodeText(
    taskElements.reviewDraftState,
    state.configLoaded
      ? state.settingsDirty
        ? "有未保存的修改"
        : "已保存，草稿与当前版本一致"
      : "尚未读取配置",
  );
  if (taskElements.reviewReturnButton) {
    const returnHash = taskState.reviewReturnHash;
    taskElements.reviewReturnButton.hidden =
      !returnHash || returnHash === "#/config/review";
  }
  setInlineError(taskElements.reviewError, "");
  setNodeText(
    taskElements.reviewSecretNote,
    "秘密字段（密钥/令牌/密码）不回显也不放进 URL 或本地存储；只有你输入新值时才会按新值提交，留空表示不更改。",
  );
  host.replaceChildren();
  const conflictCount = taskState.reviewConflict?.entries?.length ?? 0;
  const lockSuffix = state.settingsLocked ? " 当前处于临时调试锁定，持久配置只读。" : "";
  if (!state.configLoaded) {
    setNodeText(
      taskElements.reviewSummaryText,
      state.token
        ? "尚未读取配置；无法计算待保存差异。"
        : "需要控制台令牌才能读取配置并计算差异。",
    );
    host.append(
      createEmptyState(
        "尚未读取配置",
        state.token ? "正在读取，或服务端尚未返回；请稍后重试。" : "需要控制台令牌才能读取配置。",
      ),
    );
    renderConflictPanel();
    return;
  }
  const entries = reviewEntries();
  const groups = affectedSectionLabels(entries);
  const groupsText = groups.length ? groups.join("、") : "配置字段";
  if (conflictCount > 0) {
    setNodeText(
      taskElements.reviewSummaryText,
      `存在 ${conflictCount} 个 409 冲突字段待逐项选择；当前草稿共 ${entries.length} 项变更（涉及：${groupsText}）。${lockSuffix}`,
    );
  } else if (!entries.length) {
    setNodeText(
      taskElements.reviewSummaryText,
      `当前草稿与服务端版本 ${state.settingsVersion ?? "未知"} 完全一致，没有待保存变更。${lockSuffix}`,
    );
  } else {
    setNodeText(
      taskElements.reviewSummaryText,
      `共 ${entries.length} 项待保存变更，涉及：${groupsText}。点击字段可跳回原编辑位置，核对后点击下方“保存设置”。${lockSuffix}`,
    );
  }
  if (!entries.length) {
    host.append(
      createEmptyState(
        "没有待保存的差异",
        "在配置分组或连接配置修改字段后，这里会显示完整差异；保存是唯一写入入口，且不会自动启用或启动。",
      ),
    );
    renderConflictPanel();
    return;
  }
  const table = createTable(["字段", "已保存（当前版本）", "当前草稿", "定位"]);
  for (const entry of entries) {
    const row = document.createElement("tr");
    const labelCell = document.createElement("td");
    const labelButton = document.createElement("button");
    labelButton.type = "button";
    labelButton.className = "link-button";
    labelButton.textContent = entry.label;
    labelButton.addEventListener("click", () => jumpToConfigField(entry.path));
    labelCell.append(labelButton);

    const serverCell = document.createElement("td");
    serverCell.textContent = formatConfigValue(entry.serverValue, { secret: entry.secret });

    const draftCell = document.createElement("td");
    draftCell.textContent =
      entry.secret && entry.draftValue
        ? "将写入新的秘密值（不回显）"
        : formatConfigValue(entry.draftValue, { secret: entry.secret });

    const sectionCell = document.createElement("td");
    const jumpButton = document.createElement("button");
    jumpButton.type = "button";
    jumpButton.className = "small-button";
    jumpButton.textContent = purposeLabel(purposeForConfigPath(entry.path));
    jumpButton.addEventListener("click", () => jumpToConfigField(entry.path));
    sectionCell.append(jumpButton);

    row.append(labelCell, serverCell, draftCell, sectionCell);
    table.body.append(row);
  }
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  wrap.append(table.table);
  host.append(wrap);
  renderConflictPanel();
}

function conflictEntries(freshConfig, draft) {
  const fields = settingsFieldMap();
  const baseFlat = flattenConfig(state.settingsDraftBaseline ?? {});
  const serverFlat = flattenConfig(freshConfig ?? {});
  const draftFlat = flattenConfig(draft ?? {});
  const entries = [];
  for (const [path, draftValue] of draftFlat) {
    const baseValue = baseFlat.get(path);
    const draftChanged = JSON.stringify(draftValue) !== JSON.stringify(baseValue);
    if (!draftChanged) continue;
    const serverValue = serverFlat.get(path);
    // 脱敏响应无法证明秘密未变；409后必须明确确认，不能自动重提。
    const secret = isSecretConfigPath(path);
    if (!secret && JSON.stringify(serverValue) === JSON.stringify(baseValue)) continue;
    if (!secret && JSON.stringify(serverValue) === JSON.stringify(draftValue)) continue;
    entries.push({
      path,
      label: fields.get(path)?.label ?? formatPathLabel(path),
      draftValue,
      serverValue,
      secret: isSecretConfigPath(path),
      structural: path === "bridges.instances",
    });
  }
  return entries;
}

function renderConflictPanel() {
  const conflict = taskState.reviewConflict;
  const panel = taskElements.reviewConflictPanel;
  const list = taskElements.reviewConflictList;
  if (!panel || !list) return;
  const entries = conflict?.entries ?? [];
  panel.hidden = entries.length === 0;
  list.replaceChildren();
  if (!entries.length) {
    if (taskElements.reviewConflictApplyButton) taskElements.reviewConflictApplyButton.disabled = true;
    setNodeText(taskElements.reviewConflictHint, "");
    return;
  }
  setNodeText(
    taskElements.reviewConflictHint,
    "原基线与你未提交的草稿都已保留，服务端最新值只用于比较，没有覆盖你的草稿。请逐字段选择；未改字段会保留服务端最新值。",
  );
  const table = createTable(["字段", "我的草稿", "最新服务端", "选择"]);
  entries.forEach((entry, index) => {
    const row = document.createElement("tr");
    const label = document.createElement("td");
    label.textContent = entry.label;
    const mine = document.createElement("td");
    mine.textContent = formatConfigValue(entry.draftValue, { secret: entry.secret });
    const theirs = document.createElement("td");
    theirs.textContent = entry.structural
      ? "（实例列表整体已变化）"
      : formatConfigValue(entry.serverValue, { secret: entry.secret });
    const choice = document.createElement("td");
    const choiceGroup = document.createElement("div");
    choiceGroup.className = "conflict-choice";
    {
      for (const [value, text] of [
        ["mine", entry.secret ? "确认写入新秘密" : "保留我的"],
        ["theirs", entry.secret ? "不修改秘密" : "采用新的"],
      ]) {
        const labelNode = document.createElement("label");
        labelNode.className = "checkbox-row";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = `conflict-${index}`;
        radio.value = value;
        radio.dataset.conflictPath = entry.path;
        radio.checked = taskState.reviewChoices[entry.path] === value;
        radio.addEventListener("change", () => {
          if (radio.checked) {
            taskState.reviewChoices[entry.path] = value;
            renderConflictPanel();
          }
        });
        const span = document.createElement("span");
        span.textContent = text;
        labelNode.append(radio, span);
        choiceGroup.append(labelNode);
      }
    }
    choice.append(choiceGroup);
    row.append(label, mine, theirs, choice);
    table.body.append(row);
  });
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  wrap.append(table.table);
  list.append(wrap);
  const unresolved = entries.filter(
    (entry) => !taskState.reviewChoices[entry.path],
  );
  if (taskElements.reviewConflictApplyButton) {
    taskElements.reviewConflictApplyButton.disabled =
      state.settingsLocked || unresolved.length > 0;
  }
}

function applyFormValue(node, value) {
  if (!node) return;
  if (node.type === "checkbox") {
    node.checked = Boolean(value);
    return;
  }
  if (Array.isArray(value)) {
    node.value = formatList(value);
    return;
  }
  if (value === undefined || value === null) {
    node.value = "";
    return;
  }
  if (node.tagName === "SELECT") {
    const wanted = String(value);
    const options = [...(node.options ?? [])];
    if (!options.some((option) => option.value === wanted)) {
      const option = document.createElement("option");
      option.value = wanted;
      option.textContent = wanted;
      node.append(option);
    }
    node.value = wanted;
    return;
  }
  node.value = String(value);
}

function applyConfigValueToForm(path, value) {
  const field = settingsFieldMap().get(path);
  if (!field) return false;
  const node = document.getElementById(field.elementId);
  if (!node) return false;
  applyFormValue(node, value);
  return true;
}

function rebuildBridgeInstancesFromConfig(config) {
  const bridges = config?.bridges;
  if (!bridges) return false;
  fillBridgeEditor(bridges);
  return true;
}

function applyReviewChoices() {
  const conflict = taskState.reviewConflict;
  if (!conflict) return;
  if (state.settingsLocked) {
    setInlineError(taskElements.reviewError, "调试会话中持久设置只读，不能合并或保存配置。");
    return;
  }
  const unresolved = [];
  let useServerBridges = false;
  for (const entry of conflict.entries) {
    const choice = taskState.reviewChoices[entry.path];
    if (!choice) {
      unresolved.push(entry.label);
      continue;
    }
    if (entry.structural) {
      if (choice === "theirs") useServerBridges = true;
      continue;
    }
    if (choice === "theirs" && !applyConfigValueToForm(entry.path, entry.secret ? "" : entry.serverValue)) {
      unresolved.push(`${entry.label}（表单没有对应控件）`);
    }
  }
  if (unresolved.length) {
    setInlineError(
      taskElements.reviewError,
      `还有字段未选择或无法写回：${unresolved.join("、")}。请逐项选择后再应用。`,
    );
    return;
  }
  if (useServerBridges && !rebuildBridgeInstancesFromConfig(state.settingsBaseline)) {
    setInlineError(taskElements.reviewError, "无法重建服务端实例列表；请刷新最新配置后重新核对。");
    return;
  }
  taskState.reviewConflict = null;
  taskState.reviewChoices = {};
  state.settingsDirty = true;
  setNodeText(elements.configSaveState, "已按选择合并冲突；请再次核对全部差异后保存。");
  renderSettingsDraftState();
  renderReviewPanel();
  showToast("已按选择合并冲突；未改字段保留服务端最新值，请再次核对后保存。");
}

async function refreshConflictSource() {
  if (!state.token) {
    setInlineError(taskElements.reviewError, "需要控制台令牌才能重新读取最新配置。");
    return;
  }
  try {
    const fresh = await requestJson("/api/settings");
    const freshConfig = unwrapConfig(fresh);
    if (!isPlainObject(freshConfig)) throw new Error("服务端未返回配置");
    const baseline = normalizeBridgeBaseline(freshConfig);
    if (typeof fresh?.version !== "undefined") state.settingsVersion = fresh.version;
    state.settingsBaseline = baseline;
    state.bridgeBaselineInstances = baseline.bridges?.instances ?? [];
    state.settingsMetadata = normalizeMetadata(fresh.metadata ?? state.settingsMetadata);
    if (isPlainObject(fresh.presets)) state.settingsPresets = fresh.presets;
    const entries = conflictEntries(state.settingsBaseline, collectConfigPatch());
    taskState.reviewConflict = { entries };
    taskState.reviewChoices = {};
    renderSettingsMeta();
    renderPresetPreview();
    renderSettingsDraftState();
    renderReviewPanel();
    showToast(
      entries.length
        ? `已刷新最新服务端值：${entries.length} 个字段仍需逐项选择。`
        : "已刷新最新服务端值；没有同字段冲突，可直接再次保存。",
    );
  } catch (error) {
    setInlineError(taskElements.reviewError, `刷新最新配置失败：${getErrorMessage(error)}`);
  }
}

// ---------- 连接页补充：桥接状态渲染后的同步 ----------

function syncTaskViewsFromBridgeStatus() {
  renderConnectionsContext();
  renderGlobalBanners();
  renderNavBadges();
  renderOnboarding();
  if (taskState.route?.page === "connections-detail") {
    renderConnectionDetail(String(taskState.route.params?.connectionId ?? ""));
  }
}

function bindEvents() {
  elements.mobileMenuButton.addEventListener("click", toggleDrawer);
  elements.drawerCloseButton.addEventListener("click", () => closeDrawer());
  elements.drawerScrim.addEventListener("click", () => closeDrawer());
  window.addEventListener("keydown", handleGlobalKeydown);
  if (drawerMedia && typeof drawerMedia.addEventListener === "function") {
    drawerMedia.addEventListener("change", (event) => {
      if (!event.matches) closeDrawer({ restoreFocus: false });
    });
  }
  const skipLink = document.querySelector(".skip-link");
  if (skipLink) {
    skipLink.addEventListener("click", (event) => {
      event.preventDefault();
      document.getElementById("mainContent")?.focus?.();
    });
  }
  for (const button of document.querySelectorAll(".primary-nav [data-view]")) {
    button.addEventListener("click", () => {
      routeTo(buildPath(parseRoute(`#/${button.dataset.view || "home"}`)));
    });
  }
  for (const button of document.querySelectorAll("[data-goto-view]")) {
    button.addEventListener("click", () => {
      goToView(button.dataset.gotoView, button.dataset.gotoSection || "");
    });
  }
  for (const button of document.querySelectorAll("[data-goto-section]")) {
    if (button.dataset.gotoView) continue;
    button.addEventListener("click", () => {
      goToSection(button.dataset.gotoSection || "", true);
    });
  }
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#mainContent") {
      document.getElementById("mainContent")?.focus?.();
      if (taskState.route) {
        window.history.replaceState(null, "", buildPath(taskState.route));
      }
      return;
    }
    applyRoute();
  });

  if (elements.tokenLoginForm) {
    elements.tokenLoginForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitManualTokenLogin();
    });
  }
  if (elements.onboardingToggleButton) {
    elements.onboardingToggleButton.addEventListener("click", () => {
      const steps = onboardingStepsModel();
      const allDone = steps.every((step) => step.done);
      const current =
        taskState.onboardingExpanded === null ? !allDone : Boolean(taskState.onboardingExpanded);
      taskState.onboardingExpanded = !current;
      renderOnboarding();
    });
  }
  if (elements.globalDebugOpenButton) {
    elements.globalDebugOpenButton.addEventListener("click", () => {
      routeTo("#/maintenance/debug");
    });
  }
  if (elements.globalDebugStopButton) {
    elements.globalDebugStopButton.addEventListener("click", stopDebug);
  }
  if (elements.globalReconnectButton) {
    elements.globalReconnectButton.addEventListener("click", reconnect);
  }
  if (elements.draftBarDiscardButton) {
    elements.draftBarDiscardButton.addEventListener("click", discardSettingsDraft);
  }
  if (elements.draftBarReviewButton) {
    elements.draftBarReviewButton.addEventListener("click", openConfigReview);
  }
  if (elements.topbarDraftButton) {
    elements.topbarDraftButton.addEventListener("click", openConfigReview);
  }
  if (elements.formReviewLink) {
    elements.formReviewLink.addEventListener("click", (event) => {
      event.preventDefault();
      openConfigReview();
    });
  }
  if (taskElements.reviewReturnButton) {
    taskElements.reviewReturnButton.addEventListener("click", () => {
      routeTo(taskState.reviewReturnHash || "#/config/model");
    });
  }
  if (elements.commandPaletteTrigger) {
    elements.commandPaletteTrigger.addEventListener("click", openCommandPalette);
  }
  if (elements.commandPaletteCloseButton) {
    elements.commandPaletteCloseButton.addEventListener("click", () => closeCommandPalette());
  }
  if (elements.commandPaletteInput) {
    elements.commandPaletteInput.addEventListener("input", () => {
      taskState.commandPalette.selectedIndex = 0;
      renderCommandPalette(elements.commandPaletteInput.value);
    });
    elements.commandPaletteInput.addEventListener("keydown", (event) => {
      const palette = taskState.commandPalette;
      const count = palette.items.length;
      if (event.key === "ArrowDown" && count > 0) {
        event.preventDefault();
        palette.selectedIndex = (palette.selectedIndex + 1) % count;
        renderCommandPalette(palette.query);
        const active = elements.commandPaletteList?.querySelector(".cmd-item.is-selected");
        active?.scrollIntoView?.({ block: "nearest" });
      } else if (event.key === "ArrowUp" && count > 0) {
        event.preventDefault();
        palette.selectedIndex = (palette.selectedIndex - 1 + count) % count;
        renderCommandPalette(palette.query);
        const active = elements.commandPaletteList?.querySelector(".cmd-item.is-selected");
        active?.scrollIntoView?.({ block: "nearest" });
      } else if (event.key === "Enter" && count > 0) {
        event.preventDefault();
        executeCommandPaletteItem(palette.items[palette.selectedIndex]);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeCommandPalette();
      }
    });
  }
  if (elements.commandPaletteDialog) {
    elements.commandPaletteDialog.addEventListener("close", () => {
      taskState.commandPalette.open = false;
    });
    elements.commandPaletteDialog.addEventListener("click", (event) => {
      if (event.target === elements.commandPaletteDialog) {
        closeCommandPalette();
      }
    });
  }

  if (taskElements.connectionsRefreshButton) {
    taskElements.connectionsRefreshButton.addEventListener("click", () => {
      loadBridgeStatus({ notify: true });
    });
  }
  if (taskElements.connectionDetailBackButton) {
    taskElements.connectionDetailBackButton.addEventListener("click", () => {
      routeTo("#/connections");
    });
  }
  if (taskElements.activityDetailBackButton) {
    taskElements.activityDetailBackButton.addEventListener("click", returnToActivityList);
  }
  if (taskElements.activityClearScopeButton) {
    taskElements.activityClearScopeButton.addEventListener("click", clearActivityScope);
  }
  if (taskElements.objectDetailBackButton) {
    taskElements.objectDetailBackButton.addEventListener("click", returnToObjectDirectory);
  }
  if (taskElements.activityReturnToObjectButton) {
    taskElements.activityReturnToObjectButton.addEventListener(
      "click",
      returnToObjectDetail,
    );
  }
  if (taskElements.activityOpenMemoryButton) {
    taskElements.activityOpenMemoryButton.addEventListener(
      "click",
      openSelectedContextMemory,
    );
  }
  if (taskElements.memoryReturnToObjectButton) {
    taskElements.memoryReturnToObjectButton.addEventListener(
      "click",
      returnToObjectDetail,
    );
  }
  if (taskElements.openContextProfileButton) {
    taskElements.openContextProfileButton.addEventListener(
      "click",
      openSelectedContextProfile,
    );
  }
  if (taskElements.profileFillSubjectButton) {
    taskElements.profileFillSubjectButton.addEventListener(
      "click",
      fillProfileSubjectFromContext,
    );
  }
  if (taskElements.objectSearchButton) {
    taskElements.objectSearchButton.addEventListener("click", () => loadObjects("new"));
  }
  if (taskElements.objectQuery) {
    taskElements.objectQuery.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        loadObjects("new");
      }
    });
  }
  if (taskElements.objectRetryButton) {
    taskElements.objectRetryButton.addEventListener("click", () => {
      const failure = taskState.objects.lastFailure;
      loadObjects(failure?.kind ?? "refresh", {
        intent: failure?.intent ?? null,
      });
    });
  }
  if (taskElements.objectPrevButton) {
    taskElements.objectPrevButton.addEventListener("click", () => loadObjects("prev"));
  }
  if (taskElements.objectNextButton) {
    taskElements.objectNextButton.addEventListener("click", () => loadObjects("next"));
  }
  if (taskElements.objectResetButton) {
    taskElements.objectResetButton.addEventListener("click", resetObjectDirectory);
  }
  if (taskElements.objectDetailKindRow) {
    for (const button of taskElements.objectDetailKindRow.querySelectorAll(
      "[data-object-kind]",
    )) {
      button.addEventListener("click", () => {
        const objectId = taskState.objectDetail.objectId;
        const kind = button.dataset.objectKind === "group" ? "group" : "person";
        if (!objectId) return;
        routeTo(
          buildPath({
            root: "objects",
            page: "objects-detail",
            params: { kind, objectId },
          }),
        );
      });
    }
  }
  for (const [button, kind] of [
    [taskElements.contextPrevButton, "prev"],
    [taskElements.contextNextButton, "next"],
  ]) {
    if (button) button.addEventListener("click", () => loadObjectContexts(kind));
  }
  if (taskElements.contextResetButton) {
    taskElements.contextResetButton.addEventListener("click", resetObjectContexts);
  }
  if (taskElements.contextRetryButton) {
    taskElements.contextRetryButton.addEventListener("click", () => {
      const failure = taskState.objectDetail.lastFailure;
      loadObjectContexts(failure?.kind ?? "refresh");
    });
  }
  if (taskElements.viewContextActivityButton) {
    taskElements.viewContextActivityButton.addEventListener(
      "click",
      viewSelectedContextActivity,
    );
  }
  if (taskElements.openContextMemoryButton) {
    taskElements.openContextMemoryButton.addEventListener(
      "click",
      openSelectedContextMemory,
    );
  }
  if (taskElements.clearContextButton) {
    taskElements.clearContextButton.addEventListener("click", clearSelectedContext);
  }
  if (taskElements.purposeNav) {
    for (const button of taskElements.purposeNav.querySelectorAll("[data-purpose]")) {
      button.addEventListener("click", () => {
        routeTo(`#/config/${button.dataset.purpose}`);
      });
    }
  }
  if (taskElements.reviewConflictApplyButton) {
    taskElements.reviewConflictApplyButton.addEventListener("click", applyReviewChoices);
  }
  if (taskElements.reviewConflictRefreshButton) {
    taskElements.reviewConflictRefreshButton.addEventListener(
      "click",
      refreshConflictSource,
    );
  }
  if (taskElements.diagnosticsRefreshButton) {
    taskElements.diagnosticsRefreshButton.addEventListener("click", () => {
      loadDiagnosticsPage();
    });
  }

  elements.pauseToggle.addEventListener("change", () => {
    changePause(elements.pauseToggle.checked);
  });
  elements.mobilePauseButton.addEventListener("click", () => {
    changePause(!state.paused);
  });

  elements.refreshOverviewButton.addEventListener("click", () => {
    Promise.allSettled([
      loadStatus(),
      loadRuntime({ notify: true }),
      loadBridgeStatus(),
    ]);
  });
  elements.refreshIdentityButton.addEventListener("click", () => {
    loadConsole({ notify: true });
  });
  elements.refreshExtensionsButton.addEventListener("click", () => {
    loadExtensions({ notify: true });
  });
  if (taskElements.refreshCandidateTasksButton) {
    taskElements.refreshCandidateTasksButton.addEventListener("click", () => {
      loadCandidateTasks({ notify: true });
    });
  }
  if (taskElements.profileReadButton) {
    taskElements.profileReadButton.addEventListener("click", () => {
      loadProfile();
    });
  }
  if (taskElements.profileSubjectKey) {
    taskElements.profileSubjectKey.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        loadProfile();
      }
    });
  }
  if (taskElements.profileAction) {
    taskElements.profileAction.addEventListener("change", () => {
      const snapshot = taskState.profileWrite;
      if (snapshot.busy) {
        taskElements.profileAction.value = snapshot.action;
        return;
      }
      const action = String(taskElements.profileAction.value ?? "").trim();
      if (PROFILE_WRITE_ACTION_VALUES.has(action)) snapshot.action = action;
      snapshot.error = "";
      snapshot.notice = "";
      renderProfileWrite();
    });
  }
  if (taskElements.profileWriteForm) {
    taskElements.profileWriteForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitProfileWrite();
    });
  }
  if (taskElements.personaDraftPanel) {
    taskElements.personaDraftPanel.addEventListener("toggle", () => {
      if (!taskElements.personaDraftPanel.open) return;
      const snapshot = taskState.personaDrafts;
      if (state.token && !snapshot.listLoaded && !snapshot.listLoading) {
        loadPersonaDraftList();
      } else {
        renderPersonaDrafts();
      }
    });
  }
  if (taskElements.personaDraftLoadButton) {
    taskElements.personaDraftLoadButton.addEventListener("click", () => {
      loadPersonaDraftList();
    });
  }
  if (taskElements.personaDraftCreateForm) {
    taskElements.personaDraftCreateForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitPersonaDraftCreate();
    });
  }
  if (taskElements.personaDraftEditForm) {
    taskElements.personaDraftEditForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitPersonaDraftEdit();
    });
  }
  if (taskElements.personaDraftApproveForm) {
    taskElements.personaDraftApproveForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitPersonaDraftApprove();
    });
  }
  if (taskElements.personaDraftPublishForm) {
    taskElements.personaDraftPublishForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitPersonaDraftPublish();
    });
  }

  elements.qzoneForm.addEventListener("submit", (event) => {
    event.preventDefault();
    publishQzone();
  });
  elements.qzoneLoginButton.addEventListener("click", loginQzone);
  elements.qzoneCommentsPollButton.addEventListener("click", pollQzoneComments);
  elements.qzoneAutoPublishToggle.addEventListener("change", () => {
    updateQzoneAutoPublish(elements.qzoneAutoPublishToggle.checked);
  });

  elements.memoryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    addMemory();
  });
  elements.refreshMemoriesButton.addEventListener("click", () => {
    if (
      state.memoryScopeKey === null ||
      (taskState.route?.page === "objects-memory" && !state.memoryScopeKey)
    ) {
      const message = "请先在对象详情选择带 scopeKey 的会话，再刷新记忆。";
      setInlineError(elements.memoryError, message);
      showToast(message, "error");
      return;
    }
    loadMemories({ notify: true, key: state.memoryScopeKey });
  });
  elements.memoryScope.addEventListener("change", () => {
    switchMemoryScope();
  });
  elements.clearMemoriesButton.addEventListener("click", () => {
    clearMemories();
  });

  elements.refreshStickersButton.addEventListener("click", () => {
    loadStickers({ notify: true });
  });
  elements.stickerSearch.addEventListener("input", () => {
    state.stickerSearch = elements.stickerSearch.value;
    renderStickers();
  });
  elements.stickerCategory.addEventListener("change", () => {
    state.stickerCategory = elements.stickerCategory.value;
    renderStickers();
  });
  elements.openStickerUploadButton.addEventListener("click", openStickerUpload);
  elements.closeStickerUploadButton.addEventListener("click", closeStickerUpload);
  elements.cancelStickerUploadButton.addEventListener("click", closeStickerUpload);
  elements.stickerUploadForm.addEventListener("submit", (event) => {
    event.preventDefault();
    uploadSticker();
  });
  elements.stickerUploadDialog.addEventListener("close", () => {
    setInlineError(elements.stickerUploadError, "");
  });
  elements.closeStickerPreviewButton.addEventListener("click", closeStickerPreview);
  elements.stickerPreviewDialog.addEventListener("close", () => {
    state.stickerPreviewId = null;
    resetStickerTagEditor();
  });
  elements.editStickerTagsButton.addEventListener("click", openStickerTagEditor);
  elements.saveStickerTagsButton.addEventListener("click", saveStickerTags);
  elements.cancelStickerTagsButton.addEventListener("click", resetStickerTagEditor);
  elements.deleteStickerFromPreviewButton.addEventListener("click", () => {
    deleteSticker(state.stickerPreviewId);
  });
  elements.stickerAutoCollectToggle.addEventListener("change", () => {
    updateStickerConfig(
      "autoCollect",
      elements.stickerAutoCollectToggle.checked,
      elements.stickerAutoCollectToggle,
    );
  });
  elements.stickerEnabledToggle.addEventListener("change", () => {
    updateStickerConfig(
      "enabled",
      elements.stickerEnabledToggle.checked,
      elements.stickerEnabledToggle,
    );
  });

  elements.configForm.addEventListener("submit", (event) => {
    event.preventDefault();
    saveSettings();
  });
  elements.configForm.addEventListener("input", () => markSettingsDirty());
  elements.configForm.addEventListener("change", () => markSettingsDirty());
  for (const button of document.querySelectorAll("[data-settings-group-tab]")) {
    button.addEventListener("click", () => {
      applySettingsGroup(button.dataset.settingsGroupTab, { focus: false });
    });
  }
  if (elements.settingsSearch) {
    elements.settingsSearch.addEventListener("input", () => {
      renderSettingsSearch(elements.settingsSearch.value);
    });
  }
  if (elements.discardConfigButton) {
    elements.discardConfigButton.addEventListener("click", discardSettingsDraft);
  }
  elements.refreshSettingsButton.addEventListener("click", () => {
    if (state.settingsDirty) {
      const confirmed =
        typeof window.confirm !== "function" ||
        window.confirm(
          "重新读取会丢弃当前未保存的草稿与冲突选择。确定继续吗？",
        );
      if (!confirmed) return;
    }
    loadSettings({ notify: true });
  });
  elements.refreshBridgeButton.addEventListener("click", () => {
    loadBridgeStatus({ notify: true });
  });
  elements.bridgeAddInstance.addEventListener("click", () => {
    addBridgeInstanceRow();
  });
  for (const button of document.querySelectorAll("[data-preset]")) {
    button.addEventListener("click", () => previewPreset(button.dataset.preset));
  }
  elements.applyPresetButton.addEventListener("click", () => {
    applyPresetToForm();
  });

  const syncDebugConfirm = () => {
    const busy = Boolean(state.debugStatus?.session);
    const unavailable = state.debugStatus?.available === false;
    elements.startDebugButton.disabled =
      !elements.debugConfirmed.checked || busy || unavailable;
  };
  elements.debugConfirmed.addEventListener("change", syncDebugConfirm);
  syncDebugConfirm();
  elements.startDebugButton.addEventListener("click", startDebug);
  elements.updateDebugButton.addEventListener("click", updateDebugSession);
  elements.stopDebugButton.addEventListener("click", stopDebug);
  elements.reconnectAfterSaveButton.addEventListener("click", reconnect);

  elements.ledgerForm.addEventListener("submit", (event) => {
    event.preventDefault();
    loadLedger("new", { notify: true });
  });
  elements.ledgerForm.addEventListener("input", syncLedgerDirtyBadge);
  elements.ledgerForm.addEventListener("change", syncLedgerDirtyBadge);
  elements.ledgerFirstButton.addEventListener("click", ledgerGoToFirstPage);
  elements.ledgerNextButton.addEventListener("click", ledgerNextPage);
  elements.ledgerPrevButton.addEventListener("click", ledgerPreviousPage);
  elements.ledgerRefreshButton.addEventListener("click", () => {
    loadLedger("refresh", { notify: true });
  });
  if (elements.ledgerRetryButton) {
    elements.ledgerRetryButton.addEventListener("click", ledgerRetryLastAction);
  }
  elements.exportLedgerButton.addEventListener("click", exportLedger);

  elements.refreshBackupsButton.addEventListener("click", () => {
    loadBackups({ notify: true });
  });
  elements.requestBackupButton.addEventListener("click", requestBackup);
  elements.uploadBackupButton.addEventListener("click", uploadBackupResource);
  elements.backupUploadFiles.addEventListener("change", previewBackupUploadSelection);
  elements.validateRestoreButton.addEventListener("click", validateRestoreResource);

  elements.reconnectButton.addEventListener("click", reconnect);
}

async function initialize() {
  state.token = resolveConsoleToken();
  state.authInvalid = !state.token;
  bindEvents();
  applySettingsGroup(state.settingsGroup);
  renderSettingsDraftState();
  renderOverviewProblems();
  renderOnboarding();
  renderGlobalBanners();
  renderNavBadges();
  renderDraftBar();
  renderMemories();
  renderStickers();
  renderProfile();
  renderProfileWrite();
  renderProfileContextHint();
  renderStatus();
  taskState.bootPending = true;
  applyRoute();

  await bootAuthenticatedData();
}

initialize();
