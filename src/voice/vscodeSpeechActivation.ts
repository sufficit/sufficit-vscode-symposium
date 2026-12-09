/**
 * `workbench.action.editorDictation.start` only creates its speech session
 * after every extension that declares the `onSpeech` activation event has
 * finished activating, and VS Code waits for that without any timeout. A single
 * extension whose `activate()` never settles (observed with the built-in
 * GitHub.copilot-chat) therefore freezes the command for good: the microphone
 * never opens, the session stays "in progress" and nothing reports an error.
 *
 * Resolving those activations here, under a deadline, lets the bridge fail
 * fast and name the extension that is stuck instead of hanging silently.
 */
import * as vscode from "vscode";

const SPEECH_ACTIVATION_EVENT = "onSpeech";
// Generous for a normal activation (about two seconds for the built-in chat extension
// in a session where it finished) and paired with the start deadline in vscodeSpeechBridge.ts.
const SPEECH_ACTIVATION_TIMEOUT_MS = 5_000;

interface SpeechActivationResult {
    /** Extensions declaring `onSpeech` whose activation has settled. */
    readonly settled: readonly string[];
    /** Extensions whose activation was still pending when the deadline passed. */
    readonly pending: readonly string[];
}

function declaresSpeechActivation(extension: vscode.Extension<unknown>): boolean {
    const events: unknown = extension.packageJSON.activationEvents;
    return Array.isArray(events) && events.includes(SPEECH_ACTIVATION_EVENT);
}

/** Activates every `onSpeech` extension and waits for all of them, at most `timeoutMs`. */
export async function waitForSpeechActivations(
    timeoutMs = SPEECH_ACTIVATION_TIMEOUT_MS,
    installed: readonly vscode.Extension<unknown>[] = vscode.extensions.all,
): Promise<SpeechActivationResult> {
    const extensions = installed.filter(declaresSpeechActivation);
    const settled = new Set<string>();
    const activations = extensions.map((extension) => settleActivation(extension, settled));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.all(activations), deadline]);
    if (timer !== undefined && settled.size === extensions.length) {
        clearTimeout(timer);
    }
    return {
        settled: extensions.filter((e) => settled.has(e.id)).map((e) => e.id),
        pending: extensions.filter((e) => !settled.has(e.id)).map((e) => e.id),
    };
}

/** Resolves once the extension has activated or failed; a failure also releases the workbench's wait. */
async function settleActivation(
    extension: vscode.Extension<unknown>,
    settled: Set<string>,
): Promise<void> {
    try {
        await extension.activate();
    } catch {
        // Rejected, or running in another extension host: nothing left to wait for here.
    }
    settled.add(extension.id);
}

/** Error shown when an `onSpeech` extension keeps editor dictation from starting. */
export function speechActivationError(pending: readonly string[]): Error {
    return new Error(
        `VS Code is still activating ${pending.join(", ")} (onSpeech), so editor dictation cannot start yet. ` +
            "Reload the window, or disable that extension, and try again.",
    );
}

/** Awaits `operation`, rejecting with `subject` in the message once `timeoutMs` passes. */
export async function settleWithin<T>(
    operation: Thenable<T>,
    timeoutMs: number,
    subject: string,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const seconds = Math.round(timeoutMs / 1000);
            reject(
                new Error(
                    `${subject} did not finish within ${seconds} second${seconds === 1 ? "" : "s"}.`,
                ),
            );
        }, timeoutMs);
    });
    try {
        return await Promise.race([operation, expired]);
    } finally {
        clearTimeout(timer);
    }
}
