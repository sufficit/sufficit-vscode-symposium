import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AccessGrant } from "../../auth/identityTypes";
import { McpLoopback } from "../localMcp/loopback";
import {
    currentSufficitIdentityMcpUrl,
    resolveSufficitMcpGrant,
    SUFFICIT_MCP_TOKEN_ENV,
    type SufficitMcpTokenProvider,
} from "../sufficitMcp";
import { resolveGeniusExecutable } from "./executable";
import type { GeniusMcpServer } from "./mcpConfig";

export function geniusEnvironment(
    ...overrides: (NodeJS.ProcessEnv | undefined)[]
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.assign({}, process.env, ...overrides);
    delete env[SUFFICIT_MCP_TOKEN_ENV];
    delete env.GENIUS_CLI_ACCESS_TOKEN;
    delete env.GENIUS_CLI_TOKEN_BROKER;
    delete env.GENIUS_CLI_MCP_SERVERS_JSON;
    delete env.GENIUS_CLI_CLIENT;
    return env;
}

function fingerprint(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

/** One child, one login. No refresh credential crosses the process boundary. */
export async function startGeniusAccess(provider?: SufficitMcpTokenProvider) {
    const issuer = currentSufficitIdentityMcpUrl();
    const read = async (force = false): Promise<AccessGrant | null> => {
        if (!provider) return resolveSufficitMcpGrant(force);
        const grant = await provider(force);
        return typeof grant === "string" ? { accessToken: grant } : grant;
    };
    const initial = await read();
    if (!initial?.accessToken || issuer !== currentSufficitIdentityMcpUrl()) return undefined;
    const { loginId } = initial;
    let closed = false;
    let renewal: Promise<string | undefined> | undefined;
    let lastForced: { hash: string; at: number } | undefined;

    const current = async (force = false) => {
        if (closed || issuer !== currentSufficitIdentityMcpUrl()) return undefined;
        const grant = await read(force);
        if (closed || issuer !== currentSufficitIdentityMcpUrl() || grant?.loginId !== loginId)
            return undefined;
        return grant?.accessToken || undefined;
    };

    async function resolve(rejected?: string) {
        const token = await current();
        if (!token || !rejected || fingerprint(token) !== rejected) return token;
        if (renewal) return renewal;
        // Concurrent rejections and repeated permission errors must not cause a refresh storm.
        if (lastForced?.hash === rejected && Date.now() - lastForced.at < 30_000) return undefined;
        lastForced = { hash: rejected, at: Date.now() };
        renewal = current(true)
            .then((fresh) => (fresh !== token ? fresh : undefined))
            .finally(() => {
                renewal = undefined;
            });
        return renewal;
    }

    const server = new McpLoopback((req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (req.method !== "POST" || req.url !== "/token") {
            res.writeHead(404).end();
            return;
        }
        const rejected = req.headers["x-genius-rejected-sha256"];
        if (
            rejected !== undefined &&
            (typeof rejected !== "string" || !/^[0-9a-f]{64}$/.test(rejected))
        ) {
            res.writeHead(400).end();
            return;
        }
        void resolve(rejected)
            .then((token) => {
                if (!token || closed) res.writeHead(401).end();
                else res.writeHead(200, { "Content-Type": "text/plain" }).end(token);
            })
            .catch(() => res.writeHead(503).end());
    });
    const endpoint = await server.start();
    return {
        env: {
            // Older CLI releases understand only the initial, per-command bearer.
            GENIUS_CLI_ACCESS_TOKEN: initial.accessToken,
            GENIUS_CLI_TOKEN_BROKER: new URL(endpoint.url).port + ":" + endpoint.token,
        },
        dispose() {
            if (closed) return;
            closed = true;
            void server.dispose();
        },
    };
}

export async function spawnGeniusExec(
    executable: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    servers: GeniusMcpServer[],
    provider: SufficitMcpTokenProvider | undefined,
    stopped: () => boolean,
): Promise<{ child: ChildProcessWithoutNullStreams; closeAccess: () => void }> {
    if (servers.length > 0)
        env.GENIUS_CLI_MCP_SERVERS_JSON = JSON.stringify(
            servers.map((server) =>
                server.transport === "stdio" ? { ...server, workingDirectory: cwd } : server,
            ),
        );
    const access = await startGeniusAccess(provider);
    const closeAccess = () => access?.dispose();
    try {
        if (stopped()) throw new Error("Genius turn ended during authentication");
        const child = spawn(resolveGeniusExecutable(executable), args, {
            cwd,
            env: { ...env, ...access?.env, GENIUS_CLI_CLIENT: "symposium" },
            stdio: ["pipe", "pipe", "pipe"],
        });
        child.once("error", closeAccess);
        child.once("close", closeAccess);
        return { child, closeAccess };
    } catch (error) {
        closeAccess();
        throw error;
    }
}
