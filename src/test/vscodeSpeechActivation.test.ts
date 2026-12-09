import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { TestContext } from "node:test";
import * as vscode from "vscode";
import {
    cancelVscodeSpeechDictation,
    startVscodeSpeechDictation,
} from "../voice/vscodeSpeechBridge";
import { settleWithin } from "../infrastructure/vscode/commandDeadline";
import { speechActivationError, waitForSpeechActivations } from "../voice/vscodeSpeechActivation";

const START_COMMAND = "workbench.action.editorDictation.start";
const STOP_COMMAND = "workbench.action.editorDictation.stop";
const NEVER = new Promise<undefined>(() => undefined);

interface Outcome {
    ok: boolean;
    value: unknown;
    error: string;
}

interface HostFakes {
    extensions: vscode.Extension<unknown>[];
    executeCommand(command: string): Promise<unknown>;
}

function speechExtension(id: string, activate: () => Promise<unknown>): vscode.Extension<unknown> {
    return {
        id,
        isActive: true,
        packageJSON: { activationEvents: ["onSpeech"] },
        activate,
    } as unknown as vscode.Extension<unknown>;
}

/** Points the shared `vscode` stub at the fakes; returns every recorded settings write. */
function installHost(fakes: HostFakes): string[] {
    const writes: string[] = [];
    const targetName = (target: number): string =>
        Object.entries(vscode.ConfigurationTarget).find(([, value]) => value === target)?.[0] ??
        String(target);
    const document = {
        uri: { toString: () => "untitled:Untitled-1" },
        isClosed: false,
        isDirty: false,
        getText: () => "",
        lineCount: 1,
        lineAt: () => ({ range: { end: { line: 0, character: 0 } } }),
    };
    const host = vscode as unknown as Record<string, Record<string, unknown>>;
    host.workspace.getConfiguration = (section: string) => ({
        get: () => undefined,
        inspect: () => undefined,
        update: (key: string, value: unknown, target: number) => {
            writes.push(`${section}.${key}=${String(value)}@${targetName(target)}`);
            return Promise.resolve();
        },
    });
    host.workspace.openTextDocument = () => Promise.resolve(document);
    host.workspace.applyEdit = () => Promise.resolve(true);
    host.window.showTextDocument = () => Promise.resolve({ viewColumn: vscode.ViewColumn.Two });
    host.commands.executeCommand = fakes.executeCommand;
    host.extensions.getExtension = () =>
        fakes.extensions.find((extension) => extension.id === "ms-vscode.vscode-speech");
    host.extensions.all = fakes.extensions;
    return writes;
}

function dictationWrites(writes: string[]): string[] {
    return writes.filter((write) => write.startsWith("dictation."));
}

const TOGGLED_AND_RESTORED = [
    "dictation.enabled=false@Global",
    "dictation.enabled=false@Workspace",
    "dictation.enabled=undefined@Workspace",
    "dictation.enabled=undefined@Global",
];

function useMockTimers(t: TestContext): void {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
}

/** Flushes microtasks and advances mocked timers until `operation` settles. */
async function settle(operation: Promise<unknown>): Promise<Outcome> {
    const outcome: Outcome = { ok: false, value: undefined, error: "" };
    operation.then(
        (value) => {
            outcome.ok = true;
            outcome.value = value;
        },
        (error: unknown) => {
            outcome.error = error instanceof Error ? error.message : String(error);
        },
    );
    for (let step = 0; step < 40 && !outcome.ok && !outcome.error; step++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!outcome.ok && !outcome.error) {
            mock.timers.tick(250);
        }
    }
    return outcome;
}

test("the onSpeech wait names the extensions still activating when the deadline passes", async () => {
    const result = await waitForSpeechActivations(40, [
        speechExtension("publisher.fast", () => Promise.resolve(undefined)),
        speechExtension("publisher.stuck", () => new Promise(() => undefined)),
    ]);

    assert.deepEqual(result.settled, ["publisher.fast"]);
    assert.deepEqual(result.pending, ["publisher.stuck"]);
    assert.match(
        speechActivationError(result.pending).message,
        /still activating publisher\.stuck \(onSpeech\)/,
    );
});

test("a failed onSpeech activation releases the dictation start", async () => {
    const result = await waitForSpeechActivations(40, [
        speechExtension("publisher.broken", () => Promise.reject(new Error("activation failed"))),
        speechExtension("publisher.remote", () => {
            throw new Error(
                "Cannot activate an extension that is not running in this extension host",
            );
        }),
    ]);

    assert.deepEqual(result.settled, ["publisher.broken", "publisher.remote"]);
    assert.deepEqual(result.pending, []);
});

test("settleWithin keeps the value of an operation that finishes in time", async () => {
    assert.equal(await settleWithin(Promise.resolve("ok"), 1_000, "subject"), "ok");
});

test("settleWithin reports the subject once the deadline passes", async () => {
    await assert.rejects(
        settleWithin(NEVER, 20, "Starting VS Code editor dictation"),
        /Starting VS Code editor dictation did not finish within \d+ seconds?\./,
    );
});

test("a start command VS Code never settles is reported and leaves no dictation toggle behind", async (t) => {
    useMockTimers(t);
    const writes = installHost({
        extensions: [speechExtension("ms-vscode.vscode-speech", () => Promise.resolve(undefined))],
        executeCommand: (command) =>
            command === START_COMMAND ? NEVER : Promise.resolve(undefined),
    });

    const first = await settle(startVscodeSpeechDictation("pt-BR"));
    assert.equal(first.ok, false);
    assert.match(first.error, /Starting VS Code editor dictation did not finish within 3 seconds/);
    assert.deepEqual(dictationWrites(writes), TOGGLED_AND_RESTORED);

    // No "dictation is already in progress": the failed start released the bridge.
    const second = await settle(startVscodeSpeechDictation("pt-BR"));
    assert.match(second.error, /Starting VS Code editor dictation did not finish within 3 seconds/);
});

test("an onSpeech extension that never activates fails the start before any setting is touched", async (t) => {
    useMockTimers(t);
    const writes = installHost({
        extensions: [
            speechExtension("ms-vscode.vscode-speech", () => Promise.resolve(undefined)),
            speechExtension("publisher.stuck", () => new Promise(() => undefined)),
        ],
        executeCommand: () => Promise.resolve(undefined),
    });

    const outcome = await settle(startVscodeSpeechDictation("pt-BR"));

    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /still activating publisher\.stuck \(onSpeech\)/);
    assert.deepEqual(dictationWrites(writes), []);
});

test("a start VS Code settles reports recording only after the toggle and the focus are restored", async (t) => {
    useMockTimers(t);
    const order: string[] = [];
    const writes = installHost({
        extensions: [speechExtension("ms-vscode.vscode-speech", () => Promise.resolve(undefined))],
        executeCommand: (command) => {
            order.push(command);
            return Promise.resolve(undefined);
        },
    });

    const outcome = await settle(
        startVscodeSpeechDictation("pt-BR", () => {
            order.push("focus");
        }),
    );
    assert.equal(outcome.value, true);
    assert.deepEqual(order, [START_COMMAND, "focus"]);
    assert.deepEqual(dictationWrites(writes), TOGGLED_AND_RESTORED);

    // Cancelling a started session stops dictation and hands focus back to the composer.
    await cancelVscodeSpeechDictation();
    assert.deepEqual(order, [START_COMMAND, "focus", STOP_COMMAND, "focus"]);
});
