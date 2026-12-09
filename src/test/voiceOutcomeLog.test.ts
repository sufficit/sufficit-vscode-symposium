import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as vscode from "vscode";
import { setSymposiumOutput } from "../extension/log";
import { handleVoiceMessage } from "../ui/surfaceMessageVoice";
import type { SurfaceMessagesDeps } from "../ui/surfaceMessagesTypes";

const START_COMMAND = "workbench.action.editorDictation.start";

interface Harness {
    posted: Array<Record<string, unknown>>;
    log: string[];
    commands: string[];
    deps: SurfaceMessagesDeps;
    setTranscript(text: string): void;
    /** Holds the next editor-dictation start command until the returned function is called. */
    holdNextStart(): () => void;
}

/**
 * Routes voice messages through the host handler with VS Code Speech selected,
 * capturing what reaches the webview and the Symposium log.
 */
function installVoiceHost(t: TestContext, providerInstalled: boolean): Harness {
    const posted: Array<Record<string, unknown>> = [];
    const log: string[] = [];
    const commands: string[] = [];
    let transcript = "";
    let parkedStart: Promise<void> | undefined;
    setSymposiumOutput({
        appendLine: (line: string) => {
            log.push(line);
        },
    } as unknown as vscode.OutputChannel);
    // The bridge keeps the active dictation in module state: release it so the
    // next test starts without a session in progress.
    t.after(async () => {
        const { cancelVscodeSpeechDictation } = await import("../voice/vscodeSpeechBridge");
        await cancelVscodeSpeechDictation();
        setSymposiumOutput(undefined as unknown as vscode.OutputChannel);
    });

    const dictation = {
        uri: { toString: () => "untitled:Untitled-1" },
        isClosed: false,
        isDirty: false,
        getText: () => transcript,
        lineCount: 1,
        lineAt: () => ({ range: { end: { line: 0, character: 0 } } }),
    };
    const provider = {
        id: "ms-vscode.vscode-speech",
        isActive: true,
        packageJSON: { activationEvents: ["onSpeech"] },
        activate: () => Promise.resolve(undefined),
    };

    const host = vscode as unknown as Record<string, Record<string, unknown>>;
    host.workspace.getConfiguration = (section: string) => ({
        get: (key: string, fallback: unknown) =>
            section === "symposium.voice" && key === "engine" ? "vscode-speech" : fallback,
        inspect: () => undefined,
        update: () => Promise.resolve(),
    });
    host.workspace.openTextDocument = () => Promise.resolve(dictation);
    host.workspace.applyEdit = () => Promise.resolve(true);
    host.window.showTextDocument = () => Promise.resolve({ viewColumn: vscode.ViewColumn.Two });
    host.extensions.getExtension = () => (providerInstalled ? provider : undefined);
    host.extensions.all = providerInstalled ? [provider] : [];
    host.commands.executeCommand = (command: string) => {
        commands.push(command);
        return command === START_COMMAND && parkedStart ? parkedStart : Promise.resolve(undefined);
    };
    // Releasing a session clears the transcript through these before closing the tab.
    Object.assign(host, {
        Position: class {},
        Range: class {},
        WorkspaceEdit: class {
            delete() {}
        },
    });

    return {
        posted,
        log,
        commands,
        deps: {
            post: (message: unknown) => {
                posted.push(message as Record<string, unknown>);
            },
            restoreFocus: () => undefined,
        } as unknown as SurfaceMessagesDeps,
        setTranscript: (text: string) => {
            transcript = text;
        },
        holdNextStart: () => {
            let release = (): void => undefined;
            parkedStart = new Promise<void>((resolve) => {
                release = resolve;
            });
            return () => {
                parkedStart = undefined;
                release();
            };
        },
    };
}

/** Voice lines of the Symposium log, without timestamp and elapsed time. */
function voiceLines(harness: Harness): string[] {
    return harness.log
        .map((line) => /^\S+ (.+)$/.exec(line)?.[1] ?? line)
        .filter((line) => line.startsWith("[voice] "))
        .map((line) => line.replace(/ in \d+ ms/, ""));
}

/** Lets timers and microtasks run until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (!condition() && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(condition(), "expected condition was not reached in time");
}

test("a microphone start that fails names the engine, the capture and the reason in the log", async (t) => {
    const harness = installVoiceHost(t, false);

    await handleVoiceMessage({ type: "voice-start", captureId: "cap-1" }, harness.deps);

    assert.deepEqual(voiceLines(harness), [
        "[voice] start failed (engine vscode-speech) (capture cap-1): Install and enable ms-vscode.vscode-speech, then run the voice diagnostic again.",
    ]);
    assert.deepEqual(harness.posted, [
        {
            type: "voice-recording",
            ok: false,
            captureId: "cap-1",
            error: "Install and enable ms-vscode.vscode-speech, then run the voice diagnostic again.",
        },
    ]);
});

test("a microphone start that works is logged with its engine once recording is active", async (t) => {
    const harness = installVoiceHost(t, true);

    await handleVoiceMessage({ type: "voice-start", captureId: "cap-1" }, harness.deps);

    assert.deepEqual(voiceLines(harness), [
        "[voice] recording started (engine vscode-speech) (capture cap-1)",
    ]);
    assert.deepEqual(harness.posted, [{ type: "voice-recording", ok: true, captureId: "cap-1" }]);
});

test("a start that loses to a concurrent cancel is logged as cancelled, not as a failure", async (t) => {
    const harness = installVoiceHost(t, true);
    const release = harness.holdNextStart();

    const start = handleVoiceMessage({ type: "voice-start", captureId: "cap-1" }, harness.deps);
    await until(() => harness.commands.includes(START_COMMAND));
    const cancel = handleVoiceMessage({ type: "voice-cancel", captureId: "cap-1" }, harness.deps);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([start, cancel]);

    assert.deepEqual(voiceLines(harness).sort(), [
        "[voice] capture cancelled (capture cap-1)",
        "[voice] start cancelled by a concurrent cancel (capture cap-1)",
    ]);
    assert.deepEqual(harness.posted, [
        {
            type: "voice-recording",
            ok: false,
            captureId: "cap-1",
            error: "VS Code dictation was cancelled.",
        },
    ]);
});

test("a finished transcription is logged by length and never by content", async (t) => {
    const harness = installVoiceHost(t, true);
    await handleVoiceMessage({ type: "voice-start", captureId: "cap-1" }, harness.deps);
    const spoken = "frase dita que nao pode aparecer no log";
    harness.setTranscript(spoken);

    await handleVoiceMessage({ type: "voice-stop", captureId: "cap-1" }, harness.deps);

    assert.deepEqual(voiceLines(harness).slice(1), [
        `[voice] transcription finished (${spoken.length} chars) (capture cap-1)`,
    ]);
    assert.ok(harness.log.every((line) => !line.includes("frase dita")));
    assert.deepEqual(harness.posted.at(-1), {
        type: "stt-result",
        text: spoken,
        captureId: "cap-1",
        final: true,
    });
});

test("a cancelled capture and a stop without a session are logged with their outcome", async (t) => {
    const harness = installVoiceHost(t, true);

    await handleVoiceMessage({ type: "voice-cancel", captureId: "cap-2" }, harness.deps);
    await handleVoiceMessage({ type: "voice-stop", captureId: "cap-3" }, harness.deps);

    assert.deepEqual(voiceLines(harness), [
        "[voice] capture cancelled (capture cap-2)",
        "[voice] transcription failed (capture cap-3): VS Code Speech dictation is not in progress.",
    ]);
});

test("a capture id is kept out of the log unless it is a plain identifier", async (t) => {
    const harness = installVoiceHost(t, true);

    await handleVoiceMessage(
        { type: "voice-cancel", captureId: "cap 4\nforged log line" },
        harness.deps,
    );

    assert.deepEqual(voiceLines(harness), ["[voice] capture cancelled"]);
});
