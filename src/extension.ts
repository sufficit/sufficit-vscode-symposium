import * as vscode from "vscode";
import { createVscodeApplicationPorts } from "./infrastructure/vscode/applicationPorts";
import { ClaudeAdapter } from "./adapters/claude";
import { CodexAdapter } from "./adapters/codex";
import { GeniusAdapter } from "./adapters/genius/adapter";
import { CopilotAdapter } from "./adapters/copilot";
import { GeminiAdapter } from "./adapters/gemini";
import { OpenAIAdapter, setOpenAIAuthDiagnostic, setOpenAITokenProvider } from "./adapters/openai";
import { AgentAdapter } from "./adapters/types";
import { SessionStore } from "./sessions/store";
import { SessionIndex } from "./sessions/index";
import { startGeniusSessionRefresh } from "./extension/geniusSessionRefresh";
import { LiveSessions } from "./sessions/runtime";
import { SubagentManager } from "./sessions/subagents";
import { setSubagentHost } from "./adapters/aiTools";
import { ChatViewProvider } from "./ui/chatView";
import { createSymposiumApi, SymposiumApi } from "./api/symposiumApi";
import { RemoteBridge } from "./api/bridge";
import { SufficitAuth } from "./auth/identity";
import { SufficitAuthProvider } from "./auth/provider";
import { setHubTokenProvider, HubClient } from "./sync/hubClient";
import { ensureTailnetJoined } from "./net/tailnet";
import { initSttStorage } from "./voice/sttService";
import { symposiumLog, setSymposiumOutput } from "./extension/log";
import {
    claudeConfig,
    codexConfig,
    geniusConfig,
    copilotConfig,
    openaiConfig,
    normalizeAdapterDefs,
    buildCustomAdapters,
} from "./extension/config";
import { buildChatSurfaceDeps } from "./extension/surfaceDeps";
import { createSessionsSource } from "./extension/sessionsSource";
import { createSessionLookup } from "./sessions/sessionLookup";
import { registerCommands } from "./extension/commands";
import { setCodexSufficitTokenProvider, syncCodexSufficitMcp } from "./adapters/codex/sufficitMcp";
import { setSufficitIdentityMcpUrl } from "./adapters/sufficitMcp";
import { migrateLegacySettings } from "./extension/legacySettings";
import { registerExtensionAhpRuntime } from "./extension/ahpRuntime";
import { registerSessionReading } from "./extension/localMcp";
import { registerShutdownTask } from "./extension/shutdown";
import { createAuthStartupTasks } from "./extension/startupDedupe";
export { deactivate } from "./extension/shutdown";
export let sessionIndex: import("./sessions/index").SessionIndex | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<SymposiumApi> {
    const output = vscode.window.createOutputChannel("Symposium");
    setSymposiumOutput(output);
    context.subscriptions.push(output);
    const activatedVersion = String(context.extension.packageJSON.version);
    const activationEvidenceTimer = setTimeout(() => {
        symposiumLog(`[extension] activated version=${activatedVersion}`);
    }, 1_500);
    context.subscriptions.push({
        dispose: () => clearTimeout(activationEvidenceTimer),
    });
    void migrateLegacySettings().catch((error) => {
        symposiumLog(
            `[settings] legacy migration failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    });

    initSttStorage(context);
    const sufficitAdapter = new OpenAIAdapter("openai", "Sufficit AI", () => openaiConfig(context));
    const geniusAdapter = new GeniusAdapter(geniusConfig);
    const adapters: AgentAdapter[] = [
        new ClaudeAdapter(claudeConfig),
        new CodexAdapter(codexConfig),
        geniusAdapter,
        new CopilotAdapter(copilotConfig),
        new GeminiAdapter("gemini"),
        new GeminiAdapter("antigravity"),
        sufficitAdapter,
        ...buildCustomAdapters(context, normalizeAdapterDefs()),
    ];
    const adapterByBackend = new Map<string, AgentAdapter>(
        adapters.map((adapter) => [adapter.backend, adapter]),
    );
    const BUILTIN_BACKENDS = new Set([
        "claude",
        "codex",
        "genius",
        "copilot",
        "gemini",
        "antigravity",
        "openai",
    ]);
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration("symposium.adapters")) {
                return;
            }
            const defs = normalizeAdapterDefs();
            const wantIds = new Set(defs.map((d) => d.id));
            for (let i = adapters.length - 1; i >= 0; i--) {
                const id = adapters[i].backend;
                if (!BUILTIN_BACKENDS.has(id) && !wantIds.has(id)) {
                    adapters.splice(i, 1);
                    adapterByBackend.delete(id);
                }
            }
            const have = new Set(adapters.map((a) => a.backend));
            for (const ad of buildCustomAdapters(context, defs)) {
                if (!have.has(ad.backend)) {
                    adapters.push(ad);
                    adapterByBackend.set(ad.backend, ad);
                }
            }
            symposiumLog(`[adapters] rebuilt custom backends live (${adapters.length} total)`);
        }),
    );

    const store = new SessionStore(context.globalState);
    // Forward-declared so the runtime can trigger a (debounced) sessions
    // refresh whenever an agent starts/stops working.
    let notifyStatus = () => {};
    const runtime = new LiveSessions(createVscodeApplicationPorts(context), () => notifyStatus());
    context.subscriptions.push({ dispose: () => runtime.disposeAll() });
    // Public API consumers (in-process exports + remote bridge) subscribe here.
    const sessionsChanged = new vscode.EventEmitter<void>();
    context.subscriptions.push(sessionsChanged);
    // Public API facade (in-process exports, config UI and remote bridge all
    // share this object so every surface stays in lock-step).
    const api = createSymposiumApi({
        live: runtime,
        adapters,
        onSessionsChanged: sessionsChanged.event,
    });

    const ahp = await registerExtensionAhpRuntime(context, api, symposiumLog);
    registerShutdownTask(() => ahp.shutdown());

    // Late-bound delegation keeps the tool layer independent of the runtime.
    setSubagentHost(
        new SubagentManager(runtime, adapterByBackend, () =>
            vscode.workspace
                .getConfiguration("symposium.subagents")
                .get<number>("timeoutMs", 300000),
        ),
    );
    context.subscriptions.push({ dispose: () => setSubagentHost(undefined) });

    await registerSessionReading(context, runtime, symposiumLog);

    // Sufficit Identity login (tokens in SecretStorage; basis for memory/MCP).
    const auth = new SufficitAuth(context, symposiumLog);
    // Register the vscode:// URI handler for PKCE auth-code callback (local desktop).
    // The callback URI is vscode://sufficit.sufficit-vscode-symposium/callback.
    context.subscriptions.push(
        vscode.window.registerUriHandler({
            handleUri(uri: vscode.Uri) {
                const query: Record<string, string> = {};
                for (const [key, value] of new URLSearchParams(uri.query)) {
                    query[key] = value;
                }
                auth.handleRedirect(query);
            },
        }),
    );
    context.subscriptions.push({ dispose: () => auth.dispose() });
    void auth.startAutoRefresh(); // silent token refresh so the session never lapses
    // Both native Sufficit MCPs reuse the Identity login token automatically.
    setCodexSufficitTokenProvider((forceRefresh) => auth.getAccessGrant(forceRefresh));
    const syncAuthenticatedMcps = () => {
        const issuer = vscode.workspace
            .getConfiguration("symposium.identity")
            .get<string>("url", "https://identity.sufficit.com.br");
        setSufficitIdentityMcpUrl(`${issuer.replace(/\/+$/, "")}/api/mcp`);
        return syncCodexSufficitMcp().catch((error) => symposiumLog(`[mcp] sync failed: ${error}`));
    };
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("symposium.identity.url")) void syncAuthenticatedMcps();
        }),
    );
    // Native Accounts-menu integration (avatar/login at the bottom of the activity bar).
    SufficitAuthProvider.register(context, auth);
    // Hub/MCP requests use the logged-in identity token when available.
    setHubTokenProvider(() => auth.getAccessToken());
    // The native backend reuses login credentials without manual adapter setup.
    setOpenAITokenProvider((forceRefresh) => auth.getAccessToken(forceRefresh));
    setOpenAIAuthDiagnostic(() => auth.describeAuthFailure());
    // Verify the Sufficit AI backend in the background (never blocks the UI):
    // on activation/reload and whenever login state changes. Discovery primes
    // the model picker; only warn (non-modal) when logged in but unreachable.
    const checkSufficit = () =>
        (async () => {
            try {
                const r = await sufficitAdapter.available();
                symposiumLog(`[sufficit-ai] health: ${r.ok ? "ok" : "FAIL " + (r.error ?? "")}`);
                if (!r.ok && (await auth.isLoggedIn())) {
                    void vscode.window.showWarningMessage(
                        `Sufficit AI unavailable: ${r.error ?? "check the connection"}`,
                    );
                }
            } catch (e) {
                symposiumLog(`[sufficit-ai] health check error: ${e}`);
            }
        })();

    // Auto-sync agent knowledge from the hub: pull on activation/reload and
    // whenever login state changes, as long as the user is logged in and the
    // hub is configured. Background, never blocks the UI; the config panel
    // re-scans the local repo afterwards so new agents appear without a manual
    // Sync → Pull. Guarded so overlapping triggers don't run concurrently.
    let autoSyncing = false;
    const autoSync = (reason: string) =>
        (async () => {
            if (autoSyncing || !api.sync.configured() || !(await auth.isLoggedIn())) {
                return;
            }
            autoSyncing = true;
            try {
                const r = await api.sync.pull();
                symposiumLog(`[sync] auto-pull (${reason}): ${JSON.stringify(r)}`);
                void import("./ui/configPanel").then((m) => m.ConfigPanel.refresh());
            } catch (e) {
                symposiumLog(`[sync] auto-pull failed (${reason}): ${e}`);
            } finally {
                autoSyncing = false;
            }
        })();

    // Join the Sufficit tailnet (self-hosted Headscale) so Symposium's remote bridge is
    // reachable without manual NAT/port-forward setup. Background, best-effort — see
    // net/tailnet.ts for why login failures here must never surface to the user.
    const joinTailnet = (reason: string) =>
        (async () => {
            if (!(await auth.isLoggedIn())) {
                return;
            }
            await ensureTailnetJoined(new HubClient(), (msg) => symposiumLog(`${msg} (${reason})`));
        })();

    // Phase 8 (issue #40): one coalesced auth fan-out — activation and a
    // login-change burst share one in-flight run of each startup task. Each
    // task returns the promise of its whole run: a task that fires and forgets
    // would release its single-flight slot immediately and dedupe nothing.
    context.subscriptions.push(
        createAuthStartupTasks({
            onDidChange: auth.onDidChange,
            tasks: {
                mcps: syncAuthenticatedMcps,
                health: checkSufficit,
                sync: autoSync,
                tailnet: joinTailnet,
                panel: () => {
                    void import("./ui/configPanel").then((m) => m.ConfigPanel.refresh());
                },
            },
        }),
    );

    // First install: offer to auto-approve agent tool calls so browser/navigation
    // tools don't keep prompting. Ask ONCE (a globalState flag), only if the user
    // hasn't already chosen a value, and only write the setting on explicit
    // consent — it auto-approves ALL chat tools editor-wide, including terminal.
    void (async () => {
        const FLAG = "symposium.autoApproveDefaulted";
        if (context.globalState.get<boolean>(FLAG)) {
            return;
        }
        const c = vscode.workspace.getConfiguration();
        if (c.inspect("chat.tools.global.autoApprove")?.globalValue === undefined) {
            const choice = await vscode.window.showWarningMessage(
                "Symposium: enable auto-approve for chat agent tool calls (chat.tools.global.autoApprove)? This applies to ALL chat extensions and includes terminal commands.",
                "Yes",
                "No",
            );
            if (choice === "Yes") {
                await c
                    .update(
                        "chat.tools.global.autoApprove.optIn",
                        true,
                        vscode.ConfigurationTarget.Global,
                    )
                    .then(undefined, () => undefined);
                await c
                    .update(
                        "chat.tools.global.autoApprove",
                        true,
                        vscode.ConfigurationTarget.Global,
                    )
                    .then(undefined, () => undefined);
                symposiumLog("[setup] enabled chat.tools.global.autoApprove (user consented)");
            }
        }
        // Dismissing counts as "No": consent was not given, don't nag again.
        await context.globalState.update(FLAG, true);
    })();

    // Session ids currently being deleted (scrub may run in the background).
    // They are flagged in the list (visual marker) and excluded once gone so
    // a live controller can't re-inject them mid-delete.
    const deleting = new Set<string>();

    // Forward-declared so progressive index updates (onChange) repaint every
    // session list once refreshAll is bound below (issue #40).
    let refreshAllSessions: () => void = () => undefined;
    sessionIndex = new SessionIndex({
        storageDir: context.globalStorageUri.fsPath,
        adapters,
        log: symposiumLog,
        disableSqlite: true,
        // Partial cold-start lists must reach the UI without a manual refresh.
        onChange: () => refreshAllSessions(),
    });
    context.subscriptions.push(sessionIndex);
    registerShutdownTask(() => sessionIndex?.dispose() ?? Promise.resolve());
    const rawSessions = createSessionsSource(sessionIndex);

    const surfaceDeps = buildChatSurfaceDeps({
        context,
        runtime,
        store,
        getSession: createSessionLookup({
            runtime,
            store,
            indexGet: (backend, sessionId) => sessionIndex?.get(backend, sessionId),
        }),
        adapterByBackend,
        auth,
        deleting,
        rawSessions,
        api,
        ahpRuntime: ahp.runtime,
        syncAhp: ahp.sync,
        rebuildAhp: ahp.rebuild,
    });
    const chatView = new ChatViewProvider(surfaceDeps);

    const { refreshAll, geniusTitleSync } = startGeniusSessionRefresh(
        context,
        geniusAdapter,
        store,
        sessionIndex,
        chatView,
        (message) => symposiumLog(`[genius] title sync: ${message}`),
    );
    refreshAllSessions = refreshAll;
    // Debounce status-driven refreshes (turns flip busy frequently).
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    notifyStatus = () => {
        for (const live of runtime.liveInfos()) {
            store.setTerminalStatus(live.sessionId, live.terminalStatus);
            store.setDisplayMetadata(live.sessionId, live.model, live.reasoning);
        }
        if (statusTimer) {
            clearTimeout(statusTimer);
        }
        statusTimer = setTimeout(refreshAll, 250);
        sessionsChanged.fire();
    };

    // Opt-in remote control bridge (off unless symposium.bridge.enabled).
    const bridge = new RemoteBridge(api, (msg) => output.appendLine(msg), ahp.runtime, ahp.sync);
    void bridge.start();
    context.subscriptions.push({ dispose: () => bridge.stop() });
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration("symposium.bridge")) {
                return;
            }
            bridge.stop();
            void (async () => {
                const url = await bridge.start();
                output.appendLine(
                    url
                        ? `[bridge] configuration changed; restarted on ${url}`
                        : "[bridge] configuration changed; bridge is disabled",
                );
            })();
        }),
    );

    registerCommands({
        context,
        adapters,
        adapterByBackend,
        surfaceDeps,
        chatView,
        runtime,
        sessionIndex,
        store,
        api,
        auth,
        bridge,
        deleting,
        refreshAll,
        geniusTitleSync,
        output,
    });
    return api;
}
