/**
 * `vscode.commands.executeCommand` resolves only after the contributing
 * extension has activated, and VS Code waits for that activation without any
 * timeout. One extension whose `activate()` never settles therefore freezes
 * every caller of a command it contributes. Observed with
 * `workbench.action.editorDictation.start`, which first waits for every
 * extension declaring `onSpeech`.
 *
 * Awaiting a command through `settleWithin` turns that into a reported
 * failure. The command itself is not cancelled: it may still run later, so
 * callers must undo any state they changed around it.
 */

/** A command that did not settle before its deadline. */
export class CommandTimeoutError extends Error {
    constructor(subject: string, timeoutMs: number) {
        const seconds = Math.round(timeoutMs / 1000);
        super(`${subject} did not finish within ${seconds} second${seconds === 1 ? "" : "s"}.`);
        this.name = "CommandTimeoutError";
    }
}

/** Awaits `operation`, rejecting with `subject` in the message once `timeoutMs` passes. */
export async function settleWithin<T>(
    operation: Thenable<T>,
    timeoutMs: number,
    subject: string,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new CommandTimeoutError(subject, timeoutMs)), timeoutMs);
    });
    try {
        return await Promise.race([operation, expired]);
    } finally {
        clearTimeout(timer);
    }
}
