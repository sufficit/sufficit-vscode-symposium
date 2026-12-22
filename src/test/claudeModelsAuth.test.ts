import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeAdapter } from "../adapters/claude/adapter";
import * as cache from "../adapters/modelCache";
import { tempDirectory } from "./tempDir";

function models(t: TestContext, status: number, key = "", retryStatus = 200) {
    const dir = tempDirectory("symposium-model-auth-");
    for (const [name, value] of Object.entries({
        CLAUDE_CONFIG_DIR: dir,
        ANTHROPIC_API_KEY: key,
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    })) {
        const before = process.env[name];
        process.env[name] = value;
        t.after(() => {
            if (before === undefined) delete process.env[name];
            else process.env[name] = before;
        });
    }
    fs.writeFileSync(
        path.join(dir, ".credentials.json"),
        JSON.stringify({
            claudeAiOauth: {
                accessToken: "old",
                refreshToken: "refresh",
                expiresAt: Date.now() + 3600000,
            },
        }),
    );
    const calls: string[] = [];
    t.mock.method(cache, "getCached", () => undefined);
    t.mock.method(cache, "setCached", () => undefined);
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        if (url.endsWith("/oauth/token")) {
            calls.push("refresh");
            return Promise.resolve(
                Response.json({ access_token: "new", refresh_token: "next", expires_in: 3600 }),
            );
        }
        const headers = new Headers(options.headers);
        calls.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "missing");
        return Promise.resolve(
            Response.json(
                { data: [{ id: "example" }] },
                { status: calls.length === 1 ? status : retryStatus },
            ),
        );
    });
    const adapter = new ClaudeAdapter(() => ({
        executable: "claude",
        model: "",
        permissionMode: "plan",
        env: {},
    }));
    return { adapter, calls };
}

test("Claude models renew once on an OAuth 401 even with time left on the access token", async (t) => {
    const { adapter, calls } = models(t, 401);
    const result = await adapter.refreshModels();
    assert.deepEqual(calls, ["Bearer old", "refresh", "Bearer new"]);
    assert.deepEqual(result.models, ["example"]);
});
test("Claude model discovery does not rotate API keys", async (t) => {
    const { adapter, calls } = models(t, 401, "test-key");
    await adapter.refreshModels();
    assert.deepEqual(calls, ["test-key"]);
});

test("Claude model discovery does not retry forbidden requests", async (t) => {
    const { adapter, calls } = models(t, 403);
    await adapter.refreshModels();
    assert.deepEqual(calls, ["Bearer old"]);
});

test("A custom Claude server cannot force CLI credential renewal", async (t) => {
    const { adapter, calls } = models(t, 401);
    process.env.ANTHROPIC_BASE_URL = "https://custom.test";
    await adapter.refreshModels();
    assert.deepEqual(calls, ["Bearer old"]);
});

test("Claude models stop after one rejected replacement credential", async (t) => {
    const { adapter, calls } = models(t, 401, "", 401);
    await adapter.refreshModels();
    assert.deepEqual(calls, ["Bearer old", "refresh", "Bearer new"]);
});
