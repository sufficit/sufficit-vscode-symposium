import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { httpFailureEvent } from "../adapters/openai/turnPreflight";
import { appendUserTurn } from "../adapters/openai/sessionSend";
import { TurnInjectionQueue } from "../adapters/openai/turnInjection";
import { TurnRunner } from "../adapters/openai/turnRunner";
import { createRunnerDeps } from "./openaiRunnerFixture";
import type { AgentAdapter, AgentEvent } from "../adapters/types";
import { ChatController } from "../application/chatController";
import type { ApplicationPorts } from "../application/ports";

function harness(limit = 3, afterToolActivity = true) {
    const session = new EventEmitter();
    type SendArgs = Parameters<ReturnType<AgentAdapter["start"]>["send"]>;
    const sends: SendArgs[] = [];
    let onSend: ((...args: SendArgs) => void) | undefined;
    Object.assign(session, {
        send: (...args: SendArgs) => {
            sends.push(args);
            onSend?.(...args);
        },
        cancel: () => undefined,
        dispose: () => undefined,
    });
    const timers = new Map<number, { callback: () => void; delay: number }>();
    let timerId = 0;
    const controller = new ChatController(
        {
            backend: "test",
            roleAware: () => true,
            supportsImages: () => true,
            start: () => session,
        } as unknown as AgentAdapter,
        { cwd: process.cwd() },
        {
            configuration: {
                language: "en",
                get: (_section: string, key: string, fallback: unknown) => {
                    if (key === "transientRetryLimit") return limit;
                    if (key === "transientRetryAfterToolActivity") return afterToolActivity;
                    return fallback;
                },
            },
            ids: { create: () => "request-1" },
            clock: {
                now: () => 100,
                setTimeout: (callback: () => void, delay: number) => {
                    timers.set(++timerId, { callback, delay });
                    return timerId;
                },
                clearTimeout: (id: number) => timers.delete(id),
            },
        } as unknown as ApplicationPorts,
    );
    const emitted: Array<{ type?: string; event?: AgentEvent }> = [];
    controller.subscribeLive((message) => emitted.push(message as (typeof emitted)[number]));
    return {
        controller,
        sends,
        timers,
        emitted,
        onSend: (listener: (...args: SendArgs) => void) => (onSend = listener),
        event: (event: AgentEvent) => session.emit("event", event),
        async send() {
            controller.client.sendMessage(
                { text: "original request", attachments: ["/tmp/test.png"], intentId: "intent-1" },
                "queue",
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(sends.length, 1);
        },
        async retry() {
            const [id, timer] = [...timers][0];
            timers.delete(id);
            timer.callback();
            await new Promise<void>((resolve) => setImmediate(resolve));
        },
        fail(id: string, message = "fetch failed") {
            session.emit("event", { kind: "turn-start", logicalTurnId: id });
            session.emit("event", { kind: "error", message, retryable: true });
            session.emit("event", { kind: "turn-end", logicalTurnId: id });
        },
    };
}

function recovery(message: { event?: AgentEvent }) {
    return message.event?.kind === "status-notice" ? message.event.recovery : undefined;
}

test("normal adapter completion schedules retry through the real ChatController", async (t) => {
    const h = harness();
    t.after(() => h.controller.dispose());
    await h.send();
    h.fail("attempt-0");
    assert.equal(
        h.timers.size,
        1,
        "adapter turn-end must schedule recovery, not expose the deferred error",
    );
    assert.equal(h.controller.isBusy, true);
    assert.equal(
        h.emitted.some((m) => m.event?.kind === "error"),
        false,
    );
    const notice = h.emitted.map(recovery).find((r) => r?.state === "scheduled");
    assert.equal(notice?.attempt, 1);
    assert.equal(notice?.retryAt, 1100);
    await h.retry();
    assert.equal(h.sends.length, 2);
    assert.equal(h.sends[1][0], h.sends[0][0]);
    assert.deepEqual(h.sends[1][1], ["/tmp/test.png"]);
    assert.equal(h.sends[1][3], "intent-1");
    assert.equal(h.sends[1][4], "attempt-0");
    h.event({ kind: "turn-start", logicalTurnId: "attempt-1" });
    h.event({ kind: "text", text: "Done" });
    h.event({ kind: "turn-end", logicalTurnId: "attempt-1" });
    assert.equal(h.controller.isBusy, false);
    assert.equal(h.timers.size, 0);
    assert.equal(
        h.emitted.some((m) => recovery(m)?.state === "recovered"),
        true,
    );
    assert.equal(h.controller.transcriptMessages().filter((m) => m.role === "user").length, 1);
    assert.equal(h.controller.transcript().includes("Retrying"), false);
});

test("normal adapter retries stop at the configured limit", async (t) => {
    const h = harness(2);
    t.after(() => h.controller.dispose());
    await h.send();
    for (let i = 0; i < 2; i++) {
        h.fail(`attempt-${i}`, "HTTP 503 Service Unavailable: update in progress");
        assert.equal(h.timers.size, 1);
        await h.retry();
    }
    h.fail("attempt-2");
    assert.equal(h.sends.length, 3);
    assert.equal(h.timers.size, 0);
    assert.equal(h.controller.isBusy, false);
    assert.equal(
        h.emitted.some((m) => recovery(m)?.state === "exhausted"),
        true,
    );
});

test("cancel during automatic retry countdown prevents replay", async (t) => {
    const h = harness();
    t.after(() => h.controller.dispose());
    await h.send();
    h.fail("attempt-0");
    assert.equal(h.timers.size, 1);
    h.controller.client.interrupt();
    assert.equal(h.timers.size, 0);
    assert.equal(h.sends.length, 1);
});

test("queued work waits for recovery and drains only after success", async (t) => {
    const h = harness();
    t.after(() => h.controller.dispose());
    await h.send();
    h.controller.client.sendText("queued request", "queue");
    h.fail("attempt-0");
    assert.equal(h.sends.length, 1);
    await h.retry();
    assert.equal(h.sends[1][0], "original request");
    h.event({ kind: "turn-start", logicalTurnId: "attempt-1" });
    h.event({ kind: "text", text: "Done" });
    h.event({ kind: "turn-end", logicalTurnId: "attempt-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.sends.length, 3);
    assert.equal(h.sends[2][0], "queued request");
});

test("disabled retry and non-retryable errors do not schedule automatic work", async (t) => {
    for (const limit of [0, 3]) {
        const h = harness(limit);
        t.after(() => h.controller.dispose());
        await h.send();
        h.event({ kind: "turn-start", logicalTurnId: "attempt-0" });
        h.event({ kind: "error", message: "failure", retryable: limit === 0 });
        h.event({ kind: "turn-end", logicalTurnId: "attempt-0" });
        assert.equal(h.timers.size, 0);
        assert.equal(h.controller.isBusy, false);
        assert.equal(
            h.emitted.some((m) => m.event?.kind === "error"),
            true,
        );
    }
});

test("HTTP 503 update after a completed tool schedules automatic continuation", async (t) => {
    const h = harness();
    t.after(() => h.controller.dispose());
    await h.send();
    h.event({ kind: "turn-start", logicalTurnId: "after-tool" });
    h.event({ kind: "tool-start", toolName: "write_file", toolId: "saved" });
    h.event({ kind: "tool-end", toolName: "write_file", toolId: "saved", result: "written" });
    const error = await httpFailureEvent(
        createRunnerDeps(() => undefined),
        new Response("Sufficit AI — update in progress", { status: 503 }),
        { inputTokens: 100, requestChars: 400, messageCount: 3, toolCount: 1 },
        true,
    );
    h.event(error);
    h.event({ kind: "turn-end", logicalTurnId: "after-tool" });
    assert.equal(h.timers.size, 1);
    assert.equal(
        h.emitted.some((m) => m.event?.kind === "error"),
        false,
    );
    await h.retry();
    assert.equal(h.sends[1][4], "after-tool");
    assert.equal(h.sends[1][3], "intent-1");
    assert.equal(h.controller.transcriptMessages().filter((m) => m.role === "user").length, 1);
});

const overloadMessage =
    "responses failed: All AI backends exhausted for chat with model 'test-model'. " +
    "Attempt chain: #1 type='codex' failure='http_error' " +
    "error='OpenAI Codex stream error (server_is_overloaded): Our servers are currently overloaded. Please try again later.'";

function responsesStream(...items: object[]): Response {
    return new Response(items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    });
}

const wrappedOverload = { code: "ai_backends_exhausted", message: overloadMessage };
const overloadCases = [
    { label: "gateway-wrapped overload", error: wrappedOverload, retry: true },
    {
        label: "structured overload code",
        error: { code: "server_is_overloaded", message: "Provider error" },
        retry: true,
    },
    { label: "retry after tools disabled", error: wrappedOverload, afterTools: false },
    {
        label: "permanent failure",
        error: { code: "invalid_request_error", message: "Model not found" },
    },
    { label: "overload after partial reply", error: wrappedOverload, partial: true },
    { label: "overload after a mid-turn steer", error: wrappedOverload, steered: true },
    { label: "user stopped the request", error: wrappedOverload, stopped: true },
];

for (const scenario of overloadCases) {
    test(`Responses SSE after a completed tool handles ${scenario.label}`, async (t) => {
        const h = harness(3, scenario.afterTools);
        t.after(() => h.controller.dispose());
        const injections = new TurnInjectionQueue();
        const deps = createRunnerDeps((event) => {
            h.event(event);
            if (scenario.steered && event.kind === "tool-end") {
                assert.ok(injections.offer({ text: "Change the objective" }));
            }
        });
        deps.cfg.api = "responses";
        deps.injections = injections;
        const messages = deps.getMessages();
        messages.length = 0;
        const runner = new TurnRunner(deps);
        const bodies: string[] = [];
        t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
            bodies.push(String(init.body));
            if (bodies.length === 1) {
                return Promise.resolve(
                    responsesStream({
                        type: "response.output_item.added",
                        item: {
                            type: "function_call",
                            call_id: "saved",
                            name: "read_file",
                            arguments: JSON.stringify({ path: "package.json" }),
                        },
                    }),
                );
            }
            if (bodies.length === 2) {
                if (scenario.stopped) runner.cancel();
                const items = scenario.partial
                    ? [{ type: "response.output_text.delta", delta: "Partial answer" }]
                    : [];
                return Promise.resolve(
                    responsesStream(...items, { type: "error", error: scenario.error }),
                );
            }
            return Promise.resolve(
                responsesStream({ type: "response.output_text.delta", delta: "Done" }),
            );
        });

        let running: Promise<void> | undefined;
        h.onSend((text, images, preamble, intentId, retryOf) => {
            appendUserTurn(
                { cfg: deps.cfg, sessionId: deps.sessionId, messages, turnSeq: 0, led: deps.led },
                { text, images, preamble, intentId, retry: retryOf !== undefined },
            );
            running = runner.run();
        });

        await h.send();
        await running;
        assert.equal(bodies.length, 2);
        if (scenario.steered) assert.match(bodies[1], /Change the objective/);
        assert.equal(h.timers.size, scenario.retry ? 1 : 0);
        if (!scenario.retry) {
            assert.equal(
                h.emitted.some(({ event }) => event?.kind === "error"),
                !scenario.stopped,
            );
            return;
        }

        assert.equal(
            h.emitted.some(({ event }) => event?.kind === "error"),
            false,
        );
        await h.retry();
        await running;
        assert.equal(bodies.length, 3);
        assert.equal(bodies[1], bodies[2]);
        assert.equal(messages.filter((message) => message.role === "user").length, 1);
        assert.equal(messages.filter((message) => message.role === "tool").length, 1);
        assert.equal(h.emitted.filter(({ event }) => event?.kind === "tool-start").length, 1);
        assert.ok(h.emitted.some(({ event }) => event?.kind === "text" && event.text === "Done"));
    });
}
