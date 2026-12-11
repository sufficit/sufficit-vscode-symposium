import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
    DEFAULT_IDENTITY_SCOPE,
    hasRequestedIdentityScopes,
    normalizeIdentityScope,
} from "../auth/identityScopes";

test("default login requests Identity MCP in both the runtime and extension settings", () => {
    const manifest = JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf8"));
    const setting = manifest.contributes.configuration.properties["symposium.identity.scope"];
    assert.equal(setting.default, DEFAULT_IDENTITY_SCOPE);
    assert.equal(
        normalizeIdentityScope(),
        "openid profile email roles entitlements identity.mcp offline_access",
    );
});

test("custom Identity scopes retain order and receive required authorization scopes", () => {
    assert.equal(
        normalizeIdentityScope("openid profile offline_access"),
        "openid profile offline_access roles entitlements",
    );
});

test("scope validation rejects legacy grants and accepts the upgraded grant", () => {
    assert.equal(
        hasRequestedIdentityScopes(
            "openid profile email roles entitlements offline_access",
            DEFAULT_IDENTITY_SCOPE,
        ),
        false,
    );
    assert.equal(hasRequestedIdentityScopes(DEFAULT_IDENTITY_SCOPE, DEFAULT_IDENTITY_SCOPE), true);
});
