/**
 * Repeated every turn: replies are rendered by the Symposium webview, which
 * resolves a relative file mention against the session cwd. A bare filename
 * for an artifact written elsewhere (e.g. `/tmp/x/shot.png` cited as
 * `shot.png` after "files are in /tmp") therefore opens a broken path.
 * Codex already emits absolute `sandbox:/mnt/data/...` links natively; this
 * gives every other backend (notably Claude) the same convention.
 */
export const LOCAL_FILE_LINKS_PREAMBLE =
    "[Local file links] Replies render in a chat that resolves relative paths against the session cwd. " +
    "When you mention a local file the user may open (screenshot, image, report, log, artifact), write its full ABSOLUTE path, never a bare filename or a path relative to a directory named in prose. " +
    "Show images inline as `![short description](/absolute/path.png)`; link other files as `[name](/absolute/path)` or as inline code holding the absolute path.";
