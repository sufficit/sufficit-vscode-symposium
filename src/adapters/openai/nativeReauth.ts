import type { TurnRunnerDeps } from "./turnRunnerDeps";
import { shouldRefreshNativeAuthorization } from "./httpAuth";
import { getOpenAIAuthDiagnostic } from "./token";

export interface NativeReauthResult {
    res: Response;
    loginToken: string | null;
    /** Explanation appended to the error when the Sufficit login could not recover. */
    authNote?: string;
}

/**
 * On a 401/403 with the native Sufficit login, renews the token once and
 * retries. A 401/403 was not dispatched, so this retry cannot duplicate a turn.
 * When recovery fails, `authNote` says which step failed (revoked, Identity
 * unreachable, renewed-but-still-rejected) so the error card can be specific.
 */
export async function reauthorizeNative(
    d: Pick<TurnRunnerDeps, "authToken" | "emit">,
    res: Response,
    loginToken: string | null,
    noExplicitAuth: boolean,
    post: (token: string | null | undefined) => Promise<Response>,
): Promise<NativeReauthResult> {
    if (!shouldRefreshNativeAuthorization(res.status, noExplicitAuth, loginToken)) {
        return { res, loginToken };
    }
    const refreshedToken = await d.authToken(true);
    if (!refreshedToken || refreshedToken === loginToken) {
        return { res, loginToken, authNote: res.status === 401 ? sufficitAuthNote() : undefined };
    }
    await res.arrayBuffer().catch(() => undefined);
    d.emit({ kind: "status-notice", text: "Sufficit AI authorization refreshed; retrying once." });
    const retried = await post(refreshedToken);
    const stillRejected = retried.status === 401;
    return {
        res: retried,
        loginToken: refreshedToken,
        authNote: stillRejected ? sufficitAuthNote() : undefined,
    };
}

function sufficitAuthNote(): string {
    const describe = getOpenAIAuthDiagnostic();
    return `Sufficit login: ${describe ? describe() : "Symposium could not renew the login token. Sign in again."}`;
}
