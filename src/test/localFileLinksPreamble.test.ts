import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCAL_FILE_LINKS_PREAMBLE } from "../application/localFileLinksPreamble";
import { buildOutboundPrompt } from "../application/outboundPrompt";

test("local file links stay absolute on every turn so chat links resolve", () => {
    const first = buildOutboundPrompt({
        text: "Render the screenshots",
        fileAttachments: [],
        policyInjected: true,
        todoInjected: true,
        seedInjected: true,
        autonomyInjected: false,
    });
    assert.ok(first.text.includes(LOCAL_FILE_LINKS_PREAMBLE));
    assert.match(first.text, /!\[short description\]\(\/absolute\/path\.png\)/);
    const second = buildOutboundPrompt({ text: "Again", fileAttachments: [], ...first.state });
    assert.ok(second.text.includes(LOCAL_FILE_LINKS_PREAMBLE));
});
