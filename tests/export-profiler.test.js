'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const profiler = require(path.join(ROOT, 'export-profiler.js'));

test('sanitizeUrl strips query strings, credentials, and hash fragments', () => {
    assert.equal(
        profiler.sanitizeUrl('https://user:secret@example.com:8443/novel/ch-12?token=abc&auth=1#section'),
        'https://example.com:8443/novel/ch-12'
    );
    assert.equal(profiler.sanitizeUrl('javascript:alert(1)'), '');
    assert.equal(profiler.sanitizeUrl(''), '');

    const longUrl = 'https://example.com/' + 'a'.repeat(300);
    const cleaned = profiler.sanitizeUrl(longUrl);
    assert.equal(cleaned.length, 240);
    assert.ok(cleaned.startsWith('https://example.com/'));
});

test('createSessionRecorder tracks spans, marks, failures, and evicts verbose segment spans at cap', () => {
    const rec = profiler.createSessionRecorder('exp-test-1', 'player', {
        apiKey: 'secret-should-drop',
        pageUrl: 'https://novel.test/ch1?secret=1',
        fetchPace: 'natural'
    });

    const sp1 = rec.startSpan('player_tts_setup', 'Setup', { chapter: 1, authorization: 'Bearer xxx' });
    sp1.mark('health_ok');
    sp1.setMeta({ workers: 6 });
    const ended = sp1.end({ effectiveConcurrency: 6 });
    assert.equal(ended.ok, true);
    assert.equal(ended.marks.length, 1);
    assert.equal(ended.meta.workers, 6);
    assert.equal(ended.meta.authorization, undefined);

    const spFail = rec.startSpan('player_probe_chapter', 'Probe fail', { chapter: 2 });
    const failed = spFail.fail(new Error('HTTP 403'));
    // Second end call must be idempotent
    spFail.end({ extra: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'HTTP 403');

    // Fill past MAX_SPANS (4000) with verbose player_tts_segment spans
    for (let i = 0; i < 4005; i++) {
        const seg = rec.startSpan('player_tts_segment', `Seg ${i}`, { chapter: 1, segIndex: i });
        seg.end();
    }

    const exported = rec.exportData();
    assert.equal(exported.meta.apiKey, undefined);
    assert.equal(exported.meta.pageUrl, 'https://novel.test/ch1');
    assert.equal(exported.spans.length, 4000);
    assert.ok(exported.droppedSpans >= 7);
    // Important non-segment spans must survive eviction
    assert.ok(exported.spans.some((s) => s.stage === 'player_tts_setup'));
    assert.ok(exported.spans.some((s) => s.stage === 'player_probe_chapter'));
});

test('compactTraceForStorage leaves small traces unchanged and trims oversized verbose traces', () => {
    const spans = [
        { id: 'p:1', stage: 'player_tts_chapter', name: 'TTS Ch1', source: 'player', startMs: 1000, endMs: 5000, durMs: 4000, chapter: 1, ok: true, meta: {} }
    ];
    for (let i = 0; i < 200; i++) {
        spans.push({
            id: `p:seg${i}`,
            stage: 'player_tts_segment',
            name: `Seg ${i}`,
            source: 'player',
            startMs: 1000 + i * 10,
            endMs: 1000 + i * 10 + (i === 199 ? 900 : 10),
            durMs: i === 199 ? 900 : 10,
            chapter: 1,
            segIndex: i,
            ok: true,
            meta: { pad: 'x'.repeat(250) }
        });
    }
    const events = Array.from({ length: 600 }, (_, i) => ({
        ts: 1000 + i,
        stage: 'ev',
        name: `ev_${i}`,
        source: 'player',
        meta: {}
    }));
    const trace = {
        schemaVersion: 1,
        sessionId: 'exp-compact',
        startedAt: 1000,
        endedAt: 10000,
        wallMs: 9000,
        meta: { audioSec: 120, chaptersCompleted: 1 },
        spans,
        events
    };

    const untouched = profiler.compactTraceForStorage(trace, 2000000);
    assert.equal(untouched, trace);
    assert.equal(untouched.trimmedForStorage, undefined);

    const compacted = profiler.compactTraceForStorage(trace, 20000);
    assert.equal(compacted.trimmedForStorage, true);
    assert.ok(compacted.spans.some((s) => s.stage === 'player_tts_chapter'));
    const segsKept = compacted.spans.filter((s) => s.stage === 'player_tts_segment');
    assert.ok(segsKept.length <= 50);
    assert.ok(segsKept.some((s) => s.segIndex === 199), 'Slowest segment span must be preserved');
    assert.ok(compacted.events.length <= 500);
    assert.ok(compacted.droppedSpans >= 150);
    assert.ok(compacted.summary && compacted.summary.overview);
});

test('analyzeTrace Scenario A diagnoses pipeline starvation (natural pace + LLM medium reasoning + iframe fallback)', () => {
    const t0 = 100000;
    const trace = profiler.mergeTraces({
        sessionId: 'exp-starve',
        meta: {
            wallMs: 60000,
            audioSec: 300,
            chaptersCompleted: 2,
            outcome: 'ok',
            fetchPace: 'natural',
            translateConcurrency: 2,
            ttsConcurrency: 6,
            useColabGpu: true,
            useBatchApi: true,
            useBatchOpus: true,
            batchSize: 16,
            speed: 1.0,
            targetMinutes: 5
        },
        playerData: {
            spans: [
                { id: 'p:1', stage: 'player_load_config', source: 'player', startMs: t0, endMs: t0 + 100, durMs: 100, ok: true, meta: {} },
                { id: 'p:2', stage: 'player_collect_segments', source: 'player', startMs: t0 + 100, endMs: t0 + 300, durMs: 200, chapter: 1, ok: true, meta: { packedSegments: 20 } },
                { id: 'p:3', stage: 'player_tts_setup', source: 'player', startMs: t0 + 300, endMs: t0 + 1000, durMs: 700, ok: true, meta: {} },
                { id: 'p:4', stage: 'player_chapter_total', source: 'player', startMs: t0 + 1000, endMs: t0 + 48000, durMs: 47000, chapter: 1, ok: true, meta: { audioSec: 150, segCount: 20 } },
                { id: 'p:5', stage: 'player_tts_chapter', source: 'player', startMs: t0 + 1000, endMs: t0 + 8000, durMs: 7000, chapter: 1, ok: true, meta: { audioSec: 150 } },
                { id: 'p:6', stage: 'player_pace_delay', source: 'player', startMs: t0 + 1000, endMs: t0 + 4200, durMs: 3200, chapter: 2, ok: true, meta: { pace: 'natural', waitMs: 3200 } },
                { id: 'p:7', stage: 'player_wait_next_chapter', source: 'player', startMs: t0 + 8000, endMs: t0 + 47800, durMs: 39800, chapter: 2, ok: true, meta: { waitReason: 'translating' } },
                { id: 'p:8', stage: 'player_pack_next_chapter', source: 'player', startMs: t0 + 47800, endMs: t0 + 48000, durMs: 200, chapter: 2, ok: true, meta: { segCount: 20 } },
                { id: 'p:9', stage: 'player_chapter_total', source: 'player', startMs: t0 + 48000, endMs: t0 + 59500, durMs: 11500, chapter: 2, ok: true, meta: { audioSec: 150, segCount: 20 } },
                { id: 'p:10', stage: 'player_tts_chapter', source: 'player', startMs: t0 + 48000, endMs: t0 + 59500, durMs: 11500, chapter: 2, ok: true, meta: { audioSec: 150 } },
                { id: 'p:11', stage: 'player_wav_encode', source: 'player', startMs: t0 + 59500, endMs: t0 + 59900, durMs: 400, ok: true, meta: {} },
                { id: 'p:12', stage: 'player_wav_download', source: 'player', startMs: t0 + 59900, endMs: t0 + 60000, durMs: 100, ok: true, meta: {} }
            ],
            events: [
                { ts: t0 + 16500, stage: 'glossary_pre_extract_skipped', name: 'glossary_pre_extract_skipped', source: 'player', chapter: 2, meta: { reason: 'wave_lt_2' } }
            ]
        },
        backgroundData: {
            spans: [
                {
                    id: 'b:1', stage: 'bg_probe_chapter_raw', source: 'background', startMs: t0 + 4200, endMs: t0 + 16500, durMs: 12300, chapter: 2, ok: true,
                    meta: { cacheStatus: 'network_fetch', method: 'http_plus_iframe_fallback', iframeExtractMs: 11800, rawChars: 4200 }
                },
                {
                    id: 'b:2', stage: 'bg_preload_chapter', source: 'background', startMs: t0 + 16500, endMs: t0 + 47800, durMs: 31300, chapter: 2, ok: true,
                    meta: {
                        model: 'deepseek/deepseek-r1',
                        endpointOrigin: 'https://custom-llm.example.com/v1/chat/completions',
                        reasoningMode: 'medium',
                        ttfbMs: 800,
                        llmTtftMs: 18500,
                        llmReasoningWaitMs: 17500,
                        llmReasoningChars: 4200,
                        llmStreamMs: 12800,
                        outputChars: 3800,
                        rateLimitRetries: 1,
                        rateLimitWaitMs: 2000
                    }
                },
                {
                    id: 'b:3', stage: 'bg_tts_batch', source: 'background', startMs: t0 + 1100, endMs: t0 + 7500, durMs: 6400, chapter: 1, batchIndex: 0, ok: true,
                    meta: { items: 20, totalChars: 3500, serverAudioSec: 150, serverWallSec: 4.0, serverSpeedup: 37.5, totalWireBytes: 400000 }
                }
            ],
            events: []
        }
    });

    const s = trace.summary;
    assert.equal(s.criticalPath.waitNextChapter.ms, 39800);
    assert.equal(s.backgroundPipeline.probe.iframeFallbackCount, 1);
    assert.equal(s.backgroundPipeline.probe.iframeFallbackTotalMs, 11800);
    assert.equal(s.backgroundPipeline.translation.reasoningChars, 4200);
    assert.equal(s.backgroundPipeline.translation.reasoningWaitTotalMs, 17500);
    assert.equal(s.backgroundPipeline.translation.reasoningModes.medium, 1);
    assert.equal(s.backgroundPipeline.translation.rateLimitRetries, 1);
    assert.equal(s.backgroundPipeline.glossaryPreExtract.skipReasons.wave_lt_2, 1);

    assert.equal(s.bottlenecks[0].id, 'pipeline_starvation');
    assert.ok(s.bottlenecks[0].evidence.some((e) => e.includes('reasoning_effort=medium')));
    assert.ok(s.bottlenecks[0].evidence.some((e) => e.includes('Iframe fallback')));
    assert.ok(s.bottlenecks[0].suggestion.includes('non-reasoning'));
});

test('analyzeTrace Scenario B diagnoses slow TTS synthesis (1 worker + client WSOLA/Opus)', () => {
    const t0 = 200000;
    const trace = profiler.mergeTraces({
        sessionId: 'exp-slow-tts',
        meta: {
            wallMs: 50000,
            audioSec: 60,
            chaptersCompleted: 1,
            outcome: 'ok',
            effectiveEngine: 'vieneu',
            ttsConcurrency: 1,
            speed: 1.25
        },
        playerData: {
            spans: [
                { id: 'p:1', stage: 'player_chapter_total', source: 'player', startMs: t0, endMs: t0 + 49000, durMs: 49000, chapter: 1, ok: true, meta: { audioSec: 60 } },
                { id: 'p:2', stage: 'player_tts_chapter', source: 'player', startMs: t0, endMs: t0 + 49000, durMs: 49000, chapter: 1, ok: true, meta: { audioSec: 60 } },
                { id: 'p:3', stage: 'player_tts_segment', source: 'player', startMs: t0, endMs: t0 + 25000, durMs: 25000, chapter: 1, segIndex: 0, ok: true, meta: { dspMs: 7500, wsolaDspMs: 7500 } },
                { id: 'p:4', stage: 'player_tts_segment', source: 'player', startMs: t0 + 25000, endMs: t0 + 49000, durMs: 24000, chapter: 1, segIndex: 1, ok: true, meta: { dspMs: 6500, wsolaDspMs: 6500 } },
                { id: 'p:5', stage: 'player_wav_encode', source: 'player', startMs: t0 + 49000, endMs: t0 + 50000, durMs: 1000, ok: true, meta: {} }
            ]
        },
        backgroundData: {
            spans: [
                { id: 'b:1', stage: 'bg_tts_speech', source: 'background', startMs: t0, endMs: t0 + 21000, durMs: 21000, chapter: 1, segIndex: 0, ok: true, meta: { textChars: 200, totalBase64Bytes: 500000, retries: 1, retryWaitMs: 1500 } },
                { id: 'b:2', stage: 'bg_tts_speech', source: 'background', startMs: t0 + 25000, endMs: t0 + 45000, durMs: 20000, chapter: 1, segIndex: 1, ok: true, meta: { textChars: 200, totalBase64Bytes: 500000 } }
            ]
        }
    });

    const s = trace.summary;
    assert.equal(s.overview.mode, 'local_vieneu');
    assert.equal(s.ttsBreakdown.requestCount, 2);
    assert.equal(s.ttsBreakdown.clientDecodeDspMs, 14000);
    assert.equal(s.ttsBreakdown.wsolaDspMs, 14000);
    assert.equal(s.ttsBreakdown.retries, 1);
    assert.equal(s.bottlenecks[0].id, 'tts_synthesis');
    assert.ok(s.bottlenecks[0].evidence.some((e) => e.includes('WSOLA')));
});

test('analyzeTrace Scenario C avoids double counting nested CAPTCHA wait inside waitNextChapter', () => {
    const t0 = 300000;
    const trace = profiler.mergeTraces({
        sessionId: 'exp-captcha',
        meta: { wallMs: 20000, audioSec: 120, chaptersCompleted: 2, outcome: 'ok' },
        playerData: {
            spans: [
                { id: 'p:1', stage: 'player_tts_chapter', source: 'player', startMs: t0, endMs: t0 + 5000, durMs: 5000, chapter: 1, ok: true, meta: {} },
                { id: 'p:2', stage: 'player_wait_next_chapter', source: 'player', startMs: t0 + 5000, endMs: t0 + 16000, durMs: 11000, chapter: 2, ok: true, meta: {} },
                { id: 'p:3', stage: 'player_captcha_wait', source: 'player', startMs: t0 + 6000, endMs: t0 + 14000, durMs: 8000, chapter: 2, ok: true, meta: { foreground: true } },
                { id: 'p:4', stage: 'player_tts_chapter', source: 'player', startMs: t0 + 16000, endMs: t0 + 20000, durMs: 4000, chapter: 2, ok: true, meta: {} }
            ]
        }
    });

    const cp = trace.summary.criticalPath;
    assert.equal(cp.captchaWait.ms, 8000);
    assert.equal(cp.waitNextChapter.ms, 3000);
    assert.equal(cp.ttsSynthesis.ms, 9000);
    const sumMs = cp.initAndCh1.ms + cp.ttsSetup.ms + cp.iconResolve.ms + cp.ttsSynthesis.ms
        + cp.waitNextChapter.ms + cp.captchaWait.ms + cp.packNextChapter.ms + cp.finalize.ms + cp.other.ms;
    assert.equal(sumMs, 20000);
});

test('Integration: startTTSDownload merges player + background traces, persists to storage, and CLI analyzer exits 0', async () => {
    const storageData = {
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apikey: 'sk-test-123',
        model: 'google/gemini-2.5-flash',
        ttsEngine: 'vieneu',
        ttsEndpoint: 'http://127.0.0.1:8000',
        ttsDownloadSource: 'colab_gpu',
        ttsColabUrl: 'https://fast-gpu.trycloudflare.com',
        ttsColabVoice: 'Binh',
        ttsColabGpu: 'T4',
        ttsExportTranslateConcurrency: 2,
        ttsExportFetchPace: 'fast',
        ttsIconMode: 'off',
        stvDebugLog: false
    };
    const msgListeners = [];
    const connectListeners = [];
    const createdAnchorClicks = [];

    // Minimal STVB v1 stream payload (2 items)
    function makeStvbBuffer(itemCount) {
        const pcm = Buffer.from(new Int16Array(2400).fill(300).buffer);
        const hdr = Buffer.alloc(16);
        hdr.write('STVB', 0, 'ascii');
        hdr.writeUInt32LE(1, 4);
        hdr.writeUInt32LE(24000, 8);
        hdr.writeUInt32LE(itemCount, 12);
        const parts = [hdr];
        for (let i = 0; i < itemCount; i++) {
            const lb = Buffer.alloc(4);
            lb.writeUInt32LE(pcm.length, 0);
            parts.push(lb, pcm);
        }
        return Buffer.concat(parts);
    }

    const mockFetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/health')) {
            return new Response(JSON.stringify({
                status: 'ok',
                gpu_name: 'Tesla T4',
                batch_supported: true,
                batch_max_size: 16,
                batch_codecs: ['pcm'],
                model_dtype: 'float16',
                max_streams: 6
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.endsWith('/v1/workers/mode')) {
            return new Response(JSON.stringify({ ok: true, max_streams: 6, active_workers: 6 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (u.endsWith('/v1/audio/batch')) {
            return new Response(makeStvbBuffer(1), {
                status: 200,
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'X-Batch-Audio-Sec': '35.0',
                    'X-Batch-Wall-Sec': '1.2',
                    'X-Batch-Speedup': '29.2',
                    'X-Batch-Dtype': 'float16',
                    'X-Batch-Codec': 'pcm'
                }
            });
        }
        if (u.includes('example.com/ch2')) {
            return new Response('<html><body><div id="content">Chương 2</div></body></html>', {
                status: 200,
                headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
        }
        if (u.includes('openrouter.ai')) {
            const sse = [
                'data: {"choices":[{"delta":{"content":"Chương 2: Tiếp theo.\\nĐây là nội dung chương hai."}}]}\n\n',
                'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":30}}\n\n',
                'data: [DONE]\n\n'
            ].join('');
            return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('Not found', { status: 404 });
    };

    const bgSandbox = {
        globalThis: {},
        importScripts: () => {},
        fetch: mockFetch,
        Response,
        Headers,
        Request,
        AbortController,
        AbortSignal,
        btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
        atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
        Uint8Array,
        ArrayBuffer,
        DataView,
        Buffer,
        Map,
        Set,
        Promise,
        Error,
        Object,
        Array,
        Number,
        String,
        Math,
        URL,
        URLSearchParams,
        TextDecoder,
        TextEncoder,
        performance,
        console,
        setTimeout: (fn, ms, ...args) => {
            const h = setTimeout(fn, ms, ...args);
            if (h && typeof h.unref === 'function') h.unref();
            return h;
        },
        clearTimeout,
        setInterval: (fn, ms, ...args) => {
            const h = setInterval(fn, ms, ...args);
            if (h && typeof h.unref === 'function') h.unref();
            return h;
        },
        clearInterval,
        STV_ExportProfiler: profiler,
        STV_UrlValidator: {
            isValidUrl: () => true,
            isSafePreloadTarget: (sender, target) => ({ valid: true, resolvedUrl: target })
        },
        STV_GlossaryUtils: {
            findMatchingGlossaryTerms: () => ({}),
            buildTranslationPromptPayload: (txt) => ({ finalSystemPrompt: 'Translate', userMessage: txt }),
            saveGlossaryFromFullText: async () => ({ activeProfile: 'Default', newTerms: {}, skippedTerms: [], updated: false, existingGlossary: {} }),
            extractGlossaryTermsFromFullText: () => ({})
        },
        chrome: {
            runtime: {
                lastError: null,
                onMessage: { addListener: (fn) => msgListeners.push(fn) },
                onConnect: { addListener: (fn) => connectListeners.push(fn) },
                getPlatformInfo: (cb) => cb && cb({ os: 'win' })
            },
            tabs: { onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
            commands: { onCommand: { addListener: () => {} } },
            scripting: {
                executeScript: async () => ([{
                    result: {
                        ok: true,
                        chunks: ['第二章 内容'],
                        nextUrl: null,
                        pendingNextUrl: null
                    }
                }])
            },
            storage: {
                local: {
                    setAccessLevel: () => {},
                    get(keys, cb) {
                        const res = {};
                        const list = Array.isArray(keys) ? keys : [keys];
                        for (const k of list) {
                            if (Object.prototype.hasOwnProperty.call(storageData, k)) res[k] = storageData[k];
                        }
                        if (typeof cb === 'function') {
                            cb(res);
                            return;
                        }
                        return Promise.resolve(res);
                    },
                    set(obj, cb) {
                        Object.assign(storageData, obj);
                        if (typeof cb === 'function') {
                            cb();
                            return;
                        }
                        return Promise.resolve();
                    },
                    remove(keys, cb) {
                        const list = Array.isArray(keys) ? keys : [keys];
                        for (const k of list) delete storageData[k];
                        if (typeof cb === 'function') {
                            cb();
                            return;
                        }
                        return Promise.resolve();
                    }
                }
            }
        }
    };
    bgSandbox.globalThis = bgSandbox;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), bgSandbox);

    const makePortPair = (name) => {
        const bgMsg = [];
        const bgDisc = [];
        const pMsg = [];
        const pDisc = [];
        const bgPort = {
            name,
            sender: { tab: { id: 1, url: 'https://example.com/ch1' } },
            onMessage: { addListener: (fn) => bgMsg.push(fn) },
            onDisconnect: { addListener: (fn) => bgDisc.push(fn) },
            postMessage: (m) => queueMicrotask(() => pMsg.forEach((fn) => fn(m))),
            disconnect: () => queueMicrotask(() => pDisc.forEach((fn) => fn()))
        };
        const playerPort = {
            name,
            onMessage: { addListener: (fn) => pMsg.push(fn) },
            onDisconnect: { addListener: (fn) => pDisc.forEach(fn) },
            postMessage: (m) => queueMicrotask(() => bgMsg.forEach((fn) => fn(m))),
            disconnect: () => queueMicrotask(() => bgDisc.forEach((fn) => fn()))
        };
        connectListeners.forEach((fn) => fn(bgPort));
        return playerPort;
    };

    const makeEl = (tag) => ({
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        getAttribute() { return ''; },
        appendChild() {},
        append() {},
        remove() {},
        click() { createdAnchorClicks.push(this.download); },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {}
    });

    const lineEls = [
        {
            textContent: 'Chương 1: Mở đầu. Đây là đoạn mở đầu ngắn gọn.',
            innerText: 'Chương 1: Mở đầu. Đây là đoạn mở đầu ngắn gọn.',
            scrollIntoView() {},
            classList: { contains: (c) => c === 'stv-line', add() {}, remove() {} }
        }
    ];
    const doc = {
        title: 'STV Novel - Ch.1',
        head: { appendChild() {} },
        body: { appendChild() {}, querySelectorAll: (sel) => (sel && sel.includes('.stv-line') ? lineEls : []) },
        documentElement: { appendChild() {} },
        contains: () => true,
        addEventListener() {},
        removeEventListener() {},
        getElementById: (id) => (id === 'stv-tts-root' ? { shadowRoot: { innerHTML: '', append() {} } } : null),
        querySelectorAll: (sel) => (sel && sel.includes('.stv-line') ? lineEls : []),
        createElement: makeEl
    };

    const playerSandbox = {
        window: undefined,
        globalThis: {},
        document: doc,
        location: { href: 'https://example.com/ch1' },
        URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
        atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
        Blob,
        Float32Array,
        Int16Array,
        Uint8Array,
        ArrayBuffer,
        DataView,
        Math,
        Number,
        String,
        Array,
        Set,
        Map,
        Promise,
        Error,
        performance,
        CustomEvent: function CustomEvent(type, init = {}) { this.type = type; this.detail = init.detail; },
        setTimeout: (fn, ms, ...args) => {
            const h = setTimeout(fn, ms, ...args);
            if (h && typeof h.unref === 'function') h.unref();
            return h;
        },
        clearTimeout,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
        STV_findNextChapterUrl: (_doc, url) => (String(url).includes('ch1') ? 'https://example.com/ch2' : null),
        chrome: {
            runtime: {
                id: 'test-ext-id',
                lastError: null,
                sendMessage(msg, cb) {
                    const sender = { tab: { id: 1, url: 'https://example.com/ch1' } };
                    for (const listener of msgListeners) {
                        let asyncResp = false;
                        const handled = listener(msg, sender, (resp) => {
                            asyncResp = true;
                            if (typeof cb === 'function') queueMicrotask(() => cb(resp));
                        });
                        if (handled === true || asyncResp) return;
                    }
                    if (typeof cb === 'function') cb({ ok: true });
                },
                connect({ name }) {
                    return makePortPair(name);
                }
            }
        }
    };
    playerSandbox.window = playerSandbox;
    playerSandbox.globalThis = playerSandbox;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'export-profiler.js'), 'utf8'), playerSandbox);
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'tts-player.js'), 'utf8'), playerSandbox);

    const dlRes = await playerSandbox.STV_TTSController.startDownload({
        downloadMinutes: 1,
        exportFetchPace: 'fast'
    });
    assert.equal(dlRes.ok, true, `Expected export ok, got ${JSON.stringify(dlRes)}`);
    assert.equal(dlRes.chapters, 2);
    assert.equal(createdAnchorClicks.length, 1);

    const trace = playerSandbox.STV_getLastExportTrace();
    assert.ok(trace && trace.sessionId, 'Merged trace should be available');
    assert.ok(trace.spans.some((s) => s.source === 'player' && s.stage === 'player_tts_batch'));
    assert.ok(trace.spans.some((s) => s.source === 'background' && s.stage === 'bg_tts_batch'));
    assert.ok(trace.spans.some((s) => s.source === 'background' && s.stage === 'bg_probe_chapter_raw'));
    assert.ok(trace.spans.some((s) => s.source === 'background' && s.stage === 'bg_preload_chapter'));
    assert.ok(storageData.stv_last_export_trace, 'Trace should be persisted in chrome.storage.local');

    const reportStr = playerSandbox.STV_printLastExportReport({ includeTimeline: true });
    assert.ok(reportStr.includes('CRITICAL PATH'));
    assert.ok(reportStr.includes('TOP BOTTLENECKS'));

    // Verify get_last_export_trace message handler
    const queriedTrace = await new Promise((resolve) => {
        playerSandbox.chrome.runtime.sendMessage({ action: 'get_last_export_trace' }, resolve);
    });
    assert.equal(queriedTrace.ok, true);
    assert.equal(queriedTrace.trace.sessionId, trace.sessionId);

    // Run CLI analyzer on temp JSON file
    const tmpFile = path.join(os.tmpdir(), `stv-export-trace-test-${Date.now()}.json`);
    try {
        fs.writeFileSync(tmpFile, JSON.stringify(trace, null, 2), 'utf8');
        const cliText = execFileSync(process.execPath, [
            path.join(ROOT, 'scripts', 'analyze-export-log.js'),
            tmpFile,
            '--timeline'
        ], { encoding: 'utf8' });
        assert.ok(cliText.includes('STV EXPORT PERFORMANCE & BOTTLENECK REPORT'));
        assert.ok(cliText.includes('CRITICAL PATH'));
        assert.ok(cliText.includes('TIMELINE'));

        const cliJson = execFileSync(process.execPath, [
            path.join(ROOT, 'scripts', 'analyze-export-log.js'),
            tmpFile,
            '--json'
        ], { encoding: 'utf8' });
        const parsedJson = JSON.parse(cliJson);
        assert.equal(parsedJson.summary.overview.chaptersCompleted, 2);

        const cliMd = execFileSync(process.execPath, [
            path.join(ROOT, 'scripts', 'analyze-export-log.js'),
            tmpFile,
            '--md'
        ], { encoding: 'utf8' });
        assert.ok(cliMd.includes('# STV Export Performance & Bottleneck Report'));
    } finally {
        if (fs.existsSync(tmpFile)) {
            fs.unlinkSync(tmpFile);
        }
    }
});
