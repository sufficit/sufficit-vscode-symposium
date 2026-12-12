import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface LocalMcpEndpoint {
    url: string;
    token: string;
}

const MAX_BODY_BYTES = 1024 * 1024;

export class BodyTooLarge extends Error {}

function digest(value: string): Buffer {
    return crypto.createHash("sha256").update(value).digest();
}

export function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                // Stop buffering; the caller answers 413 and then drops the socket.
                req.pause();
                reject(new BodyTooLarge());
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

/** Per-listener credentials. The bearer is never a remote access token. */
export class McpLoopback {
    private server: http.Server | undefined;
    private tokenDigest: Buffer | undefined;
    private port = 0;

    constructor(
        private readonly handle: http.RequestListener,
        private readonly log: (message: string) => void = () => undefined,
    ) {}

    /** Starts listening on 127.0.0.1:<ephemeral> and returns the connection details. */
    async start(): Promise<LocalMcpEndpoint> {
        if (this.server) {
            throw new Error("local MCP server already started");
        }
        const token = crypto.randomBytes(32).toString("hex");
        const server = http.createServer((req, res) => {
            const refused = this.refusal(req);
            if (refused) {
                res.writeHead(refused, {
                    "WWW-Authenticate": "Bearer",
                    "Content-Type": "application/json",
                }).end(JSON.stringify({ error: "forbidden" }));
                return;
            }
            this.handle(req, res);
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        server.on("error", (error) => this.log(`[local-mcp] server error: ${error}`));
        this.server = server;
        this.tokenDigest = digest(token);
        this.port = (server.address() as AddressInfo).port;
        return { url: `http://127.0.0.1:${this.port}`, token };
    }

    /** Stops listening, drops open connections and forgets the token. */
    async dispose(): Promise<void> {
        const server = this.server;
        this.server = undefined;
        this.tokenDigest = undefined;
        if (!server) {
            return;
        }
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    }

    private refusal(req: http.IncomingMessage): number | undefined {
        // DNS-rebinding guard: only the literal loopback authority is served,
        // and browsers (which always send Origin) are never legitimate callers.
        const host = req.headers.host;
        if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
            return 403;
        }
        if (req.headers.origin !== undefined) {
            return 403;
        }
        const header = req.headers.authorization ?? "";
        const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
        const expected = this.tokenDigest;
        if (!expected || !crypto.timingSafeEqual(digest(supplied), expected)) {
            return 401;
        }
        return undefined;
    }
}
