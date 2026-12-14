#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const vsix = process.argv[2] || `sufficit-vscode-symposium-${manifest.version}.vsix`;

if (!existsSync(vsix)) {
    console.error(`✗ VSIX not found: ${vsix}`);
    process.exit(1);
}

const entries = execFileSync("unzip", ["-Z1", vsix], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);

const manuals = [
    "extension/docs/manuals/en/compression.md",
    "extension/docs/manuals/en/openai-history.md",
    "extension/docs/manuals/pt-br/compression.md",
    "extension/docs/manuals/pt-br/openai-history.md",
];

const exact = new Set([
    ...manuals,
    "extension.vsixmanifest",
    "[Content_Types].xml",
    "extension/package.json",
    "extension/readme.md",
    "extension/LICENSE.txt",
    "extension/VERSION.md",
    "extension/out/extension.js",
    "extension/out/ui/webview.bundle.js",
    "extension/out/ui/webview.css",
    "extension/out/pwa/app.js",
    "extension/out/pwa/webview.css",
    "extension/out/pwa/sw.js",
    "extension/out/pwa/manifest.webmanifest",
    "extension/out/pwa/icon.svg",
    "extension/node_modules/ws/LICENSE",
    "extension/node_modules/ws/README.md",
    "extension/node_modules/ws/browser.js",
    "extension/node_modules/ws/index.js",
    "extension/node_modules/ws/package.json",
    "extension/node_modules/ws/wrapper.mjs",
    "extension/node_modules/ws/lib/buffer-util.js",
    "extension/node_modules/ws/lib/constants.js",
    "extension/node_modules/ws/lib/event-target.js",
    "extension/node_modules/ws/lib/extension.js",
    "extension/node_modules/ws/lib/limiter.js",
    "extension/node_modules/ws/lib/permessage-deflate.js",
    "extension/node_modules/ws/lib/receiver.js",
    "extension/node_modules/ws/lib/sender.js",
    "extension/node_modules/ws/lib/stream.js",
    "extension/node_modules/ws/lib/subprotocol.js",
    "extension/node_modules/ws/lib/validation.js",
    "extension/node_modules/ws/lib/websocket-server.js",
    "extension/node_modules/ws/lib/websocket.js",
]);

const unexpected = entries.filter(
    (entry) => !exact.has(entry) && !entry.startsWith("extension/media/"),
);
const required = [
    ...manuals,
    "extension/package.json",
    "extension/out/extension.js",
    "extension/out/ui/webview.bundle.js",
    "extension/out/ui/webview.css",
    "extension/out/pwa/app.js",
];
const missing = required.filter((entry) => !entries.includes(entry));
const forbidden = entries.filter(
    (entry) => /\.(?:ts|old|bak|orig)$/i.test(entry) || entry.includes("voice-ptbr"),
);

const failures = [];
for (const entry of unexpected) failures.push(`unexpected packaged path: ${entry}`);
for (const entry of missing) failures.push(`required packaged path is missing: ${entry}`);
for (const entry of forbidden) failures.push(`forbidden packaged path: ${entry}`);

const budgets = new Map([
    // Codex/Astra activity normalization (reasoning summaries, correlated tool
    // results, file details and turn timing) brought the host bundle to 843.8
    // KiB; jev between-turns context pruning (scorer client, pair extraction
    // and prune strategy) pushes it to 856.8 KiB. Recent-history recovery
    // adds under 0.1 KiB. The Genius CLI adapter adds native session
    // discovery, streaming and process lifecycle; its verified host bundle
    // is 873.3 KiB. The Genius tool activity summaries bring it to 881.9 KiB;
    // retain the 1 MiB archive cap. Genius task synchronization adds a small
    // confirmed-result projection; the measured host bundle is 887.47 KiB.
    // Genius transcript history (sessions show paging + part mapping) brings
    // it to 889.06 KiB. Hub error classification (typed request-failure
    // payloads, reconnect notices in task/memory tool results and the task
    // list UI) brings it to 892.81 KiB.
    // Retry reconciliation integrated from PR #79 measures 894.62 KiB.
    // Retain a bounded 895 KiB host budget and the existing 1 MiB archive cap.
    // Voice dictation backend routing (activate the installed speech provider,
    // disable the built-in chat STT backend around the start command and
    // restore every dictation.enabled layer) measures 895.58 KiB.
    // Async persistence, bounded cache and worker parsing measure 927374 bytes
    // (905.64 KiB). Keep a tight 906 KiB budget; archive cap is unchanged.
    // Main consolidation (voice bridge + retry reconciliation) and Markdown
    // artifact previews measure 931904 bytes (910.06 KiB). Keep a bounded
    // 912 KiB host budget; retain the existing 1 MiB archive cap.
    // In-memory loopback MCP server that gives the Claude, Codex and Copilot CLIs
    // `read_session` measures 937374 bytes (915.40 KiB). Keep a bounded 916 KiB
    // host budget; retain the existing 1 MiB archive cap.
    // Debounced session index persistence (write coalescing, identical-write
    // skip, flush on delete/dispose and background reconcile persistence)
    // measures 938303 bytes (916.31 KiB). Keep a bounded 917 KiB host budget;
    // retain the existing 1 MiB archive cap.
    // Bulk chat actions (#57): multi-select sessions-bulk handler + shared
    // cascade expander measure 917.8 KiB. Keep a bounded 919 KiB host budget;
    // retain the existing 1 MiB archive cap.
    // Startup dedupe single-flight plus auth identity single-flight (issue #40
    // phase 8) measure 941550 bytes (919.48 KiB) on top of the above. Keep a
    // bounded 920 KiB host budget; retain the existing 1 MiB archive cap.
    // Session-read instrumentation (issue #40 phase 1) measures 942286 bytes
    // (920.2 KiB); keep a bounded 921 KiB host budget; archive cap unchanged.
    // Issue #40 chat-surface extraction and startup-perf slices measure
    // 922.50 KB (about 944640 bytes). Keep a bounded 923 KiB host budget;
    // archive cap unchanged.
    // Targeted session index invalidation with coalesced rescans (issue #40
    // phase 7) measures 946471 bytes (924.29 KiB). Keep a bounded 925 KiB
    // host budget; archive cap unchanged.
    // The phase 7 watcher and activation wiring measure 949796 bytes in PR CI.
    // The 928 KiB bound covers that measured bundle, and the archive stays at 1 MiB.
    // Retry dedup and disk-full/quota classification (diskErrors) measure
    // 951431 bytes (929.13 KiB) in main CI. Keep a bounded 930 KiB host
    // budget; archive cap unchanged.
    // Codex audio history recovery measures 954894 bytes in the extension
    // and 339177 bytes in the webview. The 1 MiB archive cap is unchanged.
    // Same-session recovery adds the confirmed revert and controller rehydration.
    // Remote Access postMessage rendering and stale chat surface disposal
    // measure 959794 bytes (937.30 KiB). Keep a bounded 938 KiB host budget;
    // archive cap unchanged.
    // Missing-argument errors for write_file/edit_file (received keys, shell
    // fallback hint) measure 960560 bytes (938.05 KiB). Keep a bounded 939 KiB
    // host budget; archive cap unchanged.
    // Explicit Sufficit authentication failures (refresh outcome, session
    // notices, native re-authorization, relay reason) measure 963923 bytes
    // (941.33 KiB). Keep a bounded 942 KiB host budget; archive cap unchanged.
    // Dictation start deadlines (bounded onSpeech activation wait, bounded start
    // command, guaranteed dictation toggle restore) measure 965107 bytes
    // (942.49 KiB). Keep a bounded 943 KiB host budget; archive cap unchanged.
    // Voice outcome logging, the onSpeech activation step of the voice
    // diagnostic and the command deadlines for the agent's open_url tool and
    // the HTTP bridge measure 967325 bytes (944.65 KiB). Keep a bounded
    // 945 KiB host budget; archive cap unchanged.
    // Per-command delegated access for Genius and the Codex MCP relay bring
    // the host to 971969 bytes (949.19 KiB). The archive cap stays at 1 MiB.
    // Claude reaching the Sufficit MCPs through the shared loopback relay (current
    // Identity token per request, 401 refresh-and-retry, per-session routes)
    // measures 973888 bytes (951.06 KiB). Keep a bounded 952 KiB host budget;
    // archive cap unchanged.
    ["extension/out/extension.js", 952 * 1024],
    // Updating completed Codex searches in place brings the webview to 340119 bytes.
    // The session trouble panel (sessionHealth*, EN/pt-BR strings) brought it to
    // 347697 bytes. Since 2026-12-04 the bundle also drops whitespace
    // (--minify-whitespace, identifiers kept readable): ~281 KiB. The budget is
    // lowered to 288 KiB so the 68 KiB saved is not silently spent.
    ["extension/out/ui/webview.bundle.js", 288 * 1024],
    ["extension/out/ui/webview.css", 120 * 1024],
]);
for (const [entry, budget] of budgets) {
    if (!entries.includes(entry)) continue;
    const bytes = execFileSync("unzip", ["-p", vsix, entry]).length;
    if (bytes > budget) failures.push(`${entry} is ${bytes} bytes (budget ${budget})`);
}

const archiveBudget = 1024 * 1024;
const archiveBytes = statSync(vsix).size;
if (archiveBytes > archiveBudget) {
    failures.push(`${vsix} is ${archiveBytes} bytes (budget ${archiveBudget})`);
}

if (failures.length) {
    console.error(`✗ VSIX guardrails found ${failures.length} issue(s):`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
}

console.log(`✓ VSIX allowlist passed: ${entries.length} files, ${archiveBytes} bytes`);
