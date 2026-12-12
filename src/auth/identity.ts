import * as vscode from "vscode";
import { describeSufficitAuthFailure } from "./identityRefreshOutcome";
import { DEFAULT_IDENTITY_SCOPE, normalizeIdentityScope } from "./identityScopes";
import { IdentityTokenManager, OAuthTokenResponse } from "./identityTokenManager";
import { Discovery, IDENTITY_PROFILE_KEY as PROFILE_KEY, SufficitProfile } from "./identityTypes";
import { createPkceAuthorization } from "./identityOAuth";
import {
    pollDeviceToken,
    presentDeviceAuthorization,
    requestDeviceAuthorization,
} from "./identityDeviceFlow";
import { parseOAuthJson } from "./oauthHttp";
import { fetchSufficitProfile, ProfileChangeGate } from "./identityProfile";

export type { SufficitProfile } from "./identityTypes";

/** Sufficit Identity login via desktop PKCE or remote/web Device Flow. */

export class SufficitAuth {
    private profileCache: SufficitProfile | undefined;
    private readonly onChangeEmitter = new vscode.EventEmitter<void>();
    readonly onDidChange = this.onChangeEmitter.event;

    // Shares forced profile fetches and collapses equivalent change
    // notifications into one published transition (issue #40, phase 8).
    private readonly profileGate = new ProfileChangeGate(this.onChangeEmitter);
    // Guards the "credentials not in keyring" notice (shown once per fallback login).
    private persistNoticeShown = false;
    private readonly tokens: IdentityTokenManager;

    // PKCE state: one in-flight login at a time.
    private pendingPkce?: {
        verifier: string;
        state: string;
        resolve: (code: string) => void;
        reject: (err: Error) => void;
        timeout: ReturnType<typeof setTimeout>;
    };

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly log: (msg: string) => void = () => {},
    ) {
        this.tokens = new IdentityTokenManager({
            context,
            log,
            discovery: () => this.discovery(),
            clientId: () => this.clientId(),
            scope: () => this.scope(),
            onSessionCleared: () => {
                this.profileCache = undefined;
                this.onChangeEmitter.fire();
            },
            onSessionChanged: () => {
                this.profileCache = undefined;
                void this.context.globalState.update(PROFILE_KEY, undefined).then(() => {
                    this.onChangeEmitter.fire();
                });
            },
        });
    }

    /** On activation: arm the silent-refresh timer if already logged in. */
    async startAutoRefresh(): Promise<void> {
        await this.tokens.startAutoRefresh();
    }

    dispose(): void {
        this.tokens.dispose();
    }

    private cfg() {
        return vscode.workspace.getConfiguration("symposium.identity");
    }
    private issuer(): string {
        const v = this.cfg().get<string>("url", "");
        return (v && v.trim() ? v : "https://identity.sufficit.com.br").replace(/\/+$/, "");
    }
    private clientId(): string {
        // Public OAuth client id (not a secret) — baked in so login works out of
        // the box; override via settings only for a custom identity tenant.
        const v = this.cfg().get<string>("clientId", "");
        return v && v.trim() ? v : "sufficit-vscode-symposium";
    }
    private scope(): string {
        return normalizeIdentityScope(this.cfg().get<string>("scope", DEFAULT_IDENTITY_SCOPE));
    }

    private async discovery(): Promise<Discovery> {
        const url = `${this.issuer()}/.well-known/openid-configuration`;
        const res = await fetch(url);
        if (!res.ok) {
            throw new Error(`discovery failed: ${res.status} (${url})`);
        }
        return parseOAuthJson<Discovery>(res, "Sufficit Identity discovery");
    }

    async isLoggedIn(): Promise<boolean> {
        return this.tokens.isLoggedIn();
    }

    /** Shows a copyable device-flow URL when the browser opener is unavailable. */
    private async showLoginUrlModal(url: string, userCode: string): Promise<void> {
        const action = await vscode.window.showInformationMessage(
            `Sufficit login — a browser tab should have opened. If not, open this URL to authorize (code ${userCode}):`,
            { modal: true, detail: url },
            "Copy URL",
        );
        if (action === "Copy URL") {
            await vscode.env.clipboard.writeText(url);
            void vscode.window.showInformationMessage("Sufficit: login URL copied to clipboard.");
        }
    }

    /** Interactive login. Uses PKCE on local desktop, Device Flow on remote/web. */
    async login(): Promise<SufficitProfile | undefined> {
        // Local desktop (not remote, not web): prefer PKCE Auth Code with
        // vscode:// callback — seamless, no code to copy.
        if (!vscode.env.remoteName && vscode.env.uiKind !== vscode.UIKind.Web) {
            try {
                return await this.loginWithPkce();
            } catch (err) {
                this.log(`[auth] PKCE login failed, falling back to device flow: ${err}`);
                // Fall through to device flow on any PKCE error.
            }
        }
        return this.loginWithDeviceFlow();
    }

    /** Resolves a validated PKCE callback received by the URI handler. */
    handleRedirect(query: Record<string, string>): void {
        if (!this.pendingPkce) {
            this.log("[auth] PKCE redirect received but no pending login.");
            return;
        }
        const pkce = this.pendingPkce;
        if (query.state !== pkce.state) {
            this.log("[auth] PKCE redirect state mismatch — ignoring.");
            return;
        }
        if (query.error) {
            pkce.reject(new Error(query.error_description ?? query.error));
            this.clearPendingPkce();
            return;
        }
        if (!query.code) {
            pkce.reject(new Error("PKCE redirect: missing authorization code."));
            this.clearPendingPkce();
            return;
        }
        pkce.resolve(query.code);
        this.clearPendingPkce();
    }

    private clearPendingPkce(): void {
        if (this.pendingPkce) {
            clearTimeout(this.pendingPkce.timeout);
            this.pendingPkce = undefined;
        }
    }

    private rejectPendingPkce(error: Error): void {
        const pending = this.pendingPkce;
        if (!pending) {
            return;
        }
        pending.reject(error);
        this.clearPendingPkce();
    }

    /**
     * Authorization Code + PKCE login for local desktop VS Code.
     * Opens the browser to the authorize endpoint; the vscode:// handler
     * receives the callback automatically — no code to copy.
     */
    private async loginWithPkce(): Promise<SufficitProfile | undefined> {
        const clientId = this.clientId();
        if (!clientId) {
            void vscode.window.showErrorMessage("Configure symposium.identity.clientId.");
            return undefined;
        }
        const disco = await this.discovery();
        if (!disco.authorization_endpoint) {
            throw new Error("Identity does not advertise authorization_endpoint.");
        }

        const pkce = createPkceAuthorization(
            disco.authorization_endpoint,
            clientId,
            this.scope(),
            vscode.env.uriScheme,
        );
        const { verifier, state, redirectUri, url: authUrl } = pkce;

        // Set up the callback promise (resolved by handleRedirect via the URI handler).
        const authCodePromise = new Promise<string>((resolve, reject) => {
            const timeout = setTimeout(
                () => {
                    this.rejectPendingPkce(new Error("PKCE login timed out (5 minutes)."));
                },
                5 * 60 * 1000,
            );

            this.pendingPkce = { verifier, state, resolve, reject, timeout };
        });

        // The callback must be armed before opening the browser, otherwise a
        // fast redirect can arrive before handleRedirect() has state to match.
        try {
            const opened = await vscode.env.openExternal(vscode.Uri.parse(authUrl.toString()));
            if (!opened) {
                this.rejectPendingPkce(
                    new Error("Unable to open the Sufficit authorization page."),
                );
            }
        } catch (error) {
            this.rejectPendingPkce(error instanceof Error ? error : new Error(String(error)));
        }
        const authCode = await authCodePromise;
        this.clearPendingPkce();

        // Exchange the code for tokens.
        const tokenRes = await fetch(disco.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: authCode,
                redirect_uri: redirectUri,
                client_id: clientId,
                code_verifier: verifier,
            }).toString(),
        });
        const tokenBody = await parseOAuthJson<
            OAuthTokenResponse & { error?: string; error_description?: string }
        >(tokenRes, "Sufficit PKCE token endpoint");
        if (!tokenRes.ok) {
            throw new Error(
                `PKCE token exchange failed: ${tokenBody.error_description ?? tokenBody.error ?? tokenRes.status}`,
            );
        }

        await this.tokens.storeResponse(tokenBody, this.scope());
        this.profileCache = undefined;
        const profile = await this.getProfile(true);
        this.onChangeEmitter.fire();
        return profile;
    }

    /** Device Flow login (remote/SSH/web fallback). */
    private async loginWithDeviceFlow(): Promise<SufficitProfile | undefined> {
        const clientId = this.clientId();
        if (!clientId) {
            void vscode.window.showErrorMessage(
                "Configure symposium.identity.clientId (client OAuth registrado no Sufficit Identity).",
            );
            return undefined;
        }
        const disco = await this.discovery();
        if (!disco.device_authorization_endpoint) {
            throw new Error("Identity does not advertise device_authorization_endpoint.");
        }

        const dev = await requestDeviceAuthorization(
            disco.device_authorization_endpoint,
            clientId,
            this.scope(),
        );
        await presentDeviceAuthorization(dev, (url, code) => this.showLoginUrlModal(url, code));

        // 2. Poll the token endpoint until the user approves (or timeout).
        if (!dev.device_code) {
            return undefined;
        }
        const tokenResponse = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: "Sufficit: waiting for approval in the browser…",
                cancellable: true,
            },
            (_progress, token) =>
                pollDeviceToken({
                    tokenEndpoint: disco.token_endpoint,
                    clientId,
                    deviceCode: dev.device_code!,
                    intervalSec: dev.interval ?? 5,
                    expiresInSec: dev.expires_in ?? 300,
                    isCancelled: () => token.isCancellationRequested,
                    log: this.log,
                }),
        );
        if (!tokenResponse) {
            return undefined;
        }
        await this.tokens.storeResponse(tokenResponse, this.scope());
        this.profileCache = undefined;
        const profile = await this.getProfile(true);
        this.onChangeEmitter.fire();
        // No system keyring (code-server, container, snap): reassure once that the
        // login is saved to the globalState fallback and survives restarts.
        if (!(await this.tokens.isSecretStorageWorking()) && !this.persistNoticeShown) {
            this.persistNoticeShown = true;
            void vscode.window.showInformationMessage(
                vscode.env.uiKind === vscode.UIKind.Web
                    ? "Sufficit: login saved for this code-server account and shared across its browser windows. Credentials are protected by the server user's filesystem permissions."
                    : "Sufficit: login saved in extension storage because this environment has no system keyring (persistent across restarts, but less isolated than a keyring).",
            );
        }
        return profile;
    }

    /** Whether SecretStorage persists across restarts. */
    async isSecretStorageWorking(): Promise<boolean> {
        return this.tokens.isSecretStorageWorking();
    }

    /**
     * Valid access token, auto-refreshing when expired. Returns null when not
     * logged in or when the refresh fails — in which case the dead session is
     * cleared and the user is notified once, so callers never send a dead token.
     */
    async getAccessToken(forceRefresh = false): Promise<string | null> {
        return this.tokens.getAccessToken(forceRefresh);
    }

    getAccessGrant(forceRefresh = false) {
        return this.tokens.getAccessGrant(forceRefresh);
    }

    /** Why the provider's last rejection could not be recovered (for error cards). */
    describeAuthFailure(): string {
        return describeSufficitAuthFailure(this.tokens.lastRefreshOutcome());
    }

    async getProfile(force = false): Promise<SufficitProfile | undefined> {
        if (this.profileCache && !force) {
            return this.profileCache;
        }
        // code-server tokens are server-shared; browser-local profiles are not authoritative.
        if (!force && vscode.env.uiKind === vscode.UIKind.Web) {
            return this.getProfile(true);
        }
        // Instant restore after a window reload: a persisted profile lets the UI
        // show the logged-in account immediately. But only when the access token
        // is still usable — getAccessToken() refreshes on demand, and clears the
        // session (profile included) when the token has expired for good, so we
        // never restore a profile for a session that can no longer authenticate.
        if (!force) {
            const saved = this.context.globalState.get<SufficitProfile>(PROFILE_KEY);
            const token = await this.getAccessToken();
            if (saved && token) {
                this.profileCache = saved;
                void this.getProfile(true).then((p) => {
                    if (p) {
                        this.profileGate.notify();
                    }
                });
                return saved;
            }
            // We have a persisted profile but the token didn't resolve right now
            // (a refresh is in flight, or a transient failure cleared the session
            // without onDidChange reaching a re-push). Don't give up silently: if
            // the session is still alive, a deferred force-fetch will recover the
            // profile and notify the UI. If getProfile(true) also fails, fire the
            // event so the UI reflects the actual logged-out state rather than a
            // stale logged-in footer (or vice-versa).
            if (saved) {
                void this.getProfile(true).then(() => {
                    this.profileGate.notify();
                });
            }
            return undefined;
        }
        const token = await this.getAccessToken();
        if (!token) {
            return undefined;
        }
        // One in-flight userinfo request is shared by every forced caller
        // (issue #40, phase 8); transient failures keep the cached profile.
        return this.profileGate.run(async () => {
            try {
                const disco = await this.discovery();
                const profile = await fetchSufficitProfile(this.issuer(), token, () =>
                    Promise.resolve(disco),
                );
                if (profile) {
                    this.profileCache = profile;
                    await this.context.globalState.update(PROFILE_KEY, profile);
                }
                return this.profileCache;
            } catch {
                return this.profileCache;
            }
        });
    }

    async logout(): Promise<void> {
        await this.tokens.logout();
    }
}
