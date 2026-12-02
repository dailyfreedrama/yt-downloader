import "dotenv/config";

function str(name: string, fallback = ""): string {
    return (process.env[name] ?? fallback).trim();
}

function int(name: string, fallback: number): number {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export const config = {
    port: int("PORT", 4100),
    host: str("HOST", "0.0.0.0"),
    /** Public URL of THIS service (e.g. https://downloader.example.com).
     *  Used for the self health ping; empty = http://127.0.0.1:PORT. */
    self_url: str("SELF_URL").replace(/\/+$/, ""),
    /** Seconds between self health pings; 0 disables. */
    health_ping_interval_sec: Number(process.env.HEALTH_PING_INTERVAL_SEC ?? 60) || 0,
    api_key: str("API_KEY"),
    max_concurrency: int("MAX_CONCURRENCY", 2),

    callback_url: str("CALLBACK_URL"),
    callback_secret: str("CALLBACK_SECRET"),

    r2: {
        endpoint: str("R2_ENDPOINT"),
        access_key_id: str("R2_ACCESS_KEY_ID"),
        secret_access_key: str("R2_SECRET_ACCESS_KEY"),
        bucket_name: str("R2_BUCKET_NAME"),
        region: str("R2_REGION", "auto"),
        key_prefix: str("R2_KEY_PREFIX", "auto-post/youtube").replace(/^\/+|\/+$/g, ""),
        /** Only cookies under this R2 folder may be fetched (backend uploads
         *  them to private/yt-cookies/<user_id>/<random>.txt). */
        cookies_prefix: str("COOKIES_R2_PREFIX", "private/yt-cookies").replace(/^\/+|\/+$/g, ""),
    },

    yt_dlp_path: str("YT_DLP_PATH"),
    /** Path to a Netscape cookies.txt (e.g. Render Secret File
     *  /etc/secrets/cookies.txt). Copied per job, so read-only is fine. */
    yt_dlp_cookies: str("YT_DLP_COOKIES"),
    /** Same cookies.txt content, base64-encoded — easier as a plain env var. */
    yt_dlp_cookies_base64: str("YT_DLP_COOKIES_BASE64"),
    /** Optional proxy, e.g. http://user:pass@host:port (residential works best). */
    yt_dlp_proxy: str("YT_DLP_PROXY"),
    /** Extra raw yt-dlp args, space-separated, e.g.
     *  --extractor-args youtube:player_client=web_safari,mweb */
    yt_dlp_extra_args: str("YT_DLP_EXTRA_ARGS"),
    yt_dlp_max_height: int("YT_DLP_MAX_HEIGHT", 1080),
    max_filesize: str("MAX_FILESIZE", "800M"),
    download_timeout_ms: int("DOWNLOAD_TIMEOUT_MIN", 15) * 60_000,

    ffmpeg_path: str("FFMPEG_PATH"),
};

/** Settings that must be present for the service to do any work. */
export function missing_config(): string[] {
    const missing: string[] = [];
    if (!config.api_key) missing.push("API_KEY");
    if (!config.callback_secret) missing.push("CALLBACK_SECRET");
    if (!config.r2.endpoint) missing.push("R2_ENDPOINT");
    if (!config.r2.access_key_id) missing.push("R2_ACCESS_KEY_ID");
    if (!config.r2.secret_access_key) missing.push("R2_SECRET_ACCESS_KEY");
    if (!config.r2.bucket_name) missing.push("R2_BUCKET_NAME");
    return missing;
}

export function log(step: string, data?: Record<string, unknown>) {
    console.log(`[${new Date().toISOString()}] [yt-downloader] ${step}${data ? " " + JSON.stringify(data) : ""}`);
}
