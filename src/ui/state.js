import { getLocalNow } from "../lib/time.mjs";

export const DRAFT_KEY_PREFIX = "geminibot:draft:";
export const MAX_THREAD_CACHE_ENTRIES = 32;

export function getCachedThreadSnapshot(state, threadId) {
  if (!state?.threadCache || !threadId) return null;
  const hit = state.threadCache.get(threadId);
  if (!hit) return null;
  return {
    messages: Array.isArray(hit.messages) ? [...hit.messages] : [],
    hasMore: Boolean(hit.hasMore),
    totalCount: Number(hit.totalCount ?? (hit.messages || []).length),
    activeJob: hit.activeJob || null,
    updatedAt: hit.updatedAt || 0,
  };
}

export function setCachedThreadSnapshot(state, threadId, snapshot = {}) {
  if (!state || !threadId) return;
  state.threadCache ||= new Map();
  if (state.threadCache.has(threadId)) {
    state.threadCache.delete(threadId);
  } else if (state.threadCache.size >= MAX_THREAD_CACHE_ENTRIES) {
    const oldestKey = state.threadCache.keys().next().value;
    if (oldestKey !== undefined) state.threadCache.delete(oldestKey);
  }
  const msgs = Array.isArray(snapshot.messages) ? [...snapshot.messages] : [];
  state.threadCache.set(threadId, {
    messages: msgs,
    hasMore: Boolean(snapshot.hasMore),
    totalCount: Number(snapshot.totalCount ?? msgs.length),
    activeJob: snapshot.activeJob || null,
    updatedAt: Date.now(),
  });
}

export function removeMessageFromThreadState(state, threadId, msgId) {
  if (!state || !msgId) return;
  if (state.activeThreadId === threadId && Array.isArray(state.messages)) {
    state.messages = state.messages.filter((m) => m?.id !== msgId);
  }
  if (threadId && state.threadCache?.has(threadId)) {
    const snap = state.threadCache.get(threadId);
    const filtered = (snap.messages || []).filter((m) => m?.id !== msgId);
    state.threadCache.set(threadId, {
      ...snap,
      messages: filtered,
      totalCount: Math.max(0, Number(snap.totalCount || filtered.length) - (snap.messages.length - filtered.length)),
    });
  }
}

function getSafeStorage(storageOverride = null) {
  if (storageOverride) return storageOverride;
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {}
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {}
  return null;
}

export function loadThreadDraft(threadId, storageOverride = null) {
  if (!threadId) return "";
  const store = getSafeStorage(storageOverride);
  if (!store) return "";
  try {
    return String(store.getItem(`${DRAFT_KEY_PREFIX}${threadId}`) || "");
  } catch {
    return "";
  }
}

export function saveThreadDraft(threadId, text, storageOverride = null) {
  if (!threadId) return false;
  const val = String(text ?? "");
  const store = getSafeStorage(storageOverride);
  if (!store) return false;
  try {
    const key = `${DRAFT_KEY_PREFIX}${threadId}`;
    if (!val) {
      store.removeItem(key);
    } else {
      store.setItem(key, val);
    }
    return true;
  } catch {
    return false;
  }
}

export function clearThreadDraft(threadId, storageOverride = null) {
  if (!threadId) return false;
  const store = getSafeStorage(storageOverride);
  if (!store) return false;
  try {
    store.removeItem(`${DRAFT_KEY_PREFIX}${threadId}`);
    return true;
  } catch {
    return false;
  }
}

export function hydrateThreadDraft(state, threadId, storageOverride = null) {
  if (!state || !threadId) return "";
  state.drafts ||= {};
  if (typeof state.drafts[threadId] === "string" && state.drafts[threadId] !== "") {
    return state.drafts[threadId];
  }
  const stored = loadThreadDraft(threadId, storageOverride);
  if (stored) {
    state.drafts[threadId] = stored;
  } else if (state.drafts[threadId] === undefined) {
    state.drafts[threadId] = "";
  }
  return state.drafts[threadId];
}

export function setThreadDraft(state, threadId, text, storageOverride = null) {
  if (!state || !threadId) return "";
  const val = String(text ?? "");
  state.drafts ||= {};
  state.drafts[threadId] = val;
  saveThreadDraft(threadId, val, storageOverride);
  return val;
}

export function createInitialState() {
  return {
    bots: [],
    groups: [],
    sections: [],
    presets: [],
    arenaPresets: [],
    industryPacks: {},
    rolePacks: [],
    models: [],
    quotaSummary: null,
    blindPkStats: null,
    studio: {},
    activeJobs: {},
    counts: { diaries: 0, dailyReports: 0, topicsTodo: 0, artifacts: 0, unreadTimeline: 0 },
    unreadTimelineCount: 0,
    feishuStatus: null,
    daemonStatus: null,
    feishuHasSecret: false,
    feishuPairCode: null,
    nasEnv: null,
    clusterSummary: null,
    devicesData: null,
    syncConflicts: [],
    exportedPairingBundle: "",
    health: null,
    recoveryMode: false,
    recoveryInfo: null,
    privacyMode: false,
    pendingAtlasCount: 0,
    onThisDay: [],
    decisionSummary: null,
    decisionsOverview: null,
    decisionsLoading: false,
    decisionsError: "",
    todayDecisionFormOpen: false,
    todayDecisionDraft: null,
    todayReviewOpenId: null,
    atlasPatternsLoading: false,
    atlasDecisionFilter: "all",
    atlasReviewOpenId: null,
    atlasScrollToCalibration: false,
    canvasDocs: [],
    appliedCanvasMsgIds: new Set(),
    view: "today",
    sidebarCollapsed: false,
    mobileSidebarOpen: false,
    bootLoading: false,
    bootError: "",
    viewLoading: {
      today: false,
      atlas: false,
      calendar: false,
      diy: false,
      chat: false,
      canvas: false,
    },
    viewErrors: {
      today: "",
      atlas: "",
      calendar: "",
      diy: "",
      chat: "",
      canvas: "",
    },
    calMonth: getLocalNow().yearMonth,
    calYear: getLocalNow().year,
    calFilter: "all",
    calSubView: "calendar",
    selectedCalDate: null,
    calData: null,
    calLoading: false,
    calError: "",
    calYearData: null,
    calYearLoading: false,
    calYearError: "",
    calCompareMonthA: "",
    calCompareMonthB: "",
    calCompareData: null,
    calCompareLoading: false,
    calCompareError: "",
    calDigests: [],
    calPeriodDigestLevel: "monthly",
    calPeriodDigestPeriod: "",
    calPeriodDigestResult: null,
    calPeriodDigestEmptyMsg: "",
    calPeriodDigestError: "",
    calPeriodDigestLoading: false,
    calDigest: null,
    calDigestError: "",
    calDigestLoading: false,
    aiWorkSummary: null,
    aiWorkStatus: null,
    aiWorkList: [],
    aiWorkSnapshotDates: [],
    aiWorkActiveDate: "",
    aiWorkActiveDoc: null,
    aiWorkTrend: null,
    aiWorkTrendDays: 30,
    aiWorkTierCard: null,
    aiWorkTierLoading: false,
    aiWorkLoading: false,
    aiWorkGenerating: false,
    aiWorkSyncing: false,
    aiWorkError: "",
    insightsData: null,
    insightsError: "",
    insightsNarrative: "",
    insightsNarrError: "",
    insNarrLoading: false,
    atlas: null,
    atlasSnapshots: [],
    atlasEvolution: [],
    atlasSnapshotSaving: false,
    atlasError: "",
    atlasShowPast: false,
    atlasShowTrash: false,
    atlasShowUnverified: false,
    atlasRevOpenMap: {},
    atlasAddMode: false,
    atlasEditId: null,
    atlasLoading: false,
    atlasFetching: false,
    activeCanvasDoc: null,
    canvasSelection: { start: 0, end: 0, text: "" },
    canvasDiff: null,
    canvasPreview: false,
    canvasRewriting: false,
    canvasLoading: false,
    canvasError: "",
    lastCanvasOpenOpts: null,
    diyTab: "appearance",
    diyDrafts: { feishu: null, nas: null },
    diyDirty: { appearance: false, profile: false, routines: false, models: false, feishu: false, nas: false, updates: false },
    diyLoading: { models: false, feishu: false, nas: false },
    diyErrors: { models: "", feishu: "", nas: "" },
    updateInfo: null,
    updateChecking: false,
    updateInstalling: false,
    updateInstallError: "",
    whatsNewAutoChecked: false,
    quotaUsage: null,
    onboardingStep: 1,
    onboardingForceOpen: false,
    onboardingBusy: false,
    onboardingDraft: null,
    activeThreadId: null,
    activeIsGroup: false,
    selectThreadSeq: 0,
    threadCache: new Map(),
    messages: [],
    threadHasMore: false,
    threadTotalCount: 0,
    loadingOlderMessages: false,
    expandedMagIds: new Set(),
    altComparingIds: new Set(),
    blindPkRunningIds: new Set(),
    loadedRemoteImages: new Set(),
    activeJob: null,
    chatSending: false,
    chatSendingThreadId: "",
    hasUnreadBelow: false,
    pollErrorCount: 0,
    pollError: "",
    forceFullPoll: false,
    showArchived: false,
    drawerOpen: false,
    drawerTab: "records",
    diaryViewMode: "polished",
    drawerIndex: null,
    drawerIndexError: "",
    drawerLoading: false,
    drawerSearching: false,
    drawerDocError: "",
    drawerSearchError: "",
    drawerRelPath: null,
    drawerText: "",
    drawerParsedDiary: null,
    drawerReadOnly: false,
    drawerEditing: false,
    drawerQuery: "",
    drawerSearchHits: null,
    showDoneTopics: false,
    topicMetricId: null,
    selectedWorkflowGroupId: null,
    modal: null,
    confirmDialog: null,
    undoAction: null,
    drafts: {},
    pendingRefs: {},
    pendingAttachments: {},
    modelOverrides: {},
    urlBarOpen: false,
    floatPop: null,
    recording: false,
  };
}
