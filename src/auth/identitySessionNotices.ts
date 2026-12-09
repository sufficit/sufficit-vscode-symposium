import * as vscode from "vscode";
import { IdentityRefreshOutcome } from "./identityRefreshOutcome";

function offerSignIn(message: string, action: string): void {
    void vscode.window.showWarningMessage(message, action).then((choice) => {
        if (choice === action) {
            void vscode.commands.executeCommand("symposium.login");
        }
    });
}

/** Explains WHY the Sufficit session ended, so the user is not left guessing. */
export function expiredSessionMessage(outcome: IdentityRefreshOutcome | undefined): string {
    switch (outcome?.result) {
        case "rejected":
            return (
                `Your Sufficit session was revoked: Identity refused to renew it` +
                `${outcome.status ? ` (HTTP ${outcome.status}${outcome.detail ? `: ${outcome.detail}` : ""})` : ""}. ` +
                "This happens when account permissions change or after a sign-out elsewhere."
            );
        case "no-refresh-token":
            return "Your Sufficit session ended: no renewal token was stored for it.";
        default:
            return "Your Sufficit session expired and could not be refreshed automatically.";
    }
}

export function showExpiredSessionNotice(outcome: IdentityRefreshOutcome | undefined): void {
    offerSignIn(expiredSessionMessage(outcome), "Sign in again");
}

export function showScopeUpgradeNotice(): void {
    offerSignIn(
        "Sufficit permissions were updated. Sign in again to authorize AI access.",
        "Sign in",
    );
}
