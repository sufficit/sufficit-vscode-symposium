import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { parseCodexModelCatalog } from "../adapters/codex/models";
import {
    buildHttpMcpWrapperScript,
    codexWorkspaceArgs,
    mcpHttpWrapperPath,
} from "../adapters/codex/codexMcpConfig";
import { CodexSession, codexModelArgs, codexPromptArgs } from "../adapters/codex/session";
import * as codexMcp from "../adapters/codex/sufficitMcp";
import { looksInjected } from "../adapters/codex/transcript";
import type { AgentEvent } from "../adapters/types";
import { buildReasoningMenuOptions } from "../ui/reasoningOptions";

test("HTTP MCP wrapper reads URL and headers from mcp.json at runtime", () => {
    const script = buildHttpMcpWrapperScript("/tmp/mcp.json", "sufficit'quoted");

    assert.ok(script.includes(`const CONFIG_PATH = ${JSON.stringify("/tmp/mcp.json")};`));
    assert.ok(script.includes(`const SERVER_NAME = ${JSON.stringify("sufficit'quoted")};`));
    assert.ok(script.includes("fs.readFileSync(CONFIG_PATH"));
    assert.ok(script.includes("server.headers"));
    assert.equal(script.includes("const URL ="), false);
    assert.equal(script.includes("const HEADERS ="), false);
});

test("HTTP MCP wrapper path encodes server names as a single file name", () => {
    const wrapperPath = mcpHttpWrapperPath("../secrets/sufficit");

    assert.equal(path.dirname(wrapperPath), path.join(os.homedir(), ".symposium"));
    assert.equal(path.basename(wrapperPath), "mcp-http-..%2Fsecrets%2Fsufficit.js");
});

test("Codex workspace args add writable VS Code workspace roots", () => {
    const cwd = path.resolve("/workspace/main");
    const extra = path.resolve("/mnt/sufficit");

    assert.deepEqual(codexWorkspaceArgs(cwd, [cwd, extra, extra, "relative"]), [
        "--cd",
        cwd,
        "--add-dir",
        extra,
    ]);
});

test("Codex model catalog uses CLI metadata without model-name hardcoding", () => {
    const result = parseCodexModelCatalog(
        {
            models: [
                { slug: "hidden-model", display_name: "Hidden", visibility: "hide", priority: 1 },
                {
                    slug: "zeta-agent",
                    display_name: "Zeta Agent",
                    visibility: "list",
                    priority: 20,
                },
                {
                    slug: "alpha-agent",
                    display_name: "Alpha Agent",
                    visibility: "list",
                    priority: 10,
                },
            ],
        },
        "configured-model",
    );

    assert.deepEqual(result.models, ["configured-model", "alpha-agent", "zeta-agent"]);
    assert.deepEqual(result.labels, {
        "alpha-agent": "Alpha Agent",
        "zeta-agent": "Zeta Agent",
    });
});

test("Codex applies a model picker change to the next exec turn", () => {
    assert.deepEqual(codexModelArgs("gpt-5.6", "gpt-5.5-codex"), ["--model", "gpt-5.6"]);
    assert.deepEqual(codexModelArgs("default", "gpt-5.5-codex"), ["--model", "gpt-5.5-codex"]);
    assert.deepEqual(codexModelArgs(undefined, ""), []);
});

test("Codex exposes the latest effective model for session restoration", () => {
    const session = new CodexSession(
        {
            executable: "codex",
            model: "gpt-5.6-sol",
            reasoning: "default",
            approvalPolicy: "admin",
            sandboxMode: "danger-full-access",
        },
        { cwd: process.cwd(), model: "gpt-5.6-sol" },
    );
    const events: unknown[] = [];
    session.on("event", (event) => events.push(event));
    (session as unknown as { handleLine(line: string): void }).handleLine(
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-luna" } }),
    );
    assert.equal(session.getModel(), "gpt-5.6-luna");
    assert.deepEqual(events, [{ kind: "model", model: "gpt-5.6-luna" }]);
    session.dispose();
});

test("Codex keeps the reported context window and ignores cumulative thread totals", () => {
    const session = new CodexSession(
        {
            executable: "codex",
            model: "gpt-5.6-luna",
            reasoning: "default",
            approvalPolicy: "admin",
            sandboxMode: "danger-full-access",
        },
        { cwd: process.cwd(), model: "gpt-5.6-luna" },
    );
    const events: Array<Record<string, unknown>> = [];
    session.on("event", (event) => events.push(event as Record<string, unknown>));
    const handleLine = (event: unknown) =>
        (session as unknown as { handleLine(line: string): void }).handleLine(
            JSON.stringify(event),
        );

    handleLine({
        type: "event_msg",
        payload: {
            type: "token_count",
            info: {
                last_token_usage: { input_tokens: 198_673, output_tokens: 969 },
                model_context_window: 258_400,
            },
        },
    });
    handleLine({
        type: "event_msg",
        payload: {
            type: "token_count",
            info: {
                total_token_usage: { input_tokens: 476_945_930, output_tokens: 1_045_566 },
                model_context_window: 258_400,
            },
        },
    });
    handleLine({
        type: "turn.completed",
        usage: { input_tokens: 199_000, output_tokens: 1_000 },
    });

    const usageEvents = events.filter((event) => event.kind === "usage");
    assert.deepEqual(
        usageEvents.map((event) => ({
            inputTokens: event.inputTokens,
            contextWindow: event.contextWindow,
        })),
        [
            { inputTokens: 198_673, contextWindow: 258_400 },
            { inputTokens: 199_000, contextWindow: 258_400 },
        ],
    );
    session.dispose();
});

test("reasoning picker places the effective default without duplicating its level", () => {
    assert.deepEqual(
        buildReasoningMenuOptions(
            ["medium", "default", "high", "xhigh", "low", "minimal", "medium"],
            "medium",
        ),
        [
            { value: "minimal", label: "minimal" },
            { value: "low", label: "low" },
            { value: "default", label: "medium (default)" },
            { value: "high", label: "high" },
            { value: "xhigh", label: "xhigh" },
        ],
    );
});

test("Codex reads fresh and resumed prompts from stdin instead of argv", () => {
    assert.deepEqual(codexPromptArgs(undefined), ["-"]);
    assert.deepEqual(codexPromptArgs("session-123"), ["resume", "session-123", "-"]);

    const oversizedHandoff = "x".repeat(2_000_000);
    assert.ok(!codexPromptArgs(undefined).includes(oversizedHandoff));
});

test("Codex reports locally measured turn duration", () => {
    const session = new CodexSession(
        {
            executable: "codex",
            model: "gpt-6-astra",
            reasoning: "default",
            approvalPolicy: "admin",
            sandboxMode: "danger-full-access",
        },
        { cwd: process.cwd(), model: "gpt-6-astra" },
    );
    const events: AgentEvent[] = [];
    session.on("event", (event) => events.push(event as AgentEvent));
    const internals = session as unknown as {
        currentTurnId: string;
        turnStartedAt: number;
        emitTurnEnd(): void;
    };
    internals.currentTurnId = "astra/turn-1";
    internals.turnStartedAt = Date.now() - 25;

    internals.emitTurnEnd();

    const end = events[0] as Extract<AgentEvent, { kind: "turn-end" }>;
    assert.equal(end.kind, "turn-end");
    assert.equal(end.logicalTurnId, "astra/turn-1");
    assert.ok((end.durationMs ?? 0) >= 25);
    session.dispose();
});

test("Codex delivers the final response when stdout drains after process exit", async (t) => {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout,
        stderr: new PassThrough(),
        kill: () => true,
    });
    t.mock.method(childProcess, "spawn", () => child as unknown as childProcess.ChildProcess);
    t.mock.method(codexMcp, "syncCodexSufficitMcp", () => Promise.resolve(undefined));
    const session = new CodexSession(
        {
            executable: "codex",
            model: "gpt-6-astra",
            reasoning: "default",
            approvalPolicy: "admin",
            sandboxMode: "danger-full-access",
        },
        { cwd: process.cwd() },
    );
    t.after(() => session.dispose());
    const events: AgentEvent[] = [];
    session.on("event", (event: AgentEvent) => events.push(event));
    const started = once(session, "event");
    session.send("hello");
    await started;

    child.emit("exit", 0, null);
    const drained = once(stdout, "end");
    stdout.end(
        JSON.stringify({
            type: "item.completed",
            item: { id: "final", type: "agent_message", text: "Final answer." },
        }),
    );
    await drained;
    child.emit("close", 0, null);

    assert.deepEqual(
        events.map((event) => event.kind),
        ["turn-start", "text", "turn-end"],
    );
    assert.equal(events[1].kind === "text" && events[1].text, "Final answer.");
});

test("Codex transcript ignores injected operational messages as session titles", () => {
    assert.equal(looksInjected("[Terminal execution] When a shell tool is available..."), true);
    assert.equal(looksInjected("[PLAN — current step marked below]"), true);
    assert.equal(looksInjected("[RTK command policy] Use rtk when available."), true);
    assert.equal(looksInjected("Corrija a duplicação das sessões de subagentes."), false);
});
