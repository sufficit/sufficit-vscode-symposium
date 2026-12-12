import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { startCodexMcpRelay, type CodexMcpRelay } from "../adapters/codex/mcpRelay";
import { setCodexSufficitTokenProvider } from "../adapters/codex/sufficitMcp";
import {
    setSufficitIdentityMcpUrl,
    SUFFICIT_MCP_CONTEXT_ID,
    SUFFICIT_MCP_URL,
    SUFFICIT_IDENTITY_MCP_URL,
} from "../adapters/sufficitMcp";

const local = globalThis.fetch;
const rpc = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "memory_save", arguments: { title: "teste", summary: "renovação" } },
});

function post(relay: CodexMcpRelay, extra: Record<string, string> = {}, body = rpc) {
    return local(relay.env.SYMPOSIUM_SUFFICIT_MCP_URL!, {
        method: "POST",
        body,
        headers: {
            "content-type": "application/json",
            authorization: "Bearer " + relay.env.SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN,
            ...extra,
        },
    });
}

async function setup(t: TestContext, id = "session-1") {
    const auth = { loginId: "login-1", token: "before", forceCalls: 0, replacement: "after" };
    setCodexSufficitTokenProvider((force) => {
        if (force) {
            auth.forceCalls++;
            auth.token = auth.replacement;
        }
        return Promise.resolve(
            auth.token ? { accessToken: auth.token, loginId: auth.loginId } : null,
        );
    });
    t.after(() => {
        setCodexSufficitTokenProvider(undefined);
        setSufficitIdentityMcpUrl(undefined);
    });
    const requests: { url: string; headers: Headers; options: RequestInit }[] = [];
    const replies: (() => Response)[] = [];
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        requests.push({ url, headers: new Headers(options.headers), options });
        const next = replies.shift();
        return Promise.resolve(next ? next() : new Response("ok"));
    });
    const relay = await startCodexMcpRelay(id, "user-approved", "manager");
    t.after(() => relay.dispose());
    return { relay, auth, requests, replies };
}

test("a running Codex turn uses current credentials and host-owned guardrails", async (t) => {
    const { relay, auth, requests } = await setup(t);
    assert.match(relay.env.SYMPOSIUM_SUFFICIT_MCP_URL!, /^http:\/\/127\.0\.0\.1:\d+\/ai$/);
    assert.ok(relay.args.includes("mcp_servers.sufficit_ai.enabled=true"));
    assert.ok(!relay.args.join(" ").includes(relay.env.SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN!));
    assert.equal(relay.env.SYMPOSIUM_SUFFICIT_MCP_TOKEN, undefined);
    assert.equal(await (await post(relay)).text(), "ok");
    auth.token = "renewed";
    const result = await post(relay, {
        "x-symposium-session-id": "other",
        "x-symposium-permission-mode": "admin",
        "x-symposium-guardrail-origin": "agent-requested",
        "x-memory-context-id": "other",
        "x-memory-source-id": "other",
        cookie: "ignored",
        "mcp-session-id": "rpc-1",
        "mcp-protocol-version": "2025-06-18",
    });
    assert.equal(await result.text(), "ok");
    assert.deepEqual(
        requests.map((r) => r.headers.get("authorization")),
        ["Bearer before", "Bearer renewed"],
    );
    const { url, headers, options } = requests[1];
    assert.equal(url, SUFFICIT_MCP_URL);
    assert.equal(options.redirect, "manual");
    assert.equal(options.body, rpc);
    assert.equal(headers.get("x-memory-context-id"), SUFFICIT_MCP_CONTEXT_ID);
    assert.equal(headers.get("x-memory-source-id"), "vscode-codex");
    assert.equal(headers.get("x-symposium-session-id"), "session-1");
    assert.equal(headers.get("x-symposium-guardrail-origin"), "user-approved");
    assert.equal(headers.get("x-symposium-permission-mode"), "manager");
    assert.equal(headers.get("mcp-session-id"), "rpc-1");
    assert.equal(headers.get("mcp-protocol-version"), "2025-06-18");
    assert.equal(headers.has("cookie"), false);
    assert.equal(auth.forceCalls, 0);
});

test("401 retries only once with a different token and the same RPC", async (t) => {
    const { relay, auth, requests, replies } = await setup(t);
    replies.push(
        () => new Response("expired", { status: 401 }),
        () => new Response("denied", { status: 401 }),
    );
    const result = await post(relay);
    assert.equal(result.status, 401);
    assert.equal(await result.text(), "denied");
    assert.equal(auth.forceCalls, 1);
    assert.deepEqual(
        requests.map((r) => [r.headers.get("authorization"), r.options.body]),
        [
            ["Bearer before", rpc],
            ["Bearer after", rpc],
        ],
    );
    replies.push(() => new Response("still denied", { status: 401 }));
    assert.equal((await post(relay)).status, 401);
    assert.equal(requests.length, 3);
});

test("another window's renewal during a request avoids a second refresh", async (t) => {
    const { relay, auth, requests, replies } = await setup(t);
    replies.push(() => {
        auth.token = "rotated";
        return new Response(null, { status: 401 });
    });
    assert.equal((await post(relay)).status, 200);
    assert.equal(requests[1].headers.get("authorization"), "Bearer rotated");
    assert.equal(auth.forceCalls, 0);
});

test("no replay on network, redirect, authorization or server errors", async (t) => {
    const { relay, auth, requests, replies } = await setup(t);
    for (const status of [403, 429, 503, 307]) {
        replies.push(
            () =>
                new Response("error", {
                    status,
                    headers: { location: "https://example.invalid/" },
                }),
        );
        const result = await post(relay);
        assert.equal(result.status, status);
        assert.equal(result.headers.has("location"), false);
    }
    replies.push(() => {
        throw new Error("sensitive network error");
    });
    const result = await post(relay);
    assert.equal(result.status, 502);
    assert.equal(await result.text(), "");
    assert.equal(auth.forceCalls, 0);
    assert.equal(requests.length, 5);
});

test("local access is turn-scoped and cannot select an arbitrary upstream", async (t) => {
    const { relay, requests } = await setup(t);
    const other = await startCodexMcpRelay("session-2");
    t.after(() => other.dispose());
    assert.equal(
        (
            await post(relay, {
                authorization: "Bearer " + other.env.SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN,
            })
        ).status,
        401,
    );
    assert.equal((await post(relay, { origin: "http://localhost" })).status, 403);
    const url = relay.env.SYMPOSIUM_SUFFICIT_MCP_URL!;
    const headers = { authorization: "Bearer " + relay.env.SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN };
    assert.equal((await local(url + "?target=other", { headers })).status, 404);
    assert.equal((await local(url, { headers, method: "PUT" })).status, 405);
    assert.equal((await post(relay, {}, "x".repeat(1024 * 1024 + 1))).status, 413);
    assert.equal(requests.length, 0);
    assert.equal((await post(other)).status, 200);
    assert.equal(requests[0].headers.get("x-symposium-session-id"), "session-2");
    relay.dispose();
    await assert.rejects(post(relay));
});

test("logout, a different login or an issuer change blocks an existing child", async (t) => {
    const { relay, auth, requests } = await setup(t);
    auth.token = "";
    assert.equal((await post(relay)).status, 401);
    auth.token = "different";
    auth.loginId = "login-2";
    assert.equal((await post(relay)).status, 401);
    auth.loginId = "login-1";
    setSufficitIdentityMcpUrl("https://identity.example.invalid/mcp");
    assert.equal((await post(relay)).status, 401);
    assert.equal(requests.length, 0);
});

test("Identity needs no conversation and streams MCP responses without AI headers", async (t) => {
    const { relay, requests, replies } = await setup(t, " new-123 ");
    assert.equal(relay.env.SYMPOSIUM_SUFFICIT_MCP_URL, undefined);
    assert.ok(relay.args.includes("mcp_servers.sufficit_ai.enabled=false"));
    const url = relay.env.SYMPOSIUM_SUFFICIT_IDENTITY_MCP_URL!;
    const headers = {
        authorization: "Bearer " + relay.env.SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN,
        "last-event-id": "3",
    };
    assert.equal((await local(url.replace("/identity", "/ai"), { headers })).status, 404);
    replies.push(
        () =>
            new Response("data: test\n\n", {
                headers: {
                    "content-type": "text/event-stream",
                    "mcp-session-id": "stream-1",
                    "set-cookie": "test",
                },
            }),
        () => new Response(null, { status: 204 }),
    );
    const response = await local(url, { headers });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("mcp-session-id"), "stream-1");
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal(await response.text(), "data: test\n\n");
    assert.equal(requests[0].url, SUFFICIT_IDENTITY_MCP_URL);
    assert.equal(requests[0].headers.has("X-SYMPOSIUM-SESSION-ID"), false);
    assert.equal(requests[0].headers.get("last-event-id"), "3");
    assert.equal((await local(url, { headers, method: "DELETE" })).status, 204);
});

test("signed out turns disable both automatic servers", async (t) => {
    setCodexSufficitTokenProvider(undefined);
    const relay = await startCodexMcpRelay("session-1");
    t.after(() => relay.dispose());
    assert.ok(relay.args.includes("mcp_servers.sufficit_ai.enabled=false"));
    assert.ok(relay.args.includes("mcp_servers.sufficit_identity.enabled=false"));
    assert.ok(Object.values(relay.env).every((v) => v === undefined));
});
