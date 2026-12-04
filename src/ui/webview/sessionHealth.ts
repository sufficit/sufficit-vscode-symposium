import type { AgentEvent } from "../../adapters/types";
import { copyText } from "./clipboard";
import { t } from "./i18n";
import { modelLabel } from "./models";
import { activeModel, activeSessionId, currentBackend, currentBackendName } from "./state";
import { saved, saveState } from "./vscode";
import {
    buildDiagnosticPrompt,
    createSessionHealth,
    hasSessionProblem,
    observeSessionEvent,
    sessionProblemSignature,
} from "./sessionHealthModel";

/*
 * Session trouble panel under the chat header: shows when the session keeps failing and offers a
 * ready-to-paste diagnostic prompt for another session. Dismissal is per session and returns when
 * the problem gets worse (new guardrail stop or missing-argument failure).
 */

let state = createSessionHealth();
let renderQueued = false;
let origin: { machine?: string; cwd?: string } = {};

/** Records where the open session lives and re-evaluates the panel for its id. */
export function setSessionHealthOrigin(machine?: string, cwd?: string): void {
    origin = { machine, cwd };
    render();
}

/** Starts a fresh analysis (session switch / clear). */
export function resetSessionHealth(): void {
    state = createSessionHealth();
    render();
}

/** Feeds one rendered event; history replay counts too, so reopening a broken session flags it. */
export function noteSessionHealthEvent(ev: AgentEvent): void {
    // A "session" event carries the id the panel is keyed by, so it re-renders too.
    const changed = observeSessionEvent(state, ev) || ev.kind === "session";
    if (!changed || renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        render();
    });
}

function dismissals(): Record<string, string> {
    const value = saved.sessionHealthDismissed;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
}

function render(): void {
    const panel = document.getElementById("sessionHealth");
    if (!panel) return;
    const signature = sessionProblemSignature(state);
    if (
        !hasSessionProblem(state) ||
        !activeSessionId ||
        dismissals()[activeSessionId] === signature
    ) {
        panel.style.display = "none";
        panel.replaceChildren();
        return;
    }

    const title = document.createElement("div");
    title.className = "shTitle";
    title.textContent = t("health.title");

    const facts = document.createElement("ul");
    facts.className = "shFacts";
    const addFact = (text: string) => {
        const item = document.createElement("li");
        item.textContent = text;
        facts.append(item);
    };
    if (state.guardrailStops) addFact(t("health.guardrail", { n: state.guardrailStops }));
    if (state.missingArgs) addFact(t("health.missingArgs", { n: state.missingArgs }));
    if (state.toolErrors) addFact(t("health.toolErrors", { n: state.toolErrors }));

    const hint = document.createElement("div");
    hint.className = "shHint";
    hint.textContent = t("health.hint");

    const copy = document.createElement("button");
    copy.className = "shCopy";
    copy.textContent = t("health.copy");
    copy.addEventListener("click", () => {
        const sessionId = activeSessionId;
        const prompt = buildDiagnosticPrompt(state, {
            sessionId,
            title: document.getElementById("chatTitle")?.textContent?.trim() ?? "",
            adapter: currentBackendName || currentBackend,
            model: activeModel ? `${modelLabel(activeModel)} (${activeModel})` : "",
            machine: origin.machine,
            cwd: origin.cwd,
        });
        copyText(prompt, () => {
            copy.textContent = t("health.copied");
            setTimeout(() => (copy.textContent = t("health.copy")), 2500);
        });
    });

    const dismiss = document.createElement("button");
    dismiss.className = "shDismiss";
    dismiss.textContent = t("health.dismiss");
    dismiss.addEventListener("click", () => {
        saveState({ sessionHealthDismissed: { ...dismissals(), [activeSessionId]: signature } });
        render();
    });

    const actions = document.createElement("div");
    actions.className = "shActions";
    actions.append(copy, dismiss);

    panel.replaceChildren(title, facts, hint, actions);
    panel.style.display = "";
}
