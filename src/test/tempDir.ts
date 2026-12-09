import { after } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// node:test runs every test file in its own process, so this list only holds
// the directories created by the file that imported the helper.
const created: string[] = [];

after(() => {
    for (const directory of created.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

/**
 * Fresh directory under the OS temp dir, removed once the last test of the
 * importing file has finished — including when an assertion fails.
 */
export function tempDirectory(prefix: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    created.push(directory);
    return directory;
}
