import { t } from "./i18n";
import { activeSessionId, canForkBeforeAudioError } from "./state";
import type { SystemNoticeAction } from "./systemNotice";
import { postMessage } from "./vscode";

export function audioErrorActions(): SystemNoticeAction[] {
    const actions = [
        {
            label: t("chat.icon.newSession"),
            onClick: () => postMessage({ type: "new-session" }),
        },
    ];
    const sessionId = activeSessionId;
    if (sessionId && canForkBeforeAudioError) {
        actions.unshift(
            {
                label: t("chat.audioError.revert"),
                onClick: () => postMessage({ type: "revert-before-audio-error", sessionId }),
            },
            {
                label: t("chat.audioError.fork"),
                onClick: () => postMessage({ type: "fork-before-audio-error", sessionId }),
            },
        );
    }
    return actions;
}

/** Sufficit login revoked/expired: one click opens the sign-in flow. */
export function signInErrorActions(): SystemNoticeAction[] {
    return [
        {
            label: t("chat.authError.signIn"),
            onClick: () => postMessage({ type: "account-login" }),
        },
    ];
}
