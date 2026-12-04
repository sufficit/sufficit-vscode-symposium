import type { AgentEvent } from "../../adapters/types";

/**
 * Per-session trouble signals derived from the rendered event stream, so a session that keeps
 * failing (e.g. a tool whose arguments are lost in transit) is flagged on screen instead of only
 * looping. Pure: the DOM side lives in sessionHealth.ts.
 */
export interface SessionHealthSample {
    tool: string;
    detail: string;
    error: string;
}

export interface SessionHealthState {
    guardrailStops: number;
    repeatSkips: number;
    toolErrors: number;
    missingArgs: number;
    errorsByTool: Record<string, number>;
    samples: SessionHealthSample[];
}

export interface SessionHealthContext {
    sessionId: string;
    title: string;
    adapter: string;
    model: string;
    /** Machine running the Symposium host that owns the session (its ledger lives there). */
    machine?: string;
    cwd?: string;
}

const MAX_SAMPLES = 5;
const MAX_SAMPLE_CHARS = 300;
/** A single tool failing this often in one session is a pattern, not bad luck. */
const SAME_TOOL_ERROR_THRESHOLD = 5;
const MISSING_ARGS_THRESHOLD = 2;

// Symposium's tool-loop guardrail, and the Genius runtime's repetition stop (pt-BR).
const GUARDRAIL_STOP =
    /^Stopped because the model repeated the same tool call|Interrompi esta repetição por segurança/i;
const REPEAT_SKIP = /^Skipped a repeated /i;
const MISSING_ARGS = /missing required argument|is required and must be non-empty/i;

export function createSessionHealth(): SessionHealthState {
    return {
        guardrailStops: 0,
        repeatSkips: 0,
        toolErrors: 0,
        missingArgs: 0,
        errorsByTool: {},
        samples: [],
    };
}

/** Folds one event into the state; returns true when a counter changed. */
export function observeSessionEvent(state: SessionHealthState, ev: AgentEvent): boolean {
    if (ev.kind === "text" || ev.kind === "error") {
        const text = ev.kind === "text" ? ev.text : ev.message;
        if (!GUARDRAIL_STOP.test(text ?? "")) return false;
        state.guardrailStops++;
        return true;
    }
    if (ev.kind === "status-notice") {
        if (GUARDRAIL_STOP.test(ev.text)) {
            state.guardrailStops++;
            return true;
        }
        if (REPEAT_SKIP.test(ev.text)) {
            state.repeatSkips++;
            return true;
        }
        return false;
    }
    if (ev.kind !== "tool-end") return false;
    const error = toolError(ev.result);
    if (!error) return false;
    const tool = ev.toolName || "tool";
    state.toolErrors++;
    state.errorsByTool[tool] = (state.errorsByTool[tool] ?? 0) + 1;
    if (MISSING_ARGS.test(error)) state.missingArgs++;
    state.samples.push({ tool, detail: ev.detail ?? "", error: clip(error) });
    if (state.samples.length > MAX_SAMPLES) state.samples.shift();
    return true;
}

/** True when the signals amount to a problem worth interrupting the user for. */
export function hasSessionProblem(state: SessionHealthState): boolean {
    return (
        state.guardrailStops > 0 ||
        state.missingArgs >= MISSING_ARGS_THRESHOLD ||
        Object.values(state.errorsByTool).some((count) => count >= SAME_TOOL_ERROR_THRESHOLD)
    );
}

/** Changes only when the problem gets worse in a way the user should see again after dismissing. */
export function sessionProblemSignature(state: SessionHealthState): string {
    return `${state.guardrailStops}:${state.missingArgs}`;
}

/** Self-contained prompt to paste into another session to start the diagnosis. */
export function buildDiagnosticPrompt(
    state: SessionHealthState,
    ctx: SessionHealthContext,
): string {
    const lines = [
        `Diagnose a problem in Symposium session ${ctx.sessionId}${ctx.title ? ` ("${ctx.title}")` : ""}.`,
        `Adapter: ${ctx.adapter || "unknown"} · Model: ${ctx.model || "unknown"}`,
        ...(ctx.machine || ctx.cwd
            ? [`Machine: ${ctx.machine || "unknown"}${ctx.cwd ? ` · Workspace: ${ctx.cwd}` : ""}`]
            : []),
        "",
        "Signals seen in that session:",
    ];
    if (state.guardrailStops)
        lines.push(
            `- ${state.guardrailStops} stop(s) by the tool-loop guardrail (the model repeated the same tool call)`,
        );
    if (state.repeatSkips) lines.push(`- ${state.repeatSkips} repeated tool call(s) skipped`);
    if (state.missingArgs)
        lines.push(
            `- ${state.missingArgs} tool call(s) arrived without required arguments (they may be lost between the model, the gateway and the tool)`,
        );
    const byTool = Object.entries(state.errorsByTool)
        .sort((a, b) => b[1] - a[1])
        .map(([tool, count]) => `${tool} ×${count}`)
        .join(", ");
    if (byTool) lines.push(`- ${state.toolErrors} tool error(s): ${byTool}`);
    if (state.samples.length) {
        lines.push("", "Most recent failures:");
        for (const sample of state.samples)
            lines.push(
                `- ${sample.tool}${sample.detail ? ` ${sample.detail}` : ""}: ${sample.error}`,
            );
    }
    lines.push(
        "",
        `Read the full transcript with the read_session tool (id ${ctx.sessionId}) and the session ledger in ~/.symposium/ledger/${ctx.sessionId}/ ` +
            `on ${ctx.machine ? `the machine ${ctx.machine}` : "the machine that runs that Symposium"} ` +
            "(request-last.json keeps the last request with the raw function_call arguments the model sent).",
        "Find the root cause (model, Sufficit AI gateway, Symposium tools or instructions), fix it with a regression test, and report what failed and why.",
    );
    return lines.join("\n");
}

function toolError(result: string | undefined): string | undefined {
    const text = result?.trim();
    if (!text || text[0] !== "{") return undefined;
    try {
        const parsed = JSON.parse(text) as { error?: unknown };
        return typeof parsed.error === "string" && parsed.error ? parsed.error : undefined;
    } catch {
        return undefined;
    }
}

function clip(text: string): string {
    const single = text.replace(/\s+/g, " ").trim();
    return single.length <= MAX_SAMPLE_CHARS ? single : `${single.slice(0, MAX_SAMPLE_CHARS)}…`;
}
