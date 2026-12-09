import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { settleWithin } from "../../infrastructure/vscode/commandDeadline";
import {
    ensureScaffold,
    readWorkspaceBootstrap,
    resourceContentPath,
    workspaceKey,
} from "../../config/root";
import { runLocalFileTool } from "./localFileRun";
import { runLocalShellTool } from "./localShellRun";
import { readSessionText } from "./readSession";
import type { ToolContext } from "./types";

// Simple Browser is a built-in extension, so opening a URL needs no network.
// The deadline only guards the agent's tool loop against a stuck activation.
const OPEN_URL_TIMEOUT_MS = 10_000;

export async function runLocalTool(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
): Promise<string | undefined> {
    const web = await runWebTool(name, args);
    if (web !== undefined) return web;
    if (name === "read_session") return readSessionText(args, ctx.sessionId);
    const bootstrap = runBootstrapTool(name, args, ctx);
    if (bootstrap !== undefined) return bootstrap;
    const shell = await runLocalShellTool(name, args, ctx);
    if (shell !== undefined) return shell;
    return runLocalFileTool(name, args, ctx);
}

async function runWebTool(
    name: string,
    args: Record<string, unknown>,
): Promise<string | undefined> {
    if (name !== "fetch_url" && name !== "open_url") return undefined;
    const url = String(args.url ?? "").trim();
    if (!/^https?:\/\//i.test(url)) {
        return JSON.stringify({ error: "url must start with http(s)://" });
    }
    if (name === "open_url") {
        // The command resolves only once Simple Browser has activated; a stuck
        // activation must not block the agent's tool loop.
        await settleWithin(
            vscode.commands.executeCommand("simpleBrowser.show", url),
            OPEN_URL_TIMEOUT_MS,
            "Opening the URL in Simple Browser",
        );
        return JSON.stringify({ opened: url });
    }
    const max = Number(args.max_chars) || 30000;
    const response = await fetch(url, {
        headers: { "user-agent": "Mozilla/5.0 (Symposium VS Code agent)" },
    });
    const contentType = response.headers.get("content-type") || "";
    const raw = await response.text();
    const body = /html/i.test(contentType) ? htmlToText(raw) : raw;
    return JSON.stringify({
        url,
        status: response.status,
        content_type: contentType,
        content: body.slice(0, max),
        truncated: body.length > max,
    });
}

function runBootstrapTool(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
): string | undefined {
    if (name === "get_workspace_bootstrap") {
        const bootstrap = readWorkspaceBootstrap(ctx.cwd);
        return JSON.stringify(
            bootstrap
                ? { key: bootstrap.name, path: bootstrap.path, text: bootstrap.text }
                : {
                      key: workspaceKey(ctx.cwd),
                      text: "",
                      note: "no bootstrap set for this workspace",
                  },
        );
    }
    if (name !== "set_workspace_bootstrap") return undefined;
    if (ctx.permission === "plan") {
        return JSON.stringify({ error: "plan mode: writing files is disabled" });
    }
    const text = String(args.text ?? "").trim();
    if (!text) return JSON.stringify({ error: "text is required" });
    ensureScaffold();
    const key = workspaceKey(ctx.cwd);
    const file = resourceContentPath("bootstrap", key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.endsWith("\n") ? text : text + "\n", "utf8");
    return JSON.stringify({ ok: true, key, path: file, bytes: Buffer.byteLength(text) });
}

function htmlToText(html: string): string {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t\f\r]+/g, " ")
        .replace(/\n\s*\n\s*\n+/g, "\n\n")
        .trim();
}
