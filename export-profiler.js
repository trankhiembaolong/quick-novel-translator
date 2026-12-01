(function (global) {
    'use strict';

    const SCHEMA_VERSION = 1;
    const MAX_SPANS = 4000;
    const MAX_EVENTS = 2000;
    const DEFAULT_COMPACT_MAX_BYTES = 900000;
    const VERBOSE_SEGMENT_STAGES = new Set(['player_tts_segment', 'bg_tts_speech']);
    const UMBRELLA_STAGES = new Set(['player_chapter_total', 'player_tts_chapter']);

    function nowPerf() {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
            return performance.now();
        }
        return Date.now();
    }

    function round2(n) {
        const num = Number(n);
        if (!Number.isFinite(num)) return 0;
        return Math.round(num * 100) / 100;
    }

    function round1(n) {
        const num = Number(n);
        if (!Number.isFinite(num)) return 0;
        return Math.round(num * 10) / 10;
    }

    function sanitizeUrl(rawUrl) {
        const raw = String(rawUrl || '').trim();
        if (!raw) return '';
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                return '';
            }
            const clean = `${parsed.origin}${parsed.pathname || '/'}`;
            return clean.length > 240 ? clean.slice(0, 240) : clean;
        } catch {
            const stripped = raw.split('#')[0].split('?')[0].replace(/^[a-z]+:\/\/[^/@]+@/i, (m) => {
                const protoEnd = m.indexOf('://');
                return protoEnd !== -1 ? m.slice(0, protoEnd + 3) : '';
            });
            return stripped.length > 240 ? stripped.slice(0, 240) : stripped;
        }
    }

    function sanitizeMetaValue(key, value) {
        if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
            return undefined;
        }
        if (value === null) return null;
        const lowerKey = String(key || '').toLowerCase();
        if (lowerKey.includes('apikey') || lowerKey === 'authorization' || lowerKey === 'cookie') {
            return undefined;
        }
        if (typeof value === 'string') {
            if (lowerKey.includes('url') || lowerKey.includes('endpoint') || lowerKey === 'origin') {
                return sanitizeUrl(value) || value.slice(0, 240);
            }
            return value.length > 500 ? `${value.slice(0, 497)}...` : value;
        }
        if (typeof value === 'number') {
            return Number.isFinite(value) ? value : null;
        }
        if (typeof value === 'boolean') return value;
        if (Array.isArray(value)) {
            return value.slice(0, 40).map((item) => sanitizeMetaValue('', item)).filter((v) => v !== undefined);
        }
        if (typeof value === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(value)) {
                const sv = sanitizeMetaValue(k, v);
                if (sv !== undefined) out[k] = sv;
            }
            return out;
        }
        return String(value).slice(0, 200);
    }

    function sanitizeMetaObject(obj) {
        if (!obj || typeof obj !== 'object') return {};
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
            const sv = sanitizeMetaValue(k, v);
            if (sv !== undefined) out[k] = sv;
        }
        return out;
    }

    function toNullableInt(v) {
        if (v === undefined || v === null || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? Math.floor(n) : null;
    }

    function createSessionRecorder(sessionId, source, initialMeta = {}) {
        const cleanSessionId = String(sessionId || `exp-${Date.now()}`);
        const cleanSource = String(source || 'unknown');
        const createdAt = Date.now();
        let seq = 0;

        const state = {
            sessionId: cleanSessionId,
            source: cleanSource,
            createdAt,
            meta: sanitizeMetaObject(initialMeta),
            spans: [],
            events: [],
            droppedSpans: 0,
            droppedEvents: 0
        };

        const evictOneSpan = () => {
            const verboseIdx = state.spans.findIndex((s) => VERBOSE_SEGMENT_STAGES.has(s.stage));
            if (verboseIdx !== -1) {
                state.spans.splice(verboseIdx, 1);
            } else if (state.spans.length > 0) {
                state.spans.shift();
            }
            state.droppedSpans += 1;
        };

        const pushSpan = (record) => {
            if (state.spans.length >= MAX_SPANS) {
                evictOneSpan();
            }
            state.spans.push(record);
        };

        const event = (stage, name, meta = {}) => {
            if (state.events.length >= MAX_EVENTS) {
                state.events.shift();
                state.droppedEvents += 1;
            }
            const cleanMeta = sanitizeMetaObject(meta);
            const rec = {
                ts: Date.now(),
                stage: String(stage || ''),
                name: String(name || stage || ''),
                source: cleanSource,
                chapter: toNullableInt(cleanMeta.chapter),
                meta: cleanMeta
            };
            state.events.push(rec);
            return rec;
        };

        const setMeta = (patch) => {
            if (!patch || typeof patch !== 'object') return state.meta;
            Object.assign(state.meta, sanitizeMetaObject(patch));
            return state.meta;
        };

        const startSpan = (stage, name, meta = {}) => {
            const id = `${cleanSource}:${++seq}`;
            const startMs = Date.now();
            const startPerf = nowPerf();
            const spanMeta = sanitizeMetaObject(meta);
            const marks = [];
            let finished = false;
            let finalRecord = null;

            const finalize = (ok, err, extraMeta) => {
                if (finished) return finalRecord;
                finished = true;
                if (extraMeta && typeof extraMeta === 'object') {
                    Object.assign(spanMeta, sanitizeMetaObject(extraMeta));
                }
                const durMs = Math.max(0, round2(nowPerf() - startPerf));
                const endMs = Math.max(startMs, Date.now());
                const errMsg = ok
                    ? null
                    : (err instanceof Error ? err.message : String(err || 'Error')).slice(0, 400);

                finalRecord = {
                    id,
                    stage: String(stage || ''),
                    name: String(name || stage || ''),
                    source: cleanSource,
                    startMs,
                    endMs,
                    durMs,
                    chapter: toNullableInt(spanMeta.chapter),
                    batchIndex: toNullableInt(spanMeta.batchIndex),
                    segIndex: toNullableInt(spanMeta.segIndex),
                    ok: Boolean(ok),
                    error: errMsg,
                    meta: spanMeta,
                    marks
                };
                pushSpan(finalRecord);
                return finalRecord;
            };

            return {
                mark(label, extraMeta) {
                    if (finished) return;
                    const entry = {
                        offsetMs: Math.max(0, round2(nowPerf() - startPerf)),
                        ts: Date.now(),
                        label: String(label || '')
                    };
                    if (extraMeta && typeof extraMeta === 'object') {
                        entry.meta = sanitizeMetaObject(extraMeta);
                    }
                    if (marks.length < 40) {
                        marks.push(entry);
                    }
                },
                setMeta(patch) {
                    if (!patch || typeof patch !== 'object') return;
                    Object.assign(spanMeta, sanitizeMetaObject(patch));
                },
                end(extraMeta) {
                    return finalize(true, null, extraMeta);
                },
                fail(err, extraMeta) {
                    return finalize(false, err, extraMeta);
                },
                getDurationMs() {
                    if (finished && finalRecord) return finalRecord.durMs;
                    return Math.max(0, round2(nowPerf() - startPerf));
                }
            };
        };

        const exportData = () => ({
            schemaVersion: SCHEMA_VERSION,
            sessionId: state.sessionId,
            source: state.source,
            createdAt: state.createdAt,
            meta: { ...state.meta },
            spans: state.spans.slice(),
            events: state.events.slice(),
            droppedSpans: state.droppedSpans,
            droppedEvents: state.droppedEvents
        });

        return {
            sessionId: state.sessionId,
            source: state.source,
            startSpan,
            event,
            setMeta,
            exportData
        };
    }

    function utf8ByteLength(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(str).length;
        }
        if (typeof Buffer !== 'undefined') {
            return Buffer.byteLength(str, 'utf8');
        }
        return str.length * 2;
    }

    function percentile(sortedAsc, p) {
        if (!sortedAsc || sortedAsc.length === 0) return 0;
        if (sortedAsc.length === 1) return round2(sortedAsc[0]);
        const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
        return round2(sortedAsc[idx]);
    }

    function computeNumericStats(values) {
        const clean = (values || []).filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
        if (clean.length === 0) {
            return { count: 0, totalMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
        }
        const total = clean.reduce((acc, v) => acc + v, 0);
        return {
            count: clean.length,
            totalMs: round2(total),
            avgMs: round2(total / clean.length),
            p50Ms: percentile(clean, 50),
            p95Ms: percentile(clean, 95),
            maxMs: round2(clean[clean.length - 1])
        };
    }

    function getSpanIntervals(spans) {
        const out = [];
        for (const s of spans) {
            if (!s) continue;
            const start = Number(s.startMs);
            const dur = Math.max(0, Number(s.durMs) || 0);
            const end = Number.isFinite(Number(s.endMs)) ? Math.max(start, Number(s.endMs)) : (start + dur);
            if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
                out.push([start, end]);
            }
        }
        return out;
    }

    function mergeIntervals(intervals) {
        if (!intervals || intervals.length === 0) return [];
        const sorted = intervals
            .filter((it) => Array.isArray(it) && Number.isFinite(it[0]) && Number.isFinite(it[1]) && it[1] > it[0])
            .map((it) => [it[0], it[1]])
            .sort((a, b) => a[0] - b[0]);
        if (sorted.length === 0) return [];
        const merged = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
            const prev = merged[merged.length - 1];
            const cur = sorted[i];
            if (cur[0] <= prev[1]) {
                prev[1] = Math.max(prev[1], cur[1]);
            } else {
                merged.push(cur);
            }
        }
        return merged;
    }

    function sumIntervalLength(intervals) {
        let total = 0;
        for (const [s, e] of mergeIntervals(intervals)) {
            total += Math.max(0, e - s);
        }
        return total;
    }

    function subtractIntervals(baseIntervals, subtractors) {
        let current = mergeIntervals(baseIntervals);
        const subs = mergeIntervals(subtractors);
        if (current.length === 0 || subs.length === 0) return current;

        for (const [subStart, subEnd] of subs) {
            const next = [];
            for (const [bStart, bEnd] of current) {
                if (subEnd <= bStart || subStart >= bEnd) {
                    next.push([bStart, bEnd]);
                    continue;
                }
                if (subStart > bStart) {
                    next.push([bStart, subStart]);
                }
                if (subEnd < bEnd) {
                    next.push([subEnd, bEnd]);
                }
            }
            current = next;
            if (current.length === 0) break;
        }
        return current;
    }

    function overlapIntervalLength(intervalsA, intervalsB) {
        const a = mergeIntervals(intervalsA);
        const b = mergeIntervals(intervalsB);
        let i = 0;
        let j = 0;
        let overlap = 0;
        while (i < a.length && j < b.length) {
            const lo = Math.max(a[i][0], b[j][0]);
            const hi = Math.min(a[i][1], b[j][1]);
            if (hi > lo) overlap += hi - lo;
            if (a[i][1] < b[j][1]) i += 1;
            else j += 1;
        }
        return overlap;
    }

    function sumSpanDur(spans) {
        let sum = 0;
        for (const s of spans) {
            sum += Math.max(0, Number(s?.durMs) || 0);
        }
        return sum;
    }

    function resolveExportMode(meta) {
        if (meta.mode) return String(meta.mode);
        if (meta.useColabGpu) {
            if (meta.useColabDriveExport) return 'colab_drive';
            if (meta.useBatchApi) return meta.useBatchOpus ? 'colab_batch_opus' : 'colab_batch_pcm';
            return 'colab_stream';
        }
        const eng = meta.effectiveEngine || meta.engine || meta.ttsEngine || 'ws_default';
        if (eng === 'vieneu') return 'local_vieneu';
        return String(eng || 'ws_default');
    }

    function analyzeTrace(trace) {
        const spans = Array.isArray(trace?.spans) ? trace.spans : [];
        const events = Array.isArray(trace?.events) ? trace.events : [];
        const meta = (trace?.meta && typeof trace.meta === 'object') ? trace.meta : {};

        const byStage = new Map();
        for (const s of spans) {
            if (!s || !s.stage) continue;
            if (!byStage.has(s.stage)) byStage.set(s.stage, []);
            byStage.get(s.stage).push(s);
        }
        const stage = (name) => byStage.get(name) || [];

        let minStart = Infinity;
        let maxEnd = 0;
        for (const s of spans) {
            const st = Number(s.startMs);
            const en = Number.isFinite(Number(s.endMs)) ? Number(s.endMs) : (st + (Number(s.durMs) || 0));
            if (Number.isFinite(st) && st < minStart) minStart = st;
            if (Number.isFinite(en) && en > maxEnd) maxEnd = en;
        }
        const startedAt = Number(trace?.startedAt) || (Number.isFinite(minStart) ? minStart : 0);
        const endedAt = Number(trace?.endedAt) || (maxEnd > 0 ? maxEnd : startedAt);
        const rawWallMs = Number(trace?.wallMs) || Number(meta.wallMs) || Math.max(0, endedAt - startedAt);
        const wallMs = Math.max(0, round2(rawWallMs));

        const audioSec = round2(Number(meta.audioSec) || 0);
        const wallSec = wallMs / 1000;
        const effectiveSpeedup = wallSec > 0 && audioSec > 0 ? round2(audioSec / wallSec) : 0;
        const rtf = audioSec > 0 && wallSec > 0 ? round2(wallSec / audioSec) : 0;

        const healthSpan = stage('bg_vieneu_health').find((s) => s.ok) || null;
        const firstLlmSpan = stage('bg_preload_chapter')[0]
            || stage('bg_ch1_translate')[0]
            || stage('bg_glossary_pre_extract')[0]
            || null;

        const overview = {
            wallMs,
            audioSec,
            effectiveSpeedup,
            rtf,
            chaptersCompleted: Number(meta.chaptersCompleted) || 0,
            outcome: String(meta.outcome || (meta.error ? 'error' : 'ok')),
            earlyStopReason: String(meta.earlyStopReason || ''),
            error: String(meta.error || ''),
            mode: resolveExportMode(meta),
            engine: String(meta.effectiveEngine || meta.engine || meta.ttsEngine || 'unknown'),
            fetchPace: String(meta.fetchPace || meta.ttsExportFetchPace || 'natural'),
            translateConcurrency: Number(meta.translateConcurrency ?? meta.ttsExportTranslateConcurrency) || 1,
            ttsConcurrency: Number(meta.ttsConcurrency ?? meta.targetWorkers) || 1,
            batchSize: Number(meta.batchSize) || 0,
            maxChunkChars: Number(meta.maxChunkChars) || 0,
            speed: Number(meta.speed) || 1.0,
            sampleRate: Number(meta.sampleRate) || 24000,
            gpuName: String(meta.gpuName || healthSpan?.meta?.gpuName || ''),
            modelDtype: String(meta.modelDtype || healthSpan?.meta?.modelDtype || ''),
            model: String(meta.model || firstLlmSpan?.meta?.model || ''),
            endpointOrigin: sanitizeUrl(meta.endpointOrigin || meta.endpoint || firstLlmSpan?.meta?.endpointOrigin || ''),
            targetMinutes: Number(meta.targetMinutes) || 0
        };

        // Critical Path (mutually exclusive foreground buckets against wallMs)
        const initAndCh1Spans = [
            ...stage('player_load_config'),
            ...stage('player_ch1_translate'),
            ...stage('player_collect_segments')
        ];
        const ttsSetupSpans = [
            ...stage('player_tts_setup'),
            ...stage('player_drive_start')
        ];
        const iconResolveSpans = stage('player_icon_resolve');
        const ttsChapterSpans = stage('player_tts_chapter');
        const waitNextSpans = stage('player_wait_next_chapter');
        const captchaSpans = stage('player_captcha_wait');
        const packNextSpans = stage('player_pack_next_chapter');
        const finalizeSpans = [
            ...stage('player_drive_finalize'),
            ...stage('player_wav_encode'),
            ...stage('player_wav_download')
        ];

        const nonWaitNonCaptchaFgIntervals = mergeIntervals([
            ...getSpanIntervals(initAndCh1Spans),
            ...getSpanIntervals(ttsSetupSpans),
            ...getSpanIntervals(iconResolveSpans),
            ...getSpanIntervals(ttsChapterSpans),
            ...getSpanIntervals(packNextSpans),
            ...getSpanIntervals(finalizeSpans)
        ]);

        const waitIntervals = getSpanIntervals(waitNextSpans);
        const explicitFgCaptchaIntervals = getSpanIntervals(captchaSpans.filter((s) => s.meta?.foreground === true));
        const allCaptchaIntervals = getSpanIntervals(captchaSpans);
        const derivedFgCaptchaIntervals = mergeIntervals([
            ...explicitFgCaptchaIntervals,
            ...subtractIntervals(allCaptchaIntervals, nonWaitNonCaptchaFgIntervals)
        ]);

        let captchaWaitMs = 0;
        let waitNextMs = 0;
        if (waitIntervals.length > 0 && derivedFgCaptchaIntervals.length > 0) {
            captchaWaitMs = sumIntervalLength(derivedFgCaptchaIntervals);
            const overlap = overlapIntervalLength(waitIntervals, derivedFgCaptchaIntervals);
            waitNextMs = Math.max(0, sumSpanDur(waitNextSpans) - overlap);
        } else if (captchaSpans.length > 0) {
            const explicitDur = sumSpanDur(captchaSpans.filter((s) => s.meta?.foreground === true));
            const fallbackDur = explicitDur > 0 ? explicitDur : sumIntervalLength(derivedFgCaptchaIntervals);
            captchaWaitMs = fallbackDur;
            waitNextMs = sumSpanDur(waitNextSpans);
        } else {
            waitNextMs = sumSpanDur(waitNextSpans);
        }

        const initAndCh1Ms = sumSpanDur(initAndCh1Spans);
        const ttsSetupMs = sumSpanDur(ttsSetupSpans);
        const iconResolveMs = sumSpanDur(iconResolveSpans);
        const ttsSynthesisMs = sumSpanDur(ttsChapterSpans);
        const packNextMs = sumSpanDur(packNextSpans);
        const finalizeMs = sumSpanDur(finalizeSpans);

        const knownSum = initAndCh1Ms + ttsSetupMs + iconResolveMs + ttsSynthesisMs
            + waitNextMs + captchaWaitMs + packNextMs + finalizeMs;
        const effectiveWall = wallMs > 0 ? wallMs : knownSum;
        const otherMs = Math.max(0, effectiveWall - knownSum);
        const pctOfWall = (ms) => (effectiveWall > 0 ? round1((ms / effectiveWall) * 100) : 0);

        const criticalPath = {
            initAndCh1: { ms: round2(initAndCh1Ms), pct: pctOfWall(initAndCh1Ms) },
            ttsSetup: { ms: round2(ttsSetupMs), pct: pctOfWall(ttsSetupMs) },
            iconResolve: { ms: round2(iconResolveMs), pct: pctOfWall(iconResolveMs) },
            ttsSynthesis: { ms: round2(ttsSynthesisMs), pct: pctOfWall(ttsSynthesisMs) },
            waitNextChapter: { ms: round2(waitNextMs), pct: pctOfWall(waitNextMs) },
            captchaWait: { ms: round2(captchaWaitMs), pct: pctOfWall(captchaWaitMs) },
            packNextChapter: { ms: round2(packNextMs), pct: pctOfWall(packNextMs) },
            finalize: { ms: round2(finalizeMs), pct: pctOfWall(finalizeMs) },
            other: { ms: round2(otherMs), pct: pctOfWall(otherMs) }
        };

        // Background Pipeline
        const paceSpans = stage('player_pace_delay');
        const paceStats = computeNumericStats(paceSpans.map((s) => Number(s.durMs) || 0));

        const bgProbeSpans = stage('bg_probe_chapter_raw');
        const probeSpans = bgProbeSpans.length > 0 ? bgProbeSpans : stage('player_probe_chapter');
        const probeStats = computeNumericStats(probeSpans.map((s) => Number(s.durMs) || 0));
        const probeByMethod = {
            raw_cache_hit: 0,
            preload_ready: 0,
            ajax_fast_iframe: 0,
            http_fetch: 0,
            http_plus_iframe_fallback: 0,
            http_plus_pending_next_iframe: 0
        };
        let iframeFallbackCount = 0;
        let iframeFallbackTotalMs = 0;
        for (const s of probeSpans) {
            const cs = s.meta?.cacheStatus;
            const method = s.meta?.method;
            let key = 'http_fetch';
            if (cs === 'raw_cache_hit' || cs === 'preload_ready' || cs === 'preload_translating') {
                key = cs === 'raw_cache_hit' ? 'raw_cache_hit' : 'preload_ready';
            } else if (method && Object.prototype.hasOwnProperty.call(probeByMethod, method)) {
                key = method;
            }
            probeByMethod[key] = (probeByMethod[key] || 0) + 1;
            const iframeMs = Number(s.meta?.iframeExtractMs) || 0;
            if (method === 'http_plus_iframe_fallback' || method === 'http_plus_pending_next_iframe' || iframeMs > 0) {
                if (method === 'http_plus_iframe_fallback' || method === 'http_plus_pending_next_iframe') {
                    iframeFallbackCount += 1;
                }
                iframeFallbackTotalMs += iframeMs > 0 ? iframeMs : (Number(s.durMs) || 0);
            }
        }

        const bgGlossarySpans = stage('bg_glossary_pre_extract');
        const glossarySpans = bgGlossarySpans.length > 0 ? bgGlossarySpans : stage('player_glossary_pre_extract');
        const glossaryStats = computeNumericStats(glossarySpans.map((s) => Number(s.durMs) || 0));
        const skipEvents = events.filter((e) => e.stage === 'glossary_pre_extract_skipped' || e.name === 'glossary_pre_extract_skipped');
        const skipReasons = {};
        for (const ev of skipEvents) {
            const reason = String(ev.meta?.reason || 'unknown');
            skipReasons[reason] = (skipReasons[reason] || 0) + 1;
        }
        let addedTermsTotal = 0;
        let glossaryTimedOutCount = 0;
        let glossaryRateLimitedCount = 0;
        for (const s of glossarySpans) {
            addedTermsTotal += Number(s.meta?.addedCount) || 0;
            if (s.meta?.timedOut) glossaryTimedOutCount += 1;
            if (s.meta?.rateLimited) glossaryRateLimitedCount += 1;
        }

        const bgTransSpans = [
            ...stage('bg_preload_chapter'),
            ...stage('bg_ch1_translate')
        ];
        const transSpans = bgTransSpans.length > 0
            ? bgTransSpans
            : [...stage('player_translate_chapter'), ...stage('player_ch1_translate')];
        const transStats = computeNumericStats(transSpans.map((s) => Number(s.durMs) || 0));

        let ttfbSum = 0;
        let ttfbCount = 0;
        let ttftSum = 0;
        let ttftCount = 0;
        let reasoningWaitTotalMs = 0;
        let reasoningWaitCount = 0;
        let reasoningChars = 0;
        let streamTotalMs = 0;
        let outputChars = 0;
        const reasoningModes = {};
        let reasoningFallbackCount = 0;
        let reasoningFallbackMs = 0;
        let transRateLimitRetries = 0;
        let transRateLimitWaitMs = 0;
        let glossarySaveMs = 0;
        let sessionSaveMs = 0;

        for (const s of transSpans) {
            const m = s.meta || {};
            const ttfb = Number(m.ttfbMs);
            if (Number.isFinite(ttfb) && ttfb > 0) {
                ttfbSum += ttfb;
                ttfbCount += 1;
            }
            const ttft = Number(m.llmTtftMs);
            if (Number.isFinite(ttft) && ttft > 0) {
                ttftSum += ttft;
                ttftCount += 1;
            }
            const rw = Number(m.llmReasoningWaitMs);
            if (Number.isFinite(rw) && rw > 0) {
                reasoningWaitTotalMs += rw;
                reasoningWaitCount += 1;
            }
            reasoningChars += Number(m.llmReasoningChars) || 0;
            streamTotalMs += Number(m.llmStreamMs) || 0;
            outputChars += Number(m.outputChars) || 0;
            const rMode = m.reasoningMode || m.finalMode;
            if (rMode) {
                reasoningModes[rMode] = (reasoningModes[rMode] || 0) + 1;
            }
            reasoningFallbackCount += Number(m.fallbackCount) || 0;
            reasoningFallbackMs += Number(m.fallbackMs) || 0;
            transRateLimitRetries += Number(m.rateLimitRetries) || 0;
            transRateLimitWaitMs += Number(m.rateLimitWaitMs) || 0;
            glossarySaveMs += Number(m.glossarySaveMs) || 0;
            sessionSaveMs += Number(m.sessionSaveMs) || 0;
        }

        const bgPipelineIntervals = getSpanIntervals([
            ...paceSpans,
            ...probeSpans,
            ...glossarySpans,
            ...stage('bg_preload_chapter'),
            ...stage('player_translate_chapter')
        ]);
        const fgWorkIntervals = getSpanIntervals([
            ...ttsChapterSpans,
            ...iconResolveSpans,
            ...packNextSpans
        ]);
        const overlappedWorkMs = round2(overlapIntervalLength(bgPipelineIntervals, fgWorkIntervals));

        const backgroundPipeline = {
            paceDelays: {
                count: paceStats.count,
                totalMs: paceStats.totalMs,
                avgMs: paceStats.avgMs,
                maxMs: paceStats.maxMs
            },
            probe: {
                ...probeStats,
                byMethod: probeByMethod,
                iframeFallbackCount,
                iframeFallbackTotalMs: round2(iframeFallbackTotalMs)
            },
            glossaryPreExtract: {
                count: glossaryStats.count,
                skippedCount: skipEvents.length,
                skipReasons,
                totalMs: glossaryStats.totalMs,
                avgMs: glossaryStats.avgMs,
                maxMs: glossaryStats.maxMs,
                addedTermsTotal,
                timedOutCount: glossaryTimedOutCount,
                rateLimitedCount: glossaryRateLimitedCount
            },
            translation: {
                ...transStats,
                ttfbAvgMs: ttfbCount > 0 ? round2(ttfbSum / ttfbCount) : 0,
                ttftAvgMs: ttftCount > 0 ? round2(ttftSum / ttftCount) : 0,
                reasoningWaitTotalMs: round2(reasoningWaitTotalMs),
                reasoningWaitAvgMs: reasoningWaitCount > 0 ? round2(reasoningWaitTotalMs / reasoningWaitCount) : 0,
                reasoningChars,
                streamTotalMs: round2(streamTotalMs),
                outputChars,
                charsPerSec: streamTotalMs > 0 ? round1(outputChars / (streamTotalMs / 1000)) : 0,
                reasoningModes,
                reasoningFallbackCount,
                reasoningFallbackMs: round2(reasoningFallbackMs),
                rateLimitRetries: transRateLimitRetries,
                rateLimitWaitMs: round2(transRateLimitWaitMs),
                glossarySaveMs: round2(glossarySaveMs),
                sessionSaveMs: round2(sessionSaveMs),
                overlappedWorkMs,
                exposedStallMs: round2(waitNextMs)
            },
            captchaCount: captchaSpans.length,
            captchaTotalMs: round2(sumSpanDur(captchaSpans))
        };

        // TTS Breakdown
        const bgDriveSpans = stage('bg_colab_drive_batch');
        const pDriveSpans = stage('player_drive_batch');
        const bgBatchSpans = stage('bg_tts_batch');
        const pBatchSpans = stage('player_tts_batch');
        const bgSpeechSpans = stage('bg_tts_speech');
        const pSegSpans = stage('player_tts_segment');

        const driveSpans = bgDriveSpans.length > 0 ? bgDriveSpans : pDriveSpans;
        const batchReqSpans = bgBatchSpans.length > 0 ? bgBatchSpans : pBatchSpans;
        const speechReqSpans = bgSpeechSpans.length > 0 ? bgSpeechSpans : pSegSpans;

        const allReqSpans = [
            ...driveSpans,
            ...batchReqSpans.filter((s) => !(s.ok === false && s.meta?.unsupported)),
            ...speechReqSpans
        ];
        const reqStats = computeNumericStats(allReqSpans.map((s) => Number(s.durMs) || 0));

        let totalItems = 0;
        let totalChars = 0;
        let serverWallMs = 0;
        let networkOverheadMs = 0;
        let base64EncodeMs = 0;
        let retryWaitMs = 0;
        let retries = 0;
        let disconnects = 0;
        let bytesTransferred = 0;
        let speedupSum = 0;
        let speedupWeight = 0;

        for (const s of allReqSpans) {
            const m = s.meta || {};
            const dur = Math.max(0, Number(s.durMs) || 0);
            totalItems += Number(m.items) || (s.stage === 'bg_tts_speech' || s.stage === 'player_tts_segment' ? 1 : 0);
            totalChars += Number(m.totalChars ?? m.textChars) || 0;
            const sWall = Number(m.serverWallSec) > 0 ? Number(m.serverWallSec) * 1000 : 0;
            serverWallMs += sWall;
            const b64Ms = Number(m.base64EncodeMs) || 0;
            base64EncodeMs += b64Ms;
            const rWait = Number(m.retryWaitMs) || 0;
            retryWaitMs += rWait;
            retries += Number(m.retries) || 0;
            if (m.portDisconnected || m.disconnectRetries) {
                disconnects += Number(m.disconnectRetries) || 1;
            }
            bytesTransferred += Number(m.totalWireBytes ?? m.totalBase64Bytes) || 0;
            if (sWall > 0) {
                networkOverheadMs += Math.max(0, dur - sWall - b64Ms - rWait);
            }
            const spd = Number(m.serverSpeedup);
            if (Number.isFinite(spd) && spd > 0) {
                const w = Number(m.serverAudioSec ?? m.audioSec) || 1;
                speedupSum += spd * w;
                speedupWeight += w;
            }
        }

        let opusDecodeMs = 0;
        let wsolaDspMs = 0;
        let clientDecodeDspMs = 0;
        for (const s of [...pBatchSpans, ...pSegSpans]) {
            const m = s.meta || {};
            opusDecodeMs += Number(m.opusDecodeMs) || 0;
            wsolaDspMs += Number(m.wsolaDspMs ?? m.dspMs) || 0;
            clientDecodeDspMs += (Number(m.opusDecodeMs) || 0) + (Number(m.wsolaDspMs ?? m.dspMs) || 0);
            if (s.stage === 'player_tts_batch' && bgBatchSpans.length > 0) {
                retries += Number(m.disconnectRetries) || 0;
                disconnects += Number(m.disconnectRetries) || 0;
            }
        }

        const ttsFgWallMs = round2(ttsSynthesisMs);
        const sumReqWallMs = reqStats.totalMs;
        const ttsBreakdown = {
            mode: overview.mode,
            requestCount: reqStats.count,
            totalItems,
            totalChars,
            audioSec,
            foregroundWallMs: ttsFgWallMs,
            sumRequestWallMs: sumReqWallMs,
            concurrencyEfficiency: ttsFgWallMs > 0 ? round2(sumReqWallMs / ttsFgWallMs) : 0,
            serverWallMs: round2(serverWallMs),
            networkOverheadMs: round2(networkOverheadMs),
            clientDecodeDspMs: round2(clientDecodeDspMs),
            opusDecodeMs: round2(opusDecodeMs),
            wsolaDspMs: round2(wsolaDspMs),
            base64EncodeMs: round2(base64EncodeMs),
            retryWaitMs: round2(retryWaitMs),
            retries,
            disconnects,
            bytesTransferred,
            avgServerSpeedup: speedupWeight > 0 ? round2(speedupSum / speedupWeight) : 0,
            p50ReqMs: reqStats.p50Ms,
            p95ReqMs: reqStats.p95Ms,
            maxReqMs: reqStats.maxMs
        };

        // Per-chapter breakdown
        const chapterNumbers = new Set();
        for (const s of spans) {
            if (Number.isInteger(s.chapter) && s.chapter >= 1) {
                chapterNumbers.add(s.chapter);
            }
        }
        const sortedChapters = Array.from(chapterNumbers).sort((a, b) => a - b);
        const chapters = sortedChapters.map((chNum) => {
            const chSpans = spans.filter((s) => s.chapter === chNum);
            const firstOf = (st) => chSpans.find((s) => s.stage === st);
            const sumOf = (st) => sumSpanDur(chSpans.filter((s) => s.stage === st));

            const totalChSpan = firstOf('player_chapter_total');
            const ttsChSpan = firstOf('player_tts_chapter');
            const probeSpan = firstOf('bg_probe_chapter_raw') || firstOf('player_probe_chapter');
            const transSpan = firstOf('bg_preload_chapter') || firstOf('bg_ch1_translate')
                || firstOf('player_translate_chapter') || firstOf('player_ch1_translate');
            const waitSpan = firstOf('player_wait_next_chapter');
            const packSpan = firstOf('player_pack_next_chapter');
            const glossSpan = firstOf('bg_glossary_pre_extract') || firstOf('player_glossary_pre_extract');
            const iconSpan = firstOf('player_icon_resolve');

            const chReqSpans = allReqSpans.filter((s) => s.chapter === chNum);
            const chClientBatchSeg = [...pBatchSpans, ...pSegSpans].filter((s) => s.chapter === chNum);

            let chServerWallMs = 0;
            let chRetries = 0;
            let chAudioSec = Number(totalChSpan?.meta?.audioSec) || Number(ttsChSpan?.meta?.audioSec) || 0;
            let chReqAudioSum = 0;
            let chSpeedupWeighted = 0;
            let chSpeedupWeight = 0;
            for (const rs of chReqSpans) {
                const rm = rs.meta || {};
                chServerWallMs += Number(rm.serverWallSec) > 0 ? Number(rm.serverWallSec) * 1000 : 0;
                chRetries += Number(rm.retries) || 0;
                const aSec = Number(rm.serverAudioSec ?? rm.audioSec) || 0;
                chReqAudioSum += aSec;
                const sp = Number(rm.serverSpeedup);
                if (Number.isFinite(sp) && sp > 0) {
                    chSpeedupWeighted += sp * (aSec || 1);
                    chSpeedupWeight += (aSec || 1);
                }
            }
            if (chAudioSec <= 0 && chReqAudioSum > 0) chAudioSec = chReqAudioSum;

            let chDecodeDspMs = 0;
            for (const cs of chClientBatchSeg) {
                chDecodeDspMs += (Number(cs.meta?.opusDecodeMs) || 0)
                    + (Number(cs.meta?.wsolaDspMs ?? cs.meta?.dspMs) || 0);
            }

            const chTransMeta = transSpan?.meta || {};
            if (transSpan) {
                chRetries += Number(chTransMeta.rateLimitRetries) || 0;
            }

            const chTtsWallMs = ttsChSpan ? Number(ttsChSpan.durMs) || 0 : sumSpanDur(chReqSpans);
            const chTtsSpeedup = chSpeedupWeight > 0
                ? round2(chSpeedupWeighted / chSpeedupWeight)
                : (chAudioSec > 0 && chTtsWallMs > 0 ? round2(chAudioSec / (chTtsWallMs / 1000)) : 0);

            const chRawChars = Number(totalChSpan?.meta?.rawChars)
                || Number(probeSpan?.meta?.rawChars)
                || Number(chTransMeta.inputChars)
                || 0;
            const chSegCount = Number(totalChSpan?.meta?.segCount)
                || Number(ttsChSpan?.meta?.segCount)
                || Number(packSpan?.meta?.segCount)
                || 0;

            return {
                chapter: chNum,
                url: sanitizeUrl(totalChSpan?.meta?.url || probeSpan?.meta?.url || transSpan?.meta?.url || ''),
                rawChars: chRawChars,
                segCount: chSegCount,
                audioSec: round2(chAudioSec),
                paceDelayMs: round2(sumOf('player_pace_delay')),
                probeMs: probeSpan ? round2(probeSpan.durMs) : 0,
                probeMethod: String(probeSpan?.meta?.cacheStatus === 'raw_cache_hit'
                    ? 'raw_cache_hit'
                    : (probeSpan?.meta?.method || probeSpan?.meta?.cacheStatus || '')),
                glossaryPreExtractMs: glossSpan ? round2(glossSpan.durMs) : 0,
                translateMs: transSpan ? round2(transSpan.durMs) : 0,
                translateTtftMs: round2(Number(chTransMeta.llmTtftMs) || 0),
                translateReasoningMs: round2(Number(chTransMeta.llmReasoningWaitMs) || 0),
                translateReasoningChars: Number(chTransMeta.llmReasoningChars) || 0,
                waitNextChapterMs: waitSpan ? round2(waitSpan.durMs) : 0,
                waitReason: String(waitSpan?.meta?.waitReason || ''),
                iconResolveMs: iconSpan ? round2(iconSpan.durMs) : 0,
                packMs: packSpan ? round2(packSpan.durMs) : 0,
                ttsWallMs: round2(chTtsWallMs),
                ttsServerWallMs: round2(chServerWallMs),
                ttsDecodeDspMs: round2(chDecodeDspMs),
                ttsSpeedup: chTtsSpeedup,
                ttsRequests: chReqSpans.length,
                retries: chRetries,
                foregroundMs: totalChSpan
                    ? round2(totalChSpan.durMs)
                    : round2((waitSpan?.durMs || 0) + (packSpan?.durMs || 0) + (iconSpan?.durMs || 0) + chTtsWallMs)
            };
        });

        // Slowest individual spans (excluding umbrella spans)
        const slowestSpans = spans
            .filter((s) => s && !UMBRELLA_STAGES.has(s.stage))
            .slice()
            .sort((a, b) => (Number(b.durMs) || 0) - (Number(a.durMs) || 0))
            .slice(0, 15)
            .map((s) => ({
                id: s.id,
                stage: s.stage,
                name: s.name,
                source: s.source,
                chapter: s.chapter,
                batchIndex: s.batchIndex,
                segIndex: s.segIndex,
                durMs: round2(s.durMs),
                ok: s.ok,
                error: s.error || null,
                meta: s.meta || {}
            }));

        // Bottleneck diagnosis
        const rawBottlenecks = [];
        const addBottleneck = (id, title, durationMs, evidence, suggestion) => {
            if (durationMs <= 0) return;
            rawBottlenecks.push({
                id,
                title,
                durationMs: round2(durationMs),
                sharePct: effectiveWall > 0 ? round1((durationMs / effectiveWall) * 100) : 0,
                evidence: evidence.filter(Boolean),
                suggestion
            });
        };

        if (criticalPath.waitNextChapter.ms > 0) {
            const ev = [];
            if (paceStats.totalMs > 0) {
                ev.push(`Pace "${overview.fetchPace}" chờ chống Captcha ${round1(paceStats.totalMs / 1000)}s (${paceStats.count} lần)`);
            }
            if (backgroundPipeline.translation.reasoningWaitTotalMs > 0 || (backgroundPipeline.translation.reasoningModes.medium || 0) > 0) {
                const modeNote = (backgroundPipeline.translation.reasoningModes.medium || 0) > 0
                    ? ` (reasoning_effort=medium x${backgroundPipeline.translation.reasoningModes.medium})`
                    : '';
                ev.push(`LLM reasoning/thinking${modeNote} chờ ${round1(backgroundPipeline.translation.reasoningWaitTotalMs / 1000)}s (${backgroundPipeline.translation.reasoningChars} ký tự thinking)`);
            }
            if (backgroundPipeline.probe.iframeFallbackCount > 0) {
                ev.push(`Iframe fallback ${backgroundPipeline.probe.iframeFallbackCount} chương tốn ${round1(backgroundPipeline.probe.iframeFallbackTotalMs / 1000)}s`);
            }
            if (backgroundPipeline.translation.rateLimitRetries > 0) {
                ev.push(`API dịch bị 429/503 retry ${backgroundPipeline.translation.rateLimitRetries} lần (chờ ${round1(backgroundPipeline.translation.rateLimitWaitMs / 1000)}s)`);
            }
            if (backgroundPipeline.translation.avgMs > 0) {
                ev.push(`Dịch chương TB ${round1(backgroundPipeline.translation.avgMs / 1000)}s (${backgroundPipeline.translation.charsPerSec} ký tự/s, ${overview.translateConcurrency} luồng)`);
            }
            if (backgroundPipeline.glossaryPreExtract.totalMs > 0) {
                ev.push(`Pre-extract glossary tốn ${round1(backgroundPipeline.glossaryPreExtract.totalMs / 1000)}s`);
            }
            let sug = 'Tăng luồng dịch song song hoặc chuyển sang model dịch nhanh hơn để pipeline luôn sẵn sàng trước khi TTS đọc xong.';
            if (
                backgroundPipeline.translation.reasoningWaitTotalMs > criticalPath.waitNextChapter.ms * 0.25 ||
                ((backgroundPipeline.translation.reasoningModes.medium || 0) > 0 && backgroundPipeline.translation.reasoningChars > 0)
            ) {
                sug = 'Model dịch đang chạy reasoning/thinking (reasoning_effort=medium trên endpoint không phải OpenRouter); hãy chọn model non-reasoning hoặc tắt thinking.';
            } else if (overview.fetchPace === 'natural' || overview.fetchPace === 'gentle') {
                sug = 'Nhịp quét chương hiện tại giới hạn lookahead (waveMaxChapters=1) và chèn độ trễ chống Captcha; cân nhắc "Nhanh" nếu site không chặn.';
            }
            addBottleneck(
                'pipeline_starvation',
                'Nghẽn chờ tải & dịch chương kế tiếp (Pipeline starvation)',
                criticalPath.waitNextChapter.ms,
                ev,
                sug
            );
        }

        if (criticalPath.ttsSynthesis.ms > 0) {
            const ev = [];
            if (ttsBreakdown.avgServerSpeedup > 0) {
                ev.push(`Tốc độ server TB ${ttsBreakdown.avgServerSpeedup}x (server wall ${round1(ttsBreakdown.serverWallMs / 1000)}s / audio ${round1(audioSec)}s)`);
            }
            if (ttsBreakdown.networkOverheadMs > 0) {
                ev.push(`Truyền tải & tunnel overhead ${round1(ttsBreakdown.networkOverheadMs / 1000)}s (${round2(ttsBreakdown.bytesTransferred / (1024 * 1024))} MB)`);
            }
            if (ttsBreakdown.clientDecodeDspMs > 0) {
                ev.push(`Decode & WSOLA DSP trên trình duyệt ${round1(ttsBreakdown.clientDecodeDspMs / 1000)}s`);
            }
            if (ttsBreakdown.retries > 0 || ttsBreakdown.disconnects > 0) {
                ev.push(`Ngắt kết nối/retry TTS: ${ttsBreakdown.disconnects} disconnect, ${ttsBreakdown.retries} retry (chờ ${round1(ttsBreakdown.retryWaitMs / 1000)}s)`);
            }
            if (ttsBreakdown.concurrencyEfficiency > 0) {
                ev.push(`Tổng request TTS ${round1(ttsBreakdown.sumRequestWallMs / 1000)}s, hiệu suất song song ${ttsBreakdown.concurrencyEfficiency}x`);
            }
            let sug = 'Tăng GPU tier / worker TTS hoặc bật Batch/Drive export để giảm thời gian tạo audio.';
            if (overview.mode === 'colab_batch_pcm') {
                sug = 'Đang truyền PCM chưa nén; dùng OGG/Opus hoặc Google Drive export để giảm băng thông tunnel.';
            } else if (overview.mode === 'local_vieneu' && overview.ttsConcurrency <= 1) {
                sug = 'VieNeu local chỉ chạy 1 luồng; dùng Colab GPU hoặc tăng export_max_streams nếu phần cứng đủ mạnh.';
            } else if (ttsBreakdown.clientDecodeDspMs > ttsBreakdown.foregroundWallMs * 0.25) {
                sug = 'Decode/WSOLA trên trình duyệt chiếm tỷ trọng cao; giữ speed 1.0x hoặc xuất trực tiếp qua Google Drive.';
            }
            addBottleneck(
                'tts_synthesis',
                'Tổng hợp giọng nói TTS',
                criticalPath.ttsSynthesis.ms,
                ev,
                sug
            );
        }

        if (criticalPath.initAndCh1.ms > 0) {
            const ch1Span = stage('bg_ch1_translate')[0] || stage('player_ch1_translate')[0];
            const ev = [`Khởi tạo & dịch chương 1 tốn ${round1(criticalPath.initAndCh1.ms / 1000)}s`];
            if (ch1Span?.meta?.llmReasoningWaitMs > 0) {
                ev.push(`Chương 1 chờ LLM thinking ${round1(ch1Span.meta.llmReasoningWaitMs / 1000)}s`);
            }
            addBottleneck(
                'init_and_ch1',
                'Dịch & tách đoạn chương đầu tiên',
                criticalPath.initAndCh1.ms,
                ev,
                'Dịch trước chương đầu hoặc dùng model LLM phản hồi nhanh hơn.'
            );
        }

        if (criticalPath.captchaWait.ms > 0) {
            addBottleneck(
                'captcha_wait',
                'Chờ người dùng xác minh Captcha',
                criticalPath.captchaWait.ms,
                [`Tổng thời gian chờ xác minh Captcha foreground ${round1(criticalPath.captchaWait.ms / 1000)}s`],
                'Chọn nhịp quét chương "Chậm / An toàn tối đa" hoặc mở sẵn chương trước khi xuất.'
            );
        }

        if (criticalPath.iconResolve.ms > 0) {
            addBottleneck(
                'icon_resolve',
                'Mô tả Emoji / Kaomoji bằng AI',
                criticalPath.iconResolve.ms,
                [`Gọi AI mô tả icon tốn ${round1(criticalPath.iconResolve.ms / 1000)}s`],
                'Chuyển chế độ mô tả icon sang "Chỉ cục bộ (Offline)" nếu truyện có nhiều kaomoji lạ.'
            );
        }

        if (criticalPath.finalize.ms > 0) {
            addBottleneck(
                'finalize',
                'Ghép & đóng gói file audio cuối cùng',
                criticalPath.finalize.ms,
                [`Đóng gói WAV / lưu Drive tốn ${round1(criticalPath.finalize.ms / 1000)}s`],
                'Dùng định dạng nhẹ hơn hoặc xuất trực tiếp trên Colab Drive.'
            );
        }

        if (criticalPath.ttsSetup.ms > 0) {
            addBottleneck(
                'tts_setup',
                'Khởi động & scale worker TTS',
                criticalPath.ttsSetup.ms,
                [`Health check & scale worker tốn ${round1(criticalPath.ttsSetup.ms / 1000)}s`],
                'Giữ server VieNeu/Colab chạy sẵn trước khi bấm Tải WAV.'
            );
        }

        rawBottlenecks.sort((a, b) => b.durationMs - a.durationMs);
        const filteredBottlenecks = rawBottlenecks.filter((b, idx) => idx === 0 || b.sharePct >= 0.5);
        const bottlenecks = filteredBottlenecks.map((b, idx) => ({
            rank: idx + 1,
            ...b
        }));

        return {
            overview,
            criticalPath,
            backgroundPipeline,
            ttsBreakdown,
            chapters,
            slowestSpans,
            bottlenecks
        };
    }

    function mergeTraces({ sessionId, meta, playerData, backgroundData } = {}) {
        const pData = playerData && typeof playerData === 'object' ? playerData : {};
        const bData = backgroundData && typeof backgroundData === 'object' ? backgroundData : {};
        const mergedMeta = {
            ...sanitizeMetaObject(bData.meta),
            ...sanitizeMetaObject(pData.meta),
            ...sanitizeMetaObject(meta)
        };
        const mergedSpans = [
            ...(Array.isArray(bData.spans) ? bData.spans : []),
            ...(Array.isArray(pData.spans) ? pData.spans : [])
        ].sort((a, b) => (Number(a?.startMs) || 0) - (Number(b?.startMs) || 0));

        const mergedEvents = [
            ...(Array.isArray(bData.events) ? bData.events : []),
            ...(Array.isArray(pData.events) ? pData.events : [])
        ].sort((a, b) => (Number(a?.ts) || 0) - (Number(b?.ts) || 0));

        let minStart = Infinity;
        let maxEnd = 0;
        for (const s of mergedSpans) {
            const st = Number(s?.startMs);
            const en = Number.isFinite(Number(s?.endMs)) ? Number(s.endMs) : (st + (Number(s?.durMs) || 0));
            if (Number.isFinite(st) && st < minStart) minStart = st;
            if (Number.isFinite(en) && en > maxEnd) maxEnd = en;
        }
        const fallbackStart = Number(pData.createdAt) || Number(bData.createdAt) || Date.now();
        const startedAt = Number.isFinite(minStart) ? minStart : fallbackStart;
        const endedAt = maxEnd > 0 ? maxEnd : startedAt;
        const wallMs = Number(mergedMeta.wallMs) > 0
            ? round2(Number(mergedMeta.wallMs))
            : Math.max(0, round2(endedAt - startedAt));

        const merged = {
            schemaVersion: SCHEMA_VERSION,
            sessionId: String(sessionId || pData.sessionId || bData.sessionId || `exp-${Date.now()}`),
            startedAt,
            endedAt,
            wallMs,
            meta: mergedMeta,
            spans: mergedSpans,
            events: mergedEvents,
            droppedSpans: (Number(pData.droppedSpans) || 0) + (Number(bData.droppedSpans) || 0),
            droppedEvents: (Number(pData.droppedEvents) || 0) + (Number(bData.droppedEvents) || 0),
            summary: null
        };
        merged.summary = analyzeTrace(merged);
        return merged;
    }

    function compactTraceForStorage(trace, maxBytes = DEFAULT_COMPACT_MAX_BYTES) {
        if (!trace || typeof trace !== 'object') return trace;
        const serialized = JSON.stringify(trace);
        if (utf8ByteLength(serialized) <= maxBytes) {
            return trace;
        }
        const allSpans = Array.isArray(trace.spans) ? trace.spans : [];
        const nonSegSpans = allSpans.filter((s) => s && !VERBOSE_SEGMENT_STAGES.has(s.stage));
        const slowestSegSpans = allSpans
            .filter((s) => s && VERBOSE_SEGMENT_STAGES.has(s.stage))
            .slice()
            .sort((a, b) => (Number(b.durMs) || 0) - (Number(a.durMs) || 0))
            .slice(0, 50);

        const keptSpans = [...nonSegSpans, ...slowestSegSpans]
            .sort((a, b) => (Number(a.startMs) || 0) - (Number(b.startMs) || 0));
        const allEvents = Array.isArray(trace.events) ? trace.events : [];
        const keptEvents = allEvents.slice(0, 500);

        const compacted = {
            schemaVersion: trace.schemaVersion || SCHEMA_VERSION,
            sessionId: trace.sessionId,
            startedAt: trace.startedAt,
            endedAt: trace.endedAt,
            wallMs: trace.wallMs,
            meta: trace.meta || {},
            summary: trace.summary || analyzeTrace(trace),
            spans: keptSpans,
            events: keptEvents,
            droppedSpans: (Number(trace.droppedSpans) || 0) + Math.max(0, allSpans.length - keptSpans.length),
            droppedEvents: (Number(trace.droppedEvents) || 0) + Math.max(0, allEvents.length - keptEvents.length),
            trimmedForStorage: true
        };

        if (utf8ByteLength(JSON.stringify(compacted)) <= maxBytes) {
            return compacted;
        }

        // Tight budget fallback: strip marks and limit spans to slowest non-segment spans
        const trimmedSpans = compacted.spans
            .map((s) => ({ ...s, marks: undefined }))
            .slice(0, 250);
        return {
            ...compacted,
            spans: trimmedSpans,
            events: compacted.events.slice(0, 100)
        };
    }

    function fmtSec(ms) {
        const s = (Number(ms) || 0) / 1000;
        if (s >= 60) {
            const m = Math.floor(s / 60);
            const rem = (s - m * 60).toFixed(1).padStart(4, '0');
            return `${m}m${rem}s`;
        }
        return `${s.toFixed(2)}s`;
    }

    function fmtBar(pct, width = 20) {
        const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
        const filled = Math.round((clamped / 100) * width);
        return `${'#'.repeat(filled)}${'.'.repeat(Math.max(0, width - filled))}`;
    }

    function formatTimelineAscii(trace, { width = 64 } = {}) {
        const spans = Array.isArray(trace?.spans) ? trace.spans : [];
        const summary = trace?.summary || analyzeTrace(trace);
        const totalWall = Math.max(1, Number(summary?.overview?.wallMs) || Number(trace?.wallMs) || 1);
        let t0 = Number(trace?.startedAt) || Infinity;
        for (const s of spans) {
            if (Number.isFinite(Number(s?.startMs)) && Number(s.startMs) < t0) t0 = Number(s.startMs);
        }
        if (!Number.isFinite(t0)) return '(No timeline spans)';

        const stageLabelMap = [
            ['player_ch1_translate', 'CH1   '],
            ['player_tts_setup', 'SETUP '],
            ['player_pace_delay', 'PACE  '],
            ['bg_probe_chapter_raw', 'PROBE '],
            ['player_probe_chapter', 'PROBE '],
            ['bg_glossary_pre_extract', 'GLOSS '],
            ['bg_preload_chapter', 'TRANS '],
            ['player_translate_chapter', 'TRANS '],
            ['player_tts_chapter', 'TTS   '],
            ['player_wait_next_chapter', 'WAIT! '],
            ['player_captcha_wait', 'CAPTCH'],
            ['player_drive_finalize', 'FINAL '],
            ['player_wav_encode', 'FINAL ']
        ];
        const labelFor = (stage) => {
            for (const [key, lbl] of stageLabelMap) {
                if (stage === key) return lbl;
            }
            return null;
        };

        const timelineSpans = spans
            .filter((s) => s && labelFor(s.stage) && (Number(s.durMs) || 0) > 0)
            .slice(0, 60);

        if (timelineSpans.length === 0) return '(No timeline spans)';

        const lines = [];
        lines.push(`TIMELINE (0.0s .. ${fmtSec(totalWall)}, width=${width}):`);
        for (const s of timelineSpans) {
            const lbl = labelFor(s.stage);
            const relStart = Math.max(0, (Number(s.startMs) || t0) - t0);
            const relEnd = Math.min(totalWall, relStart + (Number(s.durMs) || 0));
            const cStart = Math.min(width - 1, Math.max(0, Math.floor((relStart / totalWall) * width)));
            const cEnd = Math.min(width, Math.max(cStart + 1, Math.ceil((relEnd / totalWall) * width)));
            const bar = `${' '.repeat(cStart)}${'='.repeat(Math.max(1, cEnd - cStart))}${' '.repeat(Math.max(0, width - cEnd))}`;
            const chTag = s.chapter ? `Ch${String(s.chapter).padEnd(2, ' ')}` : '    ';
            lines.push(`  ${lbl} ${chTag} |${bar}| ${fmtSec(s.durMs)}`);
        }
        return lines.join('\n');
    }

    function formatReportText(trace, { slowestLimit = 10, includeTimeline = false } = {}) {
        const summary = trace?.summary || analyzeTrace(trace);
        const ov = summary.overview;
        const cp = summary.criticalPath;
        const bg = summary.backgroundPipeline;
        const tts = summary.ttsBreakdown;
        const lines = [];

        lines.push('================================================================');
        lines.push('STV EXPORT PERFORMANCE & BOTTLENECK REPORT');
        lines.push('================================================================');
        lines.push(`Session       : ${trace?.sessionId || '(unknown)'} | Outcome: ${ov.outcome}${ov.earlyStopReason ? ` (${ov.earlyStopReason})` : ''}`);
        lines.push(`Audio / Wall  : ${fmtSec(ov.audioSec * 1000)} audio in ${fmtSec(ov.wallMs)} (${ov.effectiveSpeedup}x realtime, RTF ${ov.rtf})`);
        lines.push(`Chapters      : ${ov.chaptersCompleted} | Target: ${ov.targetMinutes}p | Mode: ${ov.mode}`);
        lines.push(`Config        : pace=${ov.fetchPace}, transConc=${ov.translateConcurrency}, ttsWorkers=${ov.ttsConcurrency}, batch=${ov.batchSize || '-'}, speed=${ov.speed}x`);
        if (ov.gpuName || ov.modelDtype || ov.model) {
            lines.push(`Runtime       : gpu=${ov.gpuName || '-'} (${ov.modelDtype || '-'}) | model=${ov.model || '-'} | api=${ov.endpointOrigin || '-'}`);
        }
        if (ov.error) {
            lines.push(`Error         : ${ov.error}`);
        }

        lines.push('');
        lines.push('1. CRITICAL PATH (Thoi gian thuc te chiem tren tong Wall Time)');
        const cpRows = [
            ['TTS Synthesis', cp.ttsSynthesis],
            ['Wait Next Chapter (Stall)', cp.waitNextChapter],
            ['Init + Ch1 Translate', cp.initAndCh1],
            ['CAPTCHA Verification', cp.captchaWait],
            ['AI Icon Resolve', cp.iconResolve],
            ['Pack Next Chapter', cp.packNextChapter],
            ['TTS Setup / Scale', cp.ttsSetup],
            ['Finalize / WAV Encode', cp.finalize],
            ['Other / Overhead', cp.other]
        ];
        for (const [label, bucket] of cpRows) {
            if (!bucket || (bucket.ms <= 0 && bucket.pct <= 0)) continue;
            lines.push(`  ${label.padEnd(28)} ${fmtBar(bucket.pct)} ${String(bucket.pct).padStart(5)}%  ${fmtSec(bucket.ms).padStart(9)}`);
        }

        lines.push('');
        lines.push('2. TOP BOTTLENECKS & KHUYEN NGHI');
        if (summary.bottlenecks.length === 0) {
            lines.push('  (Khong co du lieu de chan doan diem nghen)');
        } else {
            for (const b of summary.bottlenecks) {
                lines.push(`  #${b.rank} [${b.sharePct}% | ${fmtSec(b.durationMs)}] ${b.title}`);
                for (const ev of b.evidence) {
                    lines.push(`     - ${ev}`);
                }
                lines.push(`     => Goi y: ${b.suggestion}`);
            }
        }

        lines.push('');
        lines.push('3. BACKGROUND PIPELINE & LLM API');
        lines.push(`  Pace Delay   : ${bg.paceDelays.count}x, total=${fmtSec(bg.paceDelays.totalMs)}, avg=${fmtSec(bg.paceDelays.avgMs)}, max=${fmtSec(bg.paceDelays.maxMs)}`);
        lines.push(`  Probe Raw    : ${bg.probe.count}x, total=${fmtSec(bg.probe.totalMs)}, avg=${fmtSec(bg.probe.avgMs)}, p95=${fmtSec(bg.probe.p95Ms)}, iframeFallback=${bg.probe.iframeFallbackCount} (${fmtSec(bg.probe.iframeFallbackTotalMs)})`);
        lines.push(`  Probe Methods: ${JSON.stringify(bg.probe.byMethod)}`);
        lines.push(`  Glossary Pre : ${bg.glossaryPreExtract.count}x (skipped=${bg.glossaryPreExtract.skippedCount}), total=${fmtSec(bg.glossaryPreExtract.totalMs)}, termsAdded=${bg.glossaryPreExtract.addedTermsTotal}`);
        lines.push(`  LLM Translate: ${bg.translation.count}x, avg=${fmtSec(bg.translation.avgMs)}, p95=${fmtSec(bg.translation.p95Ms)}, ttfbAvg=${fmtSec(bg.translation.ttfbAvgMs)}, ttftAvg=${fmtSec(bg.translation.ttftAvgMs)}, speed=${bg.translation.charsPerSec} chars/s`);
        lines.push(`  LLM Reasoning: waitTotal=${fmtSec(bg.translation.reasoningWaitTotalMs)} (avg=${fmtSec(bg.translation.reasoningWaitAvgMs)}), chars=${bg.translation.reasoningChars}, modes=${JSON.stringify(bg.translation.reasoningModes)}, fallbacks=${bg.translation.reasoningFallbackCount}`);
        lines.push(`  Pipeline Eff : overlappedWithTTS=${fmtSec(bg.translation.overlappedWorkMs)}, exposedStall=${fmtSec(bg.translation.exposedStallMs)}, rateLimitRetries=${bg.translation.rateLimitRetries}`);

        lines.push('');
        lines.push('4. TTS SYNTHESIS & CLIENT DECODE/DSP');
        lines.push(`  Requests     : ${tts.requestCount} reqs (${tts.totalItems} items, ${tts.totalChars} chars), fgWall=${fmtSec(tts.foregroundWallMs)}, sumReq=${fmtSec(tts.sumRequestWallMs)} (${tts.concurrencyEfficiency}x parallel)`);
        lines.push(`  Latency      : p50=${fmtSec(tts.p50ReqMs)}, p95=${fmtSec(tts.p95ReqMs)}, max=${fmtSec(tts.maxReqMs)}, serverSpeedup=${tts.avgServerSpeedup}x`);
        lines.push(`  Breakdown    : serverWall=${fmtSec(tts.serverWallMs)}, network=${fmtSec(tts.networkOverheadMs)}, clientDecodeDsp=${fmtSec(tts.clientDecodeDspMs)} (opus=${fmtSec(tts.opusDecodeMs)}, wsola=${fmtSec(tts.wsolaDspMs)}), base64=${fmtSec(tts.base64EncodeMs)}`);
        lines.push(`  Reliability  : bytes=${round2(tts.bytesTransferred / (1024 * 1024))} MB, disconnects=${tts.disconnects}, retries=${tts.retries} (wait=${fmtSec(tts.retryWaitMs)})`);

        if (summary.chapters.length > 0) {
            lines.push('');
            lines.push('5. PER-CHAPTER BREAKDOWN');
            lines.push('  Ch  | Audio  | Probe  | Trans  | Wait!  | TTS    | SrvSpd | Method / WaitReason');
            lines.push('  ----+--------+--------+--------+--------+--------+--------+--------------------------');
            for (const ch of summary.chapters) {
                const cLabel = String(ch.chapter).padEnd(3);
                const cAud = fmtSec(ch.audioSec * 1000).padStart(6);
                const cPrb = fmtSec(ch.probeMs).padStart(6);
                const cTrn = fmtSec(ch.translateMs).padStart(6);
                const cWt = fmtSec(ch.waitNextChapterMs).padStart(6);
                const cTts = fmtSec(ch.ttsWallMs).padStart(6);
                const cSpd = `${ch.ttsSpeedup || 0}x`.padStart(6);
                const note = [ch.probeMethod, ch.waitReason ? `wait:${ch.waitReason}` : ''].filter(Boolean).join(' ');
                lines.push(`  ${cLabel} | ${cAud} | ${cPrb} | ${cTrn} | ${cWt} | ${cTts} | ${cSpd} | ${note}`);
            }
        }

        const topSlowest = summary.slowestSpans.slice(0, Math.max(1, Number(slowestLimit) || 10));
        if (topSlowest.length > 0) {
            lines.push('');
            lines.push(`6. SLOWEST OPERATIONS (Top ${topSlowest.length})`);
            for (let i = 0; i < topSlowest.length; i++) {
                const sp = topSlowest[i];
                const loc = [
                    sp.chapter ? `ch${sp.chapter}` : '',
                    sp.batchIndex !== null && sp.batchIndex !== undefined ? `b${sp.batchIndex}` : '',
                    sp.segIndex !== null && sp.segIndex !== undefined ? `s${sp.segIndex}` : ''
                ].filter(Boolean).join('.');
                lines.push(`  ${String(i + 1).padStart(2)}. ${fmtSec(sp.durMs).padStart(8)} [${sp.source}] ${sp.stage}${loc ? ` (${loc})` : ''}${sp.ok ? '' : ` ERR:${sp.error}`}`);
            }
        }

        if (includeTimeline) {
            lines.push('');
            lines.push('7. ' + formatTimelineAscii(trace));
        }

        lines.push('================================================================');
        return lines.join('\n');
    }

    const api = {
        SCHEMA_VERSION,
        sanitizeUrl,
        nowPerf,
        createSessionRecorder,
        compactTraceForStorage,
        mergeTraces,
        analyzeTrace,
        formatReportText,
        formatTimelineAscii
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (global && typeof global === 'object') {
        global.STV_ExportProfiler = api;
    }
    if (typeof window !== 'undefined' && window !== global) {
        window.STV_ExportProfiler = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
