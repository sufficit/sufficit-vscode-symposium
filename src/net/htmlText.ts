/** Decode one layer only. The result is plain text, never markup for an HTML sink. */
function decodeText(value: string): string {
    const named: Record<string, string> = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: " ",
    };
    return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, name: string) => {
        if (name[0] !== "#") return named[name.toLowerCase()];
        const code = Number(name.slice(1).replace(/^x/i, "0x"));
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
            ? String.fromCodePoint(code)
            : "\ufffd";
    });
}

/** Extract text for logs, messages and tool output. Never use this as an HTML sanitizer. */
export function htmlText(html: string): { text: string; title: string } {
    const tokens =
        /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][\w:.-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    const parts: string[] = [];
    let title = "";
    let offset = 0;
    for (let match = tokens.exec(html); match; match = tokens.exec(html)) {
        parts.push(html.slice(offset, match.index));
        offset = tokens.lastIndex;
        const tag = match[2]?.toLowerCase();
        if (match[1] || !tag) continue;
        if (tag === "script" || tag === "style" || tag === "title") {
            // Raw text may itself contain angle brackets or comments. Read to the matching end tag.
            const end = {
                script: /<\/script(?=[\s/>])[^>]*>/gi,
                style: /<\/style(?=[\s/>])[^>]*>/gi,
                title: /<\/title(?=[\s/>])[^>]*>/gi,
            }[tag];
            end.lastIndex = offset;
            const closing = end.exec(html);
            if (tag === "title" && !title) {
                const rawTitle = html.slice(offset, closing?.index);
                title = decodeText(rawTitle).replace(/\s+/g, " ").trim();
                parts.push(rawTitle);
            }
            offset = tokens.lastIndex = closing ? end.lastIndex : html.length;
        }
    }
    parts.push(html.slice(offset));
    const text = decodeText(parts.join(" "))
        .replace(/[ \t\f\r]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    return { text, title };
}
