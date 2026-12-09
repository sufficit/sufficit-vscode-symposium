import assert from "node:assert/strict";
import { test, mock, type TestContext } from "node:test";
import * as vscode from "vscode";
import { probeSpeechActivation } from "../ui/configVoiceHandler";
import type { SttDiagnosticSnapshot } from "../voice/sttDiagnostic";

function snapshot(engine: string, providerInstalled: boolean): SttDiagnosticSnapshot {
    return {
        availability: { "vscode-speech": providerInstalled },
        settings: { engine } as unknown as SttDiagnosticSnapshot["settings"],
        models: [],
    };
}

function speechExtension(id: string, activate: () => Promise<unknown>): vscode.Extension<unknown> {
    return {
        id,
        isActive: true,
        packageJSON: { activationEvents: ["onSpeech"] },
        activate,
    } as unknown as vscode.Extension<unknown>;
}

function stubInstalledExtensions(t: TestContext, extensions: unknown[]): void {
    const host = vscode as unknown as Record<string, Record<string, unknown>>;
    const previous = host.extensions.all;
    host.extensions.all = extensions;
    t.after(() => {
        host.extensions.all = previous;
    });
}

test("the voice diagnostic waits for onSpeech activations only for an installed VS Code Speech engine", async () => {
    assert.equal(await probeSpeechActivation(snapshot("vscode-speech", false)), undefined);
    assert.equal(await probeSpeechActivation(snapshot("whisper-cpp", true)), undefined);
    assert.equal(await probeSpeechActivation(snapshot("auto", true)), undefined);
});

test("the voice diagnostic names the onSpeech extension that is still activating", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    stubInstalledExtensions(t, [
        speechExtension("publisher.stuck", () => new Promise(() => undefined)),
    ]);

    const probe = probeSpeechActivation(snapshot("vscode-speech", true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    mock.timers.tick(5_000);

    assert.deepEqual(await probe, { pending: ["publisher.stuck"] });
});

test("the voice diagnostic reports nothing pending once every onSpeech extension settled", async (t) => {
    stubInstalledExtensions(t, [
        speechExtension("publisher.fast", () => Promise.resolve(undefined)),
    ]);

    assert.deepEqual(await probeSpeechActivation(snapshot("vscode-speech", true)), { pending: [] });
});

test("a probe that cannot run leaves the question unanswered instead of failing the diagnostic", async (t) => {
    stubInstalledExtensions(t, undefined as unknown as unknown[]);

    assert.equal(await probeSpeechActivation(snapshot("vscode-speech", true)), undefined);
});
