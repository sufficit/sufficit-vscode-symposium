import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as vscode from "vscode";
import { IdentityTokenManager } from "../auth/identityTokenManager";
import { DEFAULT_IDENTITY_SCOPE } from "../auth/identityScopes";
import { IDENTITY_SECRET_KEY as SECRET_KEY } from "../auth/identityTypes";
import { tempDirectory } from "./tempDir";

// Identity revokes every token of an account when its grants change (e.g. an
// administrator assigns entitlements). The local access token still looks
// unexpired, so a provider 401 + rejected refresh must end the session instead
// of leaving the UI "signed in" while every request fails.

function harness(t: TestContext, refreshStatus: number | "network") {
    const secrets = new Map<string, string>([
        [
            SECRET_KEY,
            JSON.stringify({
                accessToken: "revoked-access",
                refreshToken: "revoked-refresh",
                scope: DEFAULT_IDENTITY_SCOPE,
                expiresAtMs: Date.now() + 3_600_000,
            }),
        ],
    ]);
    const state = new Map<string, unknown>();
    const context = {
        globalState: {
            get: (key: string) => state.get(key),
            update: (key: string, value: unknown) => {
                state.set(key, value);
                return Promise.resolve();
            },
        },
        secrets: {
            get: (key: string) => Promise.resolve(secrets.get(key)),
            store: (key: string, value: string) => {
                secrets.set(key, value);
                return Promise.resolve();
            },
            delete: (key: string) => {
                secrets.delete(key);
                return Promise.resolve();
            },
        },
        globalStorageUri: {
            fsPath: tempDirectory("symposium-revoked-"),
        },
        subscriptions: [],
    } as unknown as vscode.ExtensionContext;

    const warnings: string[] = [];
    const window = vscode.window as unknown as Record<string, unknown>;
    const previous = window.showWarningMessage;
    window.showWarningMessage = (message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
    };
    t.after(() => {
        window.showWarningMessage = previous;
    });
    t.mock.method(globalThis, "fetch", () => {
        if (refreshStatus === "network") {
            return Promise.reject(new TypeError("fetch failed"));
        }
        const body =
            refreshStatus === 200
                ? JSON.stringify({
                      access_token: "updated",
                      refresh_token: "next-refresh",
                      expires_in: 3600,
                  })
                : '{"error":"invalid_grant"}';
        return Promise.resolve(new Response(body, { status: refreshStatus }));
    });

    let cleared = 0;
    const manager = new IdentityTokenManager({
        context,
        log: () => undefined,
        discovery: () =>
            Promise.resolve({
                token_endpoint: "https://identity.test/connect/token",
            } as never),
        clientId: () => "symposium",
        scope: () => DEFAULT_IDENTITY_SCOPE,
        onSessionCleared: () => {
            cleared += 1;
        },
        onSessionChanged: () => undefined,
    });
    t.after(() => manager.dispose());
    return {
        manager,
        warnings,
        cleared: () => cleared,
        hasSecret: () => secrets.has(SECRET_KEY),
    };
}

test("refresh preserves the login binding and a new sign-in replaces it", async (t) => {
    const { manager } = harness(t, 200);
    const legacy = await manager.getAccessGrant(true);
    assert.deepEqual(legacy, { accessToken: "updated", loginId: undefined });
    await manager.storeResponse({ access_token: "initial", refresh_token: "refresh" });
    const first = await manager.getAccessGrant();
    assert.ok(first?.loginId);
    const refreshed = await manager.getAccessGrant(true);
    assert.deepEqual(refreshed, { accessToken: "updated", loginId: first.loginId });
    assert.deepEqual(await manager.getAccessGrant(), refreshed);
    await manager.storeResponse({ access_token: "different" });
    assert.notEqual((await manager.getAccessGrant())?.loginId, first.loginId);
});

test("automatic renewal before expiry retains the same login", async (t) => {
    const { manager } = harness(t, 200);
    const original = await manager.storeResponse({
        access_token: "expiring",
        refresh_token: "next",
        expires_in: 30,
    });
    const grant = await manager.getAccessGrant();
    assert.equal(grant?.loginId, original.loginId);
    assert.equal(grant?.accessToken, "updated");
    assert.equal(await manager.getAccessToken(), "updated");
});

test("revoked refresh token after a provider 401 ends the session", async (t) => {
    const h = harness(t, 400);
    assert.equal(await h.manager.getAccessToken(true), null);
    assert.equal(h.cleared(), 1);
    assert.equal(h.hasSecret(), false);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0], /revoked.*HTTP 400: invalid_grant/);
    assert.deepEqual(
        { ...h.manager.lastRefreshOutcome(), at: 0 },
        { at: 0, result: "rejected", status: 400, detail: "invalid_grant", sessionEnded: true },
    );
    assert.equal(await h.manager.getAccessToken(), null);
});

test("transient refresh failure keeps the session", async (t) => {
    for (const status of [503, "network"] as const) {
        const h = harness(t, status);
        assert.equal(await h.manager.getAccessToken(true), null);
        assert.equal(h.cleared(), 0, `status ${status}`);
        assert.equal(h.hasSecret(), true, `status ${status}`);
        assert.equal(h.manager.lastRefreshOutcome()?.result, "transient");
        assert.equal(await h.manager.getAccessToken(), "revoked-access");
    }
});
