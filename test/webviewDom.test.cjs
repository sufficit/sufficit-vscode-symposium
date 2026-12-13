const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { JSDOM, VirtualConsole } = require("jsdom");

const bundle = readFileSync(resolve(__dirname, "../out/ui/webview.bundle.js"), "utf8");
const chatHtmlSource = readFileSync(resolve(__dirname, "../src/ui/chatHtml.ts"), "utf8");
const markupMatch = chatHtmlSource.match(
    /export function chatBodyMarkup\(version\?: string\): string \{\s*return \/\* html \*\/ `([\s\S]*?)`;\n\}/,
);
if (!markupMatch) {
    throw new Error("chatBodyMarkup fixture could not be loaded");
}
// Strip the `${version ? ... : ""}` boot-version interpolation — this fixture
// renders raw source text, not evaluated JS, so it can't resolve it anyway.
const chatBodyMarkup = markupMatch[1].replace(/\$\{version[^}]*\}/, "");

function createHarness(initialState = {}) {
    const sent = [];
    const state = { ...initialState };
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error) => {
        throw error;
    });
    const dom = new JSDOM(`<!doctype html><html><body>${chatBodyMarkup}</body></html>`, {
        pretendToBeVisual: true,
        runScripts: "outside-only",
        url: "https://symposium.test/",
        virtualConsole,
    });
    const window = dom.window;
    window.acquireVsCodeApi = () => ({
        postMessage(message) {
            sent.push(message);
        },
        getState() {
            return state;
        },
        setState(next) {
            Object.assign(state, next);
            return next;
        },
    });
    window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    window.IntersectionObserver = window.ResizeObserver;
    window.matchMedia = () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
    });
    window.navigator.clipboard = { writeText: async () => {} };
    window.CSS = { escape: (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };
    window.eval(bundle);

    return {
        dom,
        sent,
        state,
        document: window.document,
        deliver(data) {
            window.dispatchEvent(new window.MessageEvent("message", { data }));
        },
    };
}

function meta(sessionId, model, extra = {}) {
    return {
        type: "meta",
        sessionId,
        backend: "codex",
        backendName: "Codex",
        title: `Session ${sessionId}`,
        models: ["sol", "luna"],
        modelLabels: { sol: "Sol", luna: "Luna" },
        modelDefault: "luna",
        sessionModel: model,
        resumed: true,
        reasoningLevels: ["default", "high"],
        reasoningDefault: "high",
        ...extra,
    };
}

test("paste with no clipboard data asks the host to read the OS clipboard", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));

    // Linux/Wayland: Chromium fires paste with an empty item list (and often
    // no clipboardData at all) for image-only clipboards. The composer must
    // hand the request to the extension host instead of dropping it silently.
    harness.document.dispatchEvent(
        new harness.dom.window.Event("paste", { bubbles: true, cancelable: true }),
    );

    const fallback = harness.sent.findLast((message) => message.type === "paste-image-fallback");
    assert.ok(fallback, "expected a paste-image-fallback message");
    harness.dom.window.close();
});

test("webview DOM restores composer text and attachments independently per session", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({ type: "set-input", text: "draft alpha" });
    harness.deliver({
        type: "attachments-picked",
        files: [{ path: "/tmp/alpha.png", name: "alpha.png" }],
    });

    harness.deliver(meta("beta", "sol"));
    assert.equal(harness.document.querySelector("#input").value, "");
    assert.equal(harness.document.querySelectorAll("#chips .chip").length, 0);
    harness.deliver({ type: "set-input", text: "draft beta" });

    harness.deliver(meta("alpha", "luna"));
    assert.equal(harness.document.querySelector("#input").value, "draft alpha");
    assert.match(harness.document.querySelector("#chips").textContent, /alpha\.png/);
    assert.equal(harness.state.composerDrafts["codex::beta"].text, "draft beta");
    harness.dom.window.close();
});

test("webview DOM renders the effective model and removes sessions absent from host state", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    assert.equal(harness.document.querySelector("#modelPicker .lbl").textContent, "Luna");

    harness.deliver({
        type: "sessions",
        items: [
            { sessionId: "alpha", backend: "codex", title: "Alpha", status: "working" },
            { sessionId: "beta", backend: "claude", title: "Beta", status: "idle" },
        ],
    });
    assert.equal(harness.document.querySelectorAll(".sessionItem").length, 2);
    assert.match(
        harness.document.querySelector(".sessionItem[aria-selected='true']").textContent,
        /Alpha/,
    );

    harness.deliver({
        type: "sessions",
        items: [{ sessionId: "beta", backend: "claude", title: "Beta", status: "idle" }],
    });
    assert.equal(harness.document.querySelectorAll(".sessionItem").length, 1);
    assert.doesNotMatch(harness.document.querySelector("#sessionsList").textContent, /Alpha/);
    harness.dom.window.close();
});

test("routed effective model does not replace the preset selected for the next request", () => {
    const harness = createHarness();
    harness.deliver(
        meta("alpha", "preset-development", {
            backend: "openai",
            backendName: "Sufficit AI",
            models: ["preset-development", "glm-5.3"],
            modelLabels: {
                "preset-development": "Acesso Point - Development",
                "glm-5.3": "Sufficit - Z.AI Reasoner",
            },
        }),
    );
    assert.equal(
        harness.document.querySelector("#modelPicker .lbl").textContent,
        "Acesso Point - Development",
    );

    harness.deliver({ type: "event", event: { kind: "model", model: "glm-5.3" } });

    assert.equal(
        harness.document.querySelector("#modelPicker .lbl").textContent,
        "Acesso Point - Development",
    );

    const input = harness.document.querySelector("#input");
    input.value = "continue with the selected preset";
    input.dispatchEvent(new harness.dom.window.Event("input"));
    harness.document.querySelector("#send").click();
    const sent = harness.sent.findLast((message) => message.type === "send");
    assert.equal(sent.model, "preset-development");
    harness.dom.window.close();
});

test("session rows replace the working indicator immediately after a terminal update", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({
        type: "sessions",
        items: [{ sessionId: "alpha", backend: "claude", title: "Alpha", status: "working" }],
    });
    assert.ok(harness.document.querySelector(".sessionItem .statusDot .work"));

    harness.deliver({
        type: "sessions",
        items: [{ sessionId: "alpha", backend: "claude", title: "Alpha", status: "idle" }],
    });
    assert.equal(harness.document.querySelector(".sessionItem .statusDot .work"), null);
    assert.ok(harness.document.querySelector(".sessionItem .statusDot .idle"));
    harness.dom.window.close();
});

test("Markdown links open outside the host without navigating the conversation webview", () => {
    const harness = createHarness();
    const url = "https://localhost:26508/service";
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({
        type: "history",
        carried: true,
        messages: [{ role: "assistant", text: `[Open service](${url})` }],
    });
    const anchor = harness.document.querySelector("#log a[role=link]");
    assert.ok(anchor);
    assert.equal(anchor.hasAttribute("href"), false, "webview must not navigate the same link itself");
    assert.equal(anchor.tabIndex, 0);
    const webviewUrl = harness.dom.window.location.href;

    const before = harness.sent.length;
    anchor.click();
    assert.equal(harness.sent.length, before + 1, "one click sends exactly one open request");
    assert.equal(harness.sent.at(-1).type, "open-link");
    assert.equal(harness.sent.at(-1).url, url);
    assert.equal(harness.dom.window.location.href, webviewUrl);

    const beforeKeyboard = harness.sent.length;
    anchor.dispatchEvent(new harness.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    assert.equal(harness.sent.length, beforeKeyboard + 1);
    assert.equal(harness.sent.at(-1).url, url);

    anchor.dispatchEvent(
        new harness.dom.window.MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 24,
            clientY: 24,
        }),
    );
    const openLink = harness.document.querySelector("#ctxMenu button.mi");
    assert.ok(openLink);
    openLink.click();
    assert.equal(harness.sent.at(-1).type, "open-link");
    assert.equal(harness.sent.at(-1).url, url);
    assert.equal(harness.dom.window.location.href, webviewUrl);
    harness.dom.window.close();
});

test("webview DOM distinguishes live usage, non-fatal errors and actionable system notices", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: true }));
    harness.deliver({
        type: "event",
        event: { kind: "usage", inputTokens: 250, contextWindow: 1000, model: "luna" },
    });
    assert.match(harness.document.querySelector("#statusbar").textContent, /25%/);

    harness.deliver({
        type: "event",
        event: { kind: "error", message: "Preview unavailable", fatal: false },
    });
    assert.equal(harness.document.querySelector("#composer").classList.contains("working"), true);
    assert.match(harness.document.querySelector("#log").textContent, /Preview unavailable/);

    harness.deliver({
        type: "event",
        event: {
            kind: "status-notice",
            text: "Tool limit reached",
            severity: "warning",
            action: "continue-tool-loop",
        },
    });
    const continueButton = harness.document.querySelector(".statusNoticeAction");
    assert.equal(continueButton.textContent, "Continue");
    continueButton.click();
    assert.equal(harness.sent.at(-1).type, "continue");
    harness.dom.window.close();
});

test("automatic retry is one visible local-only card with attempt and countdown", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: true }));
    const retryAt = Date.now() + 30_000;
    harness.deliver({
        type: "event",
        event: {
            kind: "status-notice",
            text: "Retrying automatically",
            severity: "warning",
            recovery: {
                id: "intent-retry",
                state: "scheduled",
                attempt: 1,
                limit: 3,
                retryAt,
                reason: "fetch failed",
            },
        },
    });

    let card = harness.document.querySelector('[data-retry-id="intent-retry"]');
    assert.ok(card);
    assert.match(card.textContent, /Automatic recovery/);
    assert.match(card.textContent, /Attempt 1 of 3/);
    assert.match(card.textContent, /Retrying in (29|30)s/);
    assert.match(card.textContent, /not sent to the agent/);

    harness.deliver({
        type: "event",
        event: {
            kind: "status-notice",
            text: "Retry running",
            severity: "warning",
            recovery: {
                id: "intent-retry",
                state: "running",
                attempt: 1,
                limit: 3,
                reason: "fetch failed",
            },
        },
    });
    card = harness.document.querySelector('[data-retry-id="intent-retry"]');
    assert.equal(harness.document.querySelectorAll(".retryStatusNotice").length, 1);
    assert.match(card.textContent, /Trying again now/);
    assert.doesNotMatch(card.textContent, /Retrying in/);

    harness.deliver({
        type: "event",
        event: { kind: "text", text: "Recovered response" },
    });
    card = harness.document.querySelector('[data-retry-id="intent-retry"]');
    assert.equal(card.classList.contains("retryStatusNotice--running"), false);
    assert.equal(card.classList.contains("retryStatusNotice--recovered"), true);
    assert.match(card.textContent, /Connection recovered/);
    harness.dom.window.close();
});

test("audio rejection offers a fresh session without replaying the failed turn", () => {
    const harness = createHarness();
    const message =
        '{"type":"error","error":{"message":"Audio input is not available."},"status":400}';
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({ type: "user", text: "Continue", attachments: [] });
    harness.deliver({ type: "event", event: { kind: "error", message, retryable: false } });

    const error = harness.document.querySelector(".turnError");
    assert.equal(error.querySelector(".turnErrorDetails pre").textContent, message);
    const actions = error.querySelectorAll("button");
    assert.equal(actions.length, 1);
    assert.match(actions[0].textContent, /new session/i);
    const sentBefore = harness.sent.length;
    actions[0].click();
    assert.equal(harness.sent.length, sentBefore + 1);
    assert.equal(harness.sent.at(-1).type, "new-session");
    harness.dom.window.close();
});

test("Codex audio recovery can copy the history before the failure", () => {
    const harness = createHarness();
    harness.deliver(meta("codex-session", "luna", { canForkBeforeAudioError: true }));
    harness.deliver({
        type: "event",
        event: { kind: "error", message: "Audio input is not available." },
    });

    const composer = harness.document.querySelector("#input");
    composer.value = "Continue this draft";
    composer.dispatchEvent(new harness.dom.window.Event("input"));
    const actions = harness.document.querySelectorAll(".turnError .statusNoticeAction");
    assert.equal(actions.length, 3);
    assert.match(actions[0].textContent, /continue in this session/i);
    assert.match(actions[1].textContent, /copy session before error/i);
    assert.match(actions[2].textContent, /new session/i);
    const sentBefore = harness.sent.length;
    actions[0].click();
    assert.equal(harness.sent.length, sentBefore + 1);
    assert.equal(harness.sent.at(-1).type, "revert-before-audio-error");
    assert.equal(harness.sent.at(-1).sessionId, "codex-session");
    harness.deliver({ type: "toast", text: "Codex context recovered. You can continue in this session." });
    assert.equal(composer.value, "Continue this draft");
    assert.match(harness.document.querySelector(".turnError").textContent, /audio input/);
    actions[1].click();
    assert.equal(harness.sent.at(-1).type, "fork-before-audio-error");
    harness.dom.window.close();
});

test("503 maintenance HTML stays compact and is never sent as retry context", () => {
    const harness = createHarness();
    const raw =
        "HTTP 503 Service Unavailable <!doctype html><html><head><title>Sufficit AI — atualização em andamento</title><style>body { color: red; }</style></head><body><h1>Voltamos em instantes.</h1></body></html>";
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({
        type: "user",
        text: "continue deployment",
        attachments: [],
        clientMessageId: "client-503",
    });
    harness.deliver({
        type: "event",
        event: { kind: "error", message: raw, retryable: true },
    });

    const details = harness.document.querySelector(".turnErrorDetails pre");
    assert.ok(details);
    assert.match(details.textContent, /HTTP 503 Service Unavailable/);
    assert.match(details.textContent, /Sufficit AI/);
    assert.doesNotMatch(details.textContent, /doctype|<html|<style|color: red/i);
    assert.ok(details.textContent.length <= 512);

    harness.document.querySelector(".retryBtn").click();
    const retry = harness.sent.findLast((message) => message.type === "retry-last-message");
    assert.ok(retry);
    assert.doesNotMatch(JSON.stringify(retry), /doctype|<html|<style|color: red/i);
    assert.match(retry.errorMessage, /HTTP 503 Service Unavailable/);
    harness.dom.window.close();
});

test("approved destructive actions replace the danger treatment with a success state", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({
        type: "event",
        event: {
            kind: "tool-start",
            toolId: "destructive-1",
            toolName: "shell",
            detail: "restart service",
        },
    });
    harness.deliver({
        type: "event",
        event: {
            kind: "approval-request",
            toolId: "destructive-1",
            toolName: "shell",
            detail: "restart service",
            tier: "destructive",
        },
    });

    const approval = harness.document.querySelector(".toolApproval");
    assert.equal(approval.classList.contains("destructive"), true);
    approval.querySelector(".toolApprovalBtn.accept").click();

    assert.equal(approval.classList.contains("answered"), true);
    assert.equal(approval.classList.contains("approved"), true);
    assert.equal(approval.classList.contains("destructive"), false);
    assert.equal(approval.querySelector(".toolApprovalLabel").textContent, "Approved");
    assert.equal(harness.sent.at(-1).type, "approval-response");
    assert.equal(harness.sent.at(-1).toolId, "destructive-1");
    assert.equal(harness.sent.at(-1).approved, true);
    harness.dom.window.close();
});

test("web-search activity explains opaque Codex actions in live and stored rows", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({
        type: "event",
        event: { kind: "tool-start", toolId: "web-live", toolName: "web_search", detail: "", input: '{"type":"other"}' },
    });
    harness.deliver({
        type: "append",
        message: { role: "tool", toolName: "web_search", detail: "Tool call", input: '{\n  "type": "other"\n}' },
    });

    const rows = [...harness.document.querySelectorAll(".toolwrap")];
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.match(row.querySelector(".toolrow").textContent, /Search terms not available in this record/);
        assert.doesNotMatch(row.textContent, /Tool call|"type": "other"/);
    }
    harness.dom.window.close();
});

test("completed web-search terms replace the same live AHP row and survive hydration", async () => {
    const { chatReducer } = require("../out/ahp/chatReducer.js");
    const harness = createHarness();
    const resource = "ahp-chat:/11111111-1111-5111-8111-111111111111";
    let state = { resource, title: "Search", status: 1, turns: [], modifiedAt: new Date(0).toISOString() };
    let serverSeq = 1;
    const frame = (value) => harness.deliver({ type: "ahp-frame", frame: { generation: 1, ...value } });
    const snapshot = () => frame({ kind: "snapshot", snapshot: { resource, fromSeq: serverSeq, state } });
    const apply = (type, values) => {
        const action = { type, turnId: "search-turn", ...values };
        state = chatReducer(state, action);
        frame({ kind: "action", envelope: { channel: resource, serverSeq: ++serverSeq, action } });
    };
    harness.deliver(meta("alpha", "luna"));
    frame({ kind: "reset" });
    snapshot();
    await new Promise((resolve) => setTimeout(resolve, 30));
    apply("chat/turnStarted", { message: { text: "Find Rust docs", origin: { kind: "user" } } });
    apply("chat/toolCallStart", { toolCallId: "search", displayName: "web_search" });
    await new Promise(setImmediate);
    const row = harness.document.querySelector(".toolwrap");
    assert.match(row.querySelector(".toolrow").textContent, /Search terms not available/);
    row.querySelector(".toolrow").click();

    const detail = "rust async await, rust futures";
    apply("chat/toolCallComplete", {
        toolCallId: "search",
        result: { success: true },
        _meta: { symposium: { detail } },
    });
    await new Promise(setImmediate);
    assert.deepEqual([...harness.document.querySelectorAll(".toolwrap")], [row]);
    assert.equal(row.querySelector(".tTarget").textContent, detail);
    assert.equal(row.querySelector(".toolbody pre").textContent, detail);
    assert.equal(row.classList.contains("open"), true);

    apply("chat/turnComplete", { duration: 1 });
    snapshot();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const reopened = [...harness.document.querySelectorAll(".toolwrap")];
    assert.equal(reopened.length, 1);
    assert.notEqual(reopened[0], row);
    assert.equal(reopened[0].querySelector(".tTarget").textContent, detail);
    harness.dom.window.close();
});

test("webview DOM announces AHP reconciliation and renders a chat snapshot once", async () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({ type: "history-start" });
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: { kind: "status", generation: 1, status: "reconciling" },
    });
    const connection = harness.document.querySelector("#ahpConnectionStatus");
    assert.equal(connection.getAttribute("role"), "status");
    assert.equal(connection.hidden, false);
    assert.match(connection.textContent, /Synchronizing/);

    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                fromSeq: 4,
                state: {
                    resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                    title: "Alpha",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [
                        {
                            id: "turn-1",
                            startedAt: new Date(0).toISOString(),
                            duration: 1,
                            state: "complete",
                            message: { text: "AHP question", origin: { kind: "user" } },
                            responseParts: [
                                { kind: "markdown", id: "part-1", content: "AHP answer" },
                            ],
                        },
                    ],
                },
            },
        },
    });
    harness.deliver({ type: "history-end" });
    assert.equal(harness.document.querySelector("#root").classList.contains("loading"), true);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.match(harness.document.querySelector("#log").textContent, /AHP question/);
    assert.match(harness.document.querySelector("#log").textContent, /AHP answer/);
    assert.equal(
        harness.document.querySelector(".msg.user .msgTime"),
        null,
        "an unknown legacy timestamp must not render as the Unix epoch",
    );
    assert.equal(harness.document.querySelector("#root").classList.contains("loading"), false);
    harness.dom.window.close();
});

test("historical AHP hydration paints the settled plan without replaying completion timers", async () => {
    const harness = createHarness();
    let completionTimers = 0;
    const schedule = harness.dom.window.setTimeout.bind(harness.dom.window);
    harness.dom.window.setTimeout = (callback, delay, ...args) => {
        if (delay === 5200) {
            completionTimers++;
            return 0;
        }
        return schedule(callback, delay, ...args);
    };
    harness.deliver(meta("hydration", "luna"));
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                fromSeq: 1,
                state: {
                    resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                    title: "Hydration",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [
                        {
                            id: "old-turn",
                            startedAt: new Date(0).toISOString(),
                            duration: 1,
                            state: "complete",
                            message: { text: "Old question", origin: { kind: "user" } },
                            responseParts: [
                                {
                                    kind: "toolCall",
                                    toolCall: {
                                        toolCallId: "old-todo",
                                        toolName: "TodoWrite",
                                        displayName: "TodoWrite",
                                        status: "completed",
                                        content: [],
                                        _meta: {
                                            symposium: {
                                                todos: [
                                                    {
                                                        content: "Obsolete step",
                                                        status: "completed",
                                                    },
                                                ],
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                },
            },
        },
    });
    await new Promise((resolve) => schedule(resolve, 100));
    assert.doesNotMatch(harness.document.querySelector("#plan").textContent, /Obsolete step/);
    harness.deliver({
        type: "todos-snapshot",
        todos: [
            { content: "Finished step", status: "completed" },
            { content: "Current step", status: "in_progress" },
        ],
    });
    assert.match(harness.document.querySelector("#plan").textContent, /Current step/);
    assert.doesNotMatch(harness.document.querySelector("#plan").textContent, /Finished step/);
    harness.deliver({
        type: "tasks",
        project: "hydration",
        items: [
            { id: "done", title: "Old memory task", done: true, ts: Date.now() },
            { id: "open", title: "Current memory task", done: false, ts: Date.now() },
        ],
    });
    assert.equal(completionTimers, 0);
    assert.match(harness.document.querySelector("#tasks").textContent, /Current memory task/);
    assert.doesNotMatch(harness.document.querySelector("#tasks").textContent, /Old memory task/);
    harness.deliver(meta("hydration", "luna"));
    harness.deliver({
        type: "tasks",
        project: "hydration",
        items: [{ id: "open", title: "Current memory task", done: true, ts: Date.now() }],
    });
    assert.equal(completionTimers, 0, "reopening the same session must settle past completions");
    harness.dom.window.close();
});

test("scroll-up history can request a second older page after the first response", async () => {
    const harness = createHarness();
    harness.deliver(meta("paged", "luna"));
    const log = harness.document.querySelector("#log");
    harness.deliver({ type: "history", messages: [], nextCursor: "render:2000" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    log.scrollTop = 0;
    log.dispatchEvent(new harness.dom.window.Event("scroll"));
    assert.equal(harness.sent.filter((message) => message.type === "load-more-history").length, 1);
    harness.deliver({ type: "history", messages: [], nextCursor: "render:1000" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    log.scrollTop = 0;
    log.dispatchEvent(new harness.dom.window.Event("scroll"));
    assert.equal(harness.sent.filter((message) => message.type === "load-more-history").length, 2);
    harness.dom.window.close();
});

test("webview DOM restores a persisted tool row with its file and diff metadata", async () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna"));
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                fromSeq: 1,
                state: {
                    resource: "ahp-chat:/11111111-1111-5111-8111-111111111111",
                    title: "Alpha",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [
                        {
                            id: "turn-tool",
                            startedAt: new Date(1).toISOString(),
                            duration: 1,
                            state: "complete",
                            message: { text: "Inspect", origin: { kind: "user" } },
                            responseParts: [
                                {
                                    kind: "toolCall",
                                    toolCall: {
                                        toolCallId: "tool-1",
                                        toolName: "read_file",
                                        displayName: "read_file",
                                        invocationMessage: "/workspace/README.md",
                                        toolInput: '{"path":"/workspace/README.md"}',
                                        content: [{ type: "text", text: "contents" }],
                                        status: "completed",
                                        _meta: {
                                            symposium: {
                                                path: "/workspace/README.md",
                                                added: 2,
                                                removed: 1,
                                                diff: [{ old: "before", new: "after" }],
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const row = harness.document.querySelector(".toolrow");
    assert.ok(row);
    assert.match(row.textContent, /Read/);
    assert.match(row.textContent, /README\.md/);
    assert.match(row.textContent, /\+2/);
    assert.match(row.textContent, /-1/);
    row.click();
    assert.match(harness.document.querySelector(".toolbody").textContent, /before/);
    assert.match(harness.document.querySelector(".toolbody").textContent, /after/);
    assert.match(harness.document.querySelector(".toolbody").textContent, /contents/);
    harness.dom.window.close();
});

test("Retry sends stable visible text together with the AHP row index", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({
        type: "user",
        text: "retry this exact request",
        attachments: [],
        clientMessageId: "client-retry",
    });
    harness.deliver({
        type: "event",
        event: {
            kind: "error",
            message: "Turn ended automatically: no activity for 5 minutes.",
            retryable: true,
        },
    });

    harness.document.querySelector(".retryBtn").click();

    const retry = harness.sent.findLast((message) => message.type === "retry-last-message");
    assert.equal(retry.text, "retry this exact request");
    assert.equal(typeof retry.index, "number");
    harness.dom.window.close();
});

test("host busy rollback clears a Retry button that never started a turn", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({
        type: "user",
        text: "retry this request",
        attachments: [],
        clientMessageId: "client-retry-rollback",
    });
    harness.deliver({
        type: "event",
        event: { kind: "error", message: "fetch failed", retryable: true },
    });

    harness.document.querySelector(".retryBtn").click();
    assert.match(harness.document.querySelector(".errActions").textContent, /Retrying/);

    harness.deliver({ type: "busy", busy: false });

    assert.equal(harness.document.querySelector(".errActions"), null);
    harness.dom.window.close();
});

test("AHP retry stays a system operation without a synthetic user bubble", async () => {
    const harness = createHarness();
    const resource = "ahp-chat:/22222222-2222-5222-8222-222222222222";
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource,
                fromSeq: 1,
                state: {
                    resource,
                    title: "Retry",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [],
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "action",
            generation: 1,
            envelope: {
                channel: resource,
                serverSeq: 2,
                origin: undefined,
                action: {
                    type: "symposium/recoveryStatus",
                    content: "Retrying the previous request — no new user message was added.",
                    severity: "warning",
                    recovery: {
                        id: "intent-ahp-retry",
                        state: "running",
                        attempt: 1,
                        limit: 3,
                        reason: "fetch failed",
                    },
                },
            },
        },
    });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "action",
            generation: 1,
            envelope: {
                channel: resource,
                serverSeq: 3,
                origin: undefined,
                action: {
                    type: "chat/turnStarted",
                    turnId: "retry-turn",
                    startedAt: new Date(1).toISOString(),
                    message: {
                        text: "",
                        origin: { kind: "user" },
                        _meta: { synthetic: true },
                    },
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.match(harness.document.querySelector("#log").textContent, /Automatic recovery/);
    assert.match(harness.document.querySelector("#log").textContent, /not sent to the agent/);
    assert.equal(harness.document.querySelectorAll("#log .msg.user").length, 0);
    assert.doesNotMatch(harness.document.querySelector("#log").textContent, /\(no text\)/);
    assert.equal(harness.document.querySelector("#composer").classList.contains("working"), true);
    assert.equal(harness.document.querySelectorAll(".retryStatusNotice--running").length, 1);

    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "action",
            generation: 1,
            envelope: {
                channel: resource,
                serverSeq: 4,
                origin: undefined,
                action: {
                    type: "chat/responsePart",
                    turnId: "retry-turn",
                    part: { kind: "markdown", id: "reply", content: "Recovered live reply" },
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.document.querySelectorAll(".retryStatusNotice--running").length, 0);
    assert.equal(harness.document.querySelectorAll(".retryStatusNotice--recovered").length, 1);
    assert.match(harness.document.querySelector("#log").textContent, /Connection recovered/);

    // The same synthetic marker must remain hidden after an authoritative
    // snapshot rebuild (session switch/reload), while real agent output stays.
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 2 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 2,
            snapshot: {
                resource,
                fromSeq: 3,
                state: {
                    resource,
                    title: "Retry",
                    status: 1,
                    modifiedAt: new Date(2).toISOString(),
                    turns: [
                        {
                            id: "retry-turn",
                            startedAt: new Date(1).toISOString(),
                            duration: 1,
                            state: "complete",
                            message: {
                                text: "",
                                origin: { kind: "user" },
                                _meta: { synthetic: true },
                            },
                            responseParts: [
                                { kind: "markdown", id: "reply", content: "Recovered reply" },
                            ],
                        },
                    ],
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(harness.document.querySelectorAll("#log .msg.user").length, 0);
    assert.doesNotMatch(harness.document.querySelector("#log").textContent, /\(no text\)/);
    assert.match(harness.document.querySelector("#log").textContent, /Recovered reply/);
    harness.dom.window.close();
});

test("AHP turn completion reconciles a running retry when recovered was missed", async () => {
    const harness = createHarness();
    const resource = "ahp-chat:/44444444-4444-5444-8444-444444444444";
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource,
                fromSeq: 1,
                state: {
                    resource,
                    title: "Retry completion",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [],
                },
            },
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const action = (serverSeq, value) =>
        harness.deliver({
            type: "ahp-frame",
            frame: {
                kind: "action",
                generation: 1,
                envelope: { channel: resource, serverSeq, origin: undefined, action: value },
            },
        });
    action(2, {
        type: "symposium/recoveryStatus",
        content: "Retry running",
        severity: "warning",
        recovery: {
            id: "intent-missed-recovered",
            state: "running",
            attempt: 1,
            limit: 3,
            reason: "fetch failed",
        },
    });
    action(3, {
        type: "chat/turnStarted",
        turnId: "retry-turn",
        startedAt: new Date(1).toISOString(),
        message: { text: "", origin: { kind: "user" }, _meta: { synthetic: true } },
    });
    action(4, { type: "chat/turnComplete", turnId: "retry-turn", duration: 10 });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(harness.document.querySelectorAll(".retryStatusNotice--running").length, 0);
    assert.equal(harness.document.querySelectorAll(".retryStatusNotice--recovered").length, 1);
    assert.match(harness.document.querySelector("#log").textContent, /Connection recovered/);
    harness.dom.window.close();
});

test("successful AHP retry removes the superseded live error notice", async () => {
    const harness = createHarness();
    const resource = "ahp-chat:/33333333-3333-5333-8333-333333333333";
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({ type: "ahp-frame", frame: { kind: "reset", generation: 1 } });
    harness.deliver({
        type: "ahp-frame",
        frame: {
            kind: "snapshot",
            generation: 1,
            snapshot: {
                resource,
                fromSeq: 1,
                state: {
                    resource,
                    title: "Recovered",
                    status: 1,
                    modifiedAt: new Date(0).toISOString(),
                    turns: [],
                },
            },
        },
    });
    const action = (serverSeq, value) =>
        harness.deliver({
            type: "ahp-frame",
            frame: {
                kind: "action",
                generation: 1,
                envelope: { channel: resource, serverSeq, origin: undefined, action: value },
            },
        });
    action(2, {
        type: "chat/turnStarted",
        turnId: "failed",
        startedAt: new Date(1).toISOString(),
        message: { text: "deploy", origin: { kind: "user" } },
    });
    action(3, {
        type: "chat/error",
        turnId: "failed",
        error: { message: "fetch failed", _meta: { retryable: true } },
    });
    action(4, {
        type: "chat/turnStarted",
        turnId: "retry",
        startedAt: new Date(2).toISOString(),
        message: { text: "", origin: { kind: "user" }, _meta: { synthetic: true } },
    });
    action(5, {
        type: "chat/responsePart",
        turnId: "retry",
        part: { kind: "markdown", id: "reply", content: "" },
    });
    action(6, { type: "chat/delta", turnId: "retry", partId: "reply", content: "Done" });
    action(7, { type: "chat/turnComplete", turnId: "retry", duration: 10 });
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(harness.document.querySelectorAll(".turnError").length, 0);
    assert.match(harness.document.querySelector("#log").textContent, /Done/);
    harness.dom.window.close();
});

test("held queue stays visibly paused while new messages remain direct", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: false }));
    harness.deliver({
        type: "queue",
        held: true,
        busy: false,
        items: [{ id: 7, text: "interrupted work", attachments: [] }],
    });

    const queue = harness.document.querySelector("#queued");
    const banner = queue.querySelector(".qheldBanner");
    assert.equal(queue.classList.contains("qheld"), true);
    assert.equal(queue.querySelector(".qhead").textContent, "Queue paused");
    assert.equal(banner.getAttribute("role"), "status");
    assert.match(banner.textContent, /New messages send now/);
    assert.match(harness.document.querySelector("#status").textContent, /1 held after error/);

    harness.document.querySelector("#input").value = "new direct request";
    harness.document.querySelector("#input").dispatchEvent(new harness.dom.window.Event("input"));
    assert.match(harness.document.querySelector("#send").title, /paused queue stays unchanged/);
    harness.dom.window.close();
});

test("mermaid fences render a diagram card when closed and stay source-only while streaming", () => {
    const harness = createHarness();
    harness.deliver(meta("alpha", "luna", { busy: false }));
    const diagram = 'flowchart TD\n    UI["UI"] --> Controle["Controle"]';
    harness.deliver({
        type: "history",
        carried: true,
        messages: [
            { role: "assistant", text: "```mermaid\n" + diagram + "\n```" },
            { role: "assistant", text: "```mermaid\n" + diagram },
            { role: "assistant", text: "```js\nconst x = 1;\n```" },
        ],
    });

    // A CLOSED fence becomes exactly one diagram card carrying the source.
    const cards = harness.document.querySelectorAll("#log .codeblock.mmdCard");
    assert.equal(cards.length, 1);
    const holder = cards[0].querySelector(".mmd");
    assert.ok(holder);
    assert.equal(holder.dataset.mermaidSource, diagram);
    // The harness never loads the external renderer (no network), so the card
    // must stay on its highlighted-source fallback: no ready class, pre shown.
    assert.equal(cards[0].classList.contains("mmdReady"), false);
    assert.ok(cards[0].querySelector("pre:not([hidden])"));

    // An UNTERMINATED fence (mid-stream) and a non-mermaid fence stay plain
    // code blocks — no premature diagram cards.
    const blocks = harness.document.querySelectorAll("#log .codeblock");
    assert.equal(blocks.length, 3);
    assert.equal(blocks[1].classList.contains("mmdCard"), false);
    assert.equal(blocks[2].classList.contains("mmdCard"), false);
    harness.dom.window.close();
});

function voicePrefs(overrides = {}) {
    return {
        type: "setVoicePreferences",
        preferences: {
            language: "pt-BR",
            continuous: false,
            interimResults: true,
            dotsAnimation: false,
            soundFeedback: false,
            engine: "local",
            localStt: true,
            hostCapture: true,
            vscodeSpeechBridge: false,
            ...overrides,
        },
    };
}

test("host voice capture shows a neutral opening state until the host confirms the microphone", () => {
    const harness = createHarness();
    harness.deliver(voicePrefs());
    const mic = harness.document.querySelector("#mic");
    mic.dispatchEvent(new harness.dom.window.MouseEvent("click", { bubbles: true }));

    const start = harness.sent.find((m) => m.type === "voice-start");
    assert.ok(start && start.captureId, "voice-start posted with a captureId");
    assert.equal(mic.classList.contains("opening"), true);
    assert.equal(mic.classList.contains("recording"), false);
    const activity = harness.document.querySelector("#voiceActivity");
    assert.equal(activity.hidden, false);
    assert.equal(activity.dataset.state, "opening");
    assert.doesNotMatch(mic.title, /Click to stop/);
    assert.match(harness.document.querySelector("#status").textContent, /Opening microphone/);

    harness.deliver({ type: "voice-recording", ok: true, captureId: start.captureId });
    assert.equal(mic.classList.contains("recording"), true);
    assert.equal(mic.classList.contains("opening"), false);
    assert.equal(activity.dataset.state, "listening");
    assert.match(mic.title, /Click to stop/);
    assert.equal(mic.disabled, false);

    mic.dispatchEvent(new harness.dom.window.MouseEvent("click", { bubbles: true }));
    const stop = harness.sent.find((m) => m.type === "voice-stop");
    assert.ok(stop, "voice-stop posted");
    assert.equal(stop.captureId, start.captureId);
    assert.equal(activity.dataset.state, "finalizing");
    assert.equal(mic.classList.contains("recording"), false);

    harness.deliver({ type: "stt-result", text: "ola mundo", captureId: start.captureId, final: true });
    assert.match(harness.document.querySelector("#input").value, /ola mundo/);
    assert.equal(activity.hidden, true);
    assert.equal(activity.dataset.state, "idle");
    assert.match(harness.document.querySelector("#status").textContent, /Ready/);
    harness.dom.window.close();
});

test("host voice capture failure leaves the opening state and reports the error", () => {
    const harness = createHarness();
    harness.deliver(voicePrefs());
    const mic = harness.document.querySelector("#mic");
    mic.dispatchEvent(new harness.dom.window.MouseEvent("click", { bubbles: true }));
    const start = harness.sent.find((m) => m.type === "voice-start");
    assert.ok(start);

    harness.deliver({ type: "voice-recording", ok: false, captureId: start.captureId, error: "boom" });
    const activity = harness.document.querySelector("#voiceActivity");
    assert.equal(activity.dataset.state, "error");
    assert.equal(mic.classList.contains("recording"), false);
    assert.equal(mic.classList.contains("opening"), false);
    assert.equal(mic.disabled, false);
    assert.match(harness.document.querySelector("#toast").textContent, /Microphone capture failed: boom/);
    assert.match(harness.document.querySelector("#status").textContent, /Ready/);
    harness.dom.window.close();
});

test("local voice capture failure exits the opening state without pretending to record", async () => {
    const harness = createHarness();
    harness.deliver(voicePrefs({ hostCapture: false }));
    const mic = harness.document.querySelector("#mic");
    mic.dispatchEvent(new harness.dom.window.MouseEvent("click", { bubbles: true }));

    const activity = harness.document.querySelector("#voiceActivity");
    assert.equal(activity.dataset.state, "opening");
    assert.equal(mic.classList.contains("recording"), false);

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mic.classList.contains("opening"), false);
    assert.equal(activity.dataset.state, "idle");
    assert.equal(activity.hidden, true);
    assert.match(harness.document.querySelector("#toast").textContent, /Microphone unavailable/);
    harness.dom.window.close();
});

test("sandbox image previews resolve, load and open with keyboard and mouse", () => {
    const harness = createHarness();
    try {
        harness.deliver(meta("alpha", "luna"));
        const path = "sandbox:/mnt/data/avatar-ritmo/idle-previa.webp";
        harness.deliver({
            type: "history",
            carried: true,
            messages: [{ role: "assistant", text: `![Prévia animada em repouso](${path})` }],
        });
        const request = harness.sent.find((message) => message.type === "resolve-markdown-image");
        assert.ok(request, "sandbox images must request a local preview");
        assert.equal(request.path, path);
        const action = harness.document.querySelector(".mdImageAction");
        const image = action.querySelector("img");
        harness.deliver({
            type: "markdown-image",
            id: request.id,
            dataUrl: "data:image/webp;base64,AQID",
        });
        assert.equal(image.src, "data:image/webp;base64,AQID");
        image.dispatchEvent(new harness.dom.window.Event("load"));
        assert.equal(image.hidden, false);
        assert.equal(action.querySelector(".mdImageFallback").hidden, true);
        action.click();
        assert.deepEqual(JSON.parse(JSON.stringify(harness.sent.at(-1))), {
            type: "open-file",
            path,
        });
        const before = harness.sent.length;
        action.dispatchEvent(
            new harness.dom.window.KeyboardEvent("keydown", {
                key: "Enter",
                bubbles: true,
                cancelable: true,
            }),
        );
        assert.equal(harness.sent.length, before + 1);
        image.dispatchEvent(new harness.dom.window.Event("error"));
        assert.equal(image.hidden, true);
        assert.match(action.querySelector(".mdImageFallback").textContent, /Preview unavailable/);
    } finally {
        harness.dom.window.close();
    }
});

test("streaming preserves selected response text through updates and turn end", async () => {
    const h = createHarness();
    h.deliver(meta("alpha", "luna"));
    h.deliver({ type: "event", event: { kind: "text", text: "Select this text" } });
    await new Promise(resolve => h.dom.window.requestAnimationFrame(resolve));
    const body = h.document.querySelector("#log .assistant .md") || h.document.querySelector("#log .md");
    const selection = h.dom.window.getSelection();
    const range = h.document.createRange();
    range.selectNodeContents(body);
    selection.addRange(range);
    h.deliver({ type: "event", event: { kind: "text", text: " with more tokens" } });
    await new Promise(resolve => h.dom.window.requestAnimationFrame(resolve));
    assert.equal(selection.toString(), "Select this text");
    h.deliver({ type: "event", event: { kind: "text", text: " at the end" } });
    h.deliver({ type: "event", event: { kind: "turn-end" } });
    assert.equal(selection.toString(), "Select this text");
    assert.match(body.textContent, /at the end/);
    h.dom.window.close();
});

test("F2 renames the clicked session after list refresh without stealing composer focus", () => {
    const h = createHarness();
    const items = [{ sessionId: "alpha", backend: "codex", title: "Alpha", status: "idle" }];
    h.deliver({ type: "sessions", items });
    h.document.querySelector(".sessionItem .body").click();
    h.deliver({ type: "sessions", items });
    assert.ok(h.document.activeElement.classList.contains("sessionItem"));
    h.document.activeElement.dispatchEvent(new h.dom.window.KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    assert.ok(h.sent.some(m => m.type === "session-action" && m.action === "rename" && m.sessionId === "alpha" && m.backend === "codex"));
    h.document.querySelector("#input").focus();
    h.deliver({ type: "sessions", items });
    assert.equal(h.document.activeElement.id, "input");
    h.dom.window.close();
});


test("thinking updates retain a backwards partial selection", () => {
    const h = createHarness();
    h.deliver(meta("alpha", "luna"));
    h.deliver({ type: "event", event: { kind: "thinking", text: "Thinking about selection" } });
    const body = h.document.querySelector(".thinkBody");
    const selection = h.dom.window.getSelection();
    selection.setBaseAndExtent(body.firstChild, 14, body.firstChild, 9);
    h.deliver({ type: "event", event: { kind: "thinking", text: " during updates" } });
    assert.equal(selection.toString(), "about");
    assert.equal(selection.anchorOffset, 14);
    assert.equal(selection.focusOffset, 9);
    h.dom.window.close();
});

test("thinking streams through whitespace and stops at transcript boundaries", () => {
    const h = createHarness();
    h.deliver(meta("alpha", "luna"));
    const event = (kind, text) => h.deliver({ type: "event", event: { kind, text } });
    event("thinking", "  ");
    assert.equal(h.document.querySelector(".thinkWrap"), null);
    event("thinking", "First");
    const block = h.document.querySelector(".thinkWrap");
    event("thinking", "\n\n");
    event("usage");
    event("thinking", "paragraph");
    assert.deepEqual([...h.document.querySelectorAll(".thinkWrap")], [block]);
    const first = "  First\n\nparagraph";
    assert.equal(block.querySelector(".thinkBody").textContent, first);
    assert.equal(block.querySelector(".thinkLen").textContent, first.length + " chars");

    event("text", "Answer");
    event("thinking", "Second run");
    event("text", "Update");
    event("turn-end");
    event("thinking", "Next turn");
    assert.deepEqual(
        [...h.document.querySelectorAll(".thinkWrap, .msg.assistant")].map((row) =>
            row.querySelector(".thinkBody, .md").textContent
        ),
        [first, "Answer", "Second run", "Update", "Next turn"],
    );
    h.dom.window.close();
});

test("AHP thinking stays grouped across snapshots and subsequent deltas", async () => {
    const h = createHarness();
    const resource = "ahp-chat:/11111111-1111-5111-8111-111111111111";
    const frame = (value) => h.deliver({ type: "ahp-frame", frame: { generation: 1, ...value } });
    try {
        h.deliver(meta("alpha", "luna"));
        frame({ kind: "reset" });
        frame({
            kind: "snapshot",
            snapshot: {
                resource,
                fromSeq: 1,
                state: {
                    resource,
                    status: 1,
                    turns: [],
                    activeTurn: {
                        id: "thinking-turn",
                        message: { text: "Question", origin: { kind: "user" } },
                        responseParts: [
                            { kind: "reasoning", id: "r1", content: "First" },
                            { kind: "reasoning", id: "r2", content: "\nparagraph" },
                            { kind: "markdown", id: "m1", content: "Answer" },
                            { kind: "reasoning", id: "r3", content: "More" },
                        ],
                    },
                },
            },
        });
        await new Promise(setImmediate);
        const blocks = [...h.document.querySelectorAll(".thinkWrap")];
        assert.deepEqual(blocks.map((row) => row.querySelector(".thinkBody").textContent), [
            "First\nparagraph",
            "More",
        ]);
        frame({
            kind: "action",
            envelope: {
                channel: resource,
                serverSeq: 2,
                action: {
                    type: "chat/reasoning",
                    turnId: "thinking-turn",
                    partId: "r3",
                    content: " details",
                },
            },
        });
        await new Promise(setImmediate);
        assert.deepEqual([...h.document.querySelectorAll(".thinkWrap")], blocks);
        assert.equal(blocks[1].querySelector(".thinkBody").textContent, "More details");
    } finally {
        h.dom.window.close();
    }
});

test("denied browser clipboard delegates copy without removing the selection or reporting false success", async () => {
    const h = createHarness();
    h.deliver(meta("alpha", "luna"));
    h.deliver({ type: "event", event: { kind: "text", text: "Copy this response" } });
    h.deliver({ type: "event", event: { kind: "turn-end" } });
    const body = h.document.querySelector("#log .md");
    const range = h.document.createRange();
    range.selectNodeContents(body);
    h.dom.window.getSelection().addRange(range);
    h.dom.window.navigator.clipboard.writeText = async () => { throw new Error("NotAllowedError"); };
    h.document.execCommand = () => false;
    const copy = h.document.querySelector(".msgCopy");
    copy.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.dom.window.getSelection().toString(), "Copy this response");
    assert.equal(copy.classList.contains("done"), false);
    const request = h.sent.findLast(m => m.type === "copy-text");
    assert.equal(request?.text, "Copy this response");
    h.deliver({ type: "clipboard-result", id: request.id, ok: true });
    assert.equal(copy.classList.contains("done"), true);
    h.dom.window.close();
});


test("failed host clipboard does not mark the response copied", async () => {
    const h = createHarness();
    h.deliver(meta("alpha", "luna"));
    h.deliver({ type: "event", event: { kind: "text", text: "Copy failure" } });
    h.deliver({ type: "event", event: { kind: "turn-end" } });
    h.dom.window.navigator.clipboard.writeText = async () => { throw new Error("denied"); };
    const copy = h.document.querySelector(".msgCopy");
    copy.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const request = h.sent.findLast(m => m.type === "copy-text");
    h.deliver({ type: "clipboard-result", id: request.id, ok: false });
    assert.equal(copy.classList.contains("done"), false);
    assert.match(h.document.querySelector("#toast.error").textContent, /Could not copy/);
    h.dom.window.close();
});

test("Genius service interruption offers only explicit Continue and never replays the user request", () => {
    const h = createHarness();
    h.deliver(meta("alpha", "genius", { busy: false }));
    h.deliver({ type: "user", text: "perform an external write", attachments: [], clientMessageId: "original" });
    h.deliver({ type: "event", event: { kind: "error", message: "[Genius service_stopping] Genius service is stopping",
        cancellationReason: "service_stopping", retryable: false, automaticRetry: false } });
    const error = h.document.querySelector(".turnError");
    assert.match(error.textContent, /service stopped or restarted/);
    assert.doesNotMatch(error.textContent, /update the request or configuration/);
    assert.equal(h.sent.some((m) => m.type === "continue" || m.type === "retry-last-message"), false);
    const button = [...error.querySelectorAll("button")].find((b) => /Continue|Continuar/.test(b.textContent));
    assert.ok(button);
    button.click();
    assert.equal(h.sent.at(-1).type, "continue");
    assert.equal(h.sent.some((m) => m.type === "retry-last-message"), false);
    assert.equal(button.disabled, true);
    h.dom.window.close();
});

test("Genius user cancellation does not create a Continue or Retry action", () => {
    const h = createHarness();
    h.deliver(meta("alpha", "genius", { busy: false }));
    h.deliver({ type: "user", text: "work", attachments: [] });
    h.deliver({ type: "event", event: { kind: "error", message: "[Genius user_cancelled] Cancelled by user", retryable: false } });
    const error = h.document.querySelector(".turnError");
    assert.match(error.textContent, /cancelled by the user/);
    assert.equal([...error.querySelectorAll("button")].some((b) => /Continue|Continuar|Retry/.test(b.textContent)), false);
    h.dom.window.close();
});

test("account avatars use a canonical HTTPS image or initials", () => {
    const h = createHarness();
    try {
        const footer = h.document.querySelector("#accountFooter");
        for (const picture of ["data:text/plain;base64,AQID", "https://user@example.test/a", "file:///tmp/image.png", "https://", "http://example.test/a"]) {
            h.deliver({ type: "account", profile: { name: "Ada", picture } });
            assert.equal(footer.querySelector("img"), null);
            assert.equal(footer.querySelector(".acc-ico").textContent, "A");
        }
        h.deliver({ type: "account", profile: { name: "Ada", picture: "https://EXAMPLE.test/photo.jpg" } });
        assert.equal(footer.querySelector("img").src, "https://example.test/photo.jpg");
        assert.equal(footer.querySelector("img").referrerPolicy, "no-referrer");
    } finally {
        h.dom.window.close();
    }
});

test("Markdown images load only canonical HTTPS and raster data URLs", () => {
    const h = createHarness();
    try {
        h.deliver(meta("alpha", "luna"));
        const urls = [
            "https://EXAMPLE.test/image.png?size=24",
            "data:image/png;base64,AQID",
            "data:image/svg+xml;base64,AQID",
            "data:image/png;base64,not-base64!",
            "https://user:pass@example.test/picture",
            "http://example.test/picture",
            "https://",
            "//example.test/other",
        ];
        h.deliver({
            type: "history",
            carried: true,
            messages: [{ role: "assistant", text: urls.map(url => "![image](" + url + ")").join("\n\n") }],
        });
        const images = [...h.document.querySelectorAll(".mdImage img")];
        assert.equal(images.length, urls.length);
        assert.equal(images[0].src, "https://example.test/image.png?size=24");
        assert.equal(images[1].src, urls[1]);
        for (const image of images.slice(2)) assert.equal(image.hasAttribute("src"), false);
        assert.equal(h.sent.some(m => m.type === "resolve-markdown-image"), false);
    } finally {
        h.dom.window.close();
    }
});
