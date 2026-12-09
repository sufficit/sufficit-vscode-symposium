import assert from "node:assert/strict";
import { test, mock, type TestContext } from "node:test";
import { PassThrough } from "node:stream";
import type * as http from "http";
import * as vscode from "vscode";
import { runLocalTool } from "../adapters/aiTools/localRun";
import { runAiTool } from "../adapters/aiTools/run";
import type { ToolContext } from "../adapters/aiTools/types";
import { handleBridgeRequest } from "../api/bridgeRequest";
import { CommandTimeoutError, settleWithin } from "../infrastructure/vscode/commandDeadline";

const NEVER = new Promise<undefined>(() => undefined);

function useMockTimers(t: TestContext): void {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
}

function stubExecuteCommand(
    t: TestContext,
    executeCommand: (command: string) => Promise<unknown>,
): void {
    const commands = vscode.commands as unknown as Record<string, unknown>;
    const previous = commands.executeCommand;
    commands.executeCommand = executeCommand;
    t.after(() => {
        commands.executeCommand = previous;
    });
}

async function flushMicrotasks(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

interface BridgeReply {
    status: number;
    body: string;
    log: string[];
}

/** Posts an allowed command to the bridge; resolves once the HTTP response is written. */
function postBridgeCommand(body: unknown): Promise<BridgeReply> {
    const token = "secret-token";
    const request = new PassThrough() as unknown as http.IncomingMessage;
    Object.assign(request, {
        method: "POST",
        url: "/vscode/command",
        headers: { host: "localhost", authorization: `Bearer ${token}` },
    });
    const reply: BridgeReply = { status: 0, body: "", log: [] };
    const handled = handleBridgeRequest(
        request,
        {
            writeHead: (status: number) => {
                reply.status = status;
            },
            end: (payload?: string) => {
                reply.body = payload ?? "";
            },
        } as unknown as http.ServerResponse,
        token,
        {
            api: { version: "1.0.0" } as never,
            log: (message: string) => {
                reply.log.push(message);
            },
            setLastRejection: () => undefined,
        },
    );
    // The bridge attaches its body listeners before it first yields, so no chunk is lost.
    (request as unknown as NodeJS.WritableStream).end(JSON.stringify(body));
    return handled.then(() => reply);
}

test("a command VS Code never settles is reported as a CommandTimeoutError", async (t) => {
    useMockTimers(t);
    const pending = settleWithin(NEVER, 30_000, "Opening the URL in Simple Browser").catch(
        (error: unknown) => error,
    );
    await flushMicrotasks();
    mock.timers.tick(30_000);

    const error = await pending;
    assert.ok(error instanceof CommandTimeoutError);
    assert.equal(
        error.message,
        "Opening the URL in Simple Browser did not finish within 30 seconds.",
    );
});

test("open_url answers the agent with an error instead of blocking on a stuck Simple Browser", async (t) => {
    useMockTimers(t);
    stubExecuteCommand(t, () => NEVER);

    const pending = runAiTool("open_url", { url: "https://example.com" }, {} as ToolContext);
    await flushMicrotasks();
    mock.timers.tick(10_000);

    assert.equal(
        await pending,
        JSON.stringify({
            error: "CommandTimeoutError: Opening the URL in Simple Browser did not finish within 10 seconds.",
        }),
    );
});

test("open_url reports the opened URL once the command settles", async (t) => {
    const calls: string[] = [];
    stubExecuteCommand(t, (command) => {
        calls.push(command);
        return Promise.resolve(undefined);
    });

    const result = await runLocalTool(
        "open_url",
        { url: "https://example.com" },
        {} as ToolContext,
    );

    assert.equal(result, JSON.stringify({ opened: "https://example.com" }));
    assert.deepEqual(calls, ["simpleBrowser.show"]);
});

test("bridge answers 504 and logs it when an allowed command never settles", async (t) => {
    useMockTimers(t);
    stubExecuteCommand(t, () => NEVER);

    const pending = postBridgeCommand({ id: "vscode.open" });
    await flushMicrotasks();
    mock.timers.tick(30_000);
    const reply = await pending;

    assert.equal(reply.status, 504);
    assert.deepEqual(JSON.parse(reply.body), {
        error: "Bridge command vscode.open did not finish within 30 seconds.",
    });
    assert.deepEqual(reply.log, [
        "[bridge] Bridge command vscode.open did not finish within 30 seconds. The command may still run later.",
    ]);
});

test("bridge still returns the command result when it settles", async (t) => {
    stubExecuteCommand(t, (command) =>
        Promise.resolve(command === "vscode.open" ? "opened" : undefined),
    );

    const reply = await postBridgeCommand({ id: "vscode.open", args: ["https://example.com"] });

    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body), { ok: true, result: "opened" });
});

test("bridge still answers 500 when the command fails for another reason", async (t) => {
    stubExecuteCommand(t, () => Promise.reject(new Error("boom")));

    const reply = await postBridgeCommand({ id: "vscode.open" });

    assert.equal(reply.status, 500);
    assert.deepEqual(JSON.parse(reply.body), { error: "internal error" });
});
