import { randomUUID } from "crypto";
import * as http from "http";
import * as https from "https";
import * as vscode from "vscode";
import { RelayClient } from "../net/relayClient";
import { getJoinedHostname } from "../net/tailnet";
import { getHubLoginToken, HubClient } from "../sync/hubClient";
import { removeBridgeAdvertisement, writeBridgeAdvertisement } from "./bridgeAdvertisement";
import { handleBridgeRequest } from "./bridgeRequest";
import { loadBridgeTlsMaterial } from "./bridgeTls";
import type { SymposiumApi } from "./symposiumApi";
import { configuredBridgePolicy } from "./bridgeConfiguration";
import { createSymposiumDiscovery, createSymposiumOpenApi } from "./discovery";
import { AhpWebSocketServer, type AhpHostRuntime } from "../ahp";

type HostRejection = {
    at: string;
    reason: "allowedHosts";
    receivedHost: string;
    allowedHosts: string[];
};

/** Opt-in authenticated HTTP/AHP bridge for remote Symposium control. */
export class RemoteBridge {
    private server: http.Server | https.Server | undefined;
    private listening: { host: string; port: number } | undefined;
    private connection: { url: string; token: string; https: boolean } | undefined;
    private lastRejection: HostRejection | undefined;
    private relay: RelayClient | undefined;
    private ahp: AhpWebSocketServer | undefined;
    private onRelayUrlChange?: (url: string | undefined) => void;

    constructor(
        private readonly api: SymposiumApi,
        private readonly log: (message: string) => void,
        private readonly getAhpRuntime?: () => AhpHostRuntime | undefined,
        private readonly syncAhpRuntime?: () => void,
    ) {}

    setRelayUrlCallback(callback: (url: string | undefined) => void): void {
        this.onRelayUrlChange = callback;
    }

    getRelayPublicUrl(): string | undefined {
        return this.relay?.getPublicUrl();
    }

    getConnection(): { url: string; token: string; https: boolean } | undefined {
        return this.connection;
    }

    async start(): Promise<string | null> {
        const config = vscode.workspace.getConfiguration("symposium.bridge");
        if (!config.get<boolean>("enabled", false)) return null;
        const port = config.get<number>("port", 47600);
        const host = config.get<string>("host", "127.0.0.1");
        const token = await this.resolveToken(config);
        if ((config.get<string[]>("allowedHosts", []) ?? []).length === 0 && !getJoinedHostname()) {
            this.log(
                "[bridge] symposium.bridge.allowedHosts is empty — Host validation is not enforced.",
            );
        }
        const tls = await loadBridgeTlsMaterial();
        const url = `${tls ? "https" : "http"}://${host}:${port}`;
        const handler = (request: http.IncomingMessage, response: http.ServerResponse) =>
            void this.handle(request, response, token);
        this.server = tls ? https.createServer(tls, handler) : http.createServer(handler);
        if (config.get<boolean>("ahp", false) || config.get<boolean>("pwa", false)) {
            const runtime = this.getAhpRuntime?.();
            if (runtime) {
                this.ahp = new AhpWebSocketServer({
                    server: this.server,
                    token,
                    runtime,
                    api: this.api,
                    policy: configuredBridgePolicy(),
                    log: this.log,
                    syncRuntime: this.syncAhpRuntime,
                });
            } else {
                this.log("[ahp] endpoint requested but runtime is unavailable");
            }
        }
        if (!tls) {
            this.log("[bridge] no TLS cert available — serving plain HTTP.");
        }
        this.server.on("error", (error) => {
            this.log(`[bridge] server error: ${error}`);
            removeBridgeAdvertisement();
        });
        this.server.listen(port, host, () => this.onListening(host, port, url, token, !!tls));
        return url;
    }

    stop(): void {
        this.ahp?.close();
        this.ahp = undefined;
        this.relay?.stop();
        this.relay = undefined;
        this.server?.close();
        this.server = undefined;
        this.listening = undefined;
        this.connection = undefined;
        removeBridgeAdvertisement();
    }

    private async resolveToken(config: vscode.WorkspaceConfiguration): Promise<string> {
        const configured = config.get<string>("token", "");
        if (configured) return configured;
        const persisted = config.get<string>("_workspaceToken", "");
        if (persisted) return persisted;
        const token = randomUUID();
        await config.update("_workspaceToken", token, vscode.ConfigurationTarget.Workspace);
        this.log("[bridge] generated workspace-persisted token (stable across reloads)");
        return token;
    }

    private onListening(
        host: string,
        port: number,
        url: string,
        token: string,
        tls: boolean,
    ): void {
        this.listening = { host, port };
        this.connection = { url, token, https: tls };
        this.log(`[bridge] listening on ${url}`);
        try {
            writeBridgeAdvertisement(url, token);
        } catch (error) {
            this.log(`[bridge] bridge.json write failed: ${error}`);
        }
        void this.startRelay(port);
    }

    private async startRelay(port: number): Promise<void> {
        const mode = vscode.workspace
            .getConfiguration("symposium.bridge")
            .get<string>("relay", "auto");
        if (mode === "off") return;
        const hub = new HubClient();
        if (!hub.configured()) return;
        const machineId = await import("../net/relayClient").then((module) =>
            module.getMachineId(),
        );
        const registration = await hub.registerRelay(machineId);
        if (!registration?.ok || !registration.relayWsUrl) {
            this.log("[bridge] relay unavailable; using tailnet/local URL only");
            return;
        }
        this.relay = new RelayClient({
            relayUrl: registration.relayWsUrl,
            bridgePort: port,
            getToken: () => getHubLoginToken(),
            authorize: async () =>
                (await hub.registerRelay(machineId))?.ok === true ||
                (hub.lastRelayFailure ?? "relay registration refused"),
            onPublicUrl: (url) => this.onRelayUrlChange?.(url),
            log: (message) => this.log(message),
        });
        void this.relay.start();
    }

    private handle(
        request: http.IncomingMessage,
        response: http.ServerResponse,
        token: string,
    ): Promise<void> {
        return handleBridgeRequest(request, response, token, {
            api: this.api,
            log: this.log,
            discovery: {
                manifest: () =>
                    createSymposiumDiscovery(this.api.version, this.discoveryCapabilities()),
                openapi: () => createSymposiumOpenApi(this.api.version),
            },
            listening: this.listening,
            lastRejection: this.lastRejection,
            setLastRejection: (rejection) => {
                this.lastRejection = rejection;
            },
        });
    }

    private discoveryCapabilities(): string[] {
        try {
            const state = this.getAhpRuntime?.()?.snapshot("ahp-root://").state as {
                _meta?: { symposium?: { capabilities?: unknown } };
            };
            const capabilities = state._meta?.symposium?.capabilities;
            return Array.isArray(capabilities)
                ? capabilities.filter((value): value is string => typeof value === "string")
                : [];
        } catch {
            return [];
        }
    }
}
