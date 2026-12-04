import test from "node:test";
import assert from "node:assert/strict";
import {
    buildDiagnosticPrompt,
    createSessionHealth,
    hasSessionProblem,
    observeSessionEvent,
    sessionProblemSignature,
} from "../ui/webview/sessionHealthModel";

const lostEdit = {
    kind: "tool-end" as const,
    toolName: "edit_file",
    detail: "/mnt/sufficit/x.py",
    result: JSON.stringify({
        error: "missing required argument(s): old_string, new_string",
        received_keys: ["path"],
    }),
};

test("a clean session raises no problem", () => {
    const state = createSessionHealth();
    observeSessionEvent(state, {
        kind: "tool-end",
        toolName: "shell",
        result: '{"exit_code":0,"output":"ok"}',
    });
    observeSessionEvent(state, { kind: "status-notice", text: "Retrying in 5s" });
    assert.equal(hasSessionProblem(state), false);
    assert.equal(state.toolErrors, 0);
});

test("lost tool arguments and a guardrail stop flag the session (2026-12-04 regression)", () => {
    const state = createSessionHealth();
    observeSessionEvent(state, lostEdit);
    assert.equal(hasSessionProblem(state), false, "one failure is not a pattern yet");
    observeSessionEvent(state, { ...lostEdit, toolName: "write_file" });
    assert.equal(hasSessionProblem(state), true);

    const before = sessionProblemSignature(state);
    observeSessionEvent(state, {
        kind: "status-notice",
        severity: "warning",
        text: "Stopped because the model repeated the same tool call after 2 recovery instructions.",
    });
    assert.notEqual(
        sessionProblemSignature(state),
        before,
        "a new stop re-shows a dismissed panel",
    );

    const prompt = buildDiagnosticPrompt(state, {
        sessionId: "3f51d037-1a67-4e0c-ad87-515b5b5ea260",
        title: "funções - empresa",
        adapter: "Sufficit AI",
        model: "Sufficit AI - Codex Astra (2bbe63089efc418ca34fdd7afdef5fd6)",
    });
    assert.match(prompt, /session 3f51d037-1a67-4e0c-ad87-515b5b5ea260 \("funções - empresa"\)/);
    assert.match(prompt, /Codex Astra/);
    assert.match(prompt, /1 stop\(s\) by the tool-loop guardrail/);
    assert.match(prompt, /2 tool call\(s\) arrived without required arguments/);
    assert.match(prompt, /edit_file ×1, write_file ×1|write_file ×1, edit_file ×1/);
    assert.match(prompt, /edit_file \/mnt\/sufficit\/x.py: missing required argument/);
    assert.match(prompt, /read_session tool \(id 3f51d037/);
    assert.match(prompt, /ledger\/3f51d037-1a67-4e0c-ad87-515b5b5ea260\//);
});

test("the same tool failing repeatedly is a problem even without missing arguments", () => {
    const state = createSessionHealth();
    for (let i = 0; i < 5; i++)
        observeSessionEvent(state, {
            kind: "tool-end",
            toolName: "shell",
            result: '{"error":"Write-root guardrail"}',
        });
    assert.equal(hasSessionProblem(state), true);
    assert.equal(state.samples.length, 5);
});

test("the Genius repetition stop counts as a guardrail stop and the prompt names the machine", () => {
    const state = createSessionHealth();
    observeSessionEvent(state, {
        kind: "error",
        message:
            "Interrompi esta repetição por segurança: a mesma ação, com os mesmos dados (fs_edit) apareceu 3 vezes sem mudança.",
    });
    assert.equal(state.guardrailStops, 1);
    assert.equal(hasSessionProblem(state), true);

    const prompt = buildDiagnosticPrompt(state, {
        sessionId: "s-1",
        title: "",
        adapter: "Genius",
        model: "",
        machine: "hugodeco-desktop",
        cwd: "/mnt/workspaces/sufficit",
    });
    assert.match(prompt, /Machine: hugodeco-desktop · Workspace: \/mnt\/workspaces\/sufficit/);
    assert.match(prompt, /ledger\/s-1\/ on the machine hugodeco-desktop/);
});
