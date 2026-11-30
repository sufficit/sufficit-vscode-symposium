# Release of absolute local file links

Goal: stop Claude replies from citing artifacts by bare filename (broken links in chat) and ship the fix.

1. Done — `00891a4`: per-turn `[Local file links]` rule (absolute paths, inline `![alt](/abs.png)` images) for every backend; Markdown image preview also accepts the OS temp dir, the local counterpart of Codex's `/mnt/data`. Test: `src/test/localFileLinksPreamble.test.ts`.
2. Done — CalVer `2026.1130.1` (`643164c`, tag `v2026.1130.1` on `main` and `develop`). `npm run verify:package` passed: 1,089 tests, VSIX 45 files / 562,944 bytes.
3. Done — workflow [46433322676](https://github.com/sufficit/sufficit-vscode-symposium/actions/runs/46433322676) green: Marketplace, Open VSX and GitHub Release steps succeeded. Right after publishing, the Open VSX API still listed 2026.1122.1 (indexing delay); not re-checked afterwards.
4. Done — installed on local VS Code and on the `development` code-server (both list `2026.1130.1`).
5. Done — `development` code-server upgraded 4.128.0 → 4.146.0 (official `.deb`), service restarted, `/healthz` returns 200.

Limitation: the rule is model guidance; a reply may still use a bare filename. Running windows need a reload to load the new build.
