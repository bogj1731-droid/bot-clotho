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
  viewTitle: document.querySelector("#viewTitle"),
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
  refreshStatusButton: document.querySelector("#refreshStatusButton"),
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
  refreshSettingsButton: document.querySelector("#refreshSettingsButton"),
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
  const toast = document.createElement("div");
  toast.className = `toast${kind === "error" ? " is-error" : ""}`;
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
    throw new ApiError(message, response.status, "HTTP_ERROR");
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
  if (value === true) return "is-connected";
  if (value === false) return "is-unavailable";
  const normalized = String(value || "").toLowerCase();
  if (
    normalized.includes("未确认") ||
    ["未连接", "未就绪", "未启用"].some((text) => normalized.includes(text))
  ) {
    return "is-unavailable";
  }
  if (["已连接", "已就绪", "已启用"].some((text) => normalized.includes(text))) {
    return "is-connected";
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
  elements.connectionBadge.className = `badge ${state.serverReachable ? "badge-connected" : "badge-neutral"}`;
  elements.serverBadge.className = `badge ${state.serverReachable ? "badge-connected" : "badge-neutral"}`;

  elements.pauseToggle.checked = Boolean(status?.paused);
  state.paused = Boolean(status?.paused);
  setNodeText(
    elements.pauseLabel,
    status ? pauseText : "当前未知",
  );
  elements.policyPaused.checked = Boolean(status?.paused);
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
    [elements.sideServer?.parentElement, serverText],
    [elements.sideAi?.parentElement, aiText],
    [elements.sideQq?.parentElement, qqText],
    [elements.sideOnebot?.parentElement, onebotText],
    [elements.sideQzone?.parentElement, qzoneText],
  ];
  for (const [row, value] of statusMappings) {
    if (!row) continue;
    row.classList.remove("is-connected", "is-unavailable");
    const className = statusClass(value);
    if (className) row.classList.add(className);
  }

  if (!state.token || state.authInvalid) {
    setNodeText(elements.railReminder, "等待有效控制台链接");
  } else if (!state.serverReachable) {
    setNodeText(elements.railReminder, "控制台暂不可达");
  } else if (status?.paused) {
    setNodeText(elements.railReminder, "机器人已暂停");
  } else if (demo === true) {
    setNodeText(elements.railReminder, "本地演示模式");
  } else {
    setNodeText(elements.railReminder, "等待适配器状态");
  }
  renderOverviewProblems();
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
    data.aiKeyReady,
    data.aiKeyConfigured,
    data.apiKeyReady,
    data.apiKeyConfigured,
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
  row.className = "console-item bridge-instance-row";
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

function expectedAccountIdForInstance(instanceId) {
  const draft = collectBridgeInstanceDrafts().find(
    (item) =>
      item.instanceId === instanceId || item.baseInstanceId === instanceId,
  );
  return draft?.expectedAccountId?.trim() ?? "";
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
  card.className = "console-item bridge-instance";
  const title = document.createElement("strong");
  title.textContent = `${row.label}（${row.instanceId}）`;
  card.append(title);

  card.append(
    bridgeFactLine("配置声明", row.declaredEnabled ? "已启用" : "未启用"),
    bridgeFactLine(
      "连接",
      bridgeTransportFact(row),
      row.transportConnected ? "" : row.declaredEnabled ? "warning" : "",
    ),
    bridgeFactLine(
      "账号核验",
      bridgeAccountFact(row),
      row.accountMismatch ? "danger" : row.accountVerified ? "success" : "",
    ),
    bridgeFactLine(
      "当前 owner",
      bridgeOwnerFact(row),
      row.owner ? "success" : "",
    ),
    bridgeFactLine(
      "运行状态",
      bridgeStateFact(row),
      row.declaredEnabled && !row.running ? "warning" : "",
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
      bridgeInstanceDraftsFromConfig(state.config ?? {}).find(
        (item) => item.instanceId === instanceId,
      ) ?? null;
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
    empty.className = "console-empty";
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
    empty.className = "console-empty";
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
      const expected = expectedAccountIdForInstance(instanceId);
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

async function loadSettings({ notify = false } = {}) {
  if (!state.token) return false;
  try {
    const payload = await requestJson("/api/settings");
    applySettingsPayload(payload);
    loadQzoneCommentsStatus().catch(() => {});
    if (notify) showToast("设置已读取。");
    return true;
  } catch (error) {
    state.configLoaded = false;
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
  container.append(table);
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
  for (const fieldset of document.querySelectorAll("[data-settings-group]")) {
    fieldset.hidden = fieldset.dataset?.settingsGroup !== key;
  }
  setNodeText(elements.settingsGroupHint, SETTINGS_GROUPS[key].hint);
  if (focus) {
    const target = document.querySelector(
      `[data-settings-group-tab="${key}"]`,
    );
    target?.focus?.();
  }
}

function activateSettingsSearchResult(item) {
  if (item.group === "advanced") {
    const advanced = document.querySelector("#settingsAdvanced");
    if (advanced) advanced.open = true;
  } else {
    applySettingsGroup(item.group);
  }
  goToSection(`#${item.id}`, true);
}

function renderSettingsSearch(query) {
  const container = elements.settingsSearchResults;
  if (!container) return;
  container.replaceChildren();
  const text = String(query ?? "").trim().toLowerCase();
  if (!text) {
    setNodeText(
      container,
      "输入关键词后显示匹配字段；技术键、默认值与范围仍以字段元数据为准。",
    );
    return;
  }
  const matches = SETTINGS_FIELD_INDEX.filter(
    (item) =>
      item[0].toLowerCase().includes(text) ||
      item[2].toLowerCase().includes(text),
  ).slice(0, 12);
  if (!matches.length) {
    setNodeText(container, `没有匹配“${query}”的字段；试试中文用途或技术键的一部分。`);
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
    group.textContent =
      item[3] === "advanced"
        ? "高级设置"
        : SETTINGS_GROUPS[item[3]]?.label ?? item[3];
    button.append(label, path, group);
    button.addEventListener("click", () => activateSettingsSearchResult({
      id: item[1],
      path: item[0],
      label: item[2],
      group: item[3],
    }));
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
  state.settingsDirty = false;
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
  if (!bridge || bridge.ok === false || !Array.isArray(bridge.instances)) {
    setNodeText(
      elements.overviewProblemBridge,
      bridge?.reason ? `未读取到实例状态：${bridge.reason}` : "尚未读取 Bridge 运行状态",
    );
  } else {
    const instances = bridge.instances;
    const declared = instances.filter((item) => item.enabled || item.declaredEnabled);
    const notRunning = declared.filter((item) => !(item.running || item.ready));
    setNodeText(
      elements.overviewProblemBridge,
      instances.length
        ? `共 ${instances.length} 个实例；配置声明启用 ${declared.length} 个，其中 ${notRunning.length} 个未运行或未就绪。运行操作在设置页逐行确认。`
        : "没有配置 Bridge 实例；需要时在设置页添加并保存，再显式启动。",
    );
  }

  if (!state.backups) {
    setNodeText(
      elements.overviewProblemBackup,
      "备份创建与恢复前验证在诊断页逐项读取；概览不做推断",
    );
  } else {
    const lines = Array.isArray(state.backups.lines) ? state.backups.lines : [];
    const failed = lines.filter((line) => line?.lastSuccess === false);
    setNodeText(
      elements.overviewProblemBackup,
      failed.length
        ? `${failed.length} 条备份线路报告上次未成功；打开诊断页查看原因与下一步。`
        : "已读取备份线路状态；创建与验证仍需在诊断页显式操作",
    );
  }
}

function renderPresetPreview() {
  const target = elements.presetPreview;
  if (!target) return;
  const draft = state.presetDraft;
  if (!draft) {
    target.textContent = "选择一个预设查看将要修改的字段；预览不会保存，也不会跳过 expectedVersion。";
    return;
  }
  const entries = flattenConfig(draft.patch);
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

function applySettingsPayload(payload) {
  const data = isPlainObject(payload) ? payload : {};
  if (typeof data.version === "number" || (typeof data.version === "string" && data.version.trim())) {
    state.settingsVersion = data.version;
  }
  if (isPlainObject(data.config)) {
    state.config = data.config;
    state.settingsBaseline = normalizeBridgeBaseline(data.config);
    state.configLoaded = true;
    fillConfigForm(data.config);
    state.settingsDirty = false;
  }
  state.settingsMetadata = normalizeMetadata(data.metadata ?? state.settingsMetadata);
  state.settingsPresets = isPlainObject(data.presets) ? data.presets : {};
  renderSettingsMeta();
  renderPresetPreview();
  renderDebugStatus();
  renderSettingsDraftState();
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
  applySettingsPayload(response);
  if (successMessage) showToast(successMessage);
  return response;
}

async function saveSettings() {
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
    setNodeText(
      elements.configSaveState,
      `已保存（版本 ${state.settingsVersion ?? "未知"}）${needsRestart ? " · 连接设置需重启生效" : ""}`,
    );
    elements.reconnectNotice.hidden = !needsRestart;
    showToast("设置已保存。");
    await Promise.allSettled([
      loadStatus(),
      loadQzoneCommentsStatus(),
      loadBridgeStatus(),
    ]);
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
        state.settingsMetadata = normalizeMetadata(
          fresh?.metadata ?? state.settingsMetadata,
        );
        state.settingsPresets = isPlainObject(fresh?.presets)
          ? fresh.presets
          : state.settingsPresets;
        renderSettingsMeta();
        renderPresetPreview();
        renderSettingsDraftState();
      } catch (refreshError) {
        setInlineError(
          elements.configError,
          `保存冲突后读取最新配置失败：${getErrorMessage(refreshError)}`,
        );
      }
      setNodeText(elements.configSaveState, "冲突：草稿保留，未自动覆盖");
      setInlineError(
        elements.configError,
        "配置已被其他页面修改（409）。你的未保存草稿已保留，页面没有用服务端版本覆盖它；请对照版本号与字段人工确认后再保存。",
      );
      showToast("保存冲突；草稿保留，请人工确认后重试。", "error");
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
  setInlineError(elements.configError, "");
  try {
    await patchSettings(
      { policy: { paused: checked } },
      { successMessage: checked ? "机器人已暂停。" : "机器人已恢复。" },
    );
    state.paused = checked;
    if (elements.policyPaused) elements.policyPaused.checked = checked;
    await loadStatus();
  } catch (error) {
    elements.pauseToggle.checked = state.paused;
    if (error instanceof ApiError && error.status === 409) {
      await loadSettings();
      showToast("暂停状态保存冲突，已刷新最新配置。", "error");
    } else {
      showToast(getErrorMessage(error), "error");
    }
  } finally {
    elements.pauseToggle.disabled = false;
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
    const note = document.createElement("p");
    note.className = "field-note";
    note.textContent = "服务未返回能力与原因说明。";
    container.append(note);
    return;
  }
  const list = document.createElement("ul");
  list.className = "capability-list";
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = entry.available === false ? "is-unavailable" : "is-available";
    const name = document.createElement("strong");
    name.textContent = entry.name;
    const stateText = document.createElement("span");
    stateText.textContent =
      entry.available === false
        ? `不可用${entry.reason ? `：${safeServerText(entry.reason, "")}` : "（服务未说明原因）"}`
        : "可用";
    item.append(name, document.createTextNode(" "), stateText);
    list.append(item);
  }
  container.append(list);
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
  renderConsoleSection(
    elements.extensionsConsoleList,
    elements.extensionsConsoleReason,
    elements.extensionsConsoleDetail,
    data.extensions,
  );
}

async function loadConsole({ notify = false } = {}) {
  if (!state.token) return false;
  for (const node of [
    elements.identityError,
    elements.groupsConsoleError,
    elements.personaError,
    elements.extensionsConsoleError,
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
      elements.extensionsConsoleError,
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
    `当前显示：第 ${page} 页 · ${conditions}。修改上方条件后点“查询”才会从第一页应用新条件。`,
  );
  setNodeText(
    elements.ledgerExportScope,
    `导出范围：第 ${page} 页（${conditions}，${state.ledger.cursor ? `游标 ${state.ledger.cursor}` : "第一页"}）。服务端记录可能继续变化，不承诺不可变快照；撤回正文与秘密不会包含在导出中。`,
  );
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
  if (state.ledger.pending) {
    if (notify) showToast("上一页记录请求还在进行，请稍候。");
    return false;
  }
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
  for (const button of document.querySelectorAll("[data-preset]")) {
    button.disabled = locked;
  }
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
    elements.startDebugButton.disabled = Boolean(status?.session) || status?.available === false;
  }
  if (elements.updateDebugButton) {
    // 只有存在活动会话且不在撤销中时才允许带版本更新；普通设置仍只读。
    elements.updateDebugButton.disabled =
      !status?.session || status?.closing === true || status?.available === false;
  }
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
  setInlineError(elements.debugError, "");
  setBusy(elements.stopDebugButton, true);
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
  if (elements.memoryMeta) {
    const count = state.memoryMeta?.count ?? state.memories.length;
    const max = state.memoryMeta?.maxPerKey;
    elements.memoryMeta.textContent =
      max === undefined || max === null
        ? `当前范围 ${count} 条记忆`
        : `当前范围 ${count} / ${max} 条记忆`;
  }
  if (elements.clearMemoriesButton) {
    elements.clearMemoriesButton.disabled = !state.memoryScopeKey || !state.memories.length;
  }
  if (elements.memoryScopeNote) {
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
  if (!state.memoriesLoaded) {
    elements.memoryList.append(
      createEmptyState("正在读取记忆", "稍候片刻，本地数据会显示在这里。"),
    );
    return;
  }
  if (!state.memoryScopeKey) {
    elements.memoryList.append(
      createEmptyState("还没有记忆范围", "先在对话中产生记忆，或在本机会话中手动添加一条。"),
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
    item.className = "memory-item";
    const content = document.createElement("div");
    content.className = "memory-content";
    const text = document.createElement("p");
    text.className = "memory-text";
    text.textContent = String(memory.text ?? "");

    const meta = document.createElement("div");
    meta.className = "memory-meta";
    const type = document.createElement("span");
    type.className = "memory-badge memory-type";
    type.textContent = MEMORY_TYPE_LABELS[memory.type] ?? "事实";
    const importance = document.createElement("span");
    importance.className = "memory-badge memory-importance";
    importance.textContent = `重要度 ${memory.importance ?? 5}`;
    const source = document.createElement("span");
    source.className = "memory-badge memory-source";
    source.textContent = MEMORY_SOURCE_LABELS[memory.source] ?? "手动";
    const createdAt = document.createElement("time");
    const timestamp = formatMemoryTime(memory.updatedAt ?? memory.createdAt);
    createdAt.textContent = timestamp;
    createdAt.dateTime = String(memory.updatedAt ?? memory.createdAt ?? "");
    meta.append(type, importance, source, createdAt);
    content.append(text, meta);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary-button";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", "删除这条记忆");
    remove.title = "删除这条记忆";
    remove.disabled = !memory.id;
    remove.addEventListener("click", () => deleteMemory(memory));
    item.append(content, remove);
    elements.memoryList.append(item);
  }
}

function extractMemories(payload) {
  const value =
    payload?.memories ??
    payload?.data?.memories ??
    (Array.isArray(payload?.data) ? payload.data : payload);
  if (!Array.isArray(value)) return [];
  return value.filter(
    (memory) =>
      isPlainObject(memory) &&
      (typeof memory.id === "string" || typeof memory.id === "number") &&
      typeof memory.text === "string",
  );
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
    const payload = await requestJson(`/api/memories${query}`, { method: "GET" });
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
    await requestJson("/api/memories", {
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
    await requestJson(`/api/memories/${encodeURIComponent(String(memory.id))}${query}`, {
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
      `/api/memories?key=${encodeURIComponent(state.memoryScopeKey)}`,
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

  const body = document.createElement("div");
  body.className = "sticker-card-body";
  const summary = document.createElement("p");
  summary.className = "sticker-card-summary";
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
  footer.className = "sticker-card-footer";
  const metadata = document.createElement("span");
  metadata.className = "sticker-card-meta";
  metadata.textContent = `${stickerCategoryLabel(item.category)} · 使用 ${item.useCount} 次`;
  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "sticker-delete";
  deleteButton.textContent = "删除";
  deleteButton.addEventListener("click", () => deleteSticker(item.id));
  footer.append(metadata, deleteButton);
  body.append(summary, tags, footer);
  card.append(thumbButton, body);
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
  elements.qzoneResultBadge.className = `status-badge${
    details.tone ? ` is-${details.tone}` : ""
  }`;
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
  const buttons = [elements.reconnectButton, elements.reconnectAfterSaveButton];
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
    elements.reconnectNotice.hidden = true;
    await loadStatus();
  } catch (error) {
    setInlineError(elements.diagnosticError, getErrorMessage(error));
    showToast(getErrorMessage(error), "error");
  } finally {
    buttons.forEach((button) => setBusy(button, false));
  }
}

async function loadDiagnosticsPage() {
  await Promise.allSettled([loadBackups(), loadStatus()]);
}

const viewTitles = {
  overview: "概览",
  identities: "身份与关系",
  groups: "群与空间",
  memories: "记忆与辅助资料",
  ledger: "记录",
  persona: "人格",
  extensions: "扩展",
  settings: "设置",
  diagnostics: "诊断与备份",
};

function focusTarget(node, announce = false) {
  if (!node || typeof node.focus !== "function") return false;
  node.focus();
  if (announce) showToast("已定位到对应区域。");
  return true;
}

function goToSection(selector, announce = false) {
  if (!selector) return false;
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
    node.scrollIntoView({ block: "start" });
  }
  return true;
}

function goToView(name, section = "") {
  if (!name) return;
  activateView(name);
  if (section) goToSection(section, true);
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
  if (!viewTitles[name]) return;
  if (drawerIsOpen()) closeDrawer({ restoreFocus: false });
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === name;
    button.classList.toggle("is-active", active);
    if (active) {
      button.setAttribute("aria-current", "page");
    } else {
      button.removeAttribute("aria-current");
    }
  }
  for (const section of document.querySelectorAll("[data-tabpanel]")) {
    const active = section.dataset.tabpanel === name;
    section.classList.toggle("is-active", active);
    section.hidden = !active;
  }
  setNodeText(elements.viewTitle, viewTitles[name]);
  focusTarget(document.querySelector(`#view-${name}`));
  if (!state.token) return;
  if (name === "overview") {
    loadRuntime();
    if (!state.statusUpdatedAt) loadStatus();
  } else if (name === "memories") {
    if (!state.memoriesLoaded) loadMemories();
  } else if (name === "extensions") {
    if (!state.stickersLoaded) loadStickers();
    loadConsole();
  } else if (["identities", "groups", "persona"].includes(name)) {
    loadConsole();
  } else if (name === "ledger") {
    loadLedger(state.ledger.applied ? "refresh" : "new");
  } else if (name === "settings") {
    if (!state.configLoaded) loadSettings();
    loadDebugStatus();
  } else if (name === "diagnostics") {
    loadDiagnosticsPage();
  }
}

function bindEvents() {
  elements.mobileMenuButton.addEventListener("click", toggleDrawer);
  elements.drawerCloseButton.addEventListener("click", () => closeDrawer());
  elements.drawerScrim.addEventListener("click", () => closeDrawer());
  window.addEventListener("keydown", handleDrawerKeydown);
  if (drawerMedia && typeof drawerMedia.addEventListener === "function") {
    drawerMedia.addEventListener("change", (event) => {
      if (!event.matches) closeDrawer({ restoreFocus: false });
    });
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    button.addEventListener("click", () => activateView(button.dataset.view));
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

  elements.pauseToggle.addEventListener("change", () => {
    changePause(elements.pauseToggle.checked);
  });
  elements.mobilePauseButton.addEventListener("click", () => {
    changePause(!state.paused);
  });

  elements.refreshOverviewButton.addEventListener("click", () => {
    loadRuntime({ notify: true });
  });
  elements.refreshIdentityButton.addEventListener("click", () => {
    loadConsole({ notify: true });
  });
  elements.refreshExtensionsButton.addEventListener("click", () => {
    loadConsole({ notify: true });
  });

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
  elements.backupUploadFiles.addEventListener("change", () => {
    uploadBackupResource();
  });
  elements.validateRestoreButton.addEventListener("click", validateRestoreResource);

  elements.refreshStatusButton.addEventListener("click", () => {
    loadStatus({ notify: true });
  });
  elements.reconnectButton.addEventListener("click", reconnect);
}

async function initialize() {
  state.token = resolveConsoleToken();
  state.authInvalid = !state.token;
  bindEvents();
  applySettingsGroup(state.settingsGroup);
  renderSettingsDraftState();
  renderOverviewProblems();
  renderMemories();
  renderStickers();
  renderStatus();

  if (!state.token) {
    showTokenProblem();
    return;
  }

  clearTokenProblem();
  const statusLoaded = await loadStatus();
  if (statusLoaded || !state.authInvalid) {
    await Promise.allSettled([
      loadSettings(),
      loadRuntime(),
      loadBridgeStatus(),
    ]);
  }
}

initialize();
