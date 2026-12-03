import { isTransientErrorMessage } from "../transientError";
import { consumeStream } from "./streamConsume";
import type { TurnRunnerDeps } from "./turnRunnerDeps";

const WAIT_NOTICE_MS = 30_000;

/** One visible wait notice per silent provider request, without masking the watchdog. */
export function startStreamWaitNotice(
    emit: TurnRunnerDeps["emit"],
    schedule: typeof setTimeout = setTimeout,
    cancel: typeof clearTimeout = clearTimeout,
): { progress(): void; stop(): void } {
    let waiting = true;
    const timer = schedule(() => {
        if (waiting) {
            waiting = false;
            emit({
                kind: "status-notice",
                text: "No visible update from Sufficit AI for over 30 seconds. This turn is still active; completed tool results are saved.",
                transcript: true,
            });
        }
    }, WAIT_NOTICE_MS);
    const stop = () => {
        waiting = false;
        cancel(timer);
    };
    return { progress: stop, stop };
}

/** Translates provider stream failures into errors instead of empty assistant turns. */
export async function readTurnStream(args: {
    deps: TurnRunnerDeps;
    stream: ReadableStream<Uint8Array>;
    model: string;
    effort: TurnRunnerDeps["options"]["reasoning"];
    responses: boolean;
    requestStartedAt: number;
    responseStartedAt: number;
    toolActivityStarted: boolean;
    steered: boolean;
    signal: AbortSignal;
    wait: ReturnType<typeof startStreamWaitNotice>;
}): Promise<Awaited<ReturnType<typeof consumeStream>> & { providerError: boolean }> {
    const { deps, model, effort, requestStartedAt, responseStartedAt } = args;
    const wait = args.wait;
    let failure: { message: string; retryable: boolean } | undefined;
    try {
        const result = await consumeStream(
            args.stream,
            model,
            { requestStartedAt, responseStartedAt },
            args.responses,
            {
                onText: (delta) => {
                    wait.progress();
                    deps.emit({
                        kind: "text",
                        text: delta,
                        model,
                        modelLabel: deps.label(model),
                        reasoning: effort,
                        ts: responseStartedAt,
                    });
                },
                onReasoning: (delta) => {
                    wait.progress();
                    deps.emit({ kind: "thinking", text: delta });
                },
                onError: (message, details) => {
                    wait.progress();
                    const overloaded =
                        details?.code === "server_is_overloaded" ||
                        /\bserver_is_overloaded\b/i.test(message);
                    const transient =
                        isTransientErrorMessage(message) ||
                        details?.type === "server_error" ||
                        details?.type === "rate_limit_error" ||
                        details?.code === "ai_backends_exhausted" ||
                        details?.code === "request_timeout";
                    // The gateway can report overload while requesting the next hop with tool results.
                    failure = {
                        message: args.toolActivityStarted
                            ? `${message} Completed tool results are saved; send Continue to resume safely.`
                            : message,
                        retryable: overloaded || (!args.toolActivityStarted && transient),
                    };
                },
                onStatusNotice: (notice) => {
                    wait.progress();
                    deps.emit({ kind: "status-notice", text: notice });
                },
            },
        );
        if (failure && !args.signal.aborted && result.interruption?.kind !== "cancelled") {
            // The controller still holds the original request after an in-place steer.
            const afterToolsCanRetry = !args.steered && !result.text.trim();
            deps.emit({
                kind: "error",
                message: failure.message,
                retryable: failure.retryable && (!args.toolActivityStarted || afterToolsCanRetry),
            });
        }
        return { ...result, providerError: !!failure };
    } finally {
        wait.stop();
    }
}
