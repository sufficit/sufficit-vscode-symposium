export interface SufficitProfile {
    sub?: string;
    name?: string;
    email?: string;
    picture?: string;
}

export interface AccessGrant {
    accessToken: string;
    /** Stable across refreshes, replaced on sign-in. Older logins have no id. */
    loginId?: string;
}

export interface StoredTokens extends AccessGrant {
    refreshToken?: string;
    idToken?: string;
    /** OAuth scopes granted to this session; absent on legacy sessions. */
    scope?: string;
    expiresAtMs: number;
}

export interface OAuthTokenResponse {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token?: string;
    scope?: string;
    id_token?: string;
}

export interface Discovery {
    token_endpoint: string;
    authorization_endpoint?: string;
    device_authorization_endpoint?: string;
    userinfo_endpoint?: string;
}

export const IDENTITY_SECRET_KEY = "sufficit.identity.tokens";
export const IDENTITY_PROFILE_KEY = "sufficit.identity.profile";
export const IDENTITY_FALLBACK_KEY = "sufficit.identity.tokens.fallback";
