import { test } from "node:test";
import assert from "node:assert/strict";
import { presentTurnError } from "../ui/errorPresentation";
import { isTransientErrorMessage } from "../adapters/transientError";

test("all-backends-exhausted 503 has a concise actionable system summary", () => {
    const raw =
        'HTTP 503 Service Unavailable {"error":{"message":"responses failed: All AI backends exhausted","code":"ai_backends_exhausted"}}';
    const out = presentTurnError(raw, true);

    assert.match(out.summary, /HTTP 503/);
    assert.match(out.summary, /all configured backends were unavailable/i);
    assert.match(out.summary, /automatic recovery was unavailable or exhausted/i);
    assert.equal(out.detail, raw);
});

test("503 maintenance HTML is compacted before it reaches the technical details", () => {
    const raw =
        "HTTP 503 Service Unavailable <!doctype html><html><head><title>Sufficit AI — atualização em andamento</title><style>body { color: red; }</style></head><body><h1>Voltamos em instantes.</h1><p>Estamos concluindo uma atualização sem perder o endereço que você acessou.</p></body></html>";
    const out = presentTurnError(raw, true);

    assert.match(out.summary, /HTTP 503/);
    assert.match(out.detail, /HTTP 503 Service Unavailable/);
    assert.match(out.detail, /Sufficit AI/);
    assert.doesNotMatch(out.detail, /doctype|<html|<style|color: red/i);
    assert.ok(out.detail.length <= 512);
});

test("403 identifies the required directive and explains the recovery", () => {
    const out = presentTurnError(
        'HTTP 403 Forbidden {"error":{"type":"permission_error","code":"insufficient_directive","required_directives":["AIUser"]}}',
        false,
    );

    assert.match(out.summary, /HTTP 403/);
    assert.match(out.summary, /account is signed in/i);
    assert.match(out.summary, /Required directive: AIUser/i);
    assert.match(out.summary, /administrator.*resend/i);
});

test("401 after saved tool results asks to continue, not replay the original request", () => {
    const out = presentTurnError(
        "HTTP 401 Unauthorized\nCompleted tool results are saved; send Continue to resume safely instead of resending the original request.",
        false,
    );
    assert.match(out.summary, /sign in again.*Continue/i);
    assert.match(out.summary, /do not resend the original request/i);
});

test("403 does not invent a directive when the provider omits it", () => {
    const out = presentTurnError("HTTP 403 Forbidden", false);

    assert.match(out.summary, /did not identify the required directive/i);
    assert.doesNotMatch(out.summary, /AIUser|AIControl/);
});

test("legacy AI control 403 names the AIControl directive", () => {
    const out = presentTurnError(
        "HTTP 403 Forbidden: direct provider routes require AI control access",
        false,
    );

    assert.match(out.summary, /Required directive: AIControl/i);
});

test("rejected audio explains how to recover without resuming the same history", () => {
    const raw = JSON.stringify({
        type: "error",
        error: {
            type: "invalid_request_error",
            code: null,
            message: "Audio input is not available.",
            param: "input",
        },
        status: 400,
    });
    const out = presentTurnError(raw, isTransientErrorMessage(raw));

    assert.match(out.summary, /provider rejected audio input/i);
    assert.match(out.summary, /new session/i);
    assert.match(out.summary, /transcript/i);
    assert.equal(out.recovery, "new-session");
    assert.equal(out.detail, raw);
    assert.equal(isTransientErrorMessage(raw), false);
});

test("unknown terminal errors preserve their technical detail", () => {
    const out = presentTurnError("socket closed unexpectedly", true);

    assert.match(out.summary, /ended before the agent could reply/i);
    assert.equal(out.detail, "socket closed unexpectedly");
});

test("a hard quota explains that Retry appears only at the provider reset", () => {
    const out = presentTurnError(
        "You've hit your session limit · resets 2:30pm (America/Sao_Paulo)",
        true,
        20_000,
        10_000,
    );

    assert.match(out.summary, /provider limit is exhausted/i);
    assert.match(out.summary, /Retry will become available/i);
    assert.doesNotMatch(out.summary, /automatic recovery was unavailable/i);
});

// A provider that is out of capacity is the clearest case for Retry: the same
// request may succeed moments later. It arrives mid-stream, after the gateway
// already sent 200 + SSE headers, so the HTTP status can no longer say 429/503
// and the wording is the only signal. It used to render "Retry is unavailable".
test("capacity and throttling failures are retryable", () => {
    for (const message of [
        "Selected model is at capacity. Please try a different model.",
        "The upstream provider is overloaded, try again later",
        "rate limit exceeded",
        "429 Too Many Requests",
        "Service Unavailable",
    ]) {
        assert.equal(isTransientErrorMessage(message), true, message);
    }
});

test("HTTP transient statuses are retryable even without a descriptive status text", () => {
    for (const message of [
        "HTTP 408",
        "HTTP 429",
        "HTTP 500",
        "HTTP 502",
        "HTTP 503",
        "HTTP 504",
    ]) {
        assert.equal(isTransientErrorMessage(message), true, message);
    }
});

test("503 maintenance/update responses are retryable in English and legacy Portuguese", () => {
    for (const message of [
        "503 Service Unavailable — Sufficit AI — update in progress",
        "HTTP 503 Service Unavailable <html><title>Sufficit AI — maintenance</title></html>",
        "503 — atualização em andamento",
        "HTTP 503 while the proxy is updating",
    ]) {
        assert.equal(isTransientErrorMessage(message), true, message);
    }
});

test("a genuine request problem is still not retryable", () => {
    for (const message of [
        "invalid api key",
        "model not found",
        "context length exceeded",
        "permission denied for this tool",
    ]) {
        assert.equal(isTransientErrorMessage(message), false, message);
    }
});

test("Sufficit login 401 explains the failed step and offers sign-in", () => {
    const raw =
        `HTTP 401 Unauthorized ${"x".repeat(600)}\n` +
        "Sufficit login: Identity refused to renew it (HTTP 400: invalid_grant). Sign in again.\n" +
        "Request estimate: input_tokens≈1\n" +
        "Completed tool results are saved; send Continue to resume safely instead of resending the original request.";
    const out = presentTurnError(raw, false);

    assert.equal(out.recovery, "sign-in");
    assert.match(out.summary, /^Identity refused to renew it \(HTTP 400: invalid_grant\)/);
    assert.match(out.summary, /Continue/);
    assert.doesNotMatch(out.summary, /Request estimate/);
});

test("generic 401 without Sufficit login keeps the plain sign-in summary", () => {
    const out = presentTurnError("HTTP 401 Unauthorized", false);
    assert.equal(out.recovery, undefined);
    assert.match(out.summary, /HTTP 401/);
});
