/**
 * Records what happened the last time Symposium tried to renew the Sufficit
 * login, so a provider 401 can explain WHICH step failed (token revoked,
 * renewal refused, Identity unreachable) instead of a generic "sign in again".
 */
type IdentityRefreshResult = "refreshed" | "rejected" | "transient" | "no-refresh-token";

export interface IdentityRefreshOutcome {
    at: number;
    result: IdentityRefreshResult;
    /** HTTP status from the Identity token endpoint, when it answered. */
    status?: number;
    /** OAuth error / error_description or the transport error, trimmed. */
    detail?: string;
    /** True when Symposium ended the local session because of this outcome. */
    sessionEnded?: boolean;
}

/** Extracts `error: error_description` from an OAuth error body, else the raw text. */
export function oauthErrorDetail(body: string): string {
    const text = body.trim();
    try {
        const json = JSON.parse(text) as { error?: unknown; error_description?: unknown };
        const parts = [json.error, json.error_description].filter(
            (part): part is string => typeof part === "string" && part.length > 0,
        );
        if (parts.length > 0) return parts.join(": ").slice(0, 200);
    } catch {
        /* not JSON */
    }
    return text.replace(/\s+/g, " ").slice(0, 200);
}

/** Renewal refusals that cannot succeed on retry (revoked/rotated grant, client rejected). */
export function isDefinitiveRefreshRejection(status: number): boolean {
    return status === 400 || status === 401;
}

/** Human explanation of a provider rejection given the last renewal attempt. */
export function describeSufficitAuthFailure(outcome: IdentityRefreshOutcome | undefined): string {
    const ended = outcome?.sessionEnded ? " Symposium ended the local session." : "";
    switch (outcome?.result) {
        case "rejected":
            return (
                `The Sufficit AI provider rejected the login token and Identity refused to renew it` +
                `${outcome.status ? ` (HTTP ${outcome.status}${outcome.detail ? `: ${outcome.detail}` : ""})` : ""}. ` +
                "Identity revokes all tokens of an account when its permissions change or after a sign-out elsewhere." +
                ended +
                " Sign in again."
            );
        case "no-refresh-token":
            return (
                "The Sufficit AI provider rejected the login token and no renewal token was stored for this session." +
                ended +
                " Sign in again."
            );
        case "transient":
            return (
                "The Sufficit AI provider rejected the login token and Identity could not be reached to renew it" +
                `${outcome.detail ? ` (${outcome.detail})` : ""}. The session was kept; retry shortly, or sign in again if it persists.`
            );
        case "refreshed":
            return "The Sufficit login was renewed, but the Sufficit AI provider still rejected the new token. Sign in again; if it persists, the provider may not accept this account.";
        default:
            return "The Sufficit AI provider rejected the login token and Symposium could not renew it. Sign in again.";
    }
}
