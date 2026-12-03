// background.js - Service Worker xử lý dịch ngầm từ phím tắt & Proxy/Controller cho VieNeu-TTS

importScripts('glossary-utils.js', 'url-validator.js', 'tts-icon-describer.js', 'export-profiler.js');

const VIENEU_NATIVE_HOST = 'com.stv.vieneu_host';
const DEFAULT_VIENEU_URL = 'http://127.0.0.1:8000';
const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'stepfun/step-3.5-flash';
const DEFAULT_PROMPT = 'Dịch toàn bộ nội dung sau sang tiếng Việt chuẩn, mượt mà, tự nhiên theo văn phong tiểu thuyết. Giữ nguyên định dạng xuống dòng.';
const DEFAULT_REASONING_EFFORT = 'off';
const DEFAULT_TRANSLATION_MAX_TOKENS = 16384;
const TTS_ICON_CACHE_KEY = 'stv_tts_icon_cache';
const TTS_CUSTOM_ICONS_KEY = 'stv_tts_custom_icons';
const TTS_ICON_CACHE_MAX = 500;
const API_ORIGIN_STRIP_RULE_ID = 1001;
const COLAB_ORIGIN_STRIP_RULE_ID = 1002;
let lastSyncedApiDnrKey = null;
let lastSyncedColabDnrKey = null;

function getApiEndpointOriginInfo(rawEndpoint) {
    try {
        const parsed = new URL(String(rawEndpoint || '').trim());
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
            return null;
        }
        return {
            origin: parsed.origin,
            host: parsed.host,
            hostname: parsed.hostname,
            originPattern: `${parsed.protocol}//${parsed.hostname}/*`,
            urlFilter: `|${parsed.origin}/`
        };
    } catch {
        return null;
    }
}

async function hasApiEndpointHostPermission(rawEndpoint) {
    const info = getApiEndpointOriginInfo(rawEndpoint);
    if (!info) return false;
    if (typeof chrome === 'undefined' || !chrome.permissions || typeof chrome.permissions.contains !== 'function') {
        return false;
    }
    try {
        return Boolean(await chrome.permissions.contains({ origins: [info.originPattern] }));
    } catch {
        return false;
    }
}

async function syncApiOriginStripRule(rawEndpoint = null, { force = false } = {}) {
    if (
        typeof chrome === 'undefined' ||
        !chrome.declarativeNetRequest ||
        typeof chrome.declarativeNetRequest.updateDynamicRules !== 'function'
    ) {
        return { ok: false, unsupported: true, active: false };
    }

    try {
        let resolvedEndpoint = rawEndpoint;
        if (resolvedEndpoint == null) {
            const stored = (chrome.storage && chrome.storage.local)
                ? await chrome.storage.local.get(['endpoint'])
                : {};
            resolvedEndpoint = stored?.endpoint || DEFAULT_ENDPOINT;
        }

        const info = getApiEndpointOriginInfo(resolvedEndpoint);
        if (!info) {
            if (force || lastSyncedApiDnrKey !== 'none') {
                await chrome.declarativeNetRequest.updateDynamicRules({
                    removeRuleIds: [API_ORIGIN_STRIP_RULE_ID],
                    addRules: []
                });
            }
            lastSyncedApiDnrKey = 'none';
            return { ok: true, active: false, origin: '', originPattern: '', hasPermission: false };
        }

        const hasPermission = await hasApiEndpointHostPermission(resolvedEndpoint);
        const cacheKey = `${hasPermission ? '1' : '0'}|${info.urlFilter}`;
        if (!force && lastSyncedApiDnrKey === cacheKey) {
            return {
                ok: true,
                active: hasPermission,
                origin: info.origin,
                originPattern: info.originPattern,
                urlFilter: info.urlFilter,
                hasPermission,
                cached: true
            };
        }

        if (hasPermission) {
            const condition = {
                urlFilter: info.urlFilter,
                resourceTypes: ['xmlhttprequest', 'other']
            };
            const extId = typeof chrome.runtime?.id === 'string' ? chrome.runtime.id.trim().toLowerCase() : '';
            if (extId && /^[a-z0-9.-]+$/.test(extId)) {
                condition.initiatorDomains = [extId];
            }
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: [API_ORIGIN_STRIP_RULE_ID],
                addRules: [{
                    id: API_ORIGIN_STRIP_RULE_ID,
                    priority: 1,
                    action: {
                        type: 'modifyHeaders',
                        requestHeaders: [
                            { header: 'origin', operation: 'remove' }
                        ]
                    },
                    condition
                }]
            });
        } else {
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: [API_ORIGIN_STRIP_RULE_ID],
                addRules: []
            });
        }

        lastSyncedApiDnrKey = cacheKey;
        return {
            ok: true,
            active: hasPermission,
            origin: info.origin,
            originPattern: info.originPattern,
            urlFilter: info.urlFilter,
            hasPermission
        };
    } catch (err) {
        console.warn('[STV Background] syncApiOriginStripRule failed:', err);
        return { ok: false, active: false, error: err?.message || String(err) };
    }
}

async function syncColabOriginStripRule(rawColabUrl = null, { force = false } = {}) {
    if (
        typeof chrome === 'undefined' ||
        !chrome.declarativeNetRequest ||
        typeof chrome.declarativeNetRequest.updateDynamicRules !== 'function'
    ) {
        return { ok: false, unsupported: true, active: false };
    }

    try {
        let resolvedUrl = rawColabUrl;
        if (resolvedUrl == null) {
            const stored = (chrome.storage && chrome.storage.local)
                ? await chrome.storage.local.get(['ttsColabUrl'])
                : {};
            resolvedUrl = stored?.ttsColabUrl || '';
        }

        const info = getApiEndpointOriginInfo(resolvedUrl);
        if (!info) {
            if (force || lastSyncedColabDnrKey !== 'none') {
                await chrome.declarativeNetRequest.updateDynamicRules({
                    removeRuleIds: [COLAB_ORIGIN_STRIP_RULE_ID],
                    addRules: []
                });
            }
            lastSyncedColabDnrKey = 'none';
            return { ok: true, active: false, origin: '', originPattern: '', hasPermission: false };
        }

        const hasPermission = await hasApiEndpointHostPermission(resolvedUrl);
        const cacheKey = `${hasPermission ? '1' : '0'}|${info.urlFilter}`;
        if (!force && lastSyncedColabDnrKey === cacheKey) {
            return { ok: true, active: hasPermission, origin: info.origin, hasPermission, cached: true };
        }

        if (hasPermission) {
            const condition = {
                urlFilter: info.urlFilter,
                resourceTypes: ['xmlhttprequest', 'other']
            };
            const extId = typeof chrome.runtime?.id === 'string' ? chrome.runtime.id.trim().toLowerCase() : '';
            if (extId && /^[a-z0-9.-]+$/.test(extId)) {
                condition.initiatorDomains = [extId];
            }
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: [COLAB_ORIGIN_STRIP_RULE_ID],
                addRules: [{
                    id: COLAB_ORIGIN_STRIP_RULE_ID,
                    priority: 1,
                    action: {
                        type: 'modifyHeaders',
                        requestHeaders: [
                            { header: 'origin', operation: 'remove' }
                        ]
                    },
                    condition
                }]
            });
        } else {
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: [COLAB_ORIGIN_STRIP_RULE_ID],
                addRules: []
            });
        }

        lastSyncedColabDnrKey = cacheKey;
        return { ok: true, active: hasPermission, origin: info.origin, hasPermission };
    } catch (err) {
        console.warn('[STV Background] syncColabOriginStripRule failed:', err);
        return { ok: false, active: false, error: err?.message || String(err) };
    }
}

async function decorateForbiddenOriginError(rawMsg, status, endpoint) {
    const msg = String(rawMsg || '');
    if (msg.includes('Cấp quyền API')) return msg;
    const isForbidden = status === 403 || /\bFORBIDDEN\b|permission_error|do not have permission/i.test(msg);
    if (!isForbidden) return rawMsg;
    const hasPerm = await hasApiEndpointHostPermission(endpoint);
    if (hasPerm) return rawMsg;
    const targetHost = getApiEndpointOriginInfo(endpoint)?.host || endpoint;
    return `${msg} — Hãy mở Popup → Cài đặt → bấm "Cấp quyền API" (hoặc "Lưu cấu hình") để cấp quyền cho ${targetHost}.`;
}

function mergeTtsIconCache(existingCache, updates, lang = 'vi') {
    const describer = globalThis.STV_IconDescriber || null;
    const normKeyFn = describer?.normalizeCacheKey || ((s) => String(s || '').trim().replace(/\s+/g, ' '));
    const stripFn = describer?.stripResidualIcons || ((s) => String(s || '').trim());
    const safeLang = lang === 'en' ? 'en' : 'vi';
    const nextCache = (existingCache && typeof existingCache === 'object' && !Array.isArray(existingCache))
        ? { ...existingCache }
        : {};
    const flatUpdates = {};
    let changed = false;
    const now = Date.now();

    for (const [rawKey, rawGloss] of Object.entries(updates || {})) {
        const key = normKeyFn(rawKey);
        const gloss = stripFn(String(rawGloss || '')).trim();
        if (!key || !gloss || gloss.length > 60) continue;
        const prev = (nextCache[key] && typeof nextCache[key] === 'object') ? nextCache[key] : {};
        if (prev[safeLang] !== gloss) {
            changed = true;
        }
        nextCache[key] = { ...prev, [safeLang]: gloss, ts: now };
        flatUpdates[key] = { ...nextCache[key] };
    }

    const keys = Object.keys(nextCache);
    if (keys.length > TTS_ICON_CACHE_MAX) {
        keys.sort((a, b) => (Number(nextCache[a]?.ts) || 0) - (Number(nextCache[b]?.ts) || 0));
        const removeCount = keys.length - TTS_ICON_CACHE_MAX;
        for (let i = 0; i < removeCount; i++) {
            delete nextCache[keys[i]];
        }
        changed = true;
    }

    return { merged: nextCache, changed, flatUpdates };
}

function flattenIconCacheForRuntime(rawCache) {
    if (!rawCache || typeof rawCache !== 'object' || Array.isArray(rawCache)) return {};
    const out = {};
    for (const [k, entry] of Object.entries(rawCache)) {
        if (!k || !entry) continue;
        if (typeof entry === 'string') {
            out[k] = { vi: entry };
        } else if (typeof entry === 'object') {
            const compact = {};
            if (typeof entry.vi === 'string' && entry.vi.trim()) compact.vi = entry.vi.trim();
            if (typeof entry.en === 'string' && entry.en.trim()) compact.en = entry.en.trim();
            if (compact.vi || compact.en) out[k] = compact;
        }
    }
    return out;
}

// Enforce secret isolation: Content scripts cannot read chrome.storage.local
async function initSecretIsolation() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && typeof chrome.storage.local.setAccessLevel === 'function') {
        try {
            await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
            console.log('[STV Background] chrome.storage.local accessLevel set to TRUSTED_CONTEXTS');
        } catch (err) {
            console.warn('[STV Background] Failed to setAccessLevel on storage.local:', err);
        }
    }
}

// Run immediately upon worker startup
initSecretIsolation();
void syncApiOriginStripRule(null, { force: true });

// Ensure access level and default configuration on install/update
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onInstalled) {
    chrome.runtime.onInstalled.addListener(async () => {
        await initSecretIsolation();
        const stored = await chrome.storage.local.get(['endpoint', 'model', 'prompt', 'stv_active_glossary_profile']);
        const defaults = {};
        if (!stored?.endpoint) defaults.endpoint = DEFAULT_ENDPOINT;
        if (!stored?.model) defaults.model = DEFAULT_MODEL;
        if (!stored?.prompt) defaults.prompt = DEFAULT_PROMPT;
        if (!stored?.stv_active_glossary_profile) defaults.stv_active_glossary_profile = 'Default';
        if (Object.keys(defaults).length > 0) {
            await chrome.storage.local.set(defaults);
        }
        await syncApiOriginStripRule(null, { force: true });
    });
}

if (typeof chrome !== 'undefined') {
    chrome.runtime?.onStartup?.addListener(() => {
        void syncApiOriginStripRule(null, { force: true });
    });
    chrome.storage?.onChanged?.addListener((changes, areaName) => {
        if (areaName === 'local' && changes?.endpoint) {
            void syncApiOriginStripRule(changes.endpoint.newValue || DEFAULT_ENDPOINT, { force: true });
        }
        if (areaName === 'local' && changes?.ttsColabUrl) {
            void syncColabOriginStripRule(changes.ttsColabUrl.newValue || '', { force: true });
        }
    });
    chrome.permissions?.onAdded?.addListener(() => {
        void syncApiOriginStripRule(null, { force: true });
        void syncColabOriginStripRule(null, { force: true });
    });
    chrome.permissions?.onRemoved?.addListener(() => {
        void syncApiOriginStripRule(null, { force: true });
        void syncColabOriginStripRule(null, { force: true });
    });
}

// Quản lý preload chương tiếp theo & tự động chuyển chương
const preloadedChapters = new Map(); // preloadId -> entry
const pendingAutoAdvance = new Map(); // tabId -> { targetUrl, mode, preloadId, startedAt }
const exportRawCache = new Map(); // preloadId -> { preloadId, tabId, targetUrl, exportSessionId, origChunks, nextUrl, pendingNextUrl, createdAt }
const exportProbeControllers = new Map(); // exportSessionId -> Set<AbortController>
const exportGlossaryControllers = new Map(); // exportSessionId -> Set<AbortController>
const glossarySaveQueues = new Map(); // activeProfile -> Promise
const ajaxOnlyHosts = new Map(); // hostname -> { detectedAt }
const exportVerificationTabs = new Map(); // exportSessionId -> { verifyTabId, originTabId, targetUrl, pendingNextGraceUsed, createdAt }
const EXPORT_RAW_CACHE_MAX = 60;
const AJAX_HOST_CACHE_MAX = 100;
const DEFAULT_EXPORT_FETCH_PACE = 'natural';
const LAST_EXPORT_TRACE_STORAGE_KEY = 'stv_last_export_trace';
const exportTraceSessions = new Map(); // exportSessionId -> recorder
const activeExportSessionByTab = new Map(); // tabId -> exportSessionId
const preloadChapterHints = new Map(); // preloadId -> chapterNumber
let lastCompletedExportTrace = null;

function getExportProfiler() {
    return globalThis.STV_ExportProfiler || null;
}

function getPerfNow() {
    const profiler = getExportProfiler();
    if (profiler && typeof profiler.nowPerf === 'function') {
        return profiler.nowPerf();
    }
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        return performance.now();
    }
    return Date.now();
}

function roundTraceMs(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num < 0) return 0;
    return Math.round(num * 100) / 100;
}

function extractSseReasoningDelta(parsed) {
    const choiceDelta = parsed?.choices?.[0]?.delta;
    if (!choiceDelta || typeof choiceDelta !== 'object') return '';
    if (typeof choiceDelta.reasoning_content === 'string') return choiceDelta.reasoning_content;
    if (typeof choiceDelta.reasoning === 'string') return choiceDelta.reasoning;
    if (Array.isArray(choiceDelta.reasoning_details)) {
        let acc = '';
        for (const item of choiceDelta.reasoning_details) {
            if (typeof item === 'string') acc += item;
            else if (item && typeof item.text === 'string') acc += item.text;
            else if (item && typeof item.summary === 'string') acc += item.summary;
        }
        return acc;
    }
    return '';
}

function getOrCreateBgTraceRecorder(sessionId, meta = {}) {
    const profiler = getExportProfiler();
    const sid = String(sessionId || '').trim();
    if (!profiler || !sid) return null;
    let rec = exportTraceSessions.get(sid);
    if (!rec) {
        rec = profiler.createSessionRecorder(sid, 'background', meta);
        exportTraceSessions.set(sid, rec);
        if (exportTraceSessions.size > 5) {
            const oldestKey = exportTraceSessions.keys().next().value;
            if (oldestKey && oldestKey !== sid) {
                exportTraceSessions.delete(oldestKey);
            }
        }
    } else if (meta && typeof meta === 'object') {
        rec.setMeta(meta);
    }
    return rec;
}

function resolveBgTraceRecorder(sessionId, tabId = null) {
    const sid = String(sessionId || '').trim();
    if (sid && exportTraceSessions.has(sid)) {
        return exportTraceSessions.get(sid);
    }
    if (tabId != null && activeExportSessionByTab.has(tabId)) {
        const mappedSid = activeExportSessionByTab.get(tabId);
        if (mappedSid && exportTraceSessions.has(mappedSid)) {
            return exportTraceSessions.get(mappedSid);
        }
    }
    return null;
}

function bgStartSpan(sessionId, tabId, stage, name, meta = {}) {
    const rec = resolveBgTraceRecorder(sessionId, tabId);
    if (!rec) return null;
    return rec.startSpan(stage, name, meta);
}

function bgRecordEvent(sessionId, tabId, stage, name, meta = {}) {
    const rec = resolveBgTraceRecorder(sessionId, tabId);
    if (!rec) return null;
    return rec.event(stage, name, meta);
}

function normalizeExportFetchPace(raw) {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'gentle' || val === 'fast') return val;
    return DEFAULT_EXPORT_FETCH_PACE;
}

function getHostKeyFromUrl(rawUrl) {
    try {
        return new URL(String(rawUrl || '')).hostname.toLowerCase();
    } catch {
        return '';
    }
}

function isAjaxOnlyHost(hostname) {
    if (!hostname) return false;
    const entry = ajaxOnlyHosts.get(hostname);
    if (!entry) return false;
    if (Date.now() - (entry.detectedAt || 0) > PRELOAD_MAX_AGE_MS) {
        ajaxOnlyHosts.delete(hostname);
        return false;
    }
    return true;
}

function markAjaxOnlyHost(hostname) {
    if (!hostname) return;
    ajaxOnlyHosts.delete(hostname);
    ajaxOnlyHosts.set(hostname, { detectedAt: Date.now() });
    const now = Date.now();
    for (const [key, item] of Array.from(ajaxOnlyHosts.entries())) {
        if (!item || (now - (item.detectedAt || 0) > PRELOAD_MAX_AGE_MS) || ajaxOnlyHosts.size > AJAX_HOST_CACHE_MAX) {
            ajaxOnlyHosts.delete(key);
        }
    }
}

function cleanupExportVerificationSession(exportSessionId, { closeTab = false } = {}) {
    if (!exportSessionId) return;
    const track = exportVerificationTabs.get(exportSessionId);
    if (!track) return;
    exportVerificationTabs.delete(exportSessionId);
    if (closeTab && track.verifyTabId && typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.remove === 'function') {
        try {
            Promise.resolve(chrome.tabs.remove(track.verifyTabId)).catch(() => {});
        } catch {}
    }
}

function registerExportController(store, sessionId, controller) {
    if (!sessionId || !controller) return;
    let set = store.get(sessionId);
    if (!set) {
        set = new Set();
        store.set(sessionId, set);
    }
    set.add(controller);
}

function unregisterExportController(store, sessionId, controller) {
    if (!sessionId || !controller) return;
    const set = store.get(sessionId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) store.delete(sessionId);
}

function abortExportControllerSet(store, sessionId) {
    if (!sessionId) return;
    const set = store.get(sessionId);
    if (!set) return;
    for (const ctrl of Array.from(set)) {
        try { ctrl.abort(); } catch {}
    }
    set.clear();
    store.delete(sessionId);
}

function cacheExportRawEntry(entry) {
    if (!entry || !entry.preloadId) return;
    exportRawCache.delete(entry.preloadId);
    exportRawCache.set(entry.preloadId, entry);
    const now = Date.now();
    for (const [key, item] of Array.from(exportRawCache.entries())) {
        if (!item || (now - (item.createdAt || 0) > PRELOAD_MAX_AGE_MS) || exportRawCache.size > EXPORT_RAW_CACHE_MAX) {
            exportRawCache.delete(key);
        }
    }
}

function enqueueGlossaryProfileOp(profile, task) {
    const profileKey = profile || 'Default';
    const prev = glossarySaveQueues.get(profileKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => task(profileKey));
    const tail = run.catch(() => {}).finally(() => {
        if (glossarySaveQueues.get(profileKey) === tail) {
            glossarySaveQueues.delete(profileKey);
        }
    });
    glossarySaveQueues.set(profileKey, tail);
    return run;
}

async function setPendingAutoAdvance(tabId, data) {
    pendingAutoAdvance.set(tabId, data);
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            await chrome.storage.session.set({ [`stv_pending_auto_advance_${tabId}`]: data });
        }
    } catch {}
}

async function getAndDeletePendingAutoAdvance(tabId) {
    let pending = pendingAutoAdvance.get(tabId) || null;
    pendingAutoAdvance.delete(tabId);
    const key = `stv_pending_auto_advance_${tabId}`;
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            if (!pending) {
                const res = await chrome.storage.session.get(key);
                pending = res ? res[key] || null : null;
            }
            if (pending) {
                await chrome.storage.session.remove(key);
            }
        }
    } catch {}
    return pending;
}

async function deletePendingAutoAdvance(tabId) {
    pendingAutoAdvance.delete(tabId);
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            await chrome.storage.session.remove(`stv_pending_auto_advance_${tabId}`);
        }
    } catch {}
}

const PRELOAD_SESSION_PREFIX = 'stv_preload_';
const PRELOAD_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function serializePreloadEntry(entry) {
    if (!entry) return null;
    return {
        preloadId: entry.preloadId,
        tabId: entry.tabId,
        targetUrl: entry.targetUrl,
        mode: entry.mode,
        status: entry.status,
        origChunks: Array.isArray(entry.origChunks) ? entry.origChunks : null,
        nextNextUrl: entry.nextNextUrl || null,
        pureTextForAPI: entry.pureTextForAPI || '',
        finalSystemPrompt: entry.finalSystemPrompt || '',
        sentGlossary: entry.sentGlossary || {},
        activeProfile: entry.activeProfile || 'Default',
        model: entry.model || '',
        fullText: entry.fullText || '',
        glossarySaved: Boolean(entry.glossarySaved),
        glossaryDebug: entry.glossaryDebug || null,
        error: entry.error || '',
        consumedByPage: Boolean(entry.consumedByPage),
        createdAt: entry.createdAt || Date.now()
    };
}

function hydratePreloadEntry(data) {
    if (!data || !data.preloadId) return null;
    return {
        ...data,
        abortController: new AbortController(),
        subscribers: new Set()
    };
}

function isSessionPreloadValid(raw, now = Date.now()) {
    return Boolean(
        raw &&
        raw.preloadId &&
        raw.status === 'ready' &&
        !raw.consumedByPage &&
        (now - (raw.createdAt || 0) <= PRELOAD_MAX_AGE_MS)
    );
}

async function savePreloadEntryToSession(entry) {
    if (!entry || !entry.preloadId || entry.status !== 'ready' || entry.consumedByPage) return;
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            await chrome.storage.session.set({
                [`${PRELOAD_SESSION_PREFIX}${entry.preloadId}`]: serializePreloadEntry(entry)
            });
        }
    } catch {}
}

async function removePreloadEntryFromSession(preloadId) {
    if (!preloadId) return;
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            await chrome.storage.session.remove(`${PRELOAD_SESSION_PREFIX}${preloadId}`);
        }
    } catch {}
}

async function getOrRestorePreloadEntry(preloadId) {
    if (!preloadId) return null;
    const existing = preloadedChapters.get(preloadId);
    if (existing) return existing;
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            const key = `${PRELOAD_SESSION_PREFIX}${preloadId}`;
            const res = await chrome.storage.session.get(key);
            const raw = res ? res[key] : null;
            if (!isSessionPreloadValid(raw)) {
                if (raw) await chrome.storage.session.remove(key);
                return null;
            }
            const hydrated = hydratePreloadEntry(raw);
            if (hydrated) {
                preloadedChapters.set(preloadId, hydrated);
                return hydrated;
            }
        }
    } catch {}
    return null;
}

async function restoreAllPreloadsFromSession() {
    try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session) return;
        const all = await chrome.storage.session.get(null);
        if (!all || typeof all !== 'object') return;
        const staleKeys = [];
        const now = Date.now();
        for (const [k, raw] of Object.entries(all)) {
            if (!k.startsWith(PRELOAD_SESSION_PREFIX)) continue;
            if (!isSessionPreloadValid(raw, now)) {
                staleKeys.push(k);
                continue;
            }
            if (!preloadedChapters.has(raw.preloadId)) {
                const hydrated = hydratePreloadEntry(raw);
                if (hydrated) {
                    preloadedChapters.set(raw.preloadId, hydrated);
                }
            }
        }
        if (staleKeys.length > 0) {
            await chrome.storage.session.remove(staleKeys);
        }
    } catch {}
}

restoreAllPreloadsFromSession();

function makePreloadId(tabId, url) {
    return `${tabId}|${url}`;
}

function broadcastPreloadEvent(entry, msg) {
    if (!entry || !entry.subscribers) return;
    for (const port of Array.from(entry.subscribers)) {
        try {
            port.postMessage(msg);
        } catch {
            entry.subscribers.delete(port);
        }
    }
}

function cleanupTabPreloads(tabId, keepPreloadId = null, options = {}) {
    const { targetUrlFilter = null, forceAll = false } = options || {};
    for (const [id, entry] of Array.from(preloadedChapters.entries())) {
        if (entry.tabId !== tabId || id === keepPreloadId) continue;
        // Giữ lại preload đã bàn giao cho trang hiện tại để tránh tự ngắt giữa chừng
        if (!forceAll && entry.consumedByPage) continue;
        if (targetUrlFilter && entry.targetUrl !== targetUrlFilter) continue;
        if (entry.abortController && !entry.abortController.signal.aborted) {
            try { entry.abortController.abort(); } catch {}
        }
        entry.status = 'aborted';
        preloadedChapters.delete(id);
        removePreloadEntryFromSession(id);
    }
    if (targetUrlFilter) {
        const targetId = makePreloadId(tabId, targetUrlFilter);
        if (targetId !== keepPreloadId && !preloadedChapters.has(targetId)) {
            removePreloadEntryFromSession(targetId);
        }
    }
}

function invalidatePreloadAndRawCaches() {
    exportRawCache.clear();
    for (const [id, entry] of Array.from(preloadedChapters.entries())) {
        if (entry && entry.consumedByPage) continue;
        if (entry && entry.abortController && !entry.abortController.signal.aborted) {
            try { entry.abortController.abort(); } catch {}
        }
        if (entry) entry.status = 'aborted';
        preloadedChapters.delete(id);
        removePreloadEntryFromSession(id);
    }
}

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'extractChineseAttr')) return;
        const prev = changes.extractChineseAttr.oldValue;
        const next = changes.extractChineseAttr.newValue;
        if (prev !== next) {
            invalidatePreloadAndRawCaches();
        }
    });
}

function decodeHtmlBuffer(buffer, contentType = '') {
    const bytes = new Uint8Array(buffer);
    let charset = '';
    const ctMatch = String(contentType || '').match(/charset=([^;\s"']+)/i);
    if (ctMatch) {
        charset = ctMatch[1].trim().toLowerCase();
    } else {
        let headStr = '';
        const limit = Math.min(bytes.length, 2048);
        for (let i = 0; i < limit; i++) headStr += String.fromCharCode(bytes[i]);
        const metaMatch = headStr.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i);
        if (metaMatch) charset = metaMatch[1].trim().toLowerCase();
    }
    if (charset === 'gbk' || charset === 'gb2312') charset = 'gb18030';
    try {
        return new TextDecoder(charset || 'utf-8').decode(bytes);
    } catch {
        return new TextDecoder('utf-8').decode(bytes);
    }
}

async function saveGlossaryTermsFromBackground(fullText, activeProfile) {
    if (!globalThis.STV_GlossaryUtils || typeof globalThis.STV_GlossaryUtils.saveGlossaryFromFullText !== 'function') {
        return { activeProfile: activeProfile || 'Default', newTerms: {}, skippedTerms: [], updated: false, existingGlossary: null };
    }
    let profile = activeProfile;
    if (!profile && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        const profData = await chrome.storage.local.get(['stv_active_glossary_profile']);
        profile = profData.stv_active_glossary_profile || 'Default';
    }
    profile = profile || 'Default';

    return await enqueueGlossaryProfileOp(profile, async (profKey) => {
        const res = await globalThis.STV_GlossaryUtils.saveGlossaryFromFullText(fullText, profKey);
        if (res.skippedTerms.length > 0) {
            console.log(`[STV Background] Đã lọc bỏ ${res.skippedTerms.length} mục glossary rác/không hợp lệ:`, res.skippedTerms);
        }
        if (res.updated) {
            console.log(`[STV Background] Đã cập nhật glossary tự động cho bộ từ điển "${res.activeProfile}":`, res.existingGlossary);
        }
        return res;
    });
}

async function savePreExtractedGlossaryTerms(newTerms, skippedTerms = [], activeProfile = '') {
    let profile = activeProfile;
    if (!profile && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        const profData = await chrome.storage.local.get(['stv_active_glossary_profile']);
        profile = profData.stv_active_glossary_profile || 'Default';
    }
    profile = profile || 'Default';

    if (
        !newTerms ||
        Object.keys(newTerms).length === 0 ||
        typeof chrome === 'undefined' ||
        !chrome.storage ||
        !chrome.storage.local ||
        !globalThis.STV_GlossaryUtils ||
        typeof globalThis.STV_GlossaryUtils.mergeGlossaryTerms !== 'function'
    ) {
        return { activeProfile: profile, newTerms: newTerms || {}, skippedTerms, updated: false, existingGlossary: null };
    }

    return await enqueueGlossaryProfileOp(profile, async (profKey) => {
        const glossaryKey = `stv_glossary_profile_${profKey}`;
        const result = await chrome.storage.local.get([glossaryKey]);
        const existingGlossary = result[glossaryKey] || {};
        const { merged, updated } = globalThis.STV_GlossaryUtils.mergeGlossaryTerms(existingGlossary, newTerms);
        if (updated) {
            await chrome.storage.local.set({ [glossaryKey]: merged });
            console.log(`[STV Background] Pre-extracted ${Object.keys(newTerms).length} glossary terms into "${profKey}"`);
        }
        return { activeProfile: profKey, newTerms, skippedTerms, updated, existingGlossary: merged };
    });
}

async function extractChunksFromPreloadedHtml(tabId, html, targetUrl, savedSelector, extractOptions = {}) {
    const runOnce = () => chrome.scripting.executeScript({
        target: { tabId },
        func: (htmlStr, pageUrl, sel, opts) => {
            if (typeof window.STV_extractFromHtml !== 'function') {
                return { missingExtractor: true };
            }
            return window.STV_extractFromHtml(htmlStr, pageUrl, sel, opts);
        },
        args: [html, targetUrl, savedSelector, extractOptions]
    });

    let res = await runOnce();
    let payload = res && res[0] ? res[0].result : null;
    if (payload && payload.missingExtractor) {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['extractor.js'] });
        res = await runOnce();
        payload = res && res[0] ? res[0].result : null;
    }
    return payload;
}

function isCloudflareOrCaptchaHtml(htmlStr) {
    const raw = String(htmlStr || '');
    if (!raw) return false;
    return /challenges\.cloudflare\.com|cf-turnstile|__cf_chl|just a moment|attention required|verify you are human|cf-browser-verification|ddos-guard/i.test(raw);
}

function createCaptchaRequiredError(targetUrl, reason = 'captcha_required', message = '') {
    const err = new Error(message || 'Trang web yêu cầu xác minh Captcha (Cloudflare). Hãy mở trang xác minh để tiếp tục.');
    err.captchaRequired = true;
    err.reason = reason;
    err.targetUrl = targetUrl || '';
    return err;
}

function isSameOriginUrl(urlA, urlB) {
    if (!urlA || !urlB) return false;
    try {
        return new URL(String(urlA)).origin === new URL(String(urlB)).origin;
    } catch {
        return false;
    }
}

async function extractChunksViaHiddenIframe(tabId, targetUrl, savedSelector, timeoutMs = 12000, extractOptions = {}) {
    const runOnce = () => chrome.scripting.executeScript({
        target: { tabId },
        func: async (pageUrl, sel, timeout, opts) => {
            if (typeof window.STV_extractFromUrlViaIframe !== 'function') {
                return { missingExtractor: true };
            }
            return await window.STV_extractFromUrlViaIframe(pageUrl, sel, timeout, opts);
        },
        args: [targetUrl, savedSelector, timeoutMs, extractOptions]
    });

    let res = await runOnce();
    let payload = res && res[0] ? res[0].result : null;
    if (payload && payload.missingExtractor) {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['extractor.js'] });
        res = await runOnce();
        payload = res && res[0] ? res[0].result : null;
    }
    return payload;
}

/** Fetch target chapter HTML (with AJAX hidden-iframe fallback & host deduplication) and validate SSRF redirects. */
async function fetchAndExtractChapterRaw(tabId, targetUrl, signal, senderUrl = '', traceCtx = null, options = {}) {
    const targetHost = getHostKeyFromUrl(targetUrl);
    const selectorKey = targetHost ? `stv_selector_${targetHost}` : '';
    const keysToGet = selectorKey ? [selectorKey, 'extractChineseAttr'] : ['extractChineseAttr'];
    const selData = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
        ? await chrome.storage.local.get(keysToGet)
        : {};
    const savedSelector = selectorKey ? (selData?.[selectorKey] || '') : '';
    const extractChineseAttr = typeof options?.extractChineseAttrOverride === 'boolean'
        ? options.extractChineseAttrOverride
        : (selData?.extractChineseAttr !== false);
    const extractOptions = { extractChineseAttr };

    // Fast path for known AJAX-only hosts (like STV) on same-origin tabs: skip redundant HTML fetch
    if (targetHost && isAjaxOnlyHost(targetHost) && isSameOriginUrl(senderUrl, targetUrl)) {
        const tIframeFast = getPerfNow();
        const iframeExtracted = await extractChunksViaHiddenIframe(tabId, targetUrl, savedSelector, 12000, extractOptions);
        if (traceCtx) {
            traceCtx.method = 'ajax_fast_iframe';
            traceCtx.iframeExtractMs = roundTraceMs(getPerfNow() - tIframeFast);
        }
        if (signal?.aborted) throw new Error('AbortError');
        if (iframeExtracted?.captchaRequired) {
            if (traceCtx) {
                traceCtx.captchaRequired = true;
                traceCtx.captchaReason = iframeExtracted.reason || 'captcha_iframe';
            }
            throw createCaptchaRequiredError(targetUrl, iframeExtracted.reason || 'captcha_iframe');
        }
        if (iframeExtracted && iframeExtracted.ok && Array.isArray(iframeExtracted.chunks) && iframeExtracted.chunks.length > 0) {
            if (traceCtx) {
                traceCtx.chunksCount = iframeExtracted.chunks.length;
                traceCtx.rawChars = iframeExtracted.chunks.join('\n').length;
            }
            return {
                origChunks: iframeExtracted.chunks,
                nextUrl: iframeExtracted.nextUrl || null,
                pendingNextUrl: iframeExtracted.pendingNextUrl || null,
                extractChineseAttr
            };
        }
        if (iframeExtracted?.reason !== 'cross_origin') {
            throw new Error(iframeExtracted?.error || iframeExtracted?.reason || 'Không trích xuất được nội dung chương tiếp theo');
        }
    }

    const tHttpStart = getPerfNow();
    const htmlRes = await fetch(targetUrl, {
        method: 'GET',
        credentials: 'include',
        signal
    });
    if (traceCtx) {
        traceCtx.httpStatus = htmlRes.status || 0;
    }
    if (htmlRes.url && htmlRes.url !== targetUrl) {
        const validator = globalThis.STV_UrlValidator || globalThis;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const redirectCheck = validator.isSafePreloadTarget(targetUrl, htmlRes.url);
            if (!redirectCheck.valid) {
                throw new Error(`Redirect bị từ chối bởi SSRF policy: ${redirectCheck.reason}`);
            }
        }
    }
    const cfMitigated = String(htmlRes.headers?.get?.('cf-mitigated') || '').toLowerCase();
    if (cfMitigated === 'challenge') {
        if (traceCtx) {
            traceCtx.httpFetchMs = roundTraceMs(getPerfNow() - tHttpStart);
            traceCtx.captchaRequired = true;
            traceCtx.captchaReason = `cloudflare_http_${htmlRes.status || 403}`;
        }
        throw createCaptchaRequiredError(targetUrl, `cloudflare_http_${htmlRes.status || 403}`);
    }
    if (!htmlRes.ok) {
        if (htmlRes.status === 403 || htmlRes.status === 429 || htmlRes.status === 503) {
            let errBody = '';
            try { errBody = await htmlRes.text(); } catch {}
            if (isCloudflareOrCaptchaHtml(errBody)) {
                if (traceCtx) {
                    traceCtx.httpFetchMs = roundTraceMs(getPerfNow() - tHttpStart);
                    traceCtx.captchaRequired = true;
                    traceCtx.captchaReason = `cloudflare_http_${htmlRes.status}`;
                }
                throw createCaptchaRequiredError(targetUrl, `cloudflare_http_${htmlRes.status}`);
            }
        }
        if (traceCtx) {
            traceCtx.httpFetchMs = roundTraceMs(getPerfNow() - tHttpStart);
        }
        throw new Error(`Không tải được trang sau (HTTP ${htmlRes.status})`);
    }
    const buf = await htmlRes.arrayBuffer();
    if (traceCtx) {
        traceCtx.httpFetchMs = roundTraceMs(getPerfNow() - tHttpStart);
        traceCtx.htmlBytes = buf.byteLength || 0;
    }
    const html = decodeHtmlBuffer(buf, htmlRes.headers.get('content-type') || '');

    const tHtmlExt = getPerfNow();
    let extracted = await extractChunksFromPreloadedHtml(tabId, html, targetUrl, savedSelector, extractOptions);
    if (traceCtx) {
        traceCtx.htmlExtractMs = roundTraceMs(getPerfNow() - tHtmlExt);
        traceCtx.method = 'http_fetch';
    }
    if (signal?.aborted) throw new Error('AbortError');

    if (extracted?.captchaRequired) {
        if (traceCtx) {
            traceCtx.captchaRequired = true;
            traceCtx.captchaReason = extracted.reason || 'captcha_html';
        }
        throw createCaptchaRequiredError(targetUrl, extracted.reason || 'captcha_html');
    }

    if (!extracted || !extracted.ok || !Array.isArray(extracted.chunks) || extracted.chunks.length === 0) {
        const tIframeFb = getPerfNow();
        const iframeExtracted = await extractChunksViaHiddenIframe(tabId, targetUrl, savedSelector, 12000, extractOptions);
        if (traceCtx) {
            traceCtx.method = 'http_plus_iframe_fallback';
            traceCtx.iframeExtractMs = roundTraceMs(getPerfNow() - tIframeFb);
        }
        if (signal?.aborted) throw new Error('AbortError');
        if (iframeExtracted?.captchaRequired) {
            if (traceCtx) {
                traceCtx.captchaRequired = true;
                traceCtx.captchaReason = iframeExtracted.reason || 'captcha_iframe';
            }
            throw createCaptchaRequiredError(targetUrl, iframeExtracted.reason || 'captcha_iframe');
        }
        extracted = iframeExtracted;
        if (extracted && extracted.ok && Array.isArray(extracted.chunks) && extracted.chunks.length > 0 && targetHost) {
            markAjaxOnlyHost(targetHost);
        }
    } else if (!extracted.nextUrl && extracted.pendingNextUrl) {
        try {
            const tIframePending = getPerfNow();
            const iframeExtracted = await extractChunksViaHiddenIframe(tabId, targetUrl, savedSelector, 12000, extractOptions);
            if (traceCtx) {
                traceCtx.method = 'http_plus_pending_next_iframe';
                traceCtx.iframeExtractMs = roundTraceMs(getPerfNow() - tIframePending);
            }
            if (signal?.aborted) throw new Error('AbortError');
            if (iframeExtracted?.captchaRequired) {
                if (traceCtx) {
                    traceCtx.captchaRequired = true;
                    traceCtx.captchaReason = iframeExtracted.reason || 'captcha_iframe';
                }
                throw createCaptchaRequiredError(targetUrl, iframeExtracted.reason || 'captcha_iframe');
            }
            if (iframeExtracted && iframeExtracted.ok && Array.isArray(iframeExtracted.chunks) && iframeExtracted.chunks.length > 0) {
                extracted = iframeExtracted;
                if (targetHost) markAjaxOnlyHost(targetHost);
            }
        } catch (iframeErr) {
            if (iframeErr?.captchaRequired) throw iframeErr;
            console.warn('[STV Background] Hidden iframe fallback cho nextUrl thất bại, giữ kết quả HTML:', iframeErr);
        }
    }

    if (!extracted || !extracted.ok || !Array.isArray(extracted.chunks) || extracted.chunks.length === 0) {
        if (extracted?.captchaRequired) {
            if (traceCtx) {
                traceCtx.captchaRequired = true;
                traceCtx.captchaReason = extracted.reason || 'captcha_required';
            }
            throw createCaptchaRequiredError(targetUrl, extracted.reason || 'captcha_required');
        }
        throw new Error(extracted?.error || extracted?.reason || 'Không trích xuất được nội dung chương tiếp theo');
    }

    if (traceCtx) {
        traceCtx.chunksCount = extracted.chunks.length;
        traceCtx.rawChars = extracted.chunks.join('\n').length;
    }

    return {
        origChunks: extracted.chunks,
        nextUrl: extracted.nextUrl || null,
        pendingNextUrl: extracted.pendingNextUrl || null,
        extractChineseAttr
    };
}

function abortableDelay(ms, signal) {
    if (!ms || ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new Error('AbortError'));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        if (typeof timer.unref === 'function') timer.unref();
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('AbortError'));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

const LLM_REASONING_CACHE_MAX = 120;
const llmReasoningModeCache = new Map(); // `${origin}|${model}` -> 'disable' | 'low' | 'omit'

function resetLlmReasoningModeCache() {
    llmReasoningModeCache.clear();
}

function isOpenRouterEndpoint(endpoint) {
    try {
        const host = new URL(String(endpoint || '').trim()).hostname.toLowerCase();
        return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
    } catch {
        return false;
    }
}

function normalizeReasoningEffort(raw) {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'low' || val === 'medium' || val === 'high') return val;
    return DEFAULT_REASONING_EFFORT;
}

function getLlmReasoningCacheKey(endpoint, model, desiredMode = 'off') {
    let origin = '';
    try {
        origin = new URL(String(endpoint || '').trim()).origin.toLowerCase();
    } catch {
        origin = String(endpoint || '').trim().toLowerCase();
    }
    const modeKey = String(desiredMode || 'off').trim().toLowerCase();
    return `${origin}|${String(model || '').trim().toLowerCase()}|${modeKey}`;
}

function setLlmReasoningCacheMode(key, mode) {
    if (!key) return;
    llmReasoningModeCache.delete(key);
    llmReasoningModeCache.set(key, mode);
    if (llmReasoningModeCache.size > LLM_REASONING_CACHE_MAX) {
        const oldestKey = llmReasoningModeCache.keys().next().value;
        if (oldestKey !== undefined) llmReasoningModeCache.delete(oldestKey);
    }
}

function buildLlmChatRequestBody(endpoint, basePayload = {}, reasoningMode = 'off') {
    const body = { ...(basePayload || {}) };
    delete body.reasoning;
    delete body.reasoning_effort;

    if (reasoningMode === 'omit') {
        return body;
    }

    const isOpenRouter = isOpenRouterEndpoint(endpoint);
    if (reasoningMode === 'low' || reasoningMode === 'medium' || reasoningMode === 'high') {
        if (isOpenRouter) {
            body.reasoning = { effort: reasoningMode };
        } else {
            body.reasoning_effort = reasoningMode;
        }
        return body;
    }

    if (isOpenRouter) {
        body.reasoning = { enabled: false };
    } else {
        body.reasoning_effort = 'none';
    }
    return body;
}

function classifyReasoningRejection(errText) {
    const text = String(errText || '').trim();
    if (!text) return 'omit';
    if (/mandatory|cannot be disabled|can't be disabled|only works in thinking|thinking mode is required|must be enabled|requires reasoning|reasoning must/i.test(text)) {
        return 'low';
    }
    if (/reason|think|effort|budget|unknown|unrecognized|unsupported|unexpected|extra_forbidden|additional properties|not permitted|invalid_argument|invalid value|invalid param/i.test(text)) {
        return 'omit';
    }
    return null;
}

/**
 * Dispatch an OpenAI-compatible chat completion request with configurable reasoning mode
 * (`off` by default -> `reasoning.enabled = false` on OpenRouter, `reasoning_effort = 'none'` on
 * non-OpenRouter endpoints) and automatic fallback (`-> low -> omit` / `-> omit`, plus `max_tokens` omit)
 * cached per `(origin, model, desiredMode)`.
 */
async function fetchLlmChatCompletion(endpoint, {
    headers = {},
    payload = {},
    reasoningEffort = null,
    signal,
    timeoutMs = 0,
    retryRateLimit = false,
    onRateLimit = null,
    onMetrics = null
} = {}) {
    const desiredMode = reasoningEffort != null ? normalizeReasoningEffort(reasoningEffort) : DEFAULT_REASONING_EFFORT;
    const cacheKey = getLlmReasoningCacheKey(endpoint, payload?.model, desiredMode);
    let currentMode = llmReasoningModeCache.get(cacheKey) || desiredMode;
    const initialMode = currentMode;
    let omitMaxTokens = false;
    const profiler = getExportProfiler();
    const retryStats = { retries: 0, waitMs: 0 };
    let attempts = 0;
    let fallbackCount = 0;
    let fallbackMs = 0;
    let lastReqBodyBytes = 0;
    let lastTtfbMs = 0;

    const emitMetrics = (res) => {
        if (typeof onMetrics !== 'function') return;
        try {
            const effectiveReasoning = (currentMode === 'off' || currentMode === 'disable')
                ? (isOpenRouterEndpoint(endpoint) ? 'disabled' : 'none')
                : currentMode;
            onMetrics({
                endpointOrigin: profiler ? profiler.sanitizeUrl(endpoint) : '',
                model: payload?.model || '',
                initialMode,
                finalMode: currentMode,
                reasoningMode: effectiveReasoning,
                attempts,
                fallbackCount,
                fallbackMs: roundTraceMs(fallbackMs),
                rateLimitRetries: retryStats.retries,
                rateLimitWaitMs: roundTraceMs(retryStats.waitMs),
                httpStatus: res?.status || 0,
                ttfbMs: roundTraceMs(lastTtfbMs),
                reqBodyBytes: lastReqBodyBytes
            });
        } catch {}
    };

    for (let attempt = 0; attempt < 4; attempt++) {
        attempts += 1;
        const effectivePayload = omitMaxTokens && payload && typeof payload === 'object'
            ? { ...payload }
            : payload;
        if (omitMaxTokens && effectivePayload && typeof effectivePayload === 'object') {
            delete effectivePayload.max_tokens;
        }
        const bodyStr = JSON.stringify(buildLlmChatRequestBody(endpoint, effectivePayload, currentMode));
        lastReqBodyBytes = bodyStr.length;
        const reqInit = {
            method: 'POST',
            headers,
            body: bodyStr
        };
        const tAttemptStart = getPerfNow();
        let res;
        if (retryRateLimit) {
            res = await fetchAiWithRateLimitRetry(endpoint, reqInit, signal, onRateLimit, retryStats);
        } else if (timeoutMs > 0) {
            res = await fetchWithTimeout(endpoint, reqInit, timeoutMs);
        } else {
            res = await fetch(endpoint, signal ? { ...reqInit, signal } : reqInit);
        }
        lastTtfbMs = roundTraceMs(getPerfNow() - tAttemptStart);

        if (res.ok || (res.status !== 400 && res.status !== 422)) {
            emitMetrics(res);
            return res;
        }

        let errText = '';
        try {
            errText = typeof res.clone === 'function' ? await res.clone().text() : '';
        } catch {}

        if (
            !omitMaxTokens &&
            effectivePayload?.max_tokens != null &&
            /max_tokens|max_completion_tokens/i.test(errText) &&
            !/context length|prompt/i.test(errText)
        ) {
            fallbackCount += 1;
            fallbackMs += lastTtfbMs;
            omitMaxTokens = true;
            continue;
        }

        if (currentMode === 'omit') {
            emitMetrics(res);
            return res;
        }

        const rejection = classifyReasoningRejection(errText);
        if (!rejection) {
            emitMetrics(res);
            return res;
        }

        fallbackCount += 1;
        fallbackMs += lastTtfbMs;
        const nextMode = ((currentMode === 'off' || currentMode === 'disable') && rejection === 'low')
            ? 'low'
            : 'omit';
        setLlmReasoningCacheMode(cacheKey, nextMode);
        currentMode = nextMode;
    }
}

async function fetchAiWithRateLimitRetry(endpoint, fetchInit, signal, onRateLimit, retryStats = null) {
    const retryableStatuses = new Set([429, 502, 503, 529]);
    const backoffs = [2000, 5000];
    let lastRes = null;

    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
        const res = await fetch(endpoint, { ...fetchInit, signal });
        lastRes = res;
        if (res.ok || !retryableStatuses.has(res.status) || attempt === backoffs.length) {
            if (res.status === 429 || res.status === 503) {
                if (typeof onRateLimit === 'function') onRateLimit(res.status);
            }
            return res;
        }
        if (res.status === 429 || res.status === 503) {
            if (typeof onRateLimit === 'function') onRateLimit(res.status);
        }
        let waitMs = backoffs[attempt];
        const retryAfterRaw = res.headers?.get?.('retry-after');
        if (retryAfterRaw) {
            const parsedSec = Number(retryAfterRaw);
            if (Number.isFinite(parsedSec) && parsedSec > 0) {
                waitMs = Math.min(12000, Math.max(500, Math.round(parsedSec * 1000)));
            }
        }
        if (retryStats) {
            retryStats.retries += 1;
            retryStats.waitMs += waitMs;
        }
        try { await res.body?.cancel?.(); } catch {}
        await abortableDelay(waitMs, signal);
    }
    return lastRes;
}

function startPreloadWorker(tabId, targetUrl, mode = 'translate', options = {}) {
    const normalizedMode = mode === 'translate' ? 'translate' : 'tts_only';
    const preserveOtherPreloads = Boolean(options?.preserveOtherPreloads);
    const exportSessionId = String(options?.exportSessionId || '');
    const senderUrl = String(options?.senderUrl || '');
    const preloadId = makePreloadId(tabId, targetUrl);
    const parsedChapterHint = Number(options?.chapter);
    const hintedChapter = Number.isInteger(parsedChapterHint) && parsedChapterHint >= 1
        ? parsedChapterHint
        : (preloadChapterHints.get(preloadId) ?? null);
    if (hintedChapter != null) {
        preloadChapterHints.set(preloadId, hintedChapter);
    }

    const existing = preloadedChapters.get(preloadId);
    if (existing && existing.mode === normalizedMode && (existing.status === 'fetching' || existing.status === 'translating' || existing.status === 'ready')) {
        if (exportSessionId && !existing.exportSessionId) existing.exportSessionId = exportSessionId;
        return { ok: true, preloadId, status: existing.status, reused: true };
    }

    if (!preserveOtherPreloads) {
        cleanupTabPreloads(tabId, preloadId);
    }

    const entry = {
        preloadId,
        tabId,
        targetUrl,
        mode: normalizedMode,
        exportSessionId,
        chapter: hintedChapter,
        status: 'fetching',
        rateLimited: false,
        captchaRequired: false,
        captchaReason: '',
        origChunks: null,
        nextNextUrl: null,
        pureTextForAPI: '',
        finalSystemPrompt: '',
        fullText: '',
        glossarySaved: false,
        glossaryDebug: null,
        error: '',
        consumedByPage: false,
        abortController: new AbortController(),
        subscribers: new Set(),
        createdAt: Date.now()
    };
    preloadedChapters.set(preloadId, entry);

    (async () => {
        let activeEndpoint = '';
        const span = exportSessionId
            ? bgStartSpan(exportSessionId, tabId, 'bg_preload_chapter', 'Preload & translate chapter', {
                chapter: entry.chapter,
                url: targetUrl,
                mode: normalizedMode
            })
            : null;
        let llmMetrics = null;
        let llmFetchStartedAt = null;
        let firstSseAt = null;
        let firstContentAt = null;
        let firstReasoningAt = null;
        let reasoningChars = 0;
        let deltaChunks = 0;
        let usage = null;
        let rawFetchMs = 0;
        let rawCacheHit = false;
        let promptBuildMs = 0;
        let dnrSyncMs = 0;
        let llmStreamMs = 0;
        let llmTotalMs = 0;
        let glossarySaveMs = 0;
        let sessionSaveMs = 0;
        let inputChars = 0;
        let matchedGlossaryTerms = 0;

        const buildSpanExtra = () => {
            const llmFirstSseMs = (llmFetchStartedAt != null && firstSseAt != null)
                ? roundTraceMs(firstSseAt - llmFetchStartedAt)
                : 0;
            const llmTtftMs = (llmFetchStartedAt != null && firstContentAt != null)
                ? roundTraceMs(firstContentAt - llmFetchStartedAt)
                : 0;
            const llmReasoningWaitMs = (reasoningChars > 0 && firstContentAt != null)
                ? roundTraceMs(Math.max(0, firstContentAt - (firstReasoningAt ?? llmFetchStartedAt ?? firstContentAt)))
                : (reasoningChars > 0 && firstReasoningAt != null
                    ? roundTraceMs(Math.max(0, getPerfNow() - firstReasoningAt))
                    : 0);
            return {
                rawCacheHit,
                rawFetchMs,
                promptBuildMs,
                inputChars,
                matchedGlossaryTerms,
                dnrSyncMs,
                ...(llmMetrics || {}),
                llmFirstSseMs,
                llmTtftMs,
                llmReasoningWaitMs,
                llmReasoningChars: reasoningChars,
                llmStreamMs,
                llmTotalMs,
                outputChars: entry.fullText ? entry.fullText.length : 0,
                deltaChunks,
                ...(usage ? { usage } : {}),
                glossarySaveMs,
                sessionSaveMs
            };
        };

        try {
            const extractCfg = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
                ? await chrome.storage.local.get(['extractChineseAttr'])
                : {};
            const wantExtractChinese = normalizedMode === 'tts_only'
                ? false
                : (extractCfg?.extractChineseAttr !== false);

            const cachedRaw = exportRawCache.get(preloadId);
            const isCachedFresh = Boolean(
                cachedRaw &&
                Array.isArray(cachedRaw.origChunks) &&
                cachedRaw.origChunks.length > 0 &&
                cachedRaw.extractChineseAttr === wantExtractChinese &&
                (Date.now() - (cachedRaw.createdAt || 0) <= PRELOAD_MAX_AGE_MS)
            );
            rawCacheHit = isCachedFresh;
            const tRawStart = getPerfNow();
            const rawTraceCtx = isCachedFresh ? null : {};
            const rawChapter = isCachedFresh
                ? cachedRaw
                : await fetchAndExtractChapterRaw(
                    tabId,
                    targetUrl,
                    entry.abortController.signal,
                    senderUrl,
                    rawTraceCtx,
                    { extractChineseAttrOverride: wantExtractChinese }
                );
            rawFetchMs = roundTraceMs(getPerfNow() - tRawStart);
            if (span && rawTraceCtx && Object.keys(rawTraceCtx).length > 0) {
                span.setMeta({ rawMethod: rawTraceCtx.method || '', rawHttpStatus: rawTraceCtx.httpStatus || 0 });
            }
            if (entry.abortController.signal.aborted) {
                if (span) span.end({ ...buildSpanExtra(), aborted: true });
                return;
            }

            if (!String(entry.fullText || '').trim() && reasoningChars > 0) {
                throw new Error('API chỉ trả về reasoning/thinking token mà không có nội dung dịch (có thể đã chạm giới hạn max_tokens). Hãy giảm mức Reasoning trong Cài đặt.');
            }

            entry.origChunks = rawChapter.origChunks;
            entry.nextNextUrl = rawChapter.nextUrl || null;

            if (normalizedMode === 'tts_only') {
                if (entry.abortController.signal.aborted) {
                    if (span) span.end({ ...buildSpanExtra(), aborted: true });
                    return;
                }
                entry.status = 'ready';
                const tSess = getPerfNow();
                await savePreloadEntryToSession(entry);
                sessionSaveMs = roundTraceMs(getPerfNow() - tSess);
                if (span) span.end(buildSpanExtra());
                broadcastPreloadEvent(entry, {
                    type: 'delta',
                    fullText: '',
                    origChunks: entry.origChunks,
                    nextUrl: entry.nextNextUrl,
                    done: true,
                    glossarySaved: false,
                    rateLimited: false
                });
                return;
            }

            const config = await chrome.storage.local.get([
                'endpoint', 'apikey', 'model', 'reasoningEffort', 'prompt', 'stv_active_glossary_profile', 'stvDebugLog'
            ]);
            const apikey = (config.apikey || '').trim();
            if (!apikey) {
                throw new Error('Không có API Key để dịch trước chương sau');
            }
            const endpoint = config.endpoint || DEFAULT_ENDPOINT;
            activeEndpoint = endpoint;
            const validator = globalThis.STV_UrlValidator || globalThis;
            if (typeof validator.isValidUrl === 'function' && !validator.isValidUrl(endpoint)) {
                throw new Error('API Endpoint URL không hợp lệ');
            }
            const model = config.model || DEFAULT_MODEL;
            const activeProfile = config.stv_active_glossary_profile || 'Default';
            const glossaryKey = `stv_glossary_profile_${activeProfile}`;
            const glossaryData = await chrome.storage.local.get([glossaryKey]);
            const glossary = glossaryData[glossaryKey] || {};

            const tPromptStart = getPerfNow();
            const pureTextForAPI = rawChapter.origChunks.join('\n');
            inputChars = pureTextForAPI.length;
            const sentGlossary = (globalThis.STV_GlossaryUtils && typeof globalThis.STV_GlossaryUtils.findMatchingGlossaryTerms === 'function')
                ? globalThis.STV_GlossaryUtils.findMatchingGlossaryTerms(pureTextForAPI, glossary)
                : {};
            matchedGlossaryTerms = Object.keys(sentGlossary).length;
            const { finalSystemPrompt, userMessage } = globalThis.STV_GlossaryUtils.buildTranslationPromptPayload(
                pureTextForAPI,
                config.prompt,
                glossary
            );
            promptBuildMs = roundTraceMs(getPerfNow() - tPromptStart);

            entry.pureTextForAPI = pureTextForAPI;
            entry.finalSystemPrompt = finalSystemPrompt;
            entry.sentGlossary = sentGlossary;
            entry.model = model;
            entry.activeProfile = activeProfile;
            entry.status = 'translating';

            if (config.stvDebugLog) {
                console.log("=== [Preload] NỘI DUNG GỬI CHO AI ===\n\n" + pureTextForAPI);
                console.log("=== [Preload] SYSTEM PROMPT ===\n\n" + finalSystemPrompt);
            }

            const tDnrStart = getPerfNow();
            await syncApiOriginStripRule(endpoint);
            dnrSyncMs = roundTraceMs(getPerfNow() - tDnrStart);

            llmFetchStartedAt = getPerfNow();
            const aiRes = await fetchLlmChatCompletion(endpoint, {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apikey}`
                },
                payload: {
                    model,
                    temperature: 0.5,
                    max_tokens: DEFAULT_TRANSLATION_MAX_TOKENS,
                    stream: true,
                    messages: [
                        { role: 'system', content: finalSystemPrompt },
                        { role: 'user', content: userMessage }
                    ]
                },
                reasoningEffort: normalizeReasoningEffort(config.reasoningEffort),
                signal: entry.abortController.signal,
                retryRateLimit: true,
                onRateLimit: () => {
                    entry.rateLimited = true;
                },
                onMetrics: (m) => { llmMetrics = m; }
            });

            if (!aiRes.ok) {
                if (aiRes.status === 402) {
                    throw new Error("API OpenRouter báo lỗi 402 Limit (Hết tiền hoặc hết credit).");
                }
                let errMsg = `Phiên dịch thất bại do HTTP Status: ${aiRes.status}`;
                try {
                    const errJson = await aiRes.json();
                    if (errJson?.error?.message) errMsg = errJson.error.message;
                } catch {}
                throw new Error(await decorateForbiddenOriginError(errMsg, aiRes.status, endpoint));
            }

            const reader = aiRes.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';

            const handleSseLine = (rawLine) => {
                const trimmed = rawLine.trim();
                if (!trimmed || !trimmed.startsWith('data:')) return false;
                const dataStr = (trimmed.startsWith('data: ') ? trimmed.slice(6) : trimmed.slice(5)).trim();
                if (dataStr === '[DONE]') return false;

                let parsed;
                try {
                    parsed = JSON.parse(dataStr);
                } catch {
                    console.warn('[STV Background] Bỏ qua dòng SSE JSON lỗi:', JSON.stringify(rawLine));
                    return false;
                }

                if (parsed && parsed.error) {
                    throw new Error(parsed.error.message || 'Lỗi nội bộ từ API');
                }
                if (parsed && parsed.usage && typeof parsed.usage === 'object') {
                    usage = parsed.usage;
                }

                const nowSse = getPerfNow();
                if (firstSseAt === null) {
                    firstSseAt = nowSse;
                }
                const reasoningDelta = extractSseReasoningDelta(parsed);
                if (reasoningDelta) {
                    if (firstReasoningAt === null) firstReasoningAt = nowSse;
                    reasoningChars += reasoningDelta.length;
                }

                const delta = parsed?.choices?.[0]?.delta?.content;
                if (delta != null && delta !== '') {
                    if (firstContentAt === null) firstContentAt = nowSse;
                    deltaChunks += 1;
                    entry.fullText += delta;
                    return true;
                }
                return false;
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    if (sseBuffer.trim()) {
                        for (const line of sseBuffer.split('\n')) {
                            handleSseLine(line);
                        }
                    }
                    break;
                }
                sseBuffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
                const lastNewlineIndex = sseBuffer.lastIndexOf('\n');
                if (lastNewlineIndex === -1) continue;

                const completePart = sseBuffer.substring(0, lastNewlineIndex);
                sseBuffer = sseBuffer.substring(lastNewlineIndex + 1);

                let deltaChunk = '';
                for (const line of completePart.split('\n')) {
                    const prevLen = entry.fullText.length;
                    if (handleSseLine(line)) {
                        deltaChunk += entry.fullText.slice(prevLen);
                    }
                }
                if (deltaChunk) {
                    broadcastPreloadEvent(entry, {
                        type: 'delta',
                        delta: deltaChunk,
                        done: false,
                        glossarySaved: false
                    });
                }
            }

            const streamEndedAt = getPerfNow();
            llmTotalMs = llmFetchStartedAt != null ? roundTraceMs(streamEndedAt - llmFetchStartedAt) : 0;
            const streamAnchor = firstContentAt ?? firstSseAt ?? llmFetchStartedAt;
            llmStreamMs = streamAnchor != null ? roundTraceMs(streamEndedAt - streamAnchor) : 0;

            if (entry.abortController.signal.aborted) {
                if (span) span.end({ ...buildSpanExtra(), aborted: true });
                return;
            }

            if (!String(entry.fullText || '').trim() && reasoningChars > 0) {
                throw new Error('API chỉ trả về reasoning/thinking token mà không có nội dung dịch (có thể đã chạm giới hạn max_tokens). Hãy giảm mức Reasoning trong Cài đặt.');
            }

            if (config.stvDebugLog) {
                console.log("=== [Preload] KẾT QUẢ AI TRẢ VỀ ===\n\n", entry.fullText);
            }

            const tGlossStart = getPerfNow();
            try {
                const glossaryRes = await saveGlossaryTermsFromBackground(entry.fullText, activeProfile);
                const aiReturned = (globalThis.STV_GlossaryUtils && typeof globalThis.STV_GlossaryUtils.extractGlossaryTermsFromFullText === 'function')
                    ? globalThis.STV_GlossaryUtils.extractGlossaryTermsFromFullText(entry.fullText)
                    : {};
                entry.glossarySaved = true;
                entry.glossaryDebug = {
                    activeProfile: glossaryRes.activeProfile,
                    model: entry.model || '',
                    sentGlossary: entry.sentGlossary || {},
                    aiReturned,
                    skippedTerms: glossaryRes.skippedTerms,
                    updated: glossaryRes.updated,
                    totalInProfile: Object.keys(glossaryRes.existingGlossary || {}).length,
                    existingGlossary: glossaryRes.existingGlossary
                };
            } catch (e) {
                console.warn('[STV Background] Lỗi lưu glossary preload:', e);
            }
            glossarySaveMs = roundTraceMs(getPerfNow() - tGlossStart);

            if (entry.abortController.signal.aborted) {
                if (span) span.end({ ...buildSpanExtra(), aborted: true });
                return;
            }

            if (!String(entry.fullText || '').trim() && reasoningChars > 0) {
                throw new Error('API chỉ trả về reasoning/thinking token mà không có nội dung dịch (có thể đã chạm giới hạn max_tokens). Hãy giảm mức Reasoning trong Cài đặt.');
            }
            entry.status = 'ready';
            const tSessionSave = getPerfNow();
            await savePreloadEntryToSession(entry);
            sessionSaveMs = roundTraceMs(getPerfNow() - tSessionSave);
            if (span) span.end(buildSpanExtra());
            broadcastPreloadEvent(entry, {
                type: 'delta',
                fullText: entry.fullText,
                origChunks: entry.origChunks,
                nextUrl: entry.nextNextUrl,
                done: true,
                glossarySaved: entry.glossarySaved,
                glossaryDebug: entry.glossaryDebug || null,
                rateLimited: Boolean(entry.rateLimited)
            });
            if (entry.consumedByPage) {
                preloadedChapters.delete(entry.preloadId);
                await removePreloadEntryFromSession(entry.preloadId);
            }
        } catch (err) {
            if (entry.abortController.signal.aborted) {
                entry.status = 'aborted';
                if (span) span.end({ ...buildSpanExtra(), aborted: true });
                return;
            }
            let errMsg = err?.message || String(err);
            if (activeEndpoint) {
                errMsg = await decorateForbiddenOriginError(errMsg, 0, activeEndpoint);
            }
            entry.status = 'error';
            entry.error = errMsg;
            entry.captchaRequired = Boolean(err?.captchaRequired);
            entry.captchaReason = err?.reason || '';
            if (span) {
                span.fail(errMsg, {
                    ...buildSpanExtra(),
                    captchaRequired: entry.captchaRequired,
                    rateLimited: Boolean(entry.rateLimited)
                });
            }
            broadcastPreloadEvent(entry, {
                type: 'error',
                error: entry.error,
                rateLimited: Boolean(entry.rateLimited),
                captchaRequired: Boolean(entry.captchaRequired),
                captchaReason: entry.captchaReason,
                targetUrl: err?.targetUrl || entry.targetUrl
            });
        }
    })();

    return { ok: true, preloadId, status: entry.status };
}

function normalizeServerUrl(url) {
    const clean = (url || DEFAULT_VIENEU_URL).trim().replace(/\/+$/, '');
    return clean || DEFAULT_VIENEU_URL;
}

function parsePortFromUrl(url) {
    try {
        const parsed = new URL(normalizeServerUrl(url));
        return parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    } catch {
        return 8000;
    }
}

function isRemoteTunnelUrl(url) {
    try {
        const parsed = new URL(String(url || '').trim());
        const host = parsed.hostname.toLowerCase();
        return parsed.protocol === 'https:' && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
    } catch {
        return false;
    }
}

function buildAuthHeaders(apiKey, extra = {}) {
    const headers = {
        'ngrok-skip-browser-warning': 'true',
        ...extra
    };
    if (apiKey && apiKey.trim()) {
        headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }
    return headers;
}

function deriveModelsEndpointUrl(chatEndpoint) {
    try {
        const parsed = new URL(String(chatEndpoint || '').trim());
        const pathname = parsed.pathname.replace(/\/+$/, '');
        if (/\/models$/i.test(pathname)) {
            parsed.pathname = pathname;
        } else if (/\/(chat\/completions|completions|responses)$/i.test(pathname)) {
            parsed.pathname = pathname.replace(/\/(chat\/completions|completions|responses)$/i, '/models');
        } else if (!pathname || pathname === '/') {
            parsed.pathname = '/v1/models';
        } else {
            parsed.pathname = `${pathname}/models`;
        }
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
    } catch {
        return '';
    }
}

function isModelLikeEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    return (typeof entry.model === 'string' && entry.model.trim().length > 0)
        || (typeof entry.model_id === 'string' && entry.model_id.trim().length > 0)
        || (typeof entry.model_name === 'string' && entry.model_name.trim().length > 0)
        || (typeof entry.full_id === 'string' && entry.full_id.trim().length > 0)
        || (typeof entry.id === 'string' && entry.id.trim().length > 0 && !isOpaqueIdentifier(entry.id));
}

function extractRawModelList(payload) {
    const primary = Array.isArray(payload)
        ? payload
        : (Array.isArray(payload?.data)
            ? payload.data
            : (Array.isArray(payload?.models)
                ? payload.models
                : (Array.isArray(payload?.items)
                    ? payload.items
                    : (Array.isArray(payload?.subscriptions) ? payload.subscriptions : []))));

    if (payload && typeof payload === 'object' && !Array.isArray(payload) && Array.isArray(payload.data)) {
        const extras = [];
        if (Array.isArray(payload.subscriptions)) {
            for (const sub of payload.subscriptions) {
                if (isModelLikeEntry(sub)) extras.push(sub);
            }
        }
        if (Array.isArray(payload.aliases)) {
            for (const aliasEntry of payload.aliases) {
                if (typeof aliasEntry === 'string') {
                    const trimmed = aliasEntry.trim();
                    const sIdx = trimmed.indexOf('/');
                    if (sIdx > 0 && sIdx < trimmed.length - 1 && isValidRoutingPrefix(trimmed.slice(0, sIdx))) {
                        extras.push(trimmed);
                    }
                } else if (isModelLikeEntry(aliasEntry)) {
                    extras.push(aliasEntry);
                }
            }
        }
        if (extras.length > 0) {
            return [...primary, ...extras];
        }
    }

    return primary;
}

function isOpaqueIdentifier(value) {
    if (typeof value !== 'string') return true;
    const s = value.trim();
    if (!s) return true;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
        || /^[0-9a-f]{24}$|^[0-9a-f]{32}$/i.test(s)
        || /^\d{12,}$/.test(s);
}

function formatShortOpaqueId(rawId) {
    const cleaned = String(rawId || '').replace(/[^a-z0-9]/gi, '');
    return cleaned ? `#${cleaned.slice(0, 6).toLowerCase()}` : '#unknown';
}

function pickFirstString(candidates, { rejectOpaque = false, maxLen = 80 } = {}) {
    for (const cand of candidates) {
        if (typeof cand !== 'string') continue;
        const s = cand.trim();
        if (!s || s.length > maxLen) continue;
        if (/^https?:\/\//i.test(s)) continue;
        if (rejectOpaque && isOpaqueIdentifier(s)) continue;
        return s;
    }
    return '';
}

function isValidRoutingPrefix(val) {
    if (typeof val !== 'string') return false;
    const s = val.trim();
    if (s.length < 1 || s.length > 40) return false;
    if (/\s/.test(s) || s.includes('/')) return false;
    if (isOpaqueIdentifier(s)) return false;
    if (/^(model|list|object|default)$/i.test(s)) return false;
    return true;
}

function scanMatchingObjectValues(obj, keyPattern) {
    const found = [];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return found;
    for (const [key, val] of Object.entries(obj)) {
        if (typeof val === 'string' && keyPattern.test(key) && !/(^|_)(id|uuid)$/i.test(key)) {
            found.push(val);
        }
    }
    return found;
}

function buildProviderDirectory(payload) {
    const directory = new Map();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return directory;
    }
    const sources = [payload.providers, payload.owners, payload.sellers, payload.channels];
    const registerEntry = (rawKey, entry) => {
        const key = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!key) return;
        let prefix = '';
        let name = '';
        if (typeof entry === 'string') {
            name = pickFirstString([entry], { rejectOpaque: true });
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const prefixCands = [
                entry.prefix, entry.provider_prefix, entry.providerPrefix,
                entry.slug, entry.code, entry.handle, entry.short_name, entry.shortName
            ];
            for (const cand of prefixCands) {
                if (isValidRoutingPrefix(cand)) {
                    prefix = cand.trim();
                    break;
                }
            }
            name = pickFirstString([
                entry.display_name, entry.displayName, entry.name,
                entry.username, entry.title, entry.label
            ], { rejectOpaque: true });
        }
        if (prefix || name) {
            const normalized = { prefix, name };
            directory.set(key, normalized);
            directory.set(key.toLowerCase(), normalized);
        }
    };

    for (const source of sources) {
        if (!source) continue;
        if (Array.isArray(source)) {
            for (const entry of source) {
                if (!entry || typeof entry !== 'object') continue;
                const entryKey = pickFirstString([
                    entry.id, entry.uuid, entry.provider_id, entry.providerId, entry.owner_id, entry.ownerId
                ], { rejectOpaque: false, maxLen: 128 });
                registerEntry(entryKey, entry);
            }
        } else if (typeof source === 'object') {
            for (const [key, entry] of Object.entries(source)) {
                registerEntry(key, entry);
            }
        }
    }
    return directory;
}

const NON_VARIANT_ARRAY_KEYS = new Set([
    'permission', 'permissions', 'capabilities', 'modalities',
    'input_modalities', 'output_modalities', 'supported_parameters',
    'tags', 'features', 'pricing', 'limits'
]);
const EXPLICIT_PREFIX_ARRAY_KEYS = new Set([
    'prefixes', 'provider_prefixes', 'providerPrefixes',
    'model_prefixes', 'modelPrefixes', 'route_prefixes', 'routePrefixes',
    'routing_prefixes', 'routingPrefixes', 'provider_slugs', 'providerSlugs',
    'namespaces'
]);
const NAMED_VARIANT_ARRAY_KEYS = new Set([
    'providers', 'sellers', 'owners', 'routes', 'variants', 'channels',
    'endpoints', 'offers', 'listings', 'subscriptions', 'pools',
    'upstreams', 'backends', 'instances', 'sub_models', 'subModels',
    'aliases', 'model_aliases', 'modelAliases', 'entries', 'models'
]);
const EXPLICIT_VARIANT_OBJECT_KEYS = [
    'prefix', 'provider_prefix', 'providerPrefix', 'slug',
    'provider_slug', 'providerSlug', 'full_id', 'fullId', 'route',
    'api_model', 'provider_name', 'providerName', 'seller_name', 'sellerName'
];
const EXPLICIT_VARIANT_SLASH_KEYS = new Set(['full_id', 'fullId', 'route', 'api_model']);

function collectItemVariants(item, baseModelName, displayName, providerDirectory) {
    const variants = [];
    const containers = [item, item?.meta, item?.metadata];

    for (const container of containers) {
        if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
        for (const [key, val] of Object.entries(container)) {
            if (!Array.isArray(val) || val.length === 0) continue;
            if (NON_VARIANT_ARRAY_KEYS.has(key.toLowerCase())) continue;

            const isExplicitPrefixArray = EXPLICIT_PREFIX_ARRAY_KEYS.has(key);
            const isNamedVariantArray = NAMED_VARIANT_ARRAY_KEYS.has(key);

            for (const el of val) {
                if (typeof el === 'string') {
                    const s = el.trim();
                    if (!s) continue;
                    const sIdx = s.indexOf('/');
                    if (sIdx > 0 && sIdx < s.length - 1) {
                        const left = s.slice(0, sIdx).trim();
                        const right = s.slice(sIdx + 1).trim();
                        if (isValidRoutingPrefix(left) && right.toLowerCase() === baseModelName.toLowerCase()) {
                            variants.push({
                                id: `${left}/${right}`,
                                prefix: left,
                                modelName: right,
                                ownedBy: '',
                                providerId: '',
                                isOpaqueProvider: false,
                                displayName
                            });
                        }
                    } else if (isExplicitPrefixArray && isValidRoutingPrefix(s)) {
                        variants.push({
                            id: `${s}/${baseModelName}`,
                            prefix: s,
                            modelName: baseModelName,
                            ownedBy: '',
                            providerId: '',
                            isOpaqueProvider: false,
                            displayName
                        });
                    }
                    continue;
                }

                if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
                if (el.object === 'model_permission') continue;

                const hasVariantKey = EXPLICIT_VARIANT_OBJECT_KEYS.some((k) => (
                    typeof el[k] === 'string' ? el[k].trim().length > 0 : (el[k] !== undefined && el[k] !== null)
                ));
                if (!isNamedVariantArray && !hasVariantKey) continue;

                let vPrefix = '';
                const slashFields = [
                    ['full_id', el.full_id],
                    ['fullId', el.fullId],
                    ['qualified_id', el.qualified_id],
                    ['api_model', el.api_model],
                    ['route', el.route],
                    ['alias', el.alias],
                    ['slug', el.slug],
                    ['id', el.id],
                    ['model', el.model]
                ];
                for (const [fKey, fVal] of slashFields) {
                    if (typeof fVal !== 'string') continue;
                    const trimmed = fVal.trim();
                    const sIdx = trimmed.indexOf('/');
                    if (sIdx <= 0 || sIdx >= trimmed.length - 1) continue;
                    const left = trimmed.slice(0, sIdx).trim();
                    const right = trimmed.slice(sIdx + 1).trim();
                    if (!isValidRoutingPrefix(left) || !right) continue;
                    if (EXPLICIT_VARIANT_SLASH_KEYS.has(fKey) || right.toLowerCase() === baseModelName.toLowerCase()) {
                        vPrefix = left;
                        break;
                    }
                }

                if (!vPrefix) {
                    const elPrefixCands = [
                        el.prefix, el.provider_prefix, el.providerPrefix,
                        el.model_prefix, el.route_prefix,
                        el.provider_slug, el.providerSlug, el.slug,
                        el.code, el.handle, el.short_name, el.shortName,
                        el.provider?.prefix, el.provider?.slug
                    ];
                    for (const cand of elPrefixCands) {
                        if (isValidRoutingPrefix(cand)) {
                            vPrefix = cand.trim();
                            break;
                        }
                    }
                }

                const vRawOwnedBy = typeof el.owned_by === 'string' ? el.owned_by.trim() : '';
                const vProviderId = pickFirstString([
                    el.provider_id, el.providerId,
                    el.owner_id, el.seller_id,
                    isOpaqueIdentifier(vRawOwnedBy) ? vRawOwnedBy : '',
                    isOpaqueIdentifier(el.id) ? el.id : ''
                ], { rejectOpaque: false, maxLen: 128 });

                const vDir = (vRawOwnedBy && (providerDirectory.get(vRawOwnedBy) || providerDirectory.get(vRawOwnedBy.toLowerCase())))
                    || (vProviderId && (providerDirectory.get(vProviderId) || providerDirectory.get(vProviderId.toLowerCase())))
                    || null;

                if (!vPrefix && vDir?.prefix && isValidRoutingPrefix(vDir.prefix)) {
                    vPrefix = vDir.prefix.trim();
                }

                const vOwner = pickFirstString([
                    el.provider_name, el.providerName,
                    el.seller_name, el.sellerName,
                    el.owner_name,
                    el.display_name, el.displayName,
                    el.name, el.username,
                    el.provider?.name,
                    typeof el.provider === 'string' ? el.provider : '',
                    vDir?.name || '',
                    vRawOwnedBy
                ], { rejectOpaque: true });

                if (vPrefix) {
                    variants.push({
                        id: `${vPrefix}/${baseModelName}`,
                        prefix: vPrefix,
                        modelName: baseModelName,
                        ownedBy: vOwner,
                        providerId: vProviderId,
                        isOpaqueProvider: false,
                        displayName
                    });
                } else if (vOwner) {
                    variants.push({
                        id: baseModelName,
                        prefix: '',
                        modelName: baseModelName,
                        ownedBy: vOwner,
                        providerId: vProviderId,
                        isOpaqueProvider: false,
                        displayName
                    });
                } else if (vProviderId && isOpaqueIdentifier(vProviderId)) {
                    variants.push({
                        id: baseModelName,
                        prefix: '',
                        modelName: baseModelName,
                        ownedBy: '',
                        providerId: vProviderId,
                        isOpaqueProvider: true,
                        displayName
                    });
                }
            }
        }
    }

    return variants;
}

function finalizeModelEntry({ id, prefix, modelName, readableOwner, rawOwnedBy, rawProviderId, displayName }) {
    let provider = 'default';
    let providerKey = 'default';
    let ownedBy = '';
    let isOpaqueProvider = false;
    let providerId = rawProviderId || (isOpaqueIdentifier(rawOwnedBy) ? rawOwnedBy : '');

    if (prefix) {
        provider = prefix;
        providerKey = prefix;
        ownedBy = readableOwner;
        isOpaqueProvider = false;
    } else if (readableOwner) {
        provider = readableOwner;
        providerKey = readableOwner;
        ownedBy = readableOwner;
        isOpaqueProvider = false;
    } else if ((rawOwnedBy && isOpaqueIdentifier(rawOwnedBy)) || (rawProviderId && isOpaqueIdentifier(rawProviderId))) {
        const opaque = (rawOwnedBy && isOpaqueIdentifier(rawOwnedBy)) ? rawOwnedBy : rawProviderId;
        provider = formatShortOpaqueId(opaque);
        providerKey = opaque;
        providerId = opaque;
        ownedBy = '';
        isOpaqueProvider = true;
    }

    return {
        id,
        provider,
        providerKey,
        providerId,
        isOpaqueProvider,
        modelName,
        ownedBy,
        displayName
    };
}

function normalizeFetchedModels(payload) {
    const rawList = extractRawModelList(payload);
    const providerDirectory = buildProviderDirectory(payload);
    const seenKeys = new Set();
    const result = [];
    const EXPLICIT_SLASH_ID_KEYS = new Set([
        'full_id', 'fullId', 'qualified_id', 'qualifiedId', 'api_model', 'apiModel', 'route'
    ]);

    for (const item of rawList) {
        if (!item) continue;
        const isObj = typeof item === 'object' && !Array.isArray(item);
        let rawId = '';
        if (typeof item === 'string') {
            rawId = item.trim();
        } else if (isObj) {
            const candidateRawId = pickFirstString([item.id, item.model, item.model_id, item.model_name], { rejectOpaque: false, maxLen: 200 });
            const altModelId = pickFirstString([item.model, item.model_id, item.model_name, item.modelName], { rejectOpaque: true, maxLen: 200 });
            rawId = (typeof item.id === 'string' && isOpaqueIdentifier(item.id) && altModelId)
                ? altModelId
                : candidateRawId;
        }
        if (!rawId) continue;

        const rawOwnedBy = isObj && typeof item.owned_by === 'string' ? item.owned_by.trim() : '';
        const rawProviderId = isObj
            ? pickFirstString([
                item.provider_id, item.providerId,
                item.owner_id, item.ownerId,
                item.seller_id, item.sellerId,
                isOpaqueIdentifier(rawOwnedBy) ? rawOwnedBy : ''
            ], { rejectOpaque: false, maxLen: 128 })
            : '';

        const dirEntry = (rawOwnedBy && (providerDirectory.get(rawOwnedBy) || providerDirectory.get(rawOwnedBy.toLowerCase())))
            || (rawProviderId && (providerDirectory.get(rawProviderId) || providerDirectory.get(rawProviderId.toLowerCase())))
            || null;

        const displayName = isObj
            ? pickFirstString([item.display_name, item.displayName, item.name], { rejectOpaque: false, maxLen: 160 })
            : '';

        let id = rawId;
        let prefix = '';
        let modelName = rawId;

        const rawSlashIdx = rawId.indexOf('/');
        const baseModelName = (rawSlashIdx > 0 && rawSlashIdx < rawId.length - 1)
            ? rawId.slice(rawSlashIdx + 1).trim()
            : rawId;

        if (rawSlashIdx > 0 && rawSlashIdx < rawId.length - 1) {
            prefix = rawId.slice(0, rawSlashIdx).trim();
            modelName = baseModelName;
        } else if (isObj) {
            const slashCandidates = [
                ['full_id', item.full_id],
                ['fullId', item.fullId],
                ['qualified_id', item.qualified_id],
                ['qualifiedId', item.qualifiedId],
                ['api_model', item.api_model],
                ['apiModel', item.apiModel],
                ['route', item.route],
                ['model_slug', item.model_slug],
                ['modelSlug', item.modelSlug],
                ['slug', item.slug],
                ['canonical_slug', item.canonical_slug],
                ['canonicalSlug', item.canonicalSlug],
                ['alias', item.alias],
                ['model_alias', item.model_alias],
                ['modelAlias', item.modelAlias],
                ['full_name', item.full_name],
                ['fullName', item.fullName],
                ['display_id', item.display_id],
                ['displayId', item.displayId],
                ['name', item.name],
                ['display_name', item.display_name],
                ['displayName', item.displayName]
            ];

            let matchedQualified = false;
            for (const [key, cand] of slashCandidates) {
                if (typeof cand !== 'string') continue;
                const trimmed = cand.trim();
                const sIdx = trimmed.indexOf('/');
                if (sIdx <= 0 || sIdx >= trimmed.length - 1) continue;
                const left = trimmed.slice(0, sIdx).trim();
                const right = trimmed.slice(sIdx + 1).trim();
                if (!isValidRoutingPrefix(left) || !right) continue;
                if (EXPLICIT_SLASH_ID_KEYS.has(key) || right.toLowerCase() === rawId.toLowerCase()) {
                    prefix = left;
                    modelName = right;
                    id = `${left}/${right}`;
                    matchedQualified = true;
                    break;
                }
            }

            if (!matchedQualified) {
                const subObjects = [
                    item.provider, item.owner, item.seller, item.channel,
                    item.routing, item.meta, item.metadata
                ];
                const prefixCandidates = [
                    item.prefix, item.model_prefix, item.modelPrefix,
                    item.provider_prefix, item.providerPrefix,
                    item.route_prefix, item.routePrefix,
                    item.routing_prefix, item.routingPrefix,
                    item.provider_slug, item.providerSlug,
                    item.seller_slug, item.sellerSlug,
                    item.owner_slug, item.ownerSlug,
                    item.channel_prefix, item.channelPrefix,
                    item.namespace,
                    item.provider_code, item.providerCode,
                    item.prefix_code, item.prefixCode
                ];
                for (const sub of subObjects) {
                    if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
                        prefixCandidates.push(
                            sub.prefix, sub.provider_prefix, sub.providerPrefix,
                            sub.slug, sub.code, sub.handle, sub.short_name, sub.shortName
                        );
                    }
                }
                if (dirEntry?.prefix) prefixCandidates.push(dirEntry.prefix);

                const prefixKeyRegex = /(^|_)prefix($|_)|provider_?(slug|code|tag)|route_?(prefix|slug)/i;
                prefixCandidates.push(...scanMatchingObjectValues(item, prefixKeyRegex));
                for (const sub of [item.provider, item.owner, item.seller, item.channel, item.meta, item.metadata]) {
                    prefixCandidates.push(...scanMatchingObjectValues(sub, prefixKeyRegex));
                }

                for (const cand of prefixCandidates) {
                    if (isValidRoutingPrefix(cand)) {
                        prefix = cand.trim();
                        id = `${prefix}/${rawId}`;
                        modelName = rawId;
                        break;
                    }
                }
            }
        }

        let readableOwner = '';
        if (isObj) {
            const ownerCandidates = [
                item.provider_name, item.providerName, item.provider_display_name, item.providerDisplayName,
                item.provider?.display_name, item.provider?.displayName, item.provider?.name, item.provider?.username, item.provider?.title,
                typeof item.provider === 'string' ? item.provider : '',
                item.seller_name, item.sellerName,
                item.seller?.display_name, item.seller?.name, item.seller?.username,
                typeof item.seller === 'string' ? item.seller : '',
                item.owner_name, item.ownerName,
                item.owner?.display_name, item.owner?.name, item.owner?.username,
                typeof item.owner === 'string' ? item.owner : '',
                item.channel_name, item.channelName, item.channel?.name,
                typeof item.channel === 'string' ? item.channel : '',
                item.owned_by_name, item.ownedByName,
                item.by, item.author, item.vendor, item.organization, item.org, item.creator, item.source,
                item.meta?.provider_name, item.meta?.providerName, item.meta?.provider, item.meta?.owner_name, item.meta?.seller_name, item.meta?.seller,
                item.metadata?.provider_name, item.metadata?.providerName, item.metadata?.provider, item.metadata?.owner_name, item.metadata?.seller_name, item.metadata?.seller,
                dirEntry?.name || '',
                rawOwnedBy
            ];
            const ownerKeyRegex = /(provider|seller|owner|vendor|author|channel).*(name|label|title|handle|user)|^(provider|seller|owner|vendor|author|by)$/i;
            ownerCandidates.push(...scanMatchingObjectValues(item, ownerKeyRegex));
            for (const sub of [item.provider, item.owner, item.seller, item.channel, item.meta, item.metadata]) {
                ownerCandidates.push(...scanMatchingObjectValues(sub, ownerKeyRegex));
            }
            readableOwner = pickFirstString(ownerCandidates, { rejectOpaque: true });
        }

        const primaryRaw = {
            id,
            prefix,
            modelName,
            readableOwner,
            rawOwnedBy,
            rawProviderId,
            displayName
        };

        const variants = isObj ? collectItemVariants(item, baseModelName, displayName, providerDirectory) : [];
        let entriesToEmit = [primaryRaw];

        if (variants.length > 0) {
            const primaryHasPrefix = Boolean(prefix);
            const variantsHavePrefix = variants.some((v) => Boolean(v.prefix));

            if (primaryHasPrefix) {
                entriesToEmit = [primaryRaw];
                for (const v of variants) {
                    if (v.id.toLowerCase() === primaryRaw.id.toLowerCase()) {
                        if (!primaryRaw.readableOwner && v.ownedBy) primaryRaw.readableOwner = v.ownedBy;
                        if (!primaryRaw.rawProviderId && v.providerId) primaryRaw.rawProviderId = v.providerId;
                    } else {
                        entriesToEmit.push({
                            id: v.id,
                            prefix: v.prefix,
                            modelName: v.modelName,
                            readableOwner: v.ownedBy || '',
                            rawOwnedBy: v.ownedBy || '',
                            rawProviderId: v.providerId || '',
                            displayName: v.displayName || displayName
                        });
                    }
                }
            } else if (variantsHavePrefix) {
                entriesToEmit = variants.map((v) => ({
                    id: v.id,
                    prefix: v.prefix,
                    modelName: v.modelName,
                    readableOwner: v.ownedBy || (variants.length === 1 ? readableOwner : ''),
                    rawOwnedBy: v.ownedBy || (variants.length === 1 ? rawOwnedBy : ''),
                    rawProviderId: v.providerId || (variants.length === 1 ? rawProviderId : ''),
                    displayName: v.displayName || displayName
                }));
            } else {
                const variantEntries = variants.map((v) => ({
                    id: v.id,
                    prefix: v.prefix,
                    modelName: v.modelName,
                    readableOwner: v.ownedBy || '',
                    rawOwnedBy: v.ownedBy || '',
                    rawProviderId: v.providerId || '',
                    displayName: v.displayName || displayName
                }));
                entriesToEmit = (!readableOwner && !rawProviderId && (!rawOwnedBy || !isOpaqueIdentifier(rawOwnedBy)))
                    ? variantEntries
                    : [primaryRaw, ...variantEntries];
            }
        }

        for (const candidate of entriesToEmit) {
            const entry = finalizeModelEntry(candidate);
            const dedupKey = `${entry.id.toLowerCase()}::${(entry.providerKey || entry.provider || '').toLowerCase()}`;
            if (seenKeys.has(dedupKey)) continue;
            seenKeys.add(dedupKey);
            result.push(entry);
        }
    }

    return result;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 3000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function safePortPost(port, msg) {
    try {
        port.postMessage(msg);
        return true;
    } catch {
        return false;
    }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || !request.action) return false;
    if (request.action === 'export_trace_start') {
        const exportSessionId = String(request.exportSessionId || '').trim();
        if (!exportSessionId) {
            sendResponse({ ok: false, error: 'Missing exportSessionId' });
            return false;
        }
        const tabId = sender?.tab?.id;
        if (tabId != null) {
            activeExportSessionByTab.set(tabId, exportSessionId);
        }
        const profiler = getExportProfiler();
        if (!profiler) {
            sendResponse({ ok: true, profilerUnavailable: true });
            return false;
        }
        exportTraceSessions.delete(exportSessionId);
        const initMeta = (request.meta && typeof request.meta === 'object') ? { ...request.meta } : {};
        const rec = getOrCreateBgTraceRecorder(exportSessionId, initMeta);
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            chrome.storage.local.get([
                'endpoint', 'model', 'ttsEngine', 'ttsBackend', 'ttsDownloadSource',
                'ttsColabGpu', 'ttsExportFetchPace', 'ttsExportTranslateConcurrency'
            ], (cfg) => {
                if (rec && cfg) {
                    rec.setMeta({
                        endpointOrigin: profiler.sanitizeUrl(cfg.endpoint || DEFAULT_ENDPOINT),
                        model: cfg.model || DEFAULT_MODEL,
                        ttsEngine: cfg.ttsEngine || 'ws_default',
                        ttsBackend: cfg.ttsBackend || 'auto',
                        ttsDownloadSource: cfg.ttsDownloadSource || 'current',
                        ttsColabGpu: cfg.ttsColabGpu || 'T4',
                        ttsExportFetchPace: normalizeExportFetchPace(cfg.ttsExportFetchPace),
                        ttsExportTranslateConcurrency: Number(cfg.ttsExportTranslateConcurrency) || 3
                    });
                }
                sendResponse({ ok: true });
            });
            return true;
        }
        sendResponse({ ok: true });
        return false;
    }
    if (request.action === 'export_trace_finish') {
        const exportSessionId = String(request.exportSessionId || '').trim();
        const tabId = sender?.tab?.id;
        const profiler = getExportProfiler();
        const rec = resolveBgTraceRecorder(exportSessionId, tabId);
        const backgroundData = rec ? rec.exportData() : null;

        if (tabId != null && activeExportSessionByTab.get(tabId) === exportSessionId) {
            activeExportSessionByTab.delete(tabId);
        }
        if (exportSessionId) {
            exportTraceSessions.delete(exportSessionId);
        }

        if (!profiler) {
            sendResponse({ ok: false, error: 'Export profiler unavailable' });
            return false;
        }

        const merged = profiler.mergeTraces({
            sessionId: exportSessionId,
            meta: request.meta || {},
            playerData: request.playerData || null,
            backgroundData
        });
        const reportText = profiler.formatReportText(merged);
        lastCompletedExportTrace = merged;

        (async () => {
            try {
                if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
                    const compacted = profiler.compactTraceForStorage(merged);
                    await chrome.storage.local.set({ [LAST_EXPORT_TRACE_STORAGE_KEY]: compacted });
                }
            } catch (err) {
                console.warn('[STV Background] Failed to persist export trace:', err);
            }
            return { ok: true, trace: merged, summary: merged.summary, reportText };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }
    if (request.action === 'get_last_export_trace') {
        (async () => {
            let trace = lastCompletedExportTrace;
            if (!trace && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
                const stored = await chrome.storage.local.get([LAST_EXPORT_TRACE_STORAGE_KEY]);
                trace = stored?.[LAST_EXPORT_TRACE_STORAGE_KEY] || null;
                if (trace) {
                    lastCompletedExportTrace = trace;
                }
            }
            const profiler = getExportProfiler();
            if (trace && profiler && !trace.summary) {
                trace.summary = profiler.analyzeTrace(trace);
            }
            return {
                ok: true,
                trace: trace || null,
                summary: trace?.summary || null
            };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }
    if (request.action === 'clear_last_export_trace') {
        lastCompletedExportTrace = null;
        (async () => {
            if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
                await chrome.storage.local.remove([LAST_EXPORT_TRACE_STORAGE_KEY]);
            }
            return { ok: true };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }
    if (request.action === 'get_runtime_config') {
        chrome.storage.local.get(['stv_locale'], (data) => sendResponse(data || {}));
        return true;
    }
    if (request.action === 'set_runtime_setting' && request.key) {
        const allowed = new Set([
            'ttsAutoNextChapter', 'ttsSpeed', 'stv_locale', 'ttsDownloadMinutes',
            'ttsDownloadSource', 'ttsColabUrl', 'ttsColabVoice', 'ttsColabGpu',
            'ttsExportFetchPace', 'ttsIconMode', 'ttsIconStyle'
        ]);
        if (!allowed.has(request.key)) {
            sendResponse({ ok: false, error: 'Setting không được phép' });
            return false;
        }
        chrome.storage.local.set({ [request.key]: request.value }, () => {
            sendResponse({ ok: !chrome.runtime.lastError, error: chrome.runtime.lastError?.message || '' });
        });
        return true;
    }
    if (request.action === 'get_shortcut') {
        chrome.storage.local.get(['shortcut'], (data) => {
            sendResponse({ shortcut: data.shortcut || 'Ctrl+Q' });
        });
        return true;
    }

    if (request.action === 'sync_api_dnr_rules') {
        Promise.all([
            request.endpoint !== undefined || request.colabUrl === undefined
                ? syncApiOriginStripRule(request.endpoint ?? null, { force: true })
                : Promise.resolve({ ok: true, skipped: true }),
            request.colabUrl !== undefined
                ? syncColabOriginStripRule(request.colabUrl, { force: true })
                : syncColabOriginStripRule(null, { force: true })
        ])
            .then(([apiRes, colabRes]) => sendResponse({ ...apiRes, colab: colabRes }))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }

    if (request.action === 'shortcut_triggered' && sender.tab) {
        runTranslationSequence(sender.tab.id).then(res => {
            sendResponse({ status: "started", data: res });
        }).catch(err => {
            sendResponse({ status: "error", error: err.toString() });
        });
        return true;
    }

    if (request.action === 'translate_active_tab') {
        const targetTabId = request.tabId || (sender && sender.tab && sender.tab.id);
        (async () => {
            let tabId = targetTabId;
            if (!tabId) {
                const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
                tabId = tab && tab.id;
            }
            if (!tabId) throw new Error('Không tìm thấy tab đang mở');
            return await runTranslationSequence(tabId, {
                suppressAutoPlay: Boolean(request.suppressAutoPlay)
            });
        })()
            .then((data) => sendResponse({ ok: true, data }))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }

    if (request.action === 'vieneu_native_control') {
        const rawPort = request.port || parsePortFromUrl(request.serverUrl);
        const portNum = Math.floor(Number(rawPort));
        if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
            sendResponse({ ok: false, error: 'Port VieNeu không hợp lệ (1-65535)' });
            return false;
        }
        const payload = {
            action: request.command || 'status',
            port: portNum,
            backend: request.backend || 'auto'
        };
        chrome.runtime.sendNativeMessage(VIENEU_NATIVE_HOST, payload, (response) => {
            if (chrome.runtime.lastError) {
                const msg = chrome.runtime.lastError.message || 'Native host unavailable';
                const notInstalled = /not found|forbidden|exited/i.test(msg);
                sendResponse({ ok: false, notInstalled, error: msg });
                return;
            }
            sendResponse(response || { ok: false, error: 'Phản hồi rỗng từ Native Host' });
        });
        return true;
    }

    if (request.action === 'vieneu_check_health') {
        const serverUrl = normalizeServerUrl(request.serverUrl);
        const timeoutMs = (request.isColab || isRemoteTunnelUrl(serverUrl)) ? 6000 : 2500;
        const headers = buildAuthHeaders(request.apiKey);
        const healthSpan = request.exportSessionId
            ? bgStartSpan(request.exportSessionId, sender?.tab?.id, 'bg_vieneu_health', 'GET /health', {
                serverUrl,
                isColab: Boolean(request.isColab)
            })
            : null;
        fetchWithTimeout(`${serverUrl}/health`, { method: 'GET', headers }, timeoutMs)
            .then(async (res) => {
                if (!res.ok) {
                    const txt = await res.text().catch(() => '');
                    throw new Error(`HTTP ${res.status}${txt ? ': ' + txt : ''}`);
                }
                const data = await res.json();
                if (healthSpan) {
                    healthSpan.end({
                        gpuName: data?.gpu_name || '',
                        backend: data?.backend || '',
                        underlyingBackend: data?.underlying_backend || '',
                        batchSupported: Boolean(data?.batch_supported),
                        driveExportSupported: Boolean(data?.drive_export_supported),
                        batchCodecs: Array.isArray(data?.batch_codecs) ? data.batch_codecs : [],
                        maxStreams: Number(data?.max_streams) || 0,
                        workers: Number(data?.workers) || 0,
                        exportMaxStreams: Number(data?.export_max_streams) || 0,
                        modelDtype: data?.model_dtype || ''
                    });
                }
                sendResponse({ ok: true, data });
            })
            .catch((err) => {
                const errMsg = err.name === 'AbortError' ? 'Timeout kết nối VieNeu' : err.message;
                if (healthSpan) healthSpan.fail(errMsg);
                sendResponse({ ok: false, error: errMsg });
            });
        return true;
    }

    if (request.action === 'vieneu_set_worker_mode') {
        const serverUrl = normalizeServerUrl(request.serverUrl);
        const mode = request.mode === 'export' ? 'export' : 'listen';
        const timeoutMs = mode === 'export' ? 25000 : 5000;
        const body = { mode };
        if (request.leaseId) body.lease_id = String(request.leaseId);
        if (mode === 'export' && Number.isFinite(Number(request.workers))) {
            body.workers = Math.max(1, Math.min(12, Math.floor(Number(request.workers))));
        }
        if (request.gpuTier) {
            body.gpu_tier = String(request.gpuTier);
        }
        if (Number.isFinite(Number(request.ttlSec))) {
            body.ttl_sec = Math.max(10, Math.min(600, Number(request.ttlSec)));
        }
        const scaleSpan = (mode === 'export' && (request.exportSessionId || request.leaseId))
            ? bgStartSpan(request.exportSessionId || request.leaseId, sender?.tab?.id, 'bg_vieneu_scale_workers', 'POST /v1/workers/mode', {
                mode,
                requestedWorkers: body.workers || null,
                gpuTier: body.gpu_tier || ''
            })
            : null;
        (async () => {
            const ttsCfg = await chrome.storage.local.get(['ttsApiKey']);
            const resolvedApiKey = (request.apiKey !== undefined && request.apiKey !== '')
                ? request.apiKey
                : (ttsCfg.ttsApiKey || '');
            const headers = buildAuthHeaders(resolvedApiKey, { 'Content-Type': 'application/json' });
            const res = await fetchWithTimeout(`${serverUrl}/v1/workers/mode`, {
                method: 'POST',
                headers,
                body: JSON.stringify(body)
            }, timeoutMs);
            if (!res.ok) {
                const txt = await res.text().catch(() => '');
                const errMsg = `HTTP ${res.status}${txt ? ': ' + txt : ''}`;
                if (scaleSpan) scaleSpan.fail(errMsg, { status: res.status, unsupported: res.status === 404 || res.status === 405 });
                sendResponse({
                    ok: false,
                    unsupported: res.status === 404 || res.status === 405,
                    status: res.status,
                    error: errMsg
                });
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (scaleSpan) {
                scaleSpan.end({
                    activeWorkers: Number(data?.active_workers) || 0,
                    maxStreams: Number(data?.max_streams) || 0
                });
            }
            sendResponse({ ok: true, data });
        })().catch((err) => {
            const errMsg = err?.name === 'AbortError' ? 'Timeout chuyển chế độ worker VieNeu' : (err?.message || String(err));
            if (scaleSpan) scaleSpan.fail(errMsg);
            sendResponse({
                ok: false,
                error: errMsg
            });
        });
        return true;
    }

    if (request.action === 'vieneu_get_voices') {
        const serverUrl = normalizeServerUrl(request.serverUrl);
        const timeoutMs = (request.isColab || isRemoteTunnelUrl(serverUrl)) ? 8000 : 4000;
        const headers = buildAuthHeaders(request.apiKey);
        fetchWithTimeout(`${serverUrl}/v1/voices`, { method: 'GET', headers }, timeoutMs)
            .then(async (res) => {
                if (!res.ok) {
                    const errBody = await res.json().catch(() => null);
                    const msg = errBody?.error?.message || `HTTP ${res.status}`;
                    throw new Error(msg);
                }
                const json = await res.json();
                const list = Array.isArray(json?.data) ? json.data : [];
                sendResponse({ ok: true, voices: list });
            })
            .catch((err) => {
                sendResponse({ ok: false, error: err.message });
            });
        return true;
    }

    if (request.action === 'vieneu_auto_play' && sender.tab) {
        const tabId = sender.tab.id;
        (async () => {
            const locData = await chrome.storage.local.get(['stv_locale']);
            await chrome.scripting.executeScript({
                target: { tabId },
                files: ['i18n.js', 'page-ui.js', 'extractor.js', 'tts-icon-describer.js', 'export-profiler.js', 'tts-player.js']
            });
            await chrome.scripting.executeScript({
                target: { tabId },
                func: (loc) => {
                    if (loc && window.STV_I18n && typeof window.STV_I18n.setLocale === 'function') {
                        window.STV_I18n.setLocale(loc);
                    }
                    if (typeof window.STV_startTTS === 'function') {
                        window.STV_startTTS({ autoTriggered: true });
                    }
                },
                args: [locData.stv_locale || '']
            });
        })()
            .then(() => sendResponse({ ok: true }))
            .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
    }

    if (request.action === 'stv_retranslate_line') {
        handleRetranslateLine(request).then(sendResponse);
        return true; // Giữ kênh phản hồi bất đồng bộ
    }

    if (request.action === 'start_chapter_preload' && sender.tab) {
        const tabId = sender.tab.id;
        const targetUrl = String(request.url || '').trim();
        const senderUrl = sender.tab.url || '';

        // Kiểm tra an toàn bảo mật SSRF và Cùng Origin/Site qua url-validator
        const validator = globalThis.STV_UrlValidator || globalThis;
        let resolvedUrl = targetUrl;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const check = validator.isSafePreloadTarget(senderUrl, targetUrl);
            if (!check.valid) {
                console.warn(`[STV Background] Preload URL bị từ chối bởi SSRF policy: ${check.reason} (Target: ${targetUrl})`);
                sendResponse({ ok: false, error: `Preload bị từ chối: ${check.reason}` });
                return false;
            }
            resolvedUrl = check.resolvedUrl || targetUrl;
        } else if (!/^https?:\/\//i.test(targetUrl)) {
            sendResponse({ ok: false, error: 'URL chương tiếp theo không hợp lệ' });
            return false;
        }

        const preloadOptions = {
            preserveOtherPreloads: Boolean(request.preserveOtherPreloads),
            exportSessionId: String(request.exportSessionId || ''),
            chapter: Number.isInteger(Number(request.chapter)) ? Number(request.chapter) : null,
            senderUrl
        };
        const preloadId = makePreloadId(tabId, resolvedUrl);
        if (!preloadedChapters.has(preloadId) && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
            getOrRestorePreloadEntry(preloadId)
                .then(() => {
                    const result = startPreloadWorker(tabId, resolvedUrl, request.mode, preloadOptions);
                    sendResponse(result);
                })
                .catch(() => {
                    const result = startPreloadWorker(tabId, resolvedUrl, request.mode, preloadOptions);
                    sendResponse(result);
                });
            return true;
        }

        const result = startPreloadWorker(tabId, resolvedUrl, request.mode, preloadOptions);
        sendResponse(result);
        return false;
    }

    if (request.action === 'probe_chapter_raw' && sender.tab) {
        const tabId = sender.tab.id;
        const targetUrl = String(request.url || '').trim();
        const senderUrl = sender.tab.url || '';
        const exportSessionId = String(request.exportSessionId || '');
        const chapterNum = Number.isInteger(Number(request.chapter)) ? Number(request.chapter) : null;

        const validator = globalThis.STV_UrlValidator || globalThis;
        let resolvedUrl = targetUrl;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const check = validator.isSafePreloadTarget(senderUrl, targetUrl);
            if (!check.valid) {
                sendResponse({ ok: false, error: `Probe bị từ chối: ${check.reason}` });
                return false;
            }
            resolvedUrl = check.resolvedUrl || targetUrl;
        } else if (!/^https?:\/\//i.test(targetUrl)) {
            sendResponse({ ok: false, error: 'URL chương tiếp theo không hợp lệ' });
            return false;
        }

        const preloadId = makePreloadId(tabId, resolvedUrl);
        if (chapterNum != null) {
            preloadChapterHints.set(preloadId, chapterNum);
        }
        const controller = new AbortController();
        registerExportController(exportProbeControllers, exportSessionId, controller);
        const probeSpan = exportSessionId
            ? bgStartSpan(exportSessionId, tabId, 'bg_probe_chapter_raw', 'Probe chapter raw HTML', {
                chapter: chapterNum,
                url: resolvedUrl
            })
            : null;

        (async () => {
            const traceCtx = probeSpan ? {} : null;
            try {
                const restored = await getOrRestorePreloadEntry(preloadId);
                const existing = restored || preloadedChapters.get(preloadId);
                if (
                    existing &&
                    Array.isArray(existing.origChunks) &&
                    existing.origChunks.length > 0 &&
                    (existing.status === 'ready' || existing.status === 'translating')
                ) {
                    const cacheStatus = existing.status === 'ready' ? 'preload_ready' : 'preload_translating';
                    if (probeSpan) {
                        probeSpan.end({
                            cacheStatus,
                            chunksCount: existing.origChunks.length,
                            rawChars: existing.origChunks.join('\n').length,
                            hasNextUrl: Boolean(existing.nextNextUrl)
                        });
                    }
                    return {
                        ok: true,
                        preloadId,
                        targetUrl: resolvedUrl,
                        origChunks: existing.origChunks,
                        nextUrl: existing.nextNextUrl || null,
                        alreadyReady: existing.status === 'ready',
                        alreadyTranslating: existing.status === 'translating'
                    };
                }

                const extractCfg = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
                    ? await chrome.storage.local.get(['extractChineseAttr'])
                    : {};
                const wantExtractChinese = extractCfg?.extractChineseAttr !== false;

                const cachedRaw = exportRawCache.get(preloadId);
                if (
                    cachedRaw &&
                    Array.isArray(cachedRaw.origChunks) &&
                    cachedRaw.origChunks.length > 0 &&
                    cachedRaw.extractChineseAttr === wantExtractChinese &&
                    (Date.now() - (cachedRaw.createdAt || 0) <= PRELOAD_MAX_AGE_MS)
                ) {
                    if (probeSpan) {
                        probeSpan.end({
                            cacheStatus: 'raw_cache_hit',
                            chunksCount: cachedRaw.origChunks.length,
                            rawChars: cachedRaw.origChunks.join('\n').length,
                            hasNextUrl: Boolean(cachedRaw.nextUrl)
                        });
                    }
                    return {
                        ok: true,
                        preloadId,
                        targetUrl: resolvedUrl,
                        origChunks: cachedRaw.origChunks,
                        nextUrl: cachedRaw.nextUrl || null,
                        alreadyReady: false,
                        alreadyTranslating: false
                    };
                }

                const raw = await fetchAndExtractChapterRaw(
                    tabId,
                    resolvedUrl,
                    controller.signal,
                    senderUrl,
                    traceCtx,
                    { extractChineseAttrOverride: wantExtractChinese }
                );
                cacheExportRawEntry({
                    preloadId,
                    tabId,
                    targetUrl: resolvedUrl,
                    exportSessionId,
                    origChunks: raw.origChunks,
                    nextUrl: raw.nextUrl || null,
                    pendingNextUrl: raw.pendingNextUrl || null,
                    extractChineseAttr: raw.extractChineseAttr,
                    createdAt: Date.now()
                });
                if (probeSpan) {
                    probeSpan.end({
                        cacheStatus: 'network_fetch',
                        hasNextUrl: Boolean(raw.nextUrl),
                        ...(traceCtx || {})
                    });
                }
                return {
                    ok: true,
                    preloadId,
                    targetUrl: resolvedUrl,
                    origChunks: raw.origChunks,
                    nextUrl: raw.nextUrl || null,
                    alreadyReady: false,
                    alreadyTranslating: false
                };
            } catch (probeErr) {
                if (probeSpan) {
                    probeSpan.fail(probeErr?.message || String(probeErr), traceCtx || {});
                }
                throw probeErr;
            } finally {
                unregisterExportController(exportProbeControllers, exportSessionId, controller);
            }
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({
                ok: false,
                error: err?.message || String(err),
                captchaRequired: Boolean(err?.captchaRequired),
                captchaReason: err?.reason || '',
                targetUrl: err?.targetUrl || resolvedUrl
            }));
        return true;
    }

    if (request.action === 'open_captcha_verification_tab' && sender.tab) {
        const targetUrl = String(request.url || '').trim();
        const senderUrl = sender.tab.url || '';
        const exportSessionId = String(request.exportSessionId || '');
        const sessionKey = exportSessionId || `tab_${sender.tab.id}`;
        const validator = globalThis.STV_UrlValidator || globalThis;
        let resolvedUrl = targetUrl;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const check = validator.isSafePreloadTarget(senderUrl, targetUrl);
            if (!check.valid) {
                sendResponse({ ok: false, error: `Mở trang xác minh bị từ chối: ${check.reason}` });
                return false;
            }
            resolvedUrl = check.resolvedUrl || targetUrl;
        } else if (!/^https?:\/\//i.test(targetUrl)) {
            sendResponse({ ok: false, error: 'URL xác minh không hợp lệ' });
            return false;
        }

        (async () => {
            const existing = exportVerificationTabs.get(sessionKey);
            if (existing && existing.verifyTabId) {
                try {
                    const existingTab = await chrome.tabs.get(existing.verifyTabId);
                    if (existingTab && existingTab.id) {
                        const needsUrlUpdate = (existingTab.url || '') !== resolvedUrl;
                        existing.targetUrl = resolvedUrl;
                        existing.pendingNextGraceUsed = false;
                        await chrome.tabs.update(existingTab.id, {
                            active: request.autoFocus !== false,
                            ...(needsUrlUpdate ? { url: resolvedUrl } : {})
                        });
                        if (
                            existingTab.windowId != null &&
                            request.autoFocus !== false &&
                            chrome.windows &&
                            typeof chrome.windows.update === 'function'
                        ) {
                            try { await chrome.windows.update(existingTab.windowId, { focused: true }); } catch {}
                        }
                        return { ok: true, verifyTabId: existingTab.id, targetUrl: resolvedUrl, reused: true };
                    }
                } catch {
                    exportVerificationTabs.delete(sessionKey);
                }
            }

            const createProps = {
                url: resolvedUrl,
                active: request.autoFocus !== false
            };
            if (typeof sender.tab.id === 'number' && sender.tab.id >= 0) {
                createProps.openerTabId = sender.tab.id;
            }
            const createdTab = await chrome.tabs.create(createProps);
            if (
                createdTab &&
                createdTab.windowId != null &&
                request.autoFocus !== false &&
                chrome.windows &&
                typeof chrome.windows.update === 'function'
            ) {
                try { await chrome.windows.update(createdTab.windowId, { focused: true }); } catch {}
            }
            exportVerificationTabs.set(sessionKey, {
                verifyTabId: createdTab.id,
                originTabId: sender.tab.id,
                targetUrl: resolvedUrl,
                pendingNextGraceUsed: false,
                createdAt: Date.now()
            });
            bgRecordEvent(exportSessionId, sender.tab.id, 'captcha', 'captcha_tab_opened', {
                url: resolvedUrl,
                chapter: request.chapter ?? null
            });
            return { ok: true, verifyTabId: createdTab.id, targetUrl: resolvedUrl };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }

    if (request.action === 'check_captcha_verification_tab' && sender.tab) {
        const targetUrl = String(request.url || '').trim();
        const senderUrl = sender.tab.url || '';
        const exportSessionId = String(request.exportSessionId || '');
        const sessionKey = exportSessionId || `tab_${sender.tab.id}`;
        const validator = globalThis.STV_UrlValidator || globalThis;
        let resolvedUrl = targetUrl;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const check = validator.isSafePreloadTarget(senderUrl, targetUrl);
            if (!check.valid) {
                sendResponse({ ok: false, error: `Kiểm tra tab xác minh bị từ chối: ${check.reason}` });
                return false;
            }
            resolvedUrl = check.resolvedUrl || targetUrl;
        } else if (!/^https?:\/\//i.test(targetUrl)) {
            sendResponse({ ok: false, error: 'URL xác minh không hợp lệ' });
            return false;
        }

        (async () => {
            const track = exportVerificationTabs.get(sessionKey) || null;
            const verifyTabId = request.verifyTabId || track?.verifyTabId || null;
            if (!verifyTabId) {
                return { ok: true, status: 'tab_closed' };
            }
            let tab = null;
            try {
                tab = await chrome.tabs.get(verifyTabId);
            } catch {
                tab = null;
            }
            if (!tab || !tab.id) {
                if (track) exportVerificationTabs.delete(sessionKey);
                return { ok: true, status: 'tab_closed' };
            }
            if (tab.status !== 'complete') {
                return { ok: true, status: 'loading' };
            }

            const targetHost = getHostKeyFromUrl(resolvedUrl);
            const selectorKey = targetHost ? `stv_selector_${targetHost}` : '';
            const keysToGet = selectorKey ? [selectorKey, 'extractChineseAttr'] : ['extractChineseAttr'];
            const selData = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
                ? await chrome.storage.local.get(keysToGet)
                : {};
            const savedSelector = selectorKey ? (selData?.[selectorKey] || '') : '';
            const extractChineseAttr = selData?.extractChineseAttr !== false;

            let payload = null;
            try {
                const inspectInTab = () => chrome.scripting.executeScript({
                    target: { tabId: verifyTabId },
                    func: (pageUrl, sel, extChinese) => {
                        if (typeof window.STV_extractFromDocument !== 'function') {
                            return { missingExtractor: true };
                        }
                        return window.STV_extractFromDocument(document, pageUrl, sel, {
                            isStaticHtml: false,
                            extractChineseAttr: extChinese
                        });
                    },
                    args: [resolvedUrl, savedSelector, extractChineseAttr]
                });
                let res = await inspectInTab();
                payload = res && res[0] ? res[0].result : null;
                if (payload && payload.missingExtractor) {
                    await chrome.scripting.executeScript({ target: { tabId: verifyTabId }, files: ['extractor.js'] });
                    res = await inspectInTab();
                    payload = res && res[0] ? res[0].result : null;
                }
            } catch {
                return { ok: true, status: 'manual_only' };
            }

            if (payload && payload.ok && Array.isArray(payload.chunks) && payload.chunks.length > 0) {
                if (!payload.nextUrl && payload.pendingNextUrl && track && !track.pendingNextGraceUsed) {
                    track.pendingNextGraceUsed = true;
                    return { ok: true, status: 'waiting_next_url' };
                }
                const originTabId = track?.originTabId || sender.tab.id;
                const preloadId = makePreloadId(originTabId, resolvedUrl);
                cacheExportRawEntry({
                    preloadId,
                    tabId: originTabId,
                    targetUrl: resolvedUrl,
                    exportSessionId,
                    origChunks: payload.chunks,
                    nextUrl: payload.nextUrl || null,
                    pendingNextUrl: payload.pendingNextUrl || null,
                    createdAt: Date.now()
                });
                if (track) exportVerificationTabs.delete(sessionKey);
                if (originTabId && typeof chrome.tabs?.update === 'function') {
                    try { await chrome.tabs.update(originTabId, { active: true }); } catch {}
                }
                if (typeof chrome.tabs?.remove === 'function') {
                    try { await chrome.tabs.remove(verifyTabId); } catch {}
                }
                bgRecordEvent(exportSessionId, sender.tab.id, 'captcha', 'captcha_tab_verified', {
                    url: resolvedUrl,
                    chapter: request.chapter ?? null,
                    chunksCount: payload.chunks.length
                });
                return {
                    ok: true,
                    status: 'verified',
                    origChunks: payload.chunks,
                    nextUrl: payload.nextUrl || null
                };
            }

            return {
                ok: true,
                status: 'waiting',
                captchaVisible: Boolean(payload?.captchaRequired)
            };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
    }

    if (request.action === 'close_captcha_verification_tab' && sender.tab) {
        const exportSessionId = String(request.exportSessionId || '') || `tab_${sender.tab.id}`;
        cleanupExportVerificationSession(exportSessionId, { closeTab: Boolean(request.closeTab) });
        sendResponse({ ok: true });
        return false;
    }

    if (request.action === 'pre_extract_export_glossary' && sender.tab) {
        const chapters = Array.isArray(request.chapters) ? request.chapters : [];
        const exportSessionId = String(request.exportSessionId || '');
        const rawTimeout = Number(request.timeoutMs);
        const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(3000, Math.min(60000, rawTimeout)) : 25000;
        const firstChapterNum = chapters[0]?.chapterNumber ?? null;
        const glossSpan = exportSessionId
            ? bgStartSpan(exportSessionId, sender.tab.id, 'bg_glossary_pre_extract', 'Pre-extract export glossary', {
                chapter: firstChapterNum,
                chapterCount: chapters.length
            })
            : null;

        (async () => {
            const config = await chrome.storage.local.get([
                'endpoint', 'apikey', 'model', 'stv_active_glossary_profile', 'stvDebugLog'
            ]);
            const apikey = (config.apikey || '').trim();
            if (!apikey || chapters.length === 0) {
                if (glossSpan) glossSpan.end({ skipped: true, reason: !apikey ? 'no_api_key' : 'empty_chapters', addedCount: 0 });
                return { ok: true, skipped: true, addedCount: 0, updated: false };
            }

            const endpoint = config.endpoint || DEFAULT_ENDPOINT;
            const validator = globalThis.STV_UrlValidator || globalThis;
            if (typeof validator.isValidUrl === 'function' && !validator.isValidUrl(endpoint)) {
                if (glossSpan) glossSpan.fail('Invalid endpoint URL', { status: 0 });
                return { ok: false, error: 'API Endpoint URL không hợp lệ', status: 0, rateLimited: false };
            }
            if (!globalThis.STV_GlossaryUtils || typeof globalThis.STV_GlossaryUtils.buildGlossaryPreExtractPromptPayload !== 'function') {
                if (glossSpan) glossSpan.end({ skipped: true, reason: 'no_glossary_utils', addedCount: 0 });
                return { ok: true, skipped: true, addedCount: 0, updated: false };
            }

            const activeProfile = config.stv_active_glossary_profile || 'Default';
            const glossaryKey = `stv_glossary_profile_${activeProfile}`;
            const glossaryData = await chrome.storage.local.get([glossaryKey]);
            const existingGlossary = glossaryData[glossaryKey] || {};

            const parts = [];
            let accChars = 0;
            const MAX_GLOSSARY_RAW_CHARS = 22000;
            for (let i = 0; i < chapters.length; i++) {
                const ch = chapters[i];
                const chunks = Array.isArray(ch?.origChunks) ? ch.origChunks : [];
                if (chunks.length === 0) continue;
                const chapLabel = ch?.chapterNumber ? `--- Chương ${ch.chapterNumber} ---` : `--- Chương +${i + 1} ---`;
                const block = `${chapLabel}\n${chunks.join('\n')}`;
                const remaining = MAX_GLOSSARY_RAW_CHARS - accChars;
                if (remaining <= 200) break;
                const clipped = block.length > remaining ? block.slice(0, remaining) : block;
                parts.push(clipped);
                accChars += clipped.length + 2;
            }
            const combinedRawText = parts.join('\n\n');
            if (!combinedRawText.trim()) {
                if (glossSpan) glossSpan.end({ skipped: true, reason: 'empty_text', addedCount: 0 });
                return { ok: true, skipped: true, addedCount: 0, updated: false };
            }

            const { finalSystemPrompt, userMessage } = globalThis.STV_GlossaryUtils.buildGlossaryPreExtractPromptPayload(
                combinedRawText,
                existingGlossary
            );
            await syncApiOriginStripRule(endpoint);

            const controller = new AbortController();
            registerExportController(exportGlossaryControllers, exportSessionId, controller);
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                try { controller.abort(); } catch {}
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            let llmMetrics = null;

            try {
                const model = config.model || DEFAULT_MODEL;
                const aiRes = await fetchLlmChatCompletion(endpoint, {
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${apikey}`
                    },
                    payload: {
                        model,
                        temperature: 0.2,
                        stream: false,
                        messages: [
                            { role: 'system', content: finalSystemPrompt },
                            { role: 'user', content: userMessage }
                        ]
                    },
                    reasoningEffort: 'off',
                    signal: controller.signal,
                    onMetrics: (m) => { llmMetrics = m; }
                });

                if (!aiRes.ok) {
                    let errMsg = `HTTP ${aiRes.status}`;
                    try {
                        const errJson = await aiRes.json();
                        if (errJson?.error?.message) errMsg = errJson.error.message;
                    } catch {}
                    const rateLimited = aiRes.status === 429 || aiRes.status === 503;
                    if (glossSpan) {
                        glossSpan.fail(errMsg, {
                            rawChars: combinedRawText.length,
                            ...(llmMetrics || {}),
                            status: aiRes.status,
                            rateLimited
                        });
                    }
                    return {
                        ok: false,
                        error: errMsg,
                        status: aiRes.status,
                        rateLimited
                    };
                }

                const json = await aiRes.json();
                const content = json?.choices?.[0]?.message?.content || '';
                if (config.stvDebugLog) {
                    console.log('=== [Export Pre-Extract Glossary] ===\n' + content);
                }
                const parsed = globalThis.STV_GlossaryUtils.extractGlossaryTermsFromResponseText(content);
                const newTerms = parsed?.newTerms || {};
                const skippedTerms = parsed?.skippedTerms || [];
                const saveRes = await savePreExtractedGlossaryTerms(newTerms, skippedTerms, activeProfile);
                const addedCount = Object.keys(newTerms).length;
                if (glossSpan) {
                    glossSpan.end({
                        rawChars: combinedRawText.length,
                        ...(llmMetrics || {}),
                        addedCount,
                        updated: Boolean(saveRes?.updated),
                        skipped: false,
                        timedOut: false,
                        status: aiRes.status,
                        rateLimited: false
                    });
                }
                return {
                    ok: true,
                    addedCount,
                    updated: Boolean(saveRes?.updated)
                };
            } catch (err) {
                if (timedOut) {
                    if (glossSpan) {
                        glossSpan.fail('Pre-extract glossary timeout', {
                            rawChars: combinedRawText.length,
                            ...(llmMetrics || {}),
                            timedOut: true,
                            status: 0,
                            rateLimited: false
                        });
                    }
                    return { ok: false, error: 'Pre-extract glossary timeout', status: 0, rateLimited: false, timedOut: true };
                }
                if (glossSpan) {
                    glossSpan.fail(err?.message || String(err), {
                        rawChars: combinedRawText.length,
                        ...(llmMetrics || {}),
                        timedOut: false,
                        status: 0,
                        rateLimited: false
                    });
                }
                return { ok: false, error: err?.message || String(err), status: 0, rateLimited: false };
            } finally {
                clearTimeout(timer);
                unregisterExportController(exportGlossaryControllers, exportSessionId, controller);
            }
        })()
            .then((res) => sendResponse(res))
            .catch((err) => {
                if (glossSpan) glossSpan.fail(err?.message || String(err));
                sendResponse({ ok: false, error: err?.message || String(err), rateLimited: false });
            });
        return true;
    }

    if (request.action === 'cancel_export_prefetches' && sender.tab) {
        const tabId = sender.tab.id;
        const exportSessionId = String(request.exportSessionId || '');
        const keepReady = request.keepReady !== false;

        abortExportControllerSet(exportProbeControllers, exportSessionId);
        abortExportControllerSet(exportGlossaryControllers, exportSessionId);
        if (exportSessionId) {
            cleanupExportVerificationSession(exportSessionId, { closeTab: Boolean(request.closeVerifyTab) });
        }

        let cancelledCount = 0;
        for (const [id, entry] of Array.from(preloadedChapters.entries())) {
            if (entry.tabId !== tabId) continue;
            if (exportSessionId && entry.exportSessionId !== exportSessionId) continue;
            if (keepReady && entry.status === 'ready') continue;
            if (entry.abortController && !entry.abortController.signal.aborted) {
                try { entry.abortController.abort(); } catch {}
            }
            entry.status = 'aborted';
            broadcastPreloadEvent(entry, { type: 'error', error: 'Export cancelled', rateLimited: false });
            preloadedChapters.delete(id);
            void removePreloadEntryFromSession(id);
            cancelledCount += 1;
        }
        for (const [id, item] of Array.from(exportRawCache.entries())) {
            if (!item || item.tabId !== tabId) continue;
            if (exportSessionId && item.exportSessionId !== exportSessionId) continue;
            exportRawCache.delete(id);
        }
        sendResponse({ ok: true, cancelledCount });
        return false;
    }

    if (request.action === 'cancel_chapter_preload' && sender.tab) {
        const targetUrlFilter = request.url ? String(request.url).trim() : null;
        cleanupTabPreloads(sender.tab.id, null, { targetUrlFilter });
        sendResponse({ ok: true });
        return false;
    }

    if (request.action === 'navigate_next_chapter' && sender.tab) {
        const tabId = sender.tab.id;
        const targetUrl = String(request.url || '').trim();
        const senderUrl = sender.tab.url || '';

        const validator = globalThis.STV_UrlValidator || globalThis;
        let resolvedUrl = targetUrl;
        if (typeof validator.isSafePreloadTarget === 'function') {
            const check = validator.isSafePreloadTarget(senderUrl, targetUrl);
            if (!check.valid) {
                console.warn(`[STV Background] Chuyển chương bị từ chối bởi SSRF policy: ${check.reason} (Target: ${targetUrl})`);
                sendResponse({ ok: false, error: `Chuyển chương bị từ chối: ${check.reason}` });
                return false;
            }
            resolvedUrl = check.resolvedUrl || targetUrl;
        } else if (!/^https?:\/\//i.test(targetUrl)) {
            sendResponse({ ok: false, error: 'URL chương tiếp theo không hợp lệ' });
            return false;
        }

        const mode = request.mode === 'translate' ? 'translate' : 'tts_only';
        const preloadId = makePreloadId(tabId, resolvedUrl);
        setPendingAutoAdvance(tabId, {
            targetUrl: resolvedUrl,
            mode,
            preloadId,
            startedAt: Date.now()
        }).then(() => {
            if (request.rendererNavigate === true) {
                sendResponse({ ok: true, preloadId, rendererNavigate: true, targetUrl: resolvedUrl });
                return;
            }
            return chrome.tabs.update(tabId, { url: resolvedUrl })
                .then(() => sendResponse({ ok: true, preloadId }));
        }).catch((err) => {
            deletePendingAutoAdvance(tabId);
            sendResponse({ ok: false, error: err?.message || String(err) });
        });
        return true;
    }

    if (request.action === 'stv_get_public_config') {
        chrome.storage.local.get(['fontSize', 'fontFamily', 'lineHeight', 'ttsAutoPlay', 'stv_locale'], (data) => {
            sendResponse({ ok: true, data });
        });
        return true;
    }

    if (request.action === 'get_tts_runtime_config') {
        chrome.storage.local.get([
            'apikey',
            'ttsEngine', 'ttsWsEndpoint', 'ttsWsVoice', 'ttsWsFallback', 'ttsWsAutoFallback',
            'ttsEndpoint', 'ttsVoice', 'ttsApiKey', 'ttsSpeed', 'ttsStability', 'ttsStabilityProfile',
            'ttsAutoNext', 'ttsAutoNextChapter', 'ttsPreloadSec', 'ttsPreloadSeconds', 'ttsDownloadMinutes',
            'ttsDownloadSource', 'ttsColabUrl', 'ttsColabVoice', 'ttsColabGpu', 'ttsExportTranslateConcurrency',
            'ttsExportFetchPace', 'ttsIconMode', 'ttsIconStyle', TTS_ICON_CACHE_KEY, TTS_CUSTOM_ICONS_KEY,
            'stv_locale', 'stvDebugLog'
        ], (data) => {
            data.hasTranslationApiKey = Boolean((data.apikey || '').trim());
            delete data.apikey;
            const parsedConc = Math.floor(Number(data.ttsExportTranslateConcurrency));
            data.ttsExportTranslateConcurrency = Number.isFinite(parsedConc)
                ? Math.max(1, Math.min(6, parsedConc))
                : 3;
            data.ttsExportFetchPace = normalizeExportFetchPace(data.ttsExportFetchPace);
            if (data.ttsWsAutoFallback === undefined) data.ttsWsAutoFallback = data.ttsWsFallback;
            if (data.ttsStabilityProfile === undefined) data.ttsStabilityProfile = data.ttsStability;
            if (data.ttsAutoNextChapter === undefined) data.ttsAutoNextChapter = data.ttsAutoNext;
            if (data.ttsPreloadSeconds === undefined) data.ttsPreloadSeconds = data.ttsPreloadSec;
            if (!data.ttsIconMode) data.ttsIconMode = 'auto';
            if (!data.ttsIconStyle) data.ttsIconStyle = 'tagged';
            data.ttsIconLearnedCache = flattenIconCacheForRuntime(data[TTS_ICON_CACHE_KEY]);
            delete data[TTS_ICON_CACHE_KEY];
            const describer = globalThis.STV_IconDescriber || null;
            const rawCustom = data[TTS_CUSTOM_ICONS_KEY];
            data.ttsCustomIcons = (describer && typeof describer.normalizeCustomIconsMap === 'function')
                ? describer.normalizeCustomIconsMap(rawCustom)
                : ((rawCustom && typeof rawCustom === 'object' && !Array.isArray(rawCustom)) ? rawCustom : {});
            delete data[TTS_CUSTOM_ICONS_KEY];
            sendResponse({ ok: true, data });
        });
        return true;
    }

    if (request.action === 'get_extract_chinese_attr') {
        chrome.storage.local.get(['extractChineseAttr'], (data) => {
            sendResponse({ ok: true, value: data?.extractChineseAttr !== false });
        });
        return true;
    }

    if (request.action === 'set_extract_chinese_attr') {
        const nextVal = Boolean(request.value);
        chrome.storage.local.set({ extractChineseAttr: nextVal }, () => {
            invalidatePreloadAndRawCaches();
            sendResponse({ ok: true, value: nextVal });
        });
        return true;
    }

    if (request.action === 'get_site_selector') {
        const host = String(request.hostname || '').trim();
        if (!host) {
            sendResponse({ ok: false, selector: '' });
            return false;
        }
        const key = `stv_selector_${host}`;
        chrome.storage.local.get([key], (data) => {
            sendResponse({ ok: true, selector: data[key] || '' });
        });
        return true;
    }

    if (request.action === 'save_site_selector' && request.hostname && request.selector) {
        const host = String(request.hostname).trim();
        const key = `stv_selector_${host}`;
        chrome.storage.local.set({ [key]: String(request.selector) }, () => {
            sendResponse({ ok: true });
        });
        return true;
    }

    if (request.action === 'stv_save_selector' && request.key && request.value) {
        // Chỉ cho phép lưu khóa css selector có tiền tố stv_selector_
        if (typeof request.key === 'string' && request.key.startsWith('stv_selector_')) {
            chrome.storage.local.set({ [request.key]: request.value }, () => {
                sendResponse({ ok: true });
            });
        } else {
            sendResponse({ ok: false, error: 'Khóa lưu selector không hợp lệ' });
        }
        return true;
    }

    if (request.action === 'fetch_ai_models') {
        (async () => {
            const stored = await chrome.storage.local.get(['endpoint', 'apikey', 'stvDebugLog']);
            const rawEndpoint = (typeof request.endpoint === 'string' && request.endpoint.trim())
                ? request.endpoint.trim()
                : ((stored.endpoint || '').trim() || DEFAULT_ENDPOINT);
            const resolvedApiKey = (typeof request.apiKey === 'string' && request.apiKey.trim())
                ? request.apiKey.trim()
                : (stored.apikey || '').trim();

            const validator = globalThis.STV_UrlValidator || globalThis;
            if (typeof validator.isValidUrl === 'function' && !validator.isValidUrl(rawEndpoint)) {
                sendResponse({ ok: false, error: 'API Endpoint URL không hợp lệ (chỉ hỗ trợ http/https).' });
                return;
            }

            const modelsUrl = deriveModelsEndpointUrl(rawEndpoint);
            if (!modelsUrl) {
                sendResponse({ ok: false, error: 'Không tạo được URL /models từ Endpoint hiện tại.' });
                return;
            }

            await syncApiOriginStripRule(rawEndpoint);

            const headers = buildAuthHeaders(resolvedApiKey, { 'Accept': 'application/json' });
            const res = await fetchWithTimeout(modelsUrl, { method: 'GET', headers }, 12000);
            if (!res.ok) {
                let errMsg = `HTTP ${res.status}`;
                if (res.status === 401 || res.status === 403) {
                    errMsg = `Xác thực thất bại (HTTP ${res.status}). Hãy kiểm tra API Key.`;
                } else {
                    try {
                        const errJson = await res.json();
                        if (errJson?.error?.message) errMsg = errJson.error.message;
                        else if (errJson?.message) errMsg = errJson.message;
                    } catch {}
                }
                sendResponse({ ok: false, error: errMsg, status: res.status, modelsUrl });
                return;
            }

            const json = await res.json();
            const rawList = extractRawModelList(json);
            const topLevelKeys = (json && typeof json === 'object' && !Array.isArray(json))
                ? Object.keys(json).slice(0, 20)
                : [];
            const itemKeysSet = new Set();
            const arrayFieldsSet = new Set();
            for (const entry of rawList) {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
                for (const [k, v] of Object.entries(entry)) {
                    itemKeysSet.add(k);
                    if (Array.isArray(v)) arrayFieldsSet.add(k);
                }
            }
            const itemKeys = Array.from(itemKeysSet).sort().slice(0, 30);
            const arrayFields = Array.from(arrayFieldsSet).sort().slice(0, 20);
            const models = normalizeFetchedModels(json);
            const opaqueProviderCount = models.filter((m) => m.isOpaqueProvider).length;
            const meta = {
                totalRaw: rawList.length,
                normalizedCount: models.length,
                opaqueProviderCount,
                topLevelKeys,
                itemKeys,
                arrayFields,
                sampleKeys: itemKeys.slice(0, 20)
            };
            console.info('[STV Background] fetch_ai_models:', {
                modelsUrl,
                totalRaw: rawList.length,
                normalizedCount: models.length,
                opaqueProviderCount,
                topLevelKeys,
                itemKeys,
                arrayFields
            });
            sendResponse({ ok: true, models, modelsUrl, meta });
        })().catch((err) => {
            const msg = err?.name === 'AbortError'
                ? 'Timeout khi tải danh sách model từ API'
                : (err?.message || String(err));
            sendResponse({ ok: false, error: msg });
        });
        return true;
    }

    if (request.action === 'resolve_tts_icons') {
        const describer = globalThis.STV_IconDescriber || null;
        if (!describer) {
            sendResponse({ ok: false, error: 'Icon describer unavailable' });
            return false;
        }
        const rawItems = Array.isArray(request.items) ? request.items.slice(0, 15) : [];
        if (rawItems.length === 0) {
            sendResponse({ ok: true, results: [], cacheUpdates: {} });
            return false;
        }

        const style = request.style === 'natural' ? 'natural' : 'tagged';
        const lang = request.lang === 'en' ? 'en' : 'vi';
        const iconSpan = request.exportSessionId
            ? bgStartSpan(request.exportSessionId, sender?.tab?.id, 'bg_resolve_tts_icons', 'Resolve AI TTS icons', {
                chapter: request.chapter ?? null,
                itemCount: rawItems.length
            })
            : null;

        (async () => {
            let llmMetrics = null;
            const config = await chrome.storage.local.get([
                'endpoint', 'apikey', 'model', TTS_ICON_CACHE_KEY, TTS_CUSTOM_ICONS_KEY, 'stvDebugLog'
            ]);
            const apikey = (config.apikey || '').trim();
            if (!apikey) {
                if (iconSpan) iconSpan.fail('API key not configured', { ok: false, reason: 'no_api_key' });
                sendResponse({ ok: false, reason: 'no_api_key', error: 'API key not configured' });
                return;
            }
            const endpoint = (config.endpoint || '').trim() || DEFAULT_ENDPOINT;
            const validator = globalThis.STV_UrlValidator || globalThis;
            if (typeof validator.isValidUrl === 'function' && !validator.isValidUrl(endpoint)) {
                if (iconSpan) iconSpan.fail('Invalid endpoint URL', { ok: false });
                sendResponse({ ok: false, error: 'API Endpoint URL không hợp lệ' });
                return;
            }
            const model = (config.model || '').trim() || DEFAULT_MODEL;

            const normalizedItems = rawItems.map((it) => ({
                id: Number(it?.id),
                prev: String(it?.prev || '').slice(0, 240),
                text: String(it?.text || '').slice(0, 500),
                fallbackText: String(it?.fallbackText || '').slice(0, 500),
                next: String(it?.next || '').slice(0, 240),
                icons: Array.isArray(it?.icons) ? it.icons.slice(0, 8).map((s) => String(s || '')) : []
            })).filter((it) => Number.isFinite(it.id) && it.text.length > 0);

            if (normalizedItems.length === 0) {
                if (iconSpan) iconSpan.end({ ok: true, resultCount: 0 });
                sendResponse({ ok: true, results: [], cacheUpdates: {} });
                return;
            }

            const { systemPrompt, userMessage } = describer.buildAiIconPrompt(normalizedItems, { style, lang });
            await syncApiOriginStripRule(endpoint);
            const res = await fetchLlmChatCompletion(endpoint, {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apikey}`,
                    'HTTP-Referer': 'https://github.com/stv-extension',
                    'X-Title': 'Quick Novel Translator'
                },
                payload: {
                    model,
                    temperature: 0.2,
                    stream: false,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userMessage }
                    ]
                },
                reasoningEffort: 'off',
                timeoutMs: 6000,
                onMetrics: (m) => { llmMetrics = m; }
            });

            if (!res.ok) {
                if (iconSpan) iconSpan.fail(`HTTP ${res.status}`, { ok: false, status: res.status, ...(llmMetrics || {}) });
                sendResponse({ ok: false, status: res.status, error: `HTTP ${res.status}` });
                return;
            }

            const json = await res.json();
            const rawContent = json?.choices?.[0]?.message?.content || '';
            const parsed = describer.parseAiIconResponse(rawContent);
            if (!parsed) {
                if (iconSpan) iconSpan.fail('Invalid AI icon response JSON', { ok: false, ...(llmMetrics || {}) });
                sendResponse({ ok: false, error: 'Invalid AI icon response JSON' });
                return;
            }

            const itemById = new Map(normalizedItems.map((it) => [it.id, it]));
            const finalResults = [];
            const rawCacheUpdates = {};

            for (const entry of parsed) {
                const orig = itemById.get(entry.id);
                if (!orig) continue;
                const safeSpoken = describer.sanitizeAiSpokenText(entry.spoken, orig.text, orig.fallbackText, {
                    iconCount: orig.icons.length || 1
                });
                finalResults.push({ id: orig.id, spoken: safeSpoken });

                if (entry.icon_gloss && typeof entry.icon_gloss === 'object') {
                    const glossEntries = Object.entries(entry.icon_gloss);
                    for (const [k, v] of glossEntries) {
                        rawCacheUpdates[k] = v;
                    }
                    if (orig.icons.length === 1 && glossEntries.length === 1) {
                        rawCacheUpdates[orig.icons[0]] = glossEntries[0][1];
                    }
                }
            }

            const customIcons = (typeof describer.normalizeCustomIconsMap === 'function')
                ? describer.normalizeCustomIconsMap(config[TTS_CUSTOM_ICONS_KEY])
                : {};
            const filteredCacheUpdates = {};
            for (const [k, v] of Object.entries(rawCacheUpdates)) {
                if (typeof describer.lookupCustomIcon === 'function' && describer.lookupCustomIcon(customIcons, k, k)) {
                    continue;
                }
                filteredCacheUpdates[k] = v;
            }

            let cacheUpdates = {};
            if (Object.keys(filteredCacheUpdates).length > 0) {
                const mergedRes = mergeTtsIconCache(config[TTS_ICON_CACHE_KEY], filteredCacheUpdates, lang);
                cacheUpdates = mergedRes.flatUpdates;
                if (mergedRes.changed) {
                    await chrome.storage.local.set({ [TTS_ICON_CACHE_KEY]: mergedRes.merged });
                }
            }

            if (config.stvDebugLog) {
                console.log('[STV Background TTS Icons]', { model, style, lang, count: finalResults.length, cacheUpdates });
            }
            if (iconSpan) {
                iconSpan.end({ ok: true, ...(llmMetrics || {}), resultCount: finalResults.length });
            }
            sendResponse({ ok: true, results: finalResults, cacheUpdates });
        })().catch((err) => {
            const msg = err?.name === 'AbortError'
                ? 'Timeout mô tả icon TTS'
                : (err?.message || String(err));
            if (iconSpan) iconSpan.fail(msg, { ok: false });
            sendResponse({ ok: false, error: msg });
        });
        return true;
    }
});

async function handleRetranslateLine(request) {
    const origText = String(request.origText || request.text || '').trim();
    const lineIndex = typeof request.lineIndex === 'number' ? request.lineIndex : -1;
    const glossaryProfile = request.glossaryProfile;

    if (!origText) {
        return { ok: false, error: 'Văn bản cần dịch lại rỗng' };
    }

    try {
        const config = await chrome.storage.local.get([
            'endpoint', 'apikey', 'model', 'reasoningEffort', 'stv_active_glossary_profile'
        ]);
        const apikey = (config.apikey || '').trim();
        if (!apikey) {
            return { ok: false, error: 'Chưa cấu hình API Key trong tiện ích' };
        }

        const endpoint = config.endpoint || DEFAULT_ENDPOINT;
        const model = config.model || DEFAULT_MODEL;
        const activeProfile = glossaryProfile || config.stv_active_glossary_profile || 'Default';

        let singlePrompt = "Dịch câu/đoạn sau sang tiếng Việt. Trả về kết quả dịch thuần túy, KHÔNG có thẻ HTML hay Markdown, KHÔNG giải thích.";

        const utils = globalThis.STV_GlossaryUtils || (typeof window !== 'undefined' ? window.STV_GlossaryUtils : null);
        const glossaryKey = `stv_glossary_profile_${activeProfile}`;
        const glossaryData = await chrome.storage.local.get([glossaryKey]);
        const glossary = glossaryData[glossaryKey] || {};
        let matched = {};
        if (utils && typeof utils.findMatchingGlossaryTerms === 'function') {
            matched = utils.findMatchingGlossaryTerms(origText, glossary);
        } else {
            for (const [orig, info] of Object.entries(glossary)) {
                if (orig && info && (info.hanviet || typeof info === 'string') && origText.includes(orig)) {
                    matched[orig] = typeof info === 'string' ? info : info.hanviet;
                }
            }
        }
        if (matched && Object.keys(matched).length > 0) {
            const glossaryPrompt = Object.entries(matched).map(([k, v]) => `- "${k}": "${v}"`).join('\n');
            singlePrompt += `\nBắt buộc tuân thủ các thuật ngữ sau:\n${glossaryPrompt}`;
        }

        await syncApiOriginStripRule(endpoint);

        const response = await fetchLlmChatCompletion(endpoint, {
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apikey}`,
                'HTTP-Referer': 'https://github.com/stv-extension',
                'X-Title': 'Quick Novel Translator'
            },
            payload: {
                model,
                temperature: 0.2,
                max_tokens: DEFAULT_TRANSLATION_MAX_TOKENS,
                messages: [
                    { role: 'system', content: singlePrompt },
                    { role: 'user', content: origText }
                ]
            },
            reasoningEffort: normalizeReasoningEffort(config.reasoningEffort)
        });

        if (!response.ok) {
            let errMsg = `HTTP ${response.status}`;
            if (response.status === 402) {
                errMsg = 'API OpenRouter báo lỗi 402 Limit (Hết tiền hoặc hết credit).';
            } else if (response.status === 401) {
                errMsg = 'API Key không hợp lệ (HTTP 401).';
            } else {
                try {
                    const errJson = await response.json();
                    if (errJson?.error?.message) errMsg = errJson.error.message;
                } catch {}
            }
            errMsg = await decorateForbiddenOriginError(errMsg, response.status, endpoint);
            return { ok: false, error: errMsg };
        }

        const data = await response.json();
        if (data.choices && data.choices[0] && data.choices[0].message) {
            let text = data.choices[0].message.content || '';
            text = text.replace(/^```\w*\n?/gi, '').replace(/\n?```$/gi, '').trim();
            return { ok: true, lineIndex, translatedText: text };
        }
        return { ok: false, error: 'Phản hồi từ AI không đúng định dạng' };
    } catch (err) {
        return { ok: false, error: err?.message || String(err) };
    }
}

function handleStreamConnection(port) {
    const activeRuns = new Map(); // runId -> AbortController

    const abortRun = (runId) => {
        const controller = activeRuns.get(runId);
        if (controller) {
            try { controller.abort(); } catch {}
            activeRuns.delete(runId);
        }
    };

    port.onDisconnect.addListener(() => {
        void chrome?.runtime?.lastError;
        for (const [runId, controller] of activeRuns.entries()) {
            try { controller.abort(); } catch {}
        }
        activeRuns.clear();
    });

    port.onMessage.addListener(async (msg) => {
        if (!msg) return;

        if (msg.action === 'abort_translation') {
            if (msg.runId) {
                abortRun(msg.runId);
            } else {
                for (const runId of Array.from(activeRuns.keys())) {
                    abortRun(runId);
                }
            }
            safePortPost(port, { type: 'aborted', runId: msg.runId });
            return;
        }

        if (msg.action !== 'start_translation' && msg.action !== 'retranslate_line') return;

        const isRetranslate = msg.action === 'retranslate_line';
        const runId = msg.runId || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        abortRun(runId); // Abort previous in-flight run for the same runId if any

        const controller = new AbortController();
        activeRuns.set(runId, controller);
        let activeEndpoint = '';
        const senderTabId = port?.sender?.tab?.id ?? null;
        const ch1Span = (!isRetranslate && senderTabId != null && activeExportSessionByTab.has(senderTabId))
            ? bgStartSpan(null, senderTabId, 'bg_ch1_translate', 'Translate Chapter 1 stream', {
                chapter: 1,
                runId
            })
            : null;
        let llmMetrics = null;
        let llmFetchStartedAt = null;
        let firstSseAt = null;
        let firstContentAt = null;
        let firstReasoningAt = null;
        let reasoningChars = 0;
        let deltaChunks = 0;
        let usage = null;
        let promptBuildMs = 0;
        let dnrSyncMs = 0;
        let llmStreamMs = 0;
        let llmTotalMs = 0;
        let glossarySaveMs = 0;
        let inputChars = 0;
        let matchedGlossaryTerms = 0;
        let accumulatedFullText = '';

        const buildCh1SpanExtra = () => {
            const llmFirstSseMs = (llmFetchStartedAt != null && firstSseAt != null)
                ? roundTraceMs(firstSseAt - llmFetchStartedAt)
                : 0;
            const llmTtftMs = (llmFetchStartedAt != null && firstContentAt != null)
                ? roundTraceMs(firstContentAt - llmFetchStartedAt)
                : 0;
            const llmReasoningWaitMs = (reasoningChars > 0 && firstContentAt != null)
                ? roundTraceMs(Math.max(0, firstContentAt - (firstReasoningAt ?? llmFetchStartedAt ?? firstContentAt)))
                : (reasoningChars > 0 && firstReasoningAt != null
                    ? roundTraceMs(Math.max(0, getPerfNow() - firstReasoningAt))
                    : 0);
            return {
                promptBuildMs,
                inputChars,
                matchedGlossaryTerms,
                dnrSyncMs,
                ...(llmMetrics || {}),
                llmFirstSseMs,
                llmTtftMs,
                llmReasoningWaitMs,
                llmReasoningChars: reasoningChars,
                llmStreamMs,
                llmTotalMs,
                outputChars: accumulatedFullText.length,
                deltaChunks,
                ...(usage ? { usage } : {}),
                glossarySaveMs
            };
        };

        try {
            const config = await chrome.storage.local.get([
                'endpoint', 'apikey', 'model', 'reasoningEffort', 'prompt', 'stv_active_glossary_profile', 'stvDebugLog'
            ]);

            const apikey = (config.apikey || '').trim();
            if (!apikey) {
                if (ch1Span) ch1Span.fail('API key not configured', { code: 401 });
                safePortPost(port, {
                    type: 'error',
                    runId,
                    error: 'API key not configured / Chưa cấu hình API Key. Vui lòng mở tiện ích để cài đặt API Key.',
                    code: 401
                });
                activeRuns.delete(runId);
                return;
            }

            const endpoint = config.endpoint || DEFAULT_ENDPOINT;
            activeEndpoint = endpoint;
            const validator = globalThis.STV_UrlValidator || globalThis;
            if (typeof validator.isValidUrl === 'function' && !validator.isValidUrl(endpoint)) {
                if (ch1Span) ch1Span.fail('Invalid API endpoint URL', { code: 400 });
                safePortPost(port, {
                    type: 'error',
                    runId,
                    error: 'API Endpoint URL không hợp lệ (chỉ hỗ trợ http/https).',
                    code: 400
                });
                activeRuns.delete(runId);
                return;
            }

            const model = config.model || DEFAULT_MODEL;
            const activeProfile = msg.glossaryProfile || config.stv_active_glossary_profile || 'Default';

            const glossaryKey = `stv_glossary_profile_${activeProfile}`;
            const glossaryData = await chrome.storage.local.get([glossaryKey]);
            const glossary = glossaryData[glossaryKey] || {};

            let finalSystemPrompt = '';
            let userMessage = '';
            let sentGlossary = {};

            const tPromptStart = getPerfNow();
            if (isRetranslate) {
                const origText = String(msg.text || '').trim();
                finalSystemPrompt = 'Dịch câu/đoạn sau sang tiếng Việt. Trả về kết quả dịch thuần túy, KHÔNG có thẻ HTML hay Markdown, KHÔNG giải thích.';
                if (origText && Object.keys(glossary).length > 0) {
                    const matchedTerms = [];
                    for (const [orig, info] of Object.entries(glossary)) {
                        if (orig && info && info.hanviet && origText.includes(orig)) {
                            matchedTerms.push(`${orig} = ${info.hanviet}`);
                            sentGlossary[orig] = info;
                        }
                    }
                    if (matchedTerms.length > 0) {
                        finalSystemPrompt += `\nBắt buộc tuân thủ các thuật ngữ sau:\n${matchedTerms.join('\n')}`;
                    }
                }
                userMessage = origText;
            } else {
                const textChunks = Array.isArray(msg.textChunks) ? msg.textChunks : [];
                const pureTextForAPI = textChunks.join('\n');
                inputChars = pureTextForAPI.length;
                userMessage = pureTextForAPI;
                if (globalThis.STV_GlossaryUtils && typeof globalThis.STV_GlossaryUtils.findMatchingGlossaryTerms === 'function') {
                    sentGlossary = globalThis.STV_GlossaryUtils.findMatchingGlossaryTerms(pureTextForAPI, glossary);
                    matchedGlossaryTerms = Object.keys(sentGlossary).length;
                }
                if (globalThis.STV_GlossaryUtils && typeof globalThis.STV_GlossaryUtils.buildTranslationPromptPayload === 'function') {
                    const built = globalThis.STV_GlossaryUtils.buildTranslationPromptPayload(
                        pureTextForAPI,
                        config.prompt,
                        glossary
                    );
                    finalSystemPrompt = built.finalSystemPrompt;
                    userMessage = built.userMessage;
                }
            }
            promptBuildMs = roundTraceMs(getPerfNow() - tPromptStart);

            if (config.stvDebugLog) {
                console.log('[STV Background Glossary] Sent to API:', {
                    profile: activeProfile,
                    model,
                    count: Object.keys(sentGlossary).length,
                    terms: sentGlossary
                });
                safePortPost(port, {
                    type: 'debug_glossary',
                    runId,
                    stage: 'sent',
                    profile: activeProfile,
                    model,
                    terms: sentGlossary
                });
            }

            const tDnrStart = getPerfNow();
            await syncApiOriginStripRule(endpoint);
            dnrSyncMs = roundTraceMs(getPerfNow() - tDnrStart);

            llmFetchStartedAt = getPerfNow();
            const response = await fetchLlmChatCompletion(endpoint, {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apikey}`,
                    'HTTP-Referer': 'https://github.com/stv-extension',
                    'X-Title': 'Quick Novel Translator'
                },
                payload: {
                    model,
                    temperature: msg.options?.temperature ?? 0.5,
                    max_tokens: DEFAULT_TRANSLATION_MAX_TOKENS,
                    stream: true,
                    messages: [
                        { role: 'system', content: finalSystemPrompt },
                        { role: 'user', content: userMessage }
                    ]
                },
                reasoningEffort: normalizeReasoningEffort(config.reasoningEffort),
                signal: controller.signal,
                onMetrics: (m) => { llmMetrics = m; }
            });

            if (!response.ok) {
                let errorMsg = `HTTP ${response.status}`;
                if (response.status === 402) {
                    errorMsg = 'API OpenRouter báo lỗi 402 Limit (Hết tiền hoặc hết credit).';
                } else if (response.status === 401) {
                    errorMsg = 'API Key không hợp lệ hoặc đã bị vô hiệu hóa (HTTP 401).';
                } else {
                    try {
                        const errJson = await response.json();
                        if (errJson?.error?.message) errorMsg = errJson.error.message;
                    } catch {}
                }
                errorMsg = await decorateForbiddenOriginError(errorMsg, response.status, endpoint);
                if (ch1Span) ch1Span.fail(errorMsg, { ...buildCh1SpanExtra(), code: response.status });
                safePortPost(port, {
                    type: 'error',
                    runId,
                    error: errorMsg,
                    code: response.status
                });
                activeRuns.delete(runId);
                return;
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';

            const processSseBlock = (textBlock) => {
                for (const rawLine of textBlock.split('\n')) {
                    const trimmed = rawLine.trim();
                    if (!trimmed || !trimmed.startsWith('data:')) continue;
                    const dataStr = (trimmed.startsWith('data: ') ? trimmed.slice(6) : trimmed.slice(5)).trim();
                    if (dataStr === '[DONE]') continue;

                    let parsed;
                    try {
                        parsed = JSON.parse(dataStr);
                    } catch {
                        continue;
                    }

                    if (parsed && parsed.error) {
                        throw new Error(parsed.error.message || 'Lỗi nội bộ từ API');
                    }
                    if (parsed && parsed.usage && typeof parsed.usage === 'object') {
                        usage = parsed.usage;
                    }

                    const nowSse = getPerfNow();
                    if (firstSseAt === null) {
                        firstSseAt = nowSse;
                    }
                    const reasoningDelta = extractSseReasoningDelta(parsed);
                    if (reasoningDelta) {
                        if (firstReasoningAt === null) firstReasoningAt = nowSse;
                        reasoningChars += reasoningDelta.length;
                    }

                    const delta = parsed?.choices?.[0]?.delta?.content;
                    if (delta != null && delta !== '') {
                        if (firstContentAt === null) firstContentAt = nowSse;
                        deltaChunks += 1;
                        accumulatedFullText += delta;
                        if (!safePortPost(port, { type: 'delta', runId, delta })) {
                            abortRun(runId);
                            return false;
                        }
                    }
                }
                return true;
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (controller.signal.aborted) break;

                sseBuffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
                const lastNl = sseBuffer.lastIndexOf('\n');
                if (lastNl === -1) continue;

                const completePart = sseBuffer.slice(0, lastNl);
                sseBuffer = sseBuffer.slice(lastNl + 1);

                if (!processSseBlock(completePart)) break;
            }

            if (sseBuffer.trim() && !controller.signal.aborted) {
                processSseBlock(sseBuffer);
            }

            const streamEndedAt = getPerfNow();
            llmTotalMs = llmFetchStartedAt != null ? roundTraceMs(streamEndedAt - llmFetchStartedAt) : 0;
            const streamAnchor = firstContentAt ?? firstSseAt ?? llmFetchStartedAt;
            llmStreamMs = streamAnchor != null ? roundTraceMs(streamEndedAt - streamAnchor) : 0;

            if (!controller.signal.aborted) {
                if (!String(accumulatedFullText || '').trim() && reasoningChars > 0) {
                    const emptyReasoningErr = 'API chỉ trả về reasoning/thinking token mà không có nội dung dịch (có thể đã chạm giới hạn max_tokens). Hãy giảm mức Reasoning trong Cài đặt.';
                    if (ch1Span) ch1Span.fail(emptyReasoningErr, buildCh1SpanExtra());
                    safePortPost(port, {
                        type: 'error',
                        runId,
                        error: emptyReasoningErr,
                        code: 0
                    });
                    activeRuns.delete(runId);
                    return;
                }
                // Tự động lưu glossary từ toàn bộ kết quả dịch hoàn tất trong Background (chỉ khi dịch cả chương)
                if (!isRetranslate) {
                    const tGloss = getPerfNow();
                    try {
                        const glossaryRes = await saveGlossaryTermsFromBackground(accumulatedFullText, activeProfile);
                        if (config.stvDebugLog) {
                            const aiReturned = (globalThis.STV_GlossaryUtils && typeof globalThis.STV_GlossaryUtils.extractGlossaryTermsFromFullText === 'function')
                                ? globalThis.STV_GlossaryUtils.extractGlossaryTermsFromFullText(accumulatedFullText)
                                : {};
                            console.log('[STV Background Glossary] AI returned & saved:', {
                                profile: glossaryRes.activeProfile,
                                aiReturned,
                                updated: glossaryRes.updated,
                                skippedTerms: glossaryRes.skippedTerms,
                                totalInProfile: Object.keys(glossaryRes.existingGlossary || {}).length
                            });
                            safePortPost(port, {
                                type: 'debug_glossary',
                                runId,
                                stage: 'received',
                                profile: glossaryRes.activeProfile,
                                aiReturned,
                                updated: glossaryRes.updated,
                                skippedTerms: glossaryRes.skippedTerms,
                                totalInProfile: Object.keys(glossaryRes.existingGlossary || {}).length
                            });
                        }
                    } catch (gErr) {
                        console.warn('[STV Background] saveGlossary error:', gErr);
                    }
                    glossarySaveMs = roundTraceMs(getPerfNow() - tGloss);
                }

                if (ch1Span) ch1Span.end(buildCh1SpanExtra());
                safePortPost(port, {
                    type: 'done',
                    runId
                });
            } else if (ch1Span) {
                ch1Span.end({ ...buildCh1SpanExtra(), aborted: true });
            }
        } catch (err) {
            if (err.name === 'AbortError' || controller.signal.aborted) {
                if (ch1Span) ch1Span.end({ ...buildCh1SpanExtra(), aborted: true });
                return;
            }
            let errMsg = err?.message || String(err);
            if (activeEndpoint) {
                errMsg = await decorateForbiddenOriginError(errMsg, 0, activeEndpoint);
            }
            if (ch1Span) ch1Span.fail(errMsg, buildCh1SpanExtra());
            safePortPost(port, {
                type: 'error',
                runId,
                error: errMsg,
                code: 0
            });
        } finally {
            activeRuns.delete(runId);
        }
    });
}

function clampTtsNumber(val, min, max, fallback) {
    const num = Number(val);
    return Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : fallback;
}

function buildVieNeuSamplingParams(sampling, defaultMaxChars = 280) {
    const s = sampling && typeof sampling === 'object' ? sampling : {};
    return {
        temperature: clampTtsNumber(s.temperature, 0.0, 2.0, 0.4),
        top_k: Math.round(clampTtsNumber(s.top_k, 1, 1024, 12)),
        top_p: clampTtsNumber(s.top_p, 0.01, 1.0, 0.85),
        repetition_penalty: clampTtsNumber(s.repetition_penalty, 1.0, 2.0, 1.05),
        max_chars: Math.round(clampTtsNumber(s.max_chars, 64, 512, defaultMaxChars))
    };
}

function uint8ArrayToBase64(bytes) {
    if (!bytes || bytes.length === 0) return '';
    const chunkSize = 0x4000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return btoa(parts.join(''));
}

function createStvbStreamParser(onItem, fallbackSampleRate = 24000) {
    let stash = new Uint8Array(0);
    let headerParsed = false;
    let codec = 'pcm';
    let sampleRate = Number(fallbackSampleRate) || 24000;
    let expectedCount = 0;
    let emittedCount = 0;
    let pendingItemLen = -1;

    const appendBytes = (chunk) => {
        if (!chunk || chunk.length === 0) return;
        const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (incoming.length === 0) return;
        if (stash.length === 0) {
            stash = incoming;
            return;
        }
        const merged = new Uint8Array(stash.length + incoming.length);
        merged.set(stash, 0);
        merged.set(incoming, stash.length);
        stash = merged;
    };

    const push = (chunk) => {
        appendBytes(chunk);
        let pos = 0;

        if (!headerParsed) {
            if (stash.length < 16) return true;
            if (
                stash[0] !== 0x53 ||
                stash[1] !== 0x54 ||
                stash[2] !== 0x56 ||
                stash[3] !== 0x42
            ) {
                throw new Error('Dữ liệu VieNeu Batch không đúng định dạng STVB.');
            }
            const view = new DataView(stash.buffer, stash.byteOffset, 16);
            const version = view.getUint32(4, true);
            if (version !== 1 && version !== 2) {
                throw new Error(`Phiên bản STVB không được hỗ trợ: ${version}`);
            }
            codec = version === 2 ? 'opus' : 'pcm';
            sampleRate = view.getUint32(8, true) || sampleRate;
            expectedCount = view.getUint32(12, true);
            headerParsed = true;
            pos = 16;
        }

        while (emittedCount < expectedCount) {
            if (pendingItemLen < 0) {
                if (stash.length - pos < 4) break;
                const view = new DataView(stash.buffer, stash.byteOffset + pos, 4);
                pendingItemLen = view.getUint32(0, true);
                pos += 4;
            }
            if (stash.length - pos < pendingItemLen) break;
            const payload = pendingItemLen > 0
                ? stash.subarray(pos, pos + pendingItemLen)
                : new Uint8Array(0);
            pos += pendingItemLen;
            pendingItemLen = -1;
            const idx = emittedCount;
            emittedCount += 1;
            const keepGoing = onItem(idx, payload, sampleRate, codec);
            if (keepGoing === false) {
                stash = new Uint8Array(0);
                return false;
            }
        }

        if (pos > 0) {
            stash = pos >= stash.length ? new Uint8Array(0) : stash.slice(pos);
        }
        return true;
    };

    const finish = () => {
        if (!headerParsed) {
            throw new Error('Dữ liệu VieNeu Batch không hợp lệ (header quá ngắn).');
        }
        if (pendingItemLen >= 0 || emittedCount < expectedCount || stash.length > 0) {
            throw new Error('Dữ liệu VieNeu Batch bị cắt cụt.');
        }
    };

    return { push, finish };
}

globalThis.STV_StvbStreamParser = {
    createStvbStreamParser,
    uint8ArrayToBase64
};

function waitTtsRetryDelay(ms, signal, isDisconnected) {
    return new Promise((resolve, reject) => {
        const abortErr = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
        if (signal.aborted || isDisconnected()) {
            reject(abortErr());
            return;
        }
        let timerId = null;
        const onAbort = () => {
            if (timerId !== null) clearTimeout(timerId);
            reject(abortErr());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        timerId = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted || isDisconnected()) {
                reject(abortErr());
                return;
            }
            resolve();
        }, ms);
    });
}

function createPortKeepAlive(port) {
    let keepAliveTimer = null;
    const stop = () => {
        if (keepAliveTimer !== null) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = null;
        }
    };
    const start = (shouldStop) => {
        stop();
        keepAliveTimer = setInterval(() => {
            if (shouldStop()) {
                stop();
                return;
            }
            if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
                try {
                    chrome.runtime.getPlatformInfo(() => { void chrome?.runtime?.lastError; });
                } catch {}
            }
            safePortPost(port, { type: 'keepalive' });
        }, 10000);
        if (keepAliveTimer && typeof keepAliveTimer.unref === 'function') {
            keepAliveTimer.unref();
        }
    };
    return { start, stop };
}

function handleTtsBatchPortConnection(port) {
    let activeController = null;
    let disconnected = false;
    const keepAlive = createPortKeepAlive(port);

    const abortCurrent = () => {
        keepAlive.stop();
        if (activeController) {
            activeController.abort();
            activeController = null;
        }
    };

    port.onDisconnect.addListener(() => {
        void chrome?.runtime?.lastError;
        disconnected = true;
        abortCurrent();
    });

    port.onMessage.addListener(async (msg) => {
        if (!msg) return;
        if (msg.type === 'abort') {
            abortCurrent();
            return;
        }
        if (msg.type !== 'start') return;

        abortCurrent();
        activeController = new AbortController();
        const controller = activeController;

        const serverUrl = normalizeServerUrl(msg.serverUrl);
        const sampleRate = Number(msg.sampleRate) || 24000;
        const inputs = Array.isArray(msg.inputs) ? msg.inputs : [];
        if (inputs.length === 0) {
            safePortPost(port, { type: 'done', stats: { audioSec: 0, wallSec: 0, speedup: 0, dtype: '' } });
            return;
        }

        const body = {
            model: 'vieneu-v3-turbo',
            inputs,
            sample_rate: sampleRate,
            audio_format: msg.audioFormat === 'opus' ? 'opus' : 'pcm',
            ...buildVieNeuSamplingParams(msg.sampling, 380)
        };
        if (msg.voice) body.voice = msg.voice;
        if (Number.isFinite(Number(msg.batchSize)) && Number(msg.batchSize) >= 1) {
            body.batch_size = Math.min(64, Math.floor(Number(msg.batchSize)));
        }

        const totalChars = inputs.reduce((acc, s) => acc + String(s || '').length, 0);
        const batchSpan = bgStartSpan(msg.exportSessionId, port?.sender?.tab?.id, 'bg_tts_batch', 'POST /v1/audio/batch', {
            chapter: msg.chapter ?? null,
            batchIndex: msg.batchIndex ?? null,
            items: inputs.length,
            totalChars,
            audioFormat: body.audio_format,
            batchSize: body.batch_size || null
        });
        let retries = 0;
        let retryWaitMs = 0;
        let ttfbMs = 0;
        let streamReadMs = 0;
        let base64EncodeMs = 0;
        let totalWireBytes = 0;
        let itemsEmitted = 0;
        let httpStatus = 0;

        try {
            const ttsCfg = await chrome.storage.local.get(['ttsApiKey', 'stvDebugLog']);
            const resolvedApiKey = (msg.apiKey !== undefined && msg.apiKey !== '') ? msg.apiKey : (ttsCfg.ttsApiKey || '');
            if (ttsCfg.stvDebugLog) {
                console.log('[STV Background TTS] POST /v1/audio/batch', {
                    serverUrl,
                    voice: body.voice || '(default)',
                    items: body.inputs.length,
                    batch_size: body.batch_size || '(auto)',
                    sample_rate: body.sample_rate
                });
            }

            // Ping MV3 service worker API + port every 10s so Chrome won't idle-suspend mid-batch
            keepAlive.start(() => disconnected || controller.signal.aborted);

            const maxBatchRetries = 2;
            let response = null;
            for (let attempt = 0; attempt <= maxBatchRetries; attempt += 1) {
                const tFetchStart = getPerfNow();
                response = await fetch(`${serverUrl}/v1/audio/batch`, {
                    method: 'POST',
                    headers: buildAuthHeaders(resolvedApiKey, { 'Content-Type': 'application/json' }),
                    body: JSON.stringify(body),
                    signal: controller.signal
                });
                ttfbMs = roundTraceMs(getPerfNow() - tFetchStart);
                httpStatus = response.status || 0;
                if ((response.status !== 429 && response.status !== 503) || attempt >= maxBatchRetries) break;
                retries += 1;
                const delayMs = 2000 * (attempt + 1);
                retryWaitMs += delayMs;
                await response.body?.cancel?.().catch(() => {});
                await waitTtsRetryDelay(delayMs, controller.signal, () => disconnected);
            }

            if (!response.ok) {
                const errJson = await response.json().catch(() => null);
                const errMsg = errJson?.error?.message || `VieNeu Batch API trả lỗi HTTP ${response.status}`;
                const unsupported = response.status === 404 || response.status === 405;
                if (batchSpan) {
                    batchSpan.fail(errMsg, {
                        unsupported,
                        httpStatus,
                        retries,
                        retryWaitMs,
                        ttfbMs
                    });
                }
                if (!disconnected && !controller.signal.aborted) {
                    safePortPost(port, { type: 'error', unsupported, status: response.status, error: errMsg });
                }
                return;
            }

            const tStreamStart = getPerfNow();
            const parser = createStvbStreamParser((idx, payloadBytes, respSampleRate, codec) => {
                if (disconnected || controller.signal.aborted) return false;
                totalWireBytes += payloadBytes?.byteLength || 0;
                itemsEmitted += 1;
                const tB64 = getPerfNow();
                const b64 = uint8ArrayToBase64(payloadBytes);
                base64EncodeMs += getPerfNow() - tB64;
                if (!safePortPost(port, { type: 'item', index: idx, audio: b64, sampleRate: respSampleRate, codec })) {
                    abortCurrent();
                    return false;
                }
                return true;
            }, sampleRate);

            if (response.body && typeof response.body.getReader === 'function') {
                const reader = response.body.getReader();
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (disconnected || controller.signal.aborted) {
                        try { await reader.cancel(); } catch {}
                        if (batchSpan) {
                            batchSpan.end({
                                aborted: true,
                                disconnected,
                                httpStatus,
                                retries,
                                retryWaitMs,
                                ttfbMs,
                                base64EncodeMs: roundTraceMs(base64EncodeMs),
                                totalWireBytes,
                                itemsEmitted
                            });
                        }
                        return;
                    }
                    if (value && !parser.push(value)) {
                        if (batchSpan) {
                            batchSpan.end({
                                aborted: true,
                                disconnected,
                                httpStatus,
                                retries,
                                retryWaitMs,
                                ttfbMs,
                                base64EncodeMs: roundTraceMs(base64EncodeMs),
                                totalWireBytes,
                                itemsEmitted
                            });
                        }
                        return;
                    }
                }
            } else {
                const buf = await response.arrayBuffer();
                if (disconnected || controller.signal.aborted) {
                    if (batchSpan) batchSpan.end({ aborted: true, disconnected, httpStatus });
                    return;
                }
                parser.push(new Uint8Array(buf));
            }
            if (disconnected || controller.signal.aborted) {
                if (batchSpan) batchSpan.end({ aborted: true, disconnected, httpStatus });
                return;
            }
            parser.finish();
            streamReadMs = roundTraceMs(getPerfNow() - tStreamStart);

            const stats = {
                audioSec: Number(response.headers?.get('X-Batch-Audio-Sec') || 0) || 0,
                wallSec: Number(response.headers?.get('X-Batch-Wall-Sec') || 0) || 0,
                speedup: Number(response.headers?.get('X-Batch-Speedup') || 0) || 0,
                dtype: response.headers?.get('X-Batch-Dtype') || '',
                codec: response.headers?.get('X-Batch-Codec') || ''
            };
            if (batchSpan) {
                batchSpan.end({
                    httpStatus,
                    retries,
                    retryWaitMs,
                    ttfbMs,
                    streamReadMs,
                    base64EncodeMs: roundTraceMs(base64EncodeMs),
                    totalWireBytes,
                    itemsEmitted,
                    serverAudioSec: stats.audioSec,
                    serverWallSec: stats.wallSec,
                    serverSpeedup: stats.speedup,
                    serverDtype: stats.dtype,
                    serverCodec: stats.codec
                });
            }
            if (!disconnected && !controller.signal.aborted) {
                safePortPost(port, { type: 'done', stats });
            }
        } catch (err) {
            if (err.name === 'AbortError' || disconnected) {
                if (batchSpan) {
                    batchSpan.end({
                        aborted: true,
                        disconnected,
                        httpStatus,
                        retries,
                        retryWaitMs,
                        ttfbMs,
                        base64EncodeMs: roundTraceMs(base64EncodeMs),
                        totalWireBytes,
                        itemsEmitted
                    });
                }
                return;
            }
            const friendly = /Failed to fetch|NetworkError/i.test(err.message)
                ? `Không kết nối được tới VieNeu server (${serverUrl}). Hãy kiểm tra Server/Tunnel trước.`
                : err.message;
            if (batchSpan) {
                batchSpan.fail(friendly, {
                    httpStatus,
                    retries,
                    retryWaitMs,
                    ttfbMs,
                    base64EncodeMs: roundTraceMs(base64EncodeMs),
                    totalWireBytes,
                    itemsEmitted
                });
            }
            safePortPost(port, { type: 'error', error: friendly });
        } finally {
            keepAlive.stop();
            if (activeController === controller) {
                activeController = null;
            }
        }
    });
}

function handleColabExportPortConnection(port) {
    let activeController = null;
    let disconnected = false;
    const keepAlive = createPortKeepAlive(port);

    const abortCurrent = () => {
        keepAlive.stop();
        if (activeController) {
            activeController.abort();
            activeController = null;
        }
    };

    port.onDisconnect.addListener(() => {
        void chrome?.runtime?.lastError;
        disconnected = true;
        abortCurrent();
    });

    port.onMessage.addListener(async (msg) => {
        if (!msg) return;
        if (msg.type === 'abort') {
            abortCurrent();
            return;
        }
        const op = String(msg.op || '').trim().toLowerCase();
        if (!['start', 'batch', 'finalize', 'abort'].includes(op)) return;

        abortCurrent();
        activeController = new AbortController();
        const controller = activeController;
        const serverUrl = normalizeServerUrl(msg.serverUrl);
        const rawPayload = (msg.payload && typeof msg.payload === 'object') ? { ...msg.payload } : {};
        const body = (op === 'batch' && msg.sampling)
            ? { ...rawPayload, ...buildVieNeuSamplingParams(msg.sampling, 380) }
            : rawPayload;
        const driveSessionId = msg.exportSessionId || body.session_id || '';
        const driveInputs = Array.isArray(body.inputs) ? body.inputs : [];
        const driveSpan = driveSessionId
            ? bgStartSpan(driveSessionId, port?.sender?.tab?.id, `bg_colab_drive_${op}`, `POST /v1/export/${op}`, {
                op,
                chapter: body.chapter_index ?? null,
                batchIndex: body.batch_index ?? null,
                items: driveInputs.length,
                totalChars: driveInputs.reduce((acc, s) => acc + String(s || '').length, 0)
            })
            : null;
        let retries = 0;
        let retryWaitMs = 0;
        let httpStatus = 0;

        try {
            const ttsCfg = await chrome.storage.local.get(['ttsApiKey', 'stvDebugLog']);
            const resolvedApiKey = (msg.apiKey !== undefined && msg.apiKey !== '') ? msg.apiKey : (ttsCfg.ttsApiKey || '');
            if (ttsCfg.stvDebugLog) {
                console.log(`[STV Background TTS] POST /v1/export/${op}`, {
                    serverUrl,
                    sessionId: body.session_id || '',
                    chapterIndex: body.chapter_index,
                    batchIndex: body.batch_index
                });
            }

            keepAlive.start(() => disconnected || controller.signal.aborted);

            const maxRetries = op === 'batch' ? 2 : 0;
            let response = null;
            for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
                response = await fetch(`${serverUrl}/v1/export/${op}`, {
                    method: 'POST',
                    headers: buildAuthHeaders(resolvedApiKey, { 'Content-Type': 'application/json' }),
                    body: JSON.stringify(body),
                    signal: controller.signal
                });
                httpStatus = response.status || 0;
                if ((response.status !== 429 && response.status !== 503) || attempt >= maxRetries) break;
                retries += 1;
                const delayMs = 2000 * (attempt + 1);
                retryWaitMs += delayMs;
                await response.body?.cancel?.().catch(() => {});
                await waitTtsRetryDelay(delayMs, controller.signal, () => disconnected);
            }

            if (!response.ok) {
                const errJson = await response.json().catch(() => null);
                const errMsg = errJson?.error?.message || errJson?.detail || `VieNeu Drive Export HTTP ${response.status}`;
                const unsupported = response.status === 404 || response.status === 405;
                if (driveSpan) driveSpan.fail(errMsg, { unsupported, httpStatus, retries, retryWaitMs });
                if (!disconnected && !controller.signal.aborted) {
                    safePortPost(port, { type: 'error', unsupported, status: response.status, error: errMsg });
                }
                return;
            }

            const data = await response.json().catch(() => ({}));
            if (driveSpan) {
                driveSpan.end({
                    httpStatus,
                    retries,
                    retryWaitMs,
                    audioSec: Number(data?.audio_sec) || 0,
                    totalAudioSec: Number(data?.total_audio_sec) || 0,
                    serverWallSec: Number(data?.wall_sec) || 0,
                    serverSpeedup: Number(data?.speedup) || 0,
                    dtype: data?.dtype || '',
                    byteLength: Number(data?.byte_length) || 0,
                    format: data?.format || ''
                });
            }
            if (!disconnected && !controller.signal.aborted) {
                safePortPost(port, { type: 'result', data });
            }
        } catch (err) {
            if (err.name === 'AbortError' || disconnected) {
                if (driveSpan) driveSpan.end({ aborted: true, disconnected, httpStatus, retries, retryWaitMs });
                return;
            }
            const friendly = /Failed to fetch|NetworkError/i.test(err.message)
                ? `Không kết nối được tới VieNeu server (${serverUrl}). Hãy kiểm tra Server/Tunnel trước.`
                : err.message;
            if (driveSpan) driveSpan.fail(friendly, { httpStatus, retries, retryWaitMs });
            safePortPost(port, { type: 'error', error: friendly });
        } finally {
            keepAlive.stop();
            if (activeController === controller) {
                activeController = null;
            }
        }
    });
}

// Stream TTS audio qua Port (vượt CORS & Mixed Content, hỗ trợ hủy tức thì)
// và nhận đăng ký stream preload chương tiếp theo
chrome.runtime.onConnect.addListener((port) => {
    // Broker streaming dịch văn bản cho Content Script (cách ly hoàn toàn API Key trong Background)
    if (port.name === 'stv-translate-stream') {
        handleStreamConnection(port);
        return;
    }
    if (port.name === 'stv-tts-batch') {
        handleTtsBatchPortConnection(port);
        return;
    }
    if (port.name === 'stv-colab-export') {
        handleColabExportPortConnection(port);
        return;
    }
    if (port.name === 'stv-preload-stream') {
        let subscribedEntry = null;
        let portDisconnected = false;
        let keepAliveTimer = null;
        const stopPreloadKeepAlive = () => {
            if (keepAliveTimer !== null) {
                clearInterval(keepAliveTimer);
                keepAliveTimer = null;
            }
        };
        port.onMessage.addListener(async (msg) => {
            if (!msg || msg.type !== 'subscribe') return;
            const entry = preloadedChapters.get(msg.preloadId) || await getOrRestorePreloadEntry(msg.preloadId);
            if (portDisconnected) return;
            if (!entry) {
                safePortPost(port, { type: 'error', error: 'Preload entry not found', rateLimited: false });
                return;
            }
            subscribedEntry = entry;
            entry.subscribers.add(port);
            if (entry.status === 'error') {
                safePortPost(port, {
                    type: 'error',
                    error: entry.error || 'Preload failed',
                    rateLimited: Boolean(entry.rateLimited),
                    captchaRequired: Boolean(entry.captchaRequired),
                    captchaReason: entry.captchaReason || '',
                    targetUrl: entry.targetUrl || ''
                });
            } else if (entry.status === 'ready') {
                safePortPost(port, {
                    type: 'snapshot',
                    fullText: entry.fullText,
                    origChunks: entry.origChunks || [],
                    nextUrl: entry.nextNextUrl || null,
                    done: true,
                    glossarySaved: entry.glossarySaved,
                    glossaryDebug: entry.glossaryDebug || null,
                    rateLimited: Boolean(entry.rateLimited)
                });
            } else {
                safePortPost(port, { type: 'snapshot', fullText: entry.fullText, done: false, glossarySaved: false });
                if (keepAliveTimer === null) {
                    keepAliveTimer = setInterval(() => {
                        if (
                            portDisconnected ||
                            !subscribedEntry ||
                            subscribedEntry.status === 'ready' ||
                            subscribedEntry.status === 'error' ||
                            subscribedEntry.status === 'aborted'
                        ) {
                            stopPreloadKeepAlive();
                            return;
                        }
                        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
                            try {
                                chrome.runtime.getPlatformInfo(() => { void chrome?.runtime?.lastError; });
                            } catch {}
                        }
                        if (!safePortPost(port, { type: 'keepalive' })) {
                            stopPreloadKeepAlive();
                        }
                    }, 10000);
                    if (keepAliveTimer && typeof keepAliveTimer.unref === 'function') {
                        keepAliveTimer.unref();
                    }
                }
            }
        });
        port.onDisconnect.addListener(() => {
            void chrome?.runtime?.lastError;
            portDisconnected = true;
            stopPreloadKeepAlive();
            if (subscribedEntry && subscribedEntry.subscribers) {
                subscribedEntry.subscribers.delete(port);
            }
        });
        return;
    }
    if (port.name !== 'stv-tts-stream') return;

    let activeController = null;
    let disconnected = false;

    const abortCurrent = () => {
        if (activeController) {
            activeController.abort();
            activeController = null;
        }
    };

    port.onDisconnect.addListener(() => {
        void chrome?.runtime?.lastError;
        disconnected = true;
        abortCurrent();
    });

    port.onMessage.addListener(async (msg) => {
        if (!msg) return;
        if (msg.type === 'abort') {
            abortCurrent();
            return;
        }
        if (msg.type !== 'start') return;

        abortCurrent();
        activeController = new AbortController();
        const controller = activeController;

        const serverUrl = normalizeServerUrl(msg.serverUrl);
        const sampleRate = Number(msg.sampleRate) || 48000;
        const body = {
            model: 'vieneu-v3-turbo',
            input: msg.text || '',
            response_format: 'pcm',
            stream_format: 'sse',
            sample_rate: sampleRate,
            ...buildVieNeuSamplingParams(msg.sampling, 280)
        };
        if (msg.voice) {
            body.voice = msg.voice;
        }
        const speechSpan = msg.exportSessionId
            ? bgStartSpan(msg.exportSessionId, port?.sender?.tab?.id, 'bg_tts_speech', 'POST /v1/audio/speech', {
                chapter: msg.chapter ?? null,
                segIndex: msg.segIndex ?? null,
                textChars: body.input.length,
                sampleRate
            })
            : null;
        let retries = 0;
        let retryWaitMs = 0;
        let httpStatus = 0;
        let ttfbMs = 0;
        let firstChunkMs = 0;
        let streamMs = 0;
        let chunkCount = 0;
        let totalBase64Bytes = 0;
        let doneUsage = null;
        let streamStartPerf = null;
        let firstChunkPerf = null;

        try {
            const ttsCfg = await chrome.storage.local.get(['ttsApiKey', 'stvDebugLog']);
            const resolvedApiKey = (msg.apiKey !== undefined && msg.apiKey !== '') ? msg.apiKey : (ttsCfg.ttsApiKey || '');
            if (ttsCfg.stvDebugLog) {
                console.log('[STV Background TTS] POST /v1/audio/speech', {
                    serverUrl,
                    voice: body.voice || '(default)',
                    sample_rate: body.sample_rate,
                    temperature: body.temperature,
                    repetition_penalty: body.repetition_penalty,
                    textLen: body.input.length
                });
            }
            const maxBusyRetries = 3;
            let response = null;
            for (let attempt = 0; attempt <= maxBusyRetries; attempt += 1) {
                const tFetch = getPerfNow();
                if (streamStartPerf === null) streamStartPerf = tFetch;
                response = await fetch(`${serverUrl}/v1/audio/speech`, {
                    method: 'POST',
                    headers: buildAuthHeaders(resolvedApiKey, { 'Content-Type': 'application/json' }),
                    body: JSON.stringify(body),
                    signal: controller.signal
                });
                ttfbMs = roundTraceMs(getPerfNow() - tFetch);
                httpStatus = response.status || 0;
                if (response.status !== 429 || attempt >= maxBusyRetries) break;
                retries += 1;
                const delayMs = 1500 * (attempt + 1);
                retryWaitMs += delayMs;
                await response.body?.cancel?.().catch(() => {});
                await waitTtsRetryDelay(delayMs, controller.signal, () => disconnected);
            }

            if (!response.ok) {
                const errJson = await response.json().catch(() => null);
                const errMsg = errJson?.error?.message || `VieNeu API trả lỗi HTTP ${response.status}`;
                throw new Error(errMsg);
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';
            let sentDone = false;

            const processSseLines = (textBlock) => {
                for (const rawLine of textBlock.split('\n')) {
                    const line = rawLine.trim();
                    if (!line || !line.startsWith('data:')) continue;
                    const jsonStr = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
                    if (!jsonStr || jsonStr === '[DONE]') continue;

                    try {
                        const ev = JSON.parse(jsonStr);
                        if (ev.type === 'speech.audio.delta' && ev.audio) {
                            if (firstChunkPerf === null) {
                                firstChunkPerf = getPerfNow();
                                firstChunkMs = streamStartPerf != null ? roundTraceMs(firstChunkPerf - streamStartPerf) : 0;
                            }
                            chunkCount += 1;
                            totalBase64Bytes += ev.audio.length;
                            const chunkSampleRate = Number(ev.sample_rate || ev.sampleRate) || sampleRate;
                            if (!safePortPost(port, { type: 'chunk', audio: ev.audio, sampleRate: chunkSampleRate })) {
                                abortCurrent();
                                return false;
                            }
                        } else if (ev.type === 'speech.audio.done') {
                            sentDone = true;
                            doneUsage = ev.usage || null;
                            safePortPost(port, { type: 'done', usage: ev.usage || null });
                        }
                    } catch {
                        // Bỏ qua frame SSE không hợp lệ
                    }
                }
                return true;
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (disconnected || controller.signal.aborted) break;

                sseBuffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
                const lastNl = sseBuffer.lastIndexOf('\n');
                if (lastNl === -1) continue;

                const completePart = sseBuffer.slice(0, lastNl);
                sseBuffer = sseBuffer.slice(lastNl + 1);
                if (!processSseLines(completePart)) return;
            }

            if (sseBuffer.trim() && !disconnected && !controller.signal.aborted) {
                if (!processSseLines(sseBuffer)) return;
            }

            streamMs = firstChunkPerf != null ? roundTraceMs(getPerfNow() - firstChunkPerf) : 0;

            if (!sentDone && !disconnected && !controller.signal.aborted) {
                safePortPost(port, { type: 'done', usage: null });
            }
            if (speechSpan) {
                speechSpan.end({
                    httpStatus,
                    retries,
                    retryWaitMs,
                    ttfbMs,
                    firstChunkMs,
                    streamMs,
                    chunkCount,
                    totalBase64Bytes,
                    ...(doneUsage ? { usage: doneUsage } : {}),
                    aborted: Boolean(disconnected || controller.signal.aborted)
                });
            }
        } catch (err) {
            if (err.name === 'AbortError' || disconnected) {
                if (speechSpan) {
                    speechSpan.end({
                        aborted: true,
                        disconnected,
                        httpStatus,
                        retries,
                        retryWaitMs,
                        ttfbMs,
                        firstChunkMs,
                        chunkCount,
                        totalBase64Bytes
                    });
                }
                return;
            }
            const friendly = /Failed to fetch|NetworkError/i.test(err.message)
                ? `Không kết nối được tới VieNeu server (${serverUrl}). Hãy bật Server trong Popup trước.`
                : err.message;
            if (speechSpan) {
                speechSpan.fail(friendly, {
                    httpStatus,
                    retries,
                    retryWaitMs,
                    ttfbMs,
                    firstChunkMs,
                    chunkCount,
                    totalBase64Bytes
                });
            }
            safePortPost(port, { type: 'error', error: friendly });
        } finally {
            if (speechSpan) {
                speechSpan.end({
                    aborted: true,
                    disconnected,
                    httpStatus,
                    retries,
                    retryWaitMs,
                    ttfbMs,
                    firstChunkMs,
                    chunkCount,
                    totalBase64Bytes
                });
            }
            if (activeController === controller) {
                activeController = null;
            }
        }
    });
});

async function runTranslationSequence(tabId, options = {}) {
    // Tiêm một hàm helper để ghi log trực tiếp ra màn hình Toast của web (nếu cần)
    async function notifyTab(msg, type = 'info') {
        try {
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                func: (text, toastType) => {
                    if (typeof window.STV_showToast === 'function') {
                        window.STV_showToast(text, toastType, 3000);
                        return;
                    }
                    const t = document.getElementById('stv-shortcut-toast');
                    if (t) { t.innerText = text; }
                },
                args: [msg, type]
            });
        } catch (e) { }
    }

    try {
        await notifyTab("Đang kiểm tra cấu hình...");
        const config = await chrome.storage.local.get([
            'apikey', 'fontSize', 'fontFamily', 'lineHeight', 'ttsAutoPlay', 'stv_locale', 'extractChineseAttr'
        ]);
        if (!config.apikey || config.apikey.trim() === '') {
            await notifyTab("Lỗi: Không có API Key!", 'error');
            return "no_api_key";
        }

        await notifyTab("Đang trích xuất văn bản...");
        await chrome.scripting.executeScript({
            target: { tabId: tabId },
            files: ['i18n.js', 'page-ui.js', 'extractor.js']
        });

        await chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: (loc) => {
                if (loc && window.STV_I18n && typeof window.STV_I18n.setLocale === 'function') {
                    window.STV_I18n.setLocale(loc);
                }
            },
            args: [config.stv_locale || '']
        });

        const extractOptions = { extractChineseAttr: config.extractChineseAttr !== false };
        const extractedHtmlChunks = await chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: async (opts) => {
                if (typeof window.STV_extractChapterTextChunks === 'undefined') return { error: "Không nạp được extractor" };
                return await window.STV_extractChapterTextChunks('', opts);
            },
            args: [extractOptions]
        });

        if (!extractedHtmlChunks || !extractedHtmlChunks[0]) {
            await notifyTab("Lỗi: Không lấy được kết quả từ Extractor (Chrome Scripting chặn).");
            return "chrome_scripting_error";
        }

        const htmlChunks = extractedHtmlChunks[0].result;

        if (htmlChunks && htmlChunks.error) {
            await notifyTab("Lỗi nội bộ Extractor: " + htmlChunks.error);
            return "extractor_error";
        }

        if (!htmlChunks || htmlChunks.length === 0) {
            await notifyTab("Chưa xác định vùng chọn, Mở Picker...");
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                files: ['picker.js']
            });
            return "auto_pick_started";
        }

        await notifyTab(`Tìm thấy ${htmlChunks.length} dòng. Khởi động AI...`);
        let currentFontSize = config.fontSize || '22';
        if (/^\d+$/.test(currentFontSize)) currentFontSize += 'px';
        let currentLineHeight = config.lineHeight || '1.8';
        let currentFontFamily = config.fontFamily || 'Be Vietnam Pro';

        await chrome.scripting.executeScript({
            target: { tabId: tabId },
            files: ['glossary-utils.js', 'translator.js']
        });

        await chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: (chunks, fSize, lHeight, fFamily, opts) => {
                if (typeof window.STV_startTranslation === 'undefined') {
                    if (typeof window.STV_showToast === 'function') {
                        window.STV_showToast("novel-translator ERROR: Module translator.js chưa sẵn sàng!", 'error');
                    }
                    return;
                }
                window.STV_startTranslation(chunks, fSize, lHeight, fFamily, opts || {});
            },
            args: [htmlChunks, currentFontSize, currentLineHeight, currentFontFamily, {
                forceAutoPlay: options.suppressAutoPlay ? false : Boolean(options.forceAutoPlay),
                autoPlayAfterTranslate: options.suppressAutoPlay ? false : Boolean(config.ttsAutoPlay)
            }]
        });

        await notifyTab("Đang dịch, vui lòng đợi...");
        return "success";
    } catch (err) {
        console.error("STV Background Error: ", err);
        await notifyTab("Lỗi hệ thống ngầm: " + err.message);
        throw err;
    }
}

async function handleAutoAdvanceOnTabComplete(tabId, pending) {
    try {
        if (!pending || Date.now() - pending.startedAt > 60000) return;

        let selectorKey = '';
        try {
            selectorKey = `stv_selector_${new URL(pending.targetUrl).hostname}`;
        } catch {}
        const selData = selectorKey ? await chrome.storage.local.get([selectorKey]) : {};
        const savedSelector = selectorKey ? (selData[selectorKey] || '') : '';

        // Chờ DOM trang mới tải xong nội dung AJAX (nếu web load động như STV) song song với đợi preload fetching
        await chrome.scripting.executeScript({
            target: { tabId },
            files: ['extractor.js']
        });

        let entry = pending.preloadId
            ? (preloadedChapters.get(pending.preloadId) || await getOrRestorePreloadEntry(pending.preloadId))
            : null;
        await Promise.all([
            chrome.scripting.executeScript({
                target: { tabId },
                func: async (sel) => {
                    if (typeof window.STV_waitForContentReady === 'function') {
                        return await window.STV_waitForContentReady(sel, 8000);
                    }
                    return { ready: true };
                },
                args: [savedSelector]
            }).catch(() => null),
            (async () => {
                if (entry && entry.status === 'fetching') {
                    const deadline = Date.now() + 4000;
                    while (entry.status === 'fetching' && Date.now() < deadline) {
                        await new Promise((r) => setTimeout(r, 120));
                    }
                }
            })()
        ]);

        const config = await chrome.storage.local.get(['fontSize', 'fontFamily', 'lineHeight', 'stvDebugLog', 'extractChineseAttr']);
        let currentFontSize = config.fontSize || '22';
        if (/^\d+$/.test(currentFontSize)) currentFontSize += 'px';
        const currentLineHeight = config.lineHeight || '1.8';
        const currentFontFamily = config.fontFamily || 'Be Vietnam Pro';
        const extractOptions = { extractChineseAttr: config.extractChineseAttr !== false };

        if (pending.mode === 'translate') {
            if (entry && (entry.status === 'translating' || entry.status === 'ready') && Array.isArray(entry.origChunks) && entry.origChunks.length > 0) {
                entry.consumedByPage = true;
                await chrome.scripting.executeScript({
                    target: { tabId },
                    files: ['i18n.js', 'page-ui.js', 'glossary-utils.js', 'translator.js', 'tts-icon-describer.js', 'export-profiler.js', 'tts-player.js']
                });

                const prepRes = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: async (payload, extOpts) => {
                        if (typeof window.STV_extractChapterTextChunks === 'function' && !window.STV_activeContentBox) {
                            await window.STV_extractChapterTextChunks('', extOpts);
                        }
                        if (!window.STV_activeContentBox || typeof window.STV_startPreloadedTranslation !== 'function') {
                            return { ok: false };
                        }
                        await window.STV_startPreloadedTranslation(payload);
                        return { ok: true };
                    },
                    args: [{
                        origChunks: entry.origChunks,
                        preloadId: entry.preloadId,
                        pureTextForAPI: entry.pureTextForAPI || '',
                        finalSystemPrompt: entry.finalSystemPrompt || '',
                        sentGlossary: entry.sentGlossary || {},
                        activeProfile: entry.activeProfile || 'Default',
                        model: entry.model || '',
                        debugLog: Boolean(config.stvDebugLog),
                        fullText: entry.fullText,
                        status: entry.status,
                        glossarySaved: entry.glossarySaved,
                        glossaryDebug: entry.glossaryDebug || null,
                        fontSize: currentFontSize,
                        lineHeight: currentLineHeight,
                        fontFamily: currentFontFamily,
                        forceAutoPlay: true
                    }, extractOptions]
                });

                if (prepRes && prepRes[0] && prepRes[0].result && prepRes[0].result.ok) {
                    if (entry.status === 'ready') {
                        preloadedChapters.delete(entry.preloadId);
                        await removePreloadEntryFromSession(entry.preloadId);
                    }
                    return;
                }
            }

            // Fallback: dịch trực tiếp và tự phát ngay khi dịch xong dòng đầu
            await runTranslationSequence(tabId, { forceAutoPlay: true });
            return;
        }

        // Chế độ chỉ đọc (truyện tiếng Việt sẵn)
        await chrome.scripting.executeScript({
            target: { tabId },
            files: ['i18n.js', 'page-ui.js', 'extractor.js', 'tts-icon-describer.js', 'export-profiler.js', 'tts-player.js']
        });
        await chrome.scripting.executeScript({
            target: { tabId },
            func: () => {
                if (typeof window.STV_startTTS === 'function') {
                    window.STV_startTTS({ autoTriggered: true, fromAutoAdvance: true });
                }
            }
        });
    } catch (err) {
        console.error('[STV Background] Auto-advance tab load error:', err);
    }
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete') return;
    if (!tab || !/^https?:\/\//i.test(tab.url || '')) return;
    const pending = await getAndDeletePendingAutoAdvance(tabId);
    if (!pending) return;
    await handleAutoAdvanceOnTabComplete(tabId, pending);
});

chrome.tabs.onRemoved.addListener((tabId) => {
    deletePendingAutoAdvance(tabId);
    activeExportSessionByTab.delete(tabId);
    cleanupTabPreloads(tabId, null, { forceAll: true });
    for (const [sid, track] of Array.from(exportVerificationTabs.entries())) {
        if (!track || track.originTabId === tabId || track.verifyTabId === tabId) {
            exportVerificationTabs.delete(sid);
        }
    }
});

// Phím tắt bàn phím qua commands API (tự động cấp activeTab cho tab đang mở)
if (typeof chrome !== 'undefined' && chrome.commands && chrome.commands.onCommand) {
    chrome.commands.onCommand.addListener(async (command) => {
        if (command === 'translate-active-tab') {
            try {
                const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
                if (tab && tab.id) {
                    await runTranslationSequence(tab.id);
                }
            } catch (err) {
                console.error('[STV Background] Command translation failed:', err);
            }
        }
    });
}

globalThis.STV_TranslationBroker = {
    API_ORIGIN_STRIP_RULE_ID,
    getApiEndpointOriginInfo,
    hasApiEndpointHostPermission,
    syncApiOriginStripRule,
    handleStreamConnection,
    handleRetranslateLine,
    deriveModelsEndpointUrl,
    normalizeFetchedModels,
    buildLlmChatRequestBody,
    fetchLlmChatCompletion,
    resetLlmReasoningModeCache,
    normalizeReasoningEffort,
    DEFAULT_TRANSLATION_MAX_TOKENS,
    fetchAndExtractChapterRaw,
    isAjaxOnlyHost,
    markAjaxOnlyHost,
    normalizeExportFetchPace
};
