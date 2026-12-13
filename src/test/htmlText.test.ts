import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlText } from "../net/htmlText";
import { presentTurnError } from "../ui/errorPresentation";
import { parseOAuthJson } from "../auth/oauthHttp";

test("HTML previews ignore script, style and comment text and decode only once", () => {
    const page =
        '<p title="1 > 0">Before</p><!-- hidden --><SCRIPT>one > two</SCRIPT   >' +
        "<style>ignored</style\n>After &amp;lt; &#x41; &#66; &amp;#67;";
    assert.equal(htmlText(page).text, "Before After &lt; A B &#67;");
    assert.equal(htmlText("A < B &amp; C").text, "A < B & C");
    assert.equal(htmlText("safe<script>unclosed").text, "safe");
    assert.equal(htmlText("&#9999999; &#xD800;").text, "\ufffd \ufffd");
});

test("provider title and fallback error details stay plain text", () => {
    const title = presentTurnError(
        "HTTP 503 <title>Busy &amp;lt;now&amp;gt;</title ><script>hidden</script >",
        true,
    );
    assert.match(title.detail, /Busy &lt;now&gt;/);
    assert.doesNotMatch(title.detail, /hidden/);
    const fallback = presentTurnError(
        "<style>hidden</style  ><p>Waiting</p><script>private</script >",
        true,
    );
    assert.equal(fallback.detail, "Waiting");
});

test("OAuth previews preserve visible text around nonstandard closing tags", async () => {
    const body = "<h1>Unavailable</h1><script>ignored</script ><style>ignored</style\t>Try again";
    await assert.rejects(
        parseOAuthJson(new Response(body, { status: 502 }), "oauth"),
        /Unavailable Try again$/,
    );
});
