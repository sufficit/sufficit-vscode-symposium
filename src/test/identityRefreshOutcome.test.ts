import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSufficitAuthFailure, oauthErrorDetail } from "../auth/identityRefreshOutcome";
import { expiredSessionMessage } from "../auth/identitySessionNotices";

test("oauthErrorDetail keeps error and description, trims raw text", () => {
    assert.equal(
        oauthErrorDetail('{"error":"invalid_grant","error_description":"token revoked"}'),
        "invalid_grant: token revoked",
    );
    assert.equal(oauthErrorDetail("  bad\n gateway  "), "bad gateway");
    assert.equal(oauthErrorDetail("x".repeat(500)).length, 200);
});

test("each refresh outcome gets its own explanation", () => {
    const rejected = describeSufficitAuthFailure({
        at: 0,
        result: "rejected",
        status: 400,
        detail: "invalid_grant",
        sessionEnded: true,
    });
    assert.match(rejected, /refused to renew it \(HTTP 400: invalid_grant\)/);
    assert.match(rejected, /permissions change/);
    assert.match(rejected, /ended the local session/);

    const transient = describeSufficitAuthFailure({
        at: 0,
        result: "transient",
        detail: "fetch failed",
    });
    assert.match(transient, /could not be reached.*fetch failed.*session was kept/);

    assert.match(
        describeSufficitAuthFailure({ at: 0, result: "refreshed" }),
        /renewed, but .* still rejected/,
    );
    assert.match(describeSufficitAuthFailure(undefined), /could not renew/);
});

test("expired-session notice says the session was revoked and why", () => {
    assert.match(
        expiredSessionMessage({ at: 0, result: "rejected", status: 400, detail: "invalid_grant" }),
        /revoked.*HTTP 400: invalid_grant/,
    );
    assert.match(expiredSessionMessage(undefined), /expired/);
});
