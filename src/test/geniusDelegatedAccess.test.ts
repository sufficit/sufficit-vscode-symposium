import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import {
    geniusEnvironment,
    spawnGeniusExec,
    startGeniusAccess,
} from "../adapters/genius/delegatedAccess";
import {
    setSufficitIdentityMcpUrl,
    setSufficitMcpTokenProvider,
    SUFFICIT_MCP_TOKEN_ENV,
} from "../adapters/sufficitMcp";

function rejected(token: string) {
    return { "x-genius-rejected-sha256": createHash("sha256").update(token).digest("hex") };
}

function request(
    descriptor: string,
    extra: Record<string, string> = {},
    method = "POST",
    path = "/token",
) {
    const [port, key] = descriptor.split(":");
    return fetch("http://127.0.0.1:" + port + path, {
        method,
        headers: { authorization: "Bearer " + key, ...extra },
        signal: AbortSignal.timeout(3000),
    });
}

async function setup(t: TestContext) {
    const state = { loginId: "login-1", accessToken: "first", replacement: "fresh", forced: 0 };
    setSufficitMcpTokenProvider(async (force) => {
        if (force) {
            state.forced++;
            await new Promise((resolve) => setTimeout(resolve, 15));
            state.accessToken = state.replacement;
        }
        return state.accessToken
            ? { loginId: state.loginId, accessToken: state.accessToken }
            : null;
    });
    t.after(() => {
        setSufficitMcpTokenProvider(undefined);
        setSufficitIdentityMcpUrl(undefined);
    });
    const access = await startGeniusAccess();
    assert.ok(access);
    t.after(() => access.dispose());
    return { state, access, descriptor: access.env.GENIUS_CLI_TOKEN_BROKER };
}

test("Genius renews within a command and coalesces rejections of the same token", async (t) => {
    const { state, access, descriptor } = await setup(t);
    assert.equal(access.env.GENIUS_CLI_ACCESS_TOKEN, "first");
    assert.match(descriptor, /^\d+:[0-9a-f]{64}$/);
    state.accessToken = "rotated";
    const automatic = await request(descriptor);
    assert.equal(automatic.headers.get("cache-control"), "no-store");
    assert.equal(await automatic.text(), "rotated");
    assert.equal(await (await request(descriptor, rejected("first"))).text(), "rotated");
    assert.equal(state.forced, 0);
    const renew = () => request(descriptor, rejected("rotated")).then((r) => r.text());
    assert.deepEqual(await Promise.all([renew(), renew(), renew()]), ["fresh", "fresh", "fresh"]);
    assert.equal(state.forced, 1);
    assert.equal(await renew(), "fresh");
    assert.equal(state.forced, 1);
});

test("Genius does not return a rejected token or repeatedly force the same refresh", async (t) => {
    const { state, descriptor } = await setup(t);
    state.replacement = "first";
    const renew = () => request(descriptor, rejected("first")).then((r) => r.status);
    assert.deepEqual(await Promise.all([renew(), renew()]), [401, 401]);
    assert.equal(await renew(), 401);
    assert.equal(state.forced, 1);
});

test("Genius never follows a change of account or identity URL", async (t) => {
    const { state, descriptor } = await setup(t);
    state.accessToken = "";
    assert.equal((await request(descriptor)).status, 401);
    assert.equal(await startGeniusAccess(), undefined);
    state.accessToken = "new";
    state.loginId = "login-2";
    assert.equal((await request(descriptor, rejected("new"))).status, 401);
    const next = await startGeniusAccess();
    assert.ok(next);
    t.after(() => next.dispose());
    const other = next.env.GENIUS_CLI_TOKEN_BROKER;
    assert.equal(await (await request(other)).text(), "new");
    assert.equal(
        (await request(other, { authorization: "Bearer " + descriptor.split(":")[1] })).status,
        401,
    );
    setSufficitIdentityMcpUrl("https://other.invalid/mcp");
    assert.equal((await request(other, rejected("new"))).status, 401);
    assert.equal(state.forced, 0);
});

test("Genius authorizes only its own CLI and shuts down the listener on disposal", async (t) => {
    const { access, descriptor } = await setup(t);
    assert.equal((await request(descriptor, { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await request(descriptor, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await request(descriptor, {}, "GET")).status, 404);
    assert.equal((await request(descriptor, {}, "POST", "/other")).status, 404);
    assert.equal((await request(descriptor, { "x-genius-rejected-sha256": "first" })).status, 400);
    access.dispose();
    await assert.rejects(request(descriptor));
});

test("Genius CLI reads renewed access in one child and loses it on exit", async (t) => {
    const env = geniusEnvironment({
        GENIUS_CLI_TOKEN_BROKER: "old",
        GENIUS_CLI_ACCESS_TOKEN: "old",
        GENIUS_CLI_MCP_SERVERS_JSON: "old",
        GENIUS_CLI_CLIENT: "old",
        [SUFFICIT_MCP_TOKEN_ENV]: "old",
    });
    for (const name of [
        "GENIUS_CLI_TOKEN_BROKER",
        "GENIUS_CLI_ACCESS_TOKEN",
        "GENIUS_CLI_MCP_SERVERS_JSON",
        "GENIUS_CLI_CLIENT",
        SUFFICIT_MCP_TOKEN_ENV,
    ])
        assert.equal(env[name], undefined);
    let reads = 0;
    const script = `
        if(process.env.GENIUS_CLI_CLIENT !== "symposium") process.exit(2);
        const descriptor=process.env.GENIUS_CLI_TOKEN_BROKER;
        const [port,key]=descriptor.split(":");
        if(process.argv.includes(descriptor)||process.env.SYMPOSIUM_SUFFICIT_MCP_TOKEN) process.exit(1);
        const read=()=>fetch("http://127.0.0.1:"+port+"/token",{method:"POST",headers:{authorization:"Bearer "+key}}).then(r=>r.text());
        (async()=>console.log(JSON.stringify([descriptor,process.env.GENIUS_CLI_ACCESS_TOKEN,await read(),await read()])))();
    `;
    const { child, closeAccess } = await spawnGeniusExec(
        process.execPath,
        ["-e", script],
        process.cwd(),
        env,
        [],
        () => Promise.resolve("fake-" + ++reads),
        () => false,
    );
    t.after(closeAccess);
    let output = "";
    child.stdout.on("data", (chunk) => {
        output += String(chunk);
    });
    child.stdin.end();
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const [descriptor, ...tokens] = JSON.parse(output) as string[];
    assert.deepEqual(tokens, ["fake-1", "fake-2", "fake-3"]);
    await assert.rejects(request(descriptor));
});
