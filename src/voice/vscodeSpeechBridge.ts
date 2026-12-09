/**
 * Bridge to the VS Code Speech provider installed in the desktop UI.
 *
 * VS Code does not expose `ISpeechService` to third-party extensions. It does,
 * however, expose editor-dictation commands backed by that service. We run
 * those commands against a disposable text document and return its contents.
 *
 * The document lives only in memory (untitled, never written to disk) and is
 * shown in a side column with focus preserved, so the user's current editor is
 * never replaced. Editor dictation writes through a visible code editor, so the
 * side editor cannot be fully hidden; it is closed as soon as the session ends.
 */
import * as vscode from "vscode";
import { settleWithin } from "../infrastructure/vscode/commandDeadline";
import { speechActivationError, waitForSpeechActivations } from "./vscodeSpeechActivation";

export const VSCODE_SPEECH_EXTENSION_ID = "ms-vscode.vscode-speech";

const START_DICTATION_COMMAND = "workbench.action.editorDictation.start";
const STOP_DICTATION_COMMAND = "workbench.action.editorDictation.stop";
const TRANSCRIPT_QUIET_MS = 350;
const TRANSCRIPT_SETTLE_TIMEOUT_MS = 1_500;
const DICTATION_TOGGLE_SETTLE_MS = 150;
// With the 5s activation deadline both stay under the webview's 10s open watchdog;
// the workbench itself waits for `onSpeech` and for this command without a timeout.
const DICTATION_START_TIMEOUT_MS = 3_000;
const DICTATION_CANCEL_TIMEOUT_MS = 500;
const REVERT_AND_CLOSE_COMMAND = "workbench.action.revertAndCloseActiveEditor";

let startInFlight: Promise<boolean> | undefined;
let cancellationGeneration = 0;

interface DictationSession {
    document: vscode.TextDocument;
    column: vscode.ViewColumn | undefined;
    restoreFocus: () => void | Thenable<void>;
}

let activeSession: DictationSession | undefined;

export interface VscodeSpeechStatus {
    supported: boolean;
    installed: boolean;
    extensionId: string;
}

/** Kept for activation compatibility; the bridge no longer touches disk. */
export function initVscodeSpeechBridge(_globalStoragePath?: string): void {
    // In-memory documents need no storage directory.
}

/** Static provider state. A real microphone session remains the final probe. */
export function getVscodeSpeechStatus(): VscodeSpeechStatus {
    const supported = vscode.env.uiKind !== vscode.UIKind.Web;
    return {
        supported,
        installed:
            supported && vscode.extensions.getExtension(VSCODE_SPEECH_EXTENSION_ID) !== undefined,
        extensionId: VSCODE_SPEECH_EXTENSION_ID,
    };
}

/**
 * Activate every extension declaring `onSpeech` (among them the provider whose
 * registration flips `hasSpeechProvider`); editor dictation would otherwise
 * wait forever on the first one that never finishes activating.
 */
async function ensureProviderExtensionActive(): Promise<void> {
    const { pending } = await waitForSpeechActivations();
    if (pending.length > 0) {
        throw speechActivationError(pending);
    }
}

export function isVscodeSpeechAvailable(): boolean {
    const status = getVscodeSpeechStatus();
    return status.supported && status.installed;
}

/** Install the Microsoft provider through the same workbench that owns speech. */
export async function installVscodeSpeechProvider(): Promise<VscodeSpeechStatus> {
    const before = getVscodeSpeechStatus();
    if (!before.supported) {
        throw new Error("VS Code Speech is available only in the desktop VS Code UI.");
    }
    if (before.installed) {
        return before;
    }

    await vscode.commands.executeCommand(
        "workbench.extensions.installExtension",
        VSCODE_SPEECH_EXTENSION_ID,
    );
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        const status = getVscodeSpeechStatus();
        if (status.installed) {
            return status;
        }
        await delay(250);
    }

    throw new Error(
        `VS Code did not activate ${VSCODE_SPEECH_EXTENSION_ID}. Reload the window and diagnose again.`,
    );
}

/** Start editor dictation. Returns false when a concurrent cancel won the race. */
export async function startVscodeSpeechDictation(
    language: string,
    restoreFocus: () => void | Thenable<void> = () => undefined,
): Promise<boolean> {
    if (activeSession || startInFlight) {
        throw new Error("VS Code Speech dictation is already in progress.");
    }
    const generation = cancellationGeneration;
    const pending = createAndStartSession(language, generation, restoreFocus);
    startInFlight = pending;
    try {
        return await pending;
    } finally {
        if (startInFlight === pending) {
            startInFlight = undefined;
        }
    }
}

async function createAndStartSession(
    language: string,
    generation: number,
    restoreFocus: () => void | Thenable<void>,
): Promise<boolean> {
    const status = getVscodeSpeechStatus();
    if (!status.supported) {
        throw new Error("VS Code Speech is unavailable in web/code-server sessions.");
    }
    if (!status.installed) {
        throw new Error(
            `Install and enable ${VSCODE_SPEECH_EXTENSION_ID}, then run the voice diagnostic again.`,
        );
    }

    // Editor dictation reads this native setting; command arguments are ignored.
    const voiceConfig = vscode.workspace.getConfiguration("accessibility.voice");
    if (voiceConfig.get<string>("speechLanguage") !== language) {
        await voiceConfig.update("speechLanguage", language, vscode.ConfigurationTarget.Global);
    }

    // Untitled in-memory document: nothing is created on disk.
    const document = await vscode.workspace.openTextDocument({
        language: "plaintext",
        content: "",
    });
    const session: DictationSession = { document, column: undefined, restoreFocus };
    activeSession = session;

    try {
        if (generation !== cancellationGeneration) {
            await releaseSession(session);
            return false;
        }
        const editor = await vscode.window.showTextDocument(document, {
            viewColumn: vscode.ViewColumn.Beside,
            preview: true,
            preserveFocus: false,
        });
        session.column = editor.viewColumn;
        await ensureProviderExtensionActive();
        await startEditorDictation();
        // The command requires an ICodeEditor only while creating its speech
        // session. Immediately return to the Symposium composer; the provider
        // keeps writing into `document` through the retained editor model.
        await session.restoreFocus();
        if (generation !== cancellationGeneration) {
            await stopAndReleaseSession(session);
            return false;
        }
        return true;
    } catch (error) {
        await releaseSession(session);
        throw error;
    }
}

/** Stop dictation and return the final non-empty transcript written by VS Code. */
export async function stopVscodeSpeechDictation(): Promise<string> {
    if (startInFlight) {
        await startInFlight;
    }
    const session = takeActiveSession();
    if (!session) {
        throw new Error("VS Code Speech dictation is not in progress.");
    }

    try {
        await revealSessionEditor(session);
        await vscode.commands.executeCommand(STOP_DICTATION_COMMAND);
        await waitForTranscriptToSettle(session.document);
        const transcript = session.document.getText().trim();
        if (!transcript) {
            throw new Error(
                `VS Code Speech returned no transcript. Verify ${VSCODE_SPEECH_EXTENSION_ID}, microphone access, and the selected speech language.`,
            );
        }
        return transcript;
    } finally {
        await releaseSession(session);
        await session.restoreFocus();
    }
}

/** Cancel any starting/active dictation without returning provisional text. */
export async function cancelVscodeSpeechDictation(): Promise<void> {
    cancellationGeneration += 1;
    if (startInFlight) {
        await startInFlight.catch(() => undefined);
    }
    const session = takeActiveSession();
    if (session) {
        await stopAndReleaseSession(session);
        await session.restoreFocus();
    }
}

function takeActiveSession(): DictationSession | undefined {
    const session = activeSession;
    activeSession = undefined;
    return session;
}

async function stopAndReleaseSession(session: DictationSession): Promise<void> {
    if (activeSession === session) {
        activeSession = undefined;
    }
    try {
        await revealSessionEditor(session);
        await vscode.commands.executeCommand(STOP_DICTATION_COMMAND);
    } catch {
        // The stop command is best-effort; cleanup is still mandatory.
    }
    await releaseSession(session);
}

async function releaseSession(session: DictationSession): Promise<void> {
    if (activeSession === session) {
        activeSession = undefined;
    }
    // The transcript was already harvested from the in-memory model, but the
    // provider wrote it through editor edits, so the untitled document is
    // dirty. An untitled document without an associated path stops being dirty
    // once its content is empty, so clear it through a workspace edit (no focus
    // or active-editor dependency) before closing. If it is still dirty, fall
    // back to revert-and-close on the revealed editor, which never prompts.
    try {
        await clearDocument(session.document);
        if (session.document.isDirty) {
            await revealSessionEditor(session);
            await vscode.commands.executeCommand("workbench.action.files.revert");
            await vscode.commands.executeCommand(REVERT_AND_CLOSE_COMMAND);
        }
        await closeDictationTab(session.document);
    } catch {
        // Best effort: a lingering empty tab is cosmetic, cleanup continues.
    }
}

async function clearDocument(document: vscode.TextDocument): Promise<void> {
    if (document.isClosed || document.getText().length === 0) {
        return;
    }
    const edit = new vscode.WorkspaceEdit();
    const end = document.lineAt(document.lineCount - 1).range.end;
    edit.delete(document.uri, new vscode.Range(new vscode.Position(0, 0), end));
    await vscode.workspace.applyEdit(edit);
}

/** Bring the dictation editor back to front in its own side column. */
async function revealSessionEditor(session: DictationSession): Promise<void> {
    await vscode.window.showTextDocument(session.document, {
        viewColumn: session.column ?? vscode.ViewColumn.Beside,
        preview: true,
        preserveFocus: false,
    });
}

async function closeDictationTab(document: vscode.TextDocument): Promise<void> {
    const uri = document.uri.toString();
    for (const group of vscode.window.tabGroups.all) {
        const tabs = group.tabs.filter((tab) => tabUri(tab)?.toString() === uri);
        if (tabs.length > 0) {
            await vscode.window.tabGroups.close(tabs);
            return;
        }
    }
}

function tabUri(tab: vscode.Tab): vscode.Uri | undefined {
    return (tab.input as { uri?: vscode.Uri } | undefined)?.uri;
}

/**
 * Runs the start command with the built-in backend disabled. The setting is
 * always restored, even when VS Code never settles the command, which is then
 * cancelled so it cannot open the microphone later on.
 */
async function startEditorDictation(): Promise<void> {
    const restoreDictationEnabled = await disableBuiltinEditorDictation();
    let started = false;
    try {
        // Let the workbench re-evaluate command preconditions after the settings write.
        await delay(DICTATION_TOGGLE_SETTLE_MS);
        await settleWithin(
            vscode.commands.executeCommand(START_DICTATION_COMMAND),
            DICTATION_START_TIMEOUT_MS,
            "Starting VS Code editor dictation",
        );
        started = true;
    } finally {
        await restoreDictationEnabled();
        if (!started) {
            await cancelPendingDictation();
        }
    }
}

/** Best-effort stop of a start command that is still pending in the workbench. */
async function cancelPendingDictation(): Promise<void> {
    try {
        await settleWithin(
            vscode.commands.executeCommand(STOP_DICTATION_COMMAND),
            DICTATION_CANCEL_TIMEOUT_MS,
            "Stopping VS Code editor dictation",
        );
    } catch {
        // Best effort: the dictation editor is closed right after anyway.
    }
}

/**
 * Temporarily turn off VS Code's built-in chat dictation backend (default on
 * since 1.141) so the editor dictation command reaches the installed speech
 * provider. Treats every layer that is not explicitly false as on, disables it,
 * and returns a callback restoring the original values.
 */
async function disableBuiltinEditorDictation(): Promise<() => Promise<void>> {
    const config = vscode.workspace.getConfiguration("dictation");
    const inspect = config.inspect<boolean>("enabled");
    const layers: Array<[vscode.ConfigurationTarget, boolean | undefined]> = [
        [vscode.ConfigurationTarget.Global, inspect?.globalValue],
        [vscode.ConfigurationTarget.Workspace, inspect?.workspaceValue],
    ];
    const restores: Array<() => Promise<void>> = [];
    for (const [target, value] of layers) {
        if (value === false) {
            continue;
        }
        try {
            await config.update("enabled", false, target);
        } catch {
            // Policy-locked or transient failure: keep the legacy command path.
            continue;
        }
        restores.push(async () => {
            try {
                await config.update("enabled", value, target);
            } catch {
                // Best effort: the user can reset dictation.enabled manually.
            }
        });
    }
    return async () => {
        for (const restore of restores.reverse()) {
            await restore();
        }
    };
}

async function waitForTranscriptToSettle(document: vscode.TextDocument): Promise<void> {
    const started = Date.now();
    let previous = document.getText();
    let quietSince = Date.now();
    while (Date.now() - started < TRANSCRIPT_SETTLE_TIMEOUT_MS) {
        await delay(75);
        const current = document.getText();
        if (current !== previous) {
            previous = current;
            quietSince = Date.now();
        }
        if (Date.now() - quietSince >= TRANSCRIPT_QUIET_MS) {
            return;
        }
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
