#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const profiler = require('../export-profiler.js');

function printHelp() {
    const text = [
        'Usage: node scripts/analyze-export-log.js [file-or-dir] [options]',
        '',
        'Analyze an STV audio export trace (stv-export-trace-*.json) and rank bottlenecks.',
        'If [file-or-dir] is omitted, searches CWD and ~/Downloads for the newest stv-export-trace-*.json.',
        '',
        'Options:',
        '  --timeline       Include ASCII overlap timeline',
        '  --slowest <N>    Show top N slowest operations (default: 10)',
        '  --json           Output analyzed summary as JSON',
        '  --md             Output report formatted in Markdown',
        '  -h, --help       Show this help message'
    ].join('\n');
    process.stdout.write(text + '\n');
}

function parseArgs(argv) {
    const opts = {
        targetPath: '',
        timeline: false,
        slowest: 10,
        json: false,
        md: false,
        help: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else if (arg === '--timeline') {
            opts.timeline = true;
        } else if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--md') {
            opts.md = true;
        } else if (arg === '--slowest') {
            const next = argv[i + 1];
            if (next !== undefined) {
                const n = parseInt(next, 10);
                if (Number.isFinite(n) && n > 0) opts.slowest = n;
                i += 1;
            }
        } else if (arg.startsWith('--slowest=')) {
            const n = parseInt(arg.slice('--slowest='.length), 10);
            if (Number.isFinite(n) && n > 0) opts.slowest = n;
        } else if (!arg.startsWith('-') && !opts.targetPath) {
            opts.targetPath = arg;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    return opts;
}

function findNewestTraceInDir(dirPath) {
    try {
        if (!dirPath || !fs.existsSync(dirPath)) return null;
        const stat = fs.statSync(dirPath);
        if (!stat.isDirectory()) return null;
        const candidates = [];
        for (const name of fs.readdirSync(dirPath)) {
            if (!/^stv-export-trace-.*\.json$/i.test(name)) continue;
            const full = path.join(dirPath, name);
            try {
                const st = fs.statSync(full);
                if (st.isFile()) {
                    candidates.push({ full, mtimeMs: st.mtimeMs });
                }
            } catch {}
        }
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return candidates[0]?.full || null;
    } catch {
        return null;
    }
}

function resolveTraceFile(targetPath) {
    if (targetPath) {
        const abs = path.resolve(targetPath);
        if (!fs.existsSync(abs)) {
            throw new Error(`Trace path not found: ${abs}`);
        }
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
            const newest = findNewestTraceInDir(abs);
            if (!newest) {
                throw new Error(`No stv-export-trace-*.json found in directory: ${abs}`);
            }
            return newest;
        }
        return abs;
    }

    const searchDirs = [process.cwd(), path.join(os.homedir(), 'Downloads')];
    const found = [];
    for (const dir of searchDirs) {
        const candidate = findNewestTraceInDir(dir);
        if (candidate) {
            try {
                found.push({ full: candidate, mtimeMs: fs.statSync(candidate).mtimeMs });
            } catch {}
        }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (found.length === 0) {
        throw new Error(`No stv-export-trace-*.json found in CWD or ${path.join(os.homedir(), 'Downloads')}. Pass a file path explicitly.`);
    }
    return found[0].full;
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

function formatMarkdownReport(trace, filePath, { slowestLimit = 10, includeTimeline = false } = {}) {
    const summary = trace.summary || profiler.analyzeTrace(trace);
    const ov = summary.overview;
    const cp = summary.criticalPath;
    const bg = summary.backgroundPipeline;
    const tts = summary.ttsBreakdown;
    const lines = [];

    lines.push('# STV Export Performance & Bottleneck Report');
    lines.push('');
    lines.push(`- **File**: \`${path.basename(filePath)}\``);
    lines.push(`- **Session**: \`${trace.sessionId || 'unknown'}\` (${ov.outcome}${ov.earlyStopReason ? ` — ${ov.earlyStopReason}` : ''})`);
    lines.push(`- **Audio / Wall**: ${fmtSec(ov.audioSec * 1000)} audio in **${fmtSec(ov.wallMs)}** (${ov.effectiveSpeedup}x realtime, RTF ${ov.rtf})`);
    lines.push(`- **Chapters / Target**: ${ov.chaptersCompleted} chapters / ${ov.targetMinutes}m | **Mode**: \`${ov.mode}\``);
    lines.push(`- **Config**: pace=\`${ov.fetchPace}\`, translateConc=${ov.translateConcurrency}, ttsWorkers=${ov.ttsConcurrency}, batch=${ov.batchSize || '-'}, speed=${ov.speed}x`);
    if (ov.gpuName || ov.model) {
        lines.push(`- **Runtime**: GPU=\`${ov.gpuName || '-'}\` (${ov.modelDtype || '-'}) | Model=\`${ov.model || '-'}\` | API=\`${ov.endpointOrigin || '-'}\``);
    }
    if (ov.error) {
        lines.push(`- **Error**: \`${ov.error}\``);
    }

    lines.push('');
    lines.push('## 1. Critical Path');
    lines.push('');
    lines.push('| Stage | Share | Duration |');
    lines.push('| --- | ---: | ---: |');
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
    for (const [label, b] of cpRows) {
        if (!b || (b.ms <= 0 && b.pct <= 0)) continue;
        lines.push(`| ${label} | ${b.pct}% | ${fmtSec(b.ms)} |`);
    }

    lines.push('');
    lines.push('## 2. Top Bottlenecks');
    lines.push('');
    if (summary.bottlenecks.length === 0) {
        lines.push('_No bottleneck signals detected._');
    } else {
        for (const b of summary.bottlenecks) {
            lines.push(`### #${b.rank}. ${b.title} (${b.sharePct}% — ${fmtSec(b.durationMs)})`);
            for (const ev of b.evidence) {
                lines.push(`- ${ev}`);
            }
            lines.push(`- **Suggestion**: ${b.suggestion}`);
            lines.push('');
        }
    }

    lines.push('## 3. Background Pipeline & LLM API');
    lines.push('');
    lines.push(`- **Pace Delays**: ${bg.paceDelays.count}x, total ${fmtSec(bg.paceDelays.totalMs)}, avg ${fmtSec(bg.paceDelays.avgMs)}, max ${fmtSec(bg.paceDelays.maxMs)}`);
    lines.push(`- **Probe Raw**: ${bg.probe.count}x, total ${fmtSec(bg.probe.totalMs)}, avg ${fmtSec(bg.probe.avgMs)}, p95 ${fmtSec(bg.probe.p95Ms)}, iframeFallback=${bg.probe.iframeFallbackCount} (${fmtSec(bg.probe.iframeFallbackTotalMs)})`);
    lines.push(`- **Glossary Pre-Extract**: ${bg.glossaryPreExtract.count}x (skipped ${bg.glossaryPreExtract.skippedCount}), total ${fmtSec(bg.glossaryPreExtract.totalMs)}, termsAdded=${bg.glossaryPreExtract.addedTermsTotal}`);
    lines.push(`- **LLM Translate**: ${bg.translation.count}x, avg ${fmtSec(bg.translation.avgMs)}, p95 ${fmtSec(bg.translation.p95Ms)}, ttfbAvg ${fmtSec(bg.translation.ttfbAvgMs)}, ttftAvg ${fmtSec(bg.translation.ttftAvgMs)}, speed=${bg.translation.charsPerSec} chars/s`);
    lines.push(`- **LLM Reasoning**: waitTotal ${fmtSec(bg.translation.reasoningWaitTotalMs)} (avg ${fmtSec(bg.translation.reasoningWaitAvgMs)}), chars=${bg.translation.reasoningChars}, modes=\`${JSON.stringify(bg.translation.reasoningModes)}\`, fallbacks=${bg.translation.reasoningFallbackCount}`);
    lines.push(`- **Pipeline Overlap**: overlapped=${fmtSec(bg.translation.overlappedWorkMs)}, exposedStall=${fmtSec(bg.translation.exposedStallMs)}, rateLimitRetries=${bg.translation.rateLimitRetries}`);

    lines.push('');
    lines.push('## 4. TTS Synthesis & Client DSP');
    lines.push('');
    lines.push(`- **Requests**: ${tts.requestCount} (${tts.totalItems} items, ${tts.totalChars} chars), fgWall=${fmtSec(tts.foregroundWallMs)}, sumReq=${fmtSec(tts.sumRequestWallMs)} (${tts.concurrencyEfficiency}x parallel)`);
    lines.push(`- **Latency**: p50=${fmtSec(tts.p50ReqMs)}, p95=${fmtSec(tts.p95ReqMs)}, max=${fmtSec(tts.maxReqMs)}, serverSpeedup=${tts.avgServerSpeedup}x`);
    lines.push(`- **Breakdown**: serverWall=${fmtSec(tts.serverWallMs)}, network=${fmtSec(tts.networkOverheadMs)}, clientDecodeDsp=${fmtSec(tts.clientDecodeDspMs)} (opus=${fmtSec(tts.opusDecodeMs)}, wsola=${fmtSec(tts.wsolaDspMs)}), base64=${fmtSec(tts.base64EncodeMs)}`);
    lines.push(`- **Reliability**: ${(tts.bytesTransferred / (1024 * 1024)).toFixed(2)} MB, disconnects=${tts.disconnects}, retries=${tts.retries} (wait=${fmtSec(tts.retryWaitMs)})`);

    if (summary.chapters.length > 0) {
        lines.push('');
        lines.push('## 5. Per-Chapter Breakdown');
        lines.push('');
        lines.push('| Ch | Audio | Probe | Translate | Wait | TTS | SrvSpd | Method / WaitReason |');
        lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
        for (const ch of summary.chapters) {
            const note = [ch.probeMethod, ch.waitReason ? `wait:${ch.waitReason}` : ''].filter(Boolean).join(' ');
            lines.push(`| ${ch.chapter} | ${fmtSec(ch.audioSec * 1000)} | ${fmtSec(ch.probeMs)} | ${fmtSec(ch.translateMs)} | ${fmtSec(ch.waitNextChapterMs)} | ${fmtSec(ch.ttsWallMs)} | ${ch.ttsSpeedup || 0}x | ${note || '-'} |`);
        }
    }

    const topSlowest = summary.slowestSpans.slice(0, Math.max(1, slowestLimit));
    if (topSlowest.length > 0) {
        lines.push('');
        lines.push(`## 6. Slowest Operations (Top ${topSlowest.length})`);
        lines.push('');
        lines.push('| # | Duration | Source | Stage | Location | Status |');
        lines.push('| ---: | ---: | --- | --- | --- | --- |');
        for (let i = 0; i < topSlowest.length; i++) {
            const sp = topSlowest[i];
            const loc = [
                sp.chapter ? `ch${sp.chapter}` : '',
                sp.batchIndex !== null && sp.batchIndex !== undefined ? `b${sp.batchIndex}` : '',
                sp.segIndex !== null && sp.segIndex !== undefined ? `s${sp.segIndex}` : ''
            ].filter(Boolean).join('.');
            lines.push(`| ${i + 1} | ${fmtSec(sp.durMs)} | ${sp.source} | \`${sp.stage}\` | ${loc || '-'} | ${sp.ok ? 'ok' : `err: ${sp.error}`} |`);
        }
    }

    if (includeTimeline) {
        lines.push('');
        lines.push('## 7. Timeline');
        lines.push('');
        lines.push('```text');
        lines.push(profiler.formatTimelineAscii(trace));
        lines.push('```');
    }

    return lines.join('\n');
}

function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        printHelp();
        process.exit(1);
    }

    if (opts.help) {
        printHelp();
        process.exit(0);
    }

    let filePath;
    let rawJson;
    let trace;
    try {
        filePath = resolveTraceFile(opts.targetPath);
        rawJson = fs.readFileSync(filePath, 'utf8');
        trace = JSON.parse(rawJson);
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exit(1);
    }

    const analyzed = profiler.analyzeTrace(trace);
    const enrichedTrace = { ...trace, summary: analyzed };

    if (opts.json) {
        process.stdout.write(JSON.stringify({ file: filePath, summary: analyzed }, null, 2) + '\n');
        return;
    }

    if (opts.md) {
        process.stdout.write(formatMarkdownReport(enrichedTrace, filePath, {
            slowestLimit: opts.slowest,
            includeTimeline: opts.timeline
        }) + '\n');
        return;
    }

    process.stdout.write(`File: ${filePath}\n`);
    process.stdout.write(profiler.formatReportText(enrichedTrace, {
        slowestLimit: opts.slowest,
        includeTimeline: opts.timeline
    }) + '\n');
}

main();
