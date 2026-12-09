/**
 * Voice + speech-to-text message handlers for the chat surface.
 *
 * Split out of surfaceMessages.ts so that file stays under the 400-line cap.
 * Each handler takes the surface deps bag and the inbound message, performs the
 * host-side action (native mic capture / transcription), and posts the result
 * back to the webview. Behavior is identical to the inline case bodies.
 */
import type { WebviewToHost } from "../protocol/chat";
import { symposiumLog } from "../extension/log";
import type { SurfaceMessagesDeps } from "./surfaceMessagesTypes";

const previewJobs = new Map<string, Promise<void>>();

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Correlates log lines with one capture; ids are opaque, anything else is dropped. */
function captureLabel(captureId: string | undefined): string {
    return captureId && /^[A-Za-z0-9-]{1,64}$/.test(captureId) ? ` (capture ${captureId})` : "";
}

/**
 * Writes one line per voice outcome to the Symposium log, so a microphone that
 * never starts can be told apart from a start that failed. The transcript is
 * never logged, only its length.
 */
function logVoiceStep(
    outcome: string,
    startedAt: number,
    captureId: string | undefined,
    cause?: unknown,
): void {
    const reason = cause === undefined ? "" : `: ${describeError(cause)}`;
    symposiumLog(
        `[voice] ${outcome} in ${Date.now() - startedAt} ms${captureLabel(captureId)}${reason}`,
    );
}

/** Handles voice capture and transcription messages. Returns true if handled. */
export async function handleVoiceMessage(
    message: WebviewToHost,
    d: SurfaceMessagesDeps,
): Promise<boolean> {
    switch (message?.type) {
        case "voice-start": {
            const startedAt = Date.now();
            let engine = "unknown";
            try {
                const { readSettings } = await import("../voice/sttService");
                const settings = readSettings();
                engine = settings.engine;
                if (settings.engine === "vscode-speech") {
                    const { startVscodeSpeechDictation } =
                        await import("../voice/vscodeSpeechBridge");
                    const started = await startVscodeSpeechDictation(
                        settings.language,
                        d.restoreFocus,
                    );
                    if (!started) {
                        logVoiceStep(
                            "start cancelled by a concurrent cancel",
                            startedAt,
                            message.captureId,
                        );
                        d.post({
                            type: "voice-recording",
                            ok: false,
                            captureId: message.captureId,
                            error: "VS Code dictation was cancelled.",
                        });
                        return true;
                    }
                } else {
                    // Native mic capture in the extension host (no webview
                    // getUserMedia — VS Code drops that permission on reload).
                    const { startCapture } = await import("../voice/recorder");
                    const status = await startCapture(
                        settings.ffmpegPath,
                        {
                            onStatus: (snapshot) => d.post({ type: "voice-status", ...snapshot }),
                            onSilence: message.vad
                                ? (captureId) => d.post({ type: "voice-silence", captureId })
                                : undefined,
                            onSpeech: message.vad
                                ? (captureId) => d.post({ type: "voice-speech", captureId })
                                : undefined,
                        },
                        message.captureId,
                    );
                    d.post({ type: "voice-status", ...status });
                }
                logVoiceStep(`recording started (engine ${engine})`, startedAt, message.captureId);
                d.post({ type: "voice-recording", ok: true, captureId: message.captureId });
            } catch (e) {
                logVoiceStep(`start failed (engine ${engine})`, startedAt, message.captureId, e);
                d.post({
                    type: "voice-recording",
                    ok: false,
                    captureId: message.captureId,
                    error: String((e && (e as Error).message) || e),
                });
            }
            return true;
        }
        case "voice-preview": {
            const existing = previewJobs.get(message.captureId);
            if (existing) {
                await existing;
                return true;
            }
            const job = runVoicePreview(message.captureId, d);
            previewJobs.set(message.captureId, job);
            try {
                await job;
            } finally {
                if (previewJobs.get(message.captureId) === job) {
                    previewJobs.delete(message.captureId);
                }
            }
            return true;
        }
        case "voice-stop": {
            const startedAt = Date.now();
            try {
                await previewJobs.get(message.captureId);
                const { readSettings, transcribeWav } = await import("../voice/sttService");
                let text: string;
                if (readSettings().engine === "vscode-speech") {
                    const { stopVscodeSpeechDictation } =
                        await import("../voice/vscodeSpeechBridge");
                    text = await stopVscodeSpeechDictation();
                } else {
                    const { stopCapture } = await import("../voice/recorder");
                    text = await transcribeWav(await stopCapture());
                }
                logVoiceStep(
                    `transcription finished (${text.length} chars)`,
                    startedAt,
                    message.captureId,
                );
                d.post({ type: "stt-result", text, captureId: message.captureId, final: true });
            } catch (e) {
                logVoiceStep("transcription failed", startedAt, message.captureId, e);
                d.post({
                    type: "stt-error",
                    captureId: message.captureId,
                    error: String((e && (e as Error).message) || e),
                });
            }
            return true;
        }
        case "voice-cancel": {
            const startedAt = Date.now();
            const { readSettings } = await import("../voice/sttService");
            if (readSettings().engine === "vscode-speech") {
                const { cancelVscodeSpeechDictation } = await import("../voice/vscodeSpeechBridge");
                await cancelVscodeSpeechDictation();
            } else {
                const { cancelCapture } = await import("../voice/recorder");
                await cancelCapture();
            }
            logVoiceStep("capture cancelled", startedAt, message.captureId);
            return true;
        }
        case "stt-transcribe": {
            // Local hybrid path: the webview captured audio; transcribe it
            // offline with the configured engine and return the text.
            try {
                const { transcribeAudio } = await import("../voice/sttService");
                const text = await transcribeAudio(message.data, message.mime);
                d.post({
                    type: message.purpose === "preview" ? "voice-preview-result" : "stt-result",
                    captureId: message.captureId,
                    text,
                    final: message.purpose !== "preview",
                });
            } catch (e) {
                d.post({
                    type: message.purpose === "preview" ? "voice-preview-result" : "stt-error",
                    captureId: message.captureId,
                    error: String((e && (e as Error).message) || e),
                });
            }
            return true;
        }
        default:
            return false;
    }
}

async function runVoicePreview(captureId: string, d: SurfaceMessagesDeps): Promise<void> {
    const { readSettings } = await import("../voice/sttService");
    if (readSettings().engine === "sufficit-ai") {
        // Remote transcription is billed per request: transcribe once on stop,
        // never every preview tick.
        d.post({ type: "voice-preview-result", captureId, text: "" });
        return;
    }
    const { finishCapturePreview, prepareCapturePreview } = await import("../voice/recorder");
    const preview = prepareCapturePreview();
    if (!preview || preview.captureId !== captureId) {
        d.post({ type: "voice-preview-result", captureId, text: "" });
        return;
    }
    try {
        const { transcribeWav } = await import("../voice/sttService");
        const text = await transcribeWav(preview.wavPath);
        d.post({
            type: "voice-preview-result",
            captureId,
            text: finishCapturePreview(preview, text, true),
        });
    } catch (e) {
        finishCapturePreview(preview, "", false);
        d.post({
            type: "voice-preview-result",
            captureId,
            error: String((e && (e as Error).message) || e),
        });
    }
}
