import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { buildClaudeMcpConfig, shouldRestartClaudeMcp } from "../adapters/claude/mcpConfig";
import { setCodexSufficitTokenProvider } from "../adapters/codex/sufficitMcp";
import { applySufficitMcpToken, SUFFICIT_MCP_URL } from "../adapters/sufficitMcp";
import {
    startSufficitMcpRelay,
    stopSufficitMcpRelay,
    SUFFICIT_RELAY_TOKEN_ENV,
} from "../adapters/sufficitRelay";

const local = globalThis.fetch;

async function setup(t: TestContext) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "symposium-relay-"));
    const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const auth = { token: "spawned", forceCalls: 0, replacement: "forced" };
    setCodexSufficitTokenProvider((force) => {
        if (force) {
            auth.forceCalls++;
            auth.token = auth.replacement;
        }
        return Promise.resolve({ accessToken: auth.token, loginId: "login-1" });
    });
    applySufficitMcpToken("spawned");
    const requests: { url: string; headers: Headers }[] = [];
    const replies: (() => Response)[] = [];
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        requests.push({ url, headers: new Headers(options.headers) });
        const next = replies.shift();
        return Promise.resolve(next ? next() : new Response("ok"));
    });
    await startSufficitMcpRelay();
    t.after(async () => {
        await stopSufficitMcpRelay();
        setCodexSufficitTokenProvider(undefined);
        applySufficitMcpToken(undefined);
        process.env.HOME = original.HOME;
        process.env.USERPROFILE = original.USERPROFILE;
        fs.rmSync(home, { recursive: true, force: true });
    });
    const result = buildClaudeMcpConfig({}, "session-1", "user-approved", "manager");
    const file = fs.readFileSync(result.path!, "utf8");
    const servers = JSON.parse(file).mcpServers;
    const post = (url: string, extra: Record<string, string> = {}) =>
        local(url, {
            method: "POST",
            body: "{}",
            headers: {
                "content-type": "application/json",
                authorization: "Bearer " + process.env[SUFFICIT_RELAY_TOKEN_ENV],
                ...extra,
            },
        });
    return { result, file, servers, auth, requests, replies, post };
}

test("Claude reaches the Sufficit MCPs through the relay with the current token", async (t) => {
    const { result, file, servers, auth, requests, post } = await setup(t);
    assert.ok(!file.includes("spawned"), "the OAuth token must not be written to the config");
    assert.match(servers.sufficit_ai.url, /^http:\/\/127\.0\.0\.1:\d+\/ai\/[0-9a-f]{32}$/);
    assert.match(servers.sufficit_identity.url, /^http:\/\/127\.0\.0\.1:\d+\/identity$/);
    assert.equal(
        servers.sufficit_ai.headers.Authorization,
        `Bearer \${${SUFFICIT_RELAY_TOKEN_ENV}}`,
    );

    assert.equal(await (await post(servers.sufficit_ai.url)).text(), "ok");
    auth.token = "renewed"; // the extension refreshed while the CLI kept running
    assert.equal(
        await (await post(servers.sufficit_ai.url, { "x-symposium-session-id": "other" })).text(),
        "ok",
    );
    assert.deepEqual(
        requests.map((r) => r.headers.get("authorization")),
        ["Bearer spawned", "Bearer renewed"],
    );
    assert.equal(requests[1].url, SUFFICIT_MCP_URL);
    assert.equal(requests[1].headers.get("x-symposium-session-id"), "session-1");
    assert.equal(requests[1].headers.get("x-symposium-permission-mode"), "manager");

    // A token refresh no longer restarts the CLI.
    applySufficitMcpToken("renewed");
    assert.equal(shouldRestartClaudeMcp("session-1", "user-approved", "manager", result), false);
    assert.equal(shouldRestartClaudeMcp("session-2", "user-approved", "manager", result), true);
    applySufficitMcpToken(undefined);
    assert.equal(shouldRestartClaudeMcp("session-1", "user-approved", "manager", result), true);
});

test("a rejected token is refreshed and retried once", async (t) => {
    const { servers, auth, requests, replies, post } = await setup(t);
    replies.push(() => new Response(null, { status: 401 }));
    assert.equal(await (await post(servers.sufficit_identity.url)).text(), "ok");
    assert.equal(auth.forceCalls, 1);
    assert.deepEqual(
        requests.map((r) => r.headers.get("authorization")),
        ["Bearer spawned", "Bearer forced"],
    );
});

test("a disposed route and an unknown bearer are refused", async (t) => {
    const { result, servers, requests, post } = await setup(t);
    result.relay!.route.dispose();
    assert.equal((await post(servers.sufficit_ai.url)).status, 404);
    const forged = await local(servers.sufficit_identity.url, {
        method: "POST",
        body: "{}",
        headers: { authorization: "Bearer spawned" },
    });
    assert.equal(forged.status, 401);
    assert.equal(requests.length, 0);
});
