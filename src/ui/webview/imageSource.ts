/** Canonicalize absolute web links before they reach the webview. */
export function imageLink(value: unknown): string | undefined {
    if (typeof value !== "string" || !/^https?:\/\/[^/\s\\]/i.test(value) || /[\s\\]/.test(value))
        return undefined;
    try {
        const url = new URL(value);
        if (url.username || url.password || !url.hostname) return undefined;
        const address = url.host + url.pathname + url.search + url.hash;
        if (url.protocol === "https:") return "https://" + address;
        if (url.protocol === "http:") return "http://" + address;
    } catch {
        return undefined;
    }
}

/** Local previews and embedded images accept only raster data, matching the host limit. */
export function inlineImage(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const match = /^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,([a-z0-9+/]+={0,2})$/i.exec(
        value,
    );
    if (!match) return undefined;
    const [, type, data] = match;
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    if (data.length % 4 || (data.length / 4) * 3 - padding > 10 * 1024 * 1024) return undefined;
    return "data:image/" + type.toLowerCase() + ";base64," + data;
}

/** The chat CSP allows HTTPS images and raster data. HTTP links remain click-only. */
export function imageSource(value: unknown): string | undefined {
    const link = imageLink(value);
    return link?.startsWith("https://") ? link : inlineImage(value);
}
