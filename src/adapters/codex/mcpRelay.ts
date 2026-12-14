import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { BodyTooLarge, McpLoopback, readBody } from "../localMcp/loopback";
import {
    currentSufficitIdentityMcpUrl,
    type GuardrailOrigin,
    resolveSufficitMcpGrant,
    sufficitMcpHeaders,
    SUFFICIT_IDENTITY_MCP_SERVER,
    SUFFICIT_MCP_SERVER,
    SUFFICIT_MCP_URL,
    SUFFICIT_MCP_TOKEN_ENV,
} from "../sufficitMcp";
import { SUFFICIT_MCP_SOURCE_ID } from "./sufficitMcp";

const RELAY_TOKEN = "SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN";
const AI_URL = "SYMPOSIUM_SUFFICIT_MCP_URL";
const IDENTITY_URL = "SYMPOSIUM_SUFFICIT_IDENTITY_MCP_URL";

export interface Target {
    url: string;
    headers: Record<string, string>;
}

/** Login and issuer a relayed request must still match; undefined accepts the current login. */
export interface RelayPin {
    loginId: string | undefined;
    identityUrl: string;
}

export interface CodexMcpRelay {
    args: string[];
    env: NodeJS.ProcessEnv;
    dispose(): void;
}

function serverArgs(name: string, url: string | undefined, fallback: string): string[] {
    const prefix = `mcp_servers.${name}`;
    return [
        "-c",
        `${prefix}.enabled=${!!url}`,
        "-c",
        `${prefix}.url=${JSON.stringify(url ?? fallback)}`,
        "-c",
        `${prefix}.bearer_token_env_var=${JSON.stringify(RELAY_TOKEN)}`,
    ];
}

/** Pin the login, issuer and conversation for one child, never its expiring OAuth token. */
export async function startCodexMcpRelay(
    sessionId?: string,
    origin?: GuardrailOrigin,
    permission?: string,
): Promise<CodexMcpRelay> {
    const identityUrl = currentSufficitIdentityMcpUrl();
    const grant = await resolveSufficitMcpGrant();
    const id = sessionId?.trim();
    const targets = new Map<string, Target>();
    if (id && !/^new-\d+$/.test(id)) {
        targets.set("/ai", {
            url: SUFFICIT_MCP_URL,
            headers: sufficitMcpHeaders(id, SUFFICIT_MCP_SOURCE_ID, origin, permission),
        });
    }
    targets.set("/identity", { url: identityUrl, headers: {} });
    const loginId = grant?.loginId;
    const server = new McpLoopback((req, res) => {
        const target = targets.get(req.url ?? "");
        if (!target) {
            res.writeHead(404).end();
            return;
        }
        void forward(req, res, target, { loginId, identityUrl });
    });
    const endpoint = grant?.accessToken ? await server.start() : undefined;
    const ai = endpoint && targets.has("/ai") ? endpoint.url + "/ai" : undefined;
    const identity = endpoint && endpoint.url + "/identity";
    return {
        args: [
            ...serverArgs(SUFFICIT_MCP_SERVER, ai, SUFFICIT_MCP_URL),
            ...serverArgs(SUFFICIT_IDENTITY_MCP_SERVER, identity, identityUrl),
        ],
        // Applied last, even over user-supplied environment overrides. Node omits undefined keys.
        env: {
            [SUFFICIT_MCP_TOKEN_ENV]: undefined,
            [RELAY_TOKEN]: endpoint?.token,
            [AI_URL]: ai,
            [IDENTITY_URL]: identity,
        },
        dispose: () => void server.dispose(),
    };
}

export async function forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: Target,
    pin: RelayPin | undefined,
): Promise<void> {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
        const method = req.method ?? "";
        if (!["POST", "GET", "DELETE"].includes(method)) {
            res.writeHead(405, { Allow: "POST, GET, DELETE" }).end();
            return;
        }
        const body = method === "POST" ? await readBody(req) : undefined;
        const headers = new Headers(target.headers);
        // The caller cannot supply an upstream URL, credentials or guardrail headers.
        for (const name of [
            "accept",
            "content-type",
            "mcp-session-id",
            "mcp-protocol-version",
            "last-event-id",
        ]) {
            const value = req.headers[name];
            if (typeof value === "string") headers.set(name, value);
        }
        const response = await authenticatedRequest(
            target.url,
            {
                method,
                body,
                headers,
                signal: controller.signal,
                redirect: "manual",
            },
            pin,
        );
        for (const name of [
            "content-type",
            "mcp-session-id",
            "mcp-protocol-version",
            "cache-control",
            "retry-after",
            "allow",
        ]) {
            const value = response.headers.get(name);
            if (value) res.setHeader(name, value);
        }
        res.writeHead(response.status);
        if (response.body) {
            res.flushHeaders();
            await response.body.pipeTo(Writable.toWeb(res));
        } else {
            res.end();
        }
    } catch (error) {
        if (!res.headersSent && !res.destroyed) {
            res.writeHead(error instanceof BodyTooLarge ? 413 : 502, { Connection: "close" }).end();
        } else {
            res.destroy();
        }
    }
}

async function authenticatedRequest(
    url: string,
    options: RequestInit,
    pin: RelayPin | undefined,
): Promise<Response> {
    const current = async (force = false) => {
        const grant = await resolveSufficitMcpGrant(force);
        if (!pin) return grant?.accessToken;
        return grant?.loginId === pin.loginId && currentSufficitIdentityMcpUrl() === pin.identityUrl
            ? grant?.accessToken
            : undefined;
    };
    const send = (token: string) => {
        const headers = new Headers(options.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return fetch(url, { ...options, headers });
    };
    const token = await current();
    if (!token) return new Response(null, { status: 401 });
    const response = await send(token);
    if (response.status !== 401 || options.signal?.aborted) return response;

    // Other windows may already have renewed while the rejected request was in flight.
    const latest = await current();
    const fresh = latest === token ? await current(true) : latest;
    if (!fresh || fresh === token) return response;
    await response.body?.cancel();
    return send(fresh);
}
