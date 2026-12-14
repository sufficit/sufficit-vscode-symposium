/**
 * Extension-wide loopback relay for the authenticated Sufficit MCPs of CLIs that
 * read a JSON MCP config (Claude). The config only names a random per-session
 * route; every request is sent upstream with the CURRENT Identity access token,
 * and a 401 forces one refresh and retry. A long-running CLI therefore never
 * keeps the access token it was spawned with (60 min), and no OAuth token is
 * written to disk.
 */
import * as crypto from "node:crypto";
import { forward, type Target } from "./codex/mcpRelay";
import { McpLoopback, type LocalMcpEndpoint } from "./localMcp/loopback";
import {
    currentSufficitIdentityMcpUrl,
    type GuardrailOrigin,
    sufficitMcpHeaders,
    SUFFICIT_MCP_URL,
} from "./sufficitMcp";

/** Env var the relay bearer travels in; configs reference it as `${...}`. */
export const SUFFICIT_RELAY_TOKEN_ENV = "SYMPOSIUM_SUFFICIT_SHARED_RELAY_TOKEN";

export interface SufficitMcpRoute {
    /** Relayed sufficit_ai URL, only for a durable conversation id. */
    ai?: string;
    /** Relayed sufficit_identity URL. */
    identity: string;
    dispose(): void;
}

let loopback: McpLoopback | undefined;
let endpoint: LocalMcpEndpoint | undefined;
const routes = new Map<string, Target>();

export async function startSufficitMcpRelay(log?: (message: string) => void): Promise<void> {
    if (loopback) return;
    const server = new McpLoopback((req, res) => {
        const path = req.url ?? "";
        if (path === "/identity") {
            // Resolved per request so an issuer change applies without a respawn.
            void forward(
                req,
                res,
                { url: currentSufficitIdentityMcpUrl(), headers: {} },
                undefined,
            );
            return;
        }
        const target = routes.get(path);
        if (!target) {
            res.writeHead(404).end();
            return;
        }
        void forward(req, res, target, undefined);
    }, log);
    endpoint = await server.start();
    loopback = server;
    process.env[SUFFICIT_RELAY_TOKEN_ENV] = endpoint.token;
}

export async function stopSufficitMcpRelay(): Promise<void> {
    const server = loopback;
    loopback = undefined;
    endpoint = undefined;
    routes.clear();
    delete process.env[SUFFICIT_RELAY_TOKEN_ENV];
    await server?.dispose();
}

export function currentSufficitRelayUrl(): string | undefined {
    return endpoint?.url;
}

/**
 * Registers the host-owned guardrail headers of one CLI child. The child cannot
 * alter them: they are bound to the route, not taken from its requests.
 */
export function registerSufficitMcpRoute(
    sessionId: string | undefined,
    sourceId: string,
    origin: GuardrailOrigin | undefined,
    permission: string | undefined,
): SufficitMcpRoute | undefined {
    if (!endpoint) return undefined;
    const base = endpoint.url;
    const id = sessionId?.trim();
    let path: string | undefined;
    if (id && !/^new-\d+$/.test(id)) {
        path = `/ai/${crypto.randomBytes(16).toString("hex")}`;
        routes.set(path, {
            url: SUFFICIT_MCP_URL,
            headers: sufficitMcpHeaders(id, sourceId, origin, permission),
        });
    }
    return {
        ai: path ? base + path : undefined,
        identity: base + "/identity",
        dispose: () => {
            if (path) routes.delete(path);
        },
    };
}

/** MCP config entry pointing at the relay; the bearer is an env reference. */
export function relayedServer(url: string): Record<string, unknown> {
    return {
        enabled: true,
        type: "http",
        url,
        headers: { Authorization: `Bearer \${${SUFFICIT_RELAY_TOKEN_ENV}}` },
        timeoutMs: 60000,
    };
}
