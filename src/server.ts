/**
 * yt-downloader — tiny service the OTT backend calls for YouTube Auto Post.
 *
 *   POST /download      x-api-key: API_KEY
 *        { job_id, video_id?, url?, callback_url? }
 *        → 202 { job_id, status }   (work continues in the background)
 *
 *   When done it POSTs to CALLBACK_URL (or the request's callback_url):
 *        x-callback-secret: CALLBACK_SECRET
 *        { job_id, video_id, status: "completed", r2_key, size_bytes, content_type }
 *     or { job_id, video_id, status: "failed", error }
 *
 *   GET /jobs/:job_id   x-api-key — job status (debugging)
 *   GET /health         public — config + queue status
 */

import Fastify from "fastify";
import { timingSafeEqual } from "crypto";
import { config, log, missing_config } from "./config";
import { enqueue, get_job, stats } from "./jobs";
import { ensure_yt_dlp, self_update_yt_dlp } from "./ytdlp";
import { start_health_ping } from "./health_ping";

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** Accepts a bare id or any common YouTube URL form. */
function extract_video_id(video_id?: unknown, url?: unknown): string | null {
    if (typeof video_id === "string" && VIDEO_ID_RE.test(video_id.trim())) return video_id.trim();
    if (typeof url !== "string") return null;
    try {
        const u = new URL(url.trim());
        const host = u.hostname.replace(/^(www|m|music)\./, "");
        let id: string | null = null;
        if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0] ?? null;
        else if (host === "youtube.com") {
            id = u.searchParams.get("v");
            if (!id) {
                const m = /^\/(shorts|embed|live|v)\/([^/?#]+)/.exec(u.pathname);
                id = m?.[2] ?? null;
            }
        }
        return id && VIDEO_ID_RE.test(id) ? id : null;
    } catch {
        return null;
    }
}

function key_ok(given: unknown): boolean {
    if (!config.api_key || typeof given !== "string") return false;
    const a = Buffer.from(given);
    const b = Buffer.from(config.api_key);
    return a.length === b.length && timingSafeEqual(a, b);
}

function is_http_url(s: string): boolean {
    try { const u = new URL(s); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; }
}

async function main() {
    const missing = missing_config();
    if (missing.length) log("config_missing", { missing });

    const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });

    app.get("/health", async () => ({
        ok: missing.length === 0,
        message: missing.length === 0 ? "Service is running fine" : `Missing config: ${missing.join(", ")}`,
        uptime_sec: Math.round(process.uptime()),
        time: new Date().toISOString(),
        missing_config: missing,
        callback_url_fixed: !!config.callback_url,
        ...stats(),
    }));

    app.post("/download", async (req, reply) => {
        if (!key_ok(req.headers["x-api-key"])) return reply.code(401).send({ success: false, message: "Invalid API key" });
        if (missing.length) return reply.code(503).send({ success: false, message: `Downloader not configured: ${missing.join(", ")}` });

        const body = (req.body ?? {}) as Record<string, unknown>;
        const job_id = String(body.job_id ?? "").trim();
        if (!JOB_ID_RE.test(job_id)) return reply.code(400).send({ success: false, message: "job_id is required" });
        const video_id = extract_video_id(body.video_id, body.url);
        if (!video_id) return reply.code(400).send({ success: false, message: "Valid YouTube video_id or url is required" });

        // Fixed CALLBACK_URL wins — never let a request redirect results.
        const callback_url = config.callback_url || String(body.callback_url ?? "").trim();
        if (!is_http_url(callback_url)) return reply.code(400).send({ success: false, message: "callback_url is required (or set CALLBACK_URL)" });

        // Optional per-user cookies uploaded in the app. Restricted to the
        // cookies folder so a request can't make us read other objects.
        let cookies_r2_key: string | null = null;
        if (body.cookies_r2_key !== undefined && body.cookies_r2_key !== null && body.cookies_r2_key !== "") {
            const k = String(body.cookies_r2_key).trim().replace(/^\/+/, "");
            if (!k.startsWith(`${config.r2.cookies_prefix}/`) || k.includes("..")) {
                return reply.code(400).send({ success: false, message: "cookies_r2_key is outside the allowed cookies folder" });
            }
            cookies_r2_key = k;
        }

        const { job, created } = enqueue({ job_id, video_id, callback_url, cookies_r2_key });
        return reply.code(202).send({
            success: true,
            message: created ? "Download queued" : "Job already exists",
            data: { job_id: job.job_id, video_id: job.video_id, status: job.status },
        });
    });

    app.get<{ Params: { job_id: string } }>("/jobs/:job_id", async (req, reply) => {
        if (!key_ok(req.headers["x-api-key"])) return reply.code(401).send({ success: false, message: "Invalid API key" });
        const job = get_job(req.params.job_id);
        if (!job) return reply.code(404).send({ success: false, message: "Job not found" });
        const { callback_url: _omit, cookies_r2_key, ...rest } = job;
        const safe = { ...rest, cookies: cookies_r2_key ? "uploaded" : "env/none" };
        return { success: true, data: safe };
    });

    // Resolve / install yt-dlp up front so the first job isn't slow, and
    // keep the auto-installed binary fresh (YouTube breaks old versions).
    ensure_yt_dlp().catch(err => log("yt_dlp_unavailable", { error: err?.message }));
    setInterval(() => { void self_update_yt_dlp().catch(() => {}); }, 24 * 60 * 60_000).unref();

    await app.listen({ port: config.port, host: config.host });
    log("listening", { port: config.port, host: config.host });
    start_health_ping();
}

main().catch(err => {
    console.error("[yt-downloader] fatal", err);
    process.exit(1);
});
