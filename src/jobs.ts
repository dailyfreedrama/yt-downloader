/**
 * In-memory job queue: download → R2 upload → callback.
 *
 * Jobs are keyed by the caller's `job_id`; re-submitting an id that is
 * queued/running is a no-op, and a finished id just re-sends its result.
 * The queue is not persisted — if this process restarts mid-job, the OTT
 * backend times the job out (YT_DOWNLOAD_TIMEOUT_MIN) and marks it failed.
 */

import fs from "fs";
import axios from "axios";
import { config, log } from "./config";
import { download_video } from "./ytdlp";
import { build_key, upload_file } from "./r2";

export type JobStatus = "queued" | "downloading" | "uploading" | "completed" | "failed";

export interface Job {
    job_id: string;
    video_id: string;
    callback_url: string;
    /** R2 key of the user's cookies.txt (never returned by GET /jobs). */
    cookies_r2_key: string | null;
    status: JobStatus;
    r2_key: string | null;
    size_bytes: number | null;
    error: string | null;
    callback_ok: boolean | null;
    created_at: string;
    finished_at: string | null;
}

const JOBS = new Map<string, Job>();
const QUEUE: string[] = [];
let _running = 0;
/** Keep finished jobs this long for GET /jobs/:id and dedup. */
const RETAIN_MS = 24 * 60 * 60_000;

export function get_job(job_id: string): Job | null {
    return JOBS.get(job_id) ?? null;
}

export function stats() {
    return { running: _running, queued: QUEUE.length, tracked: JOBS.size, max_concurrency: config.max_concurrency };
}

export function enqueue(input: { job_id: string; video_id: string; callback_url: string; cookies_r2_key: string | null }): { job: Job; created: boolean } {
    const existing = JOBS.get(input.job_id);
    if (existing) {
        // Finished already → resend the result so a lost callback can recover.
        if (existing.status === "completed" || existing.status === "failed") void send_callback(existing);
        return { job: existing, created: false };
    }
    const job: Job = {
        ...input,
        status: "queued",
        r2_key: null,
        size_bytes: null,
        error: null,
        callback_ok: null,
        created_at: new Date().toISOString(),
        finished_at: null,
    };
    JOBS.set(job.job_id, job);
    QUEUE.push(job.job_id);
    log("job_queued", { job_id: job.job_id, video_id: job.video_id, queue: QUEUE.length });
    pump();
    return { job, created: true };
}

function pump() {
    while (_running < config.max_concurrency && QUEUE.length) {
        const id = QUEUE.shift()!;
        const job = JOBS.get(id);
        if (!job) continue;
        _running += 1;
        void process_job(job).finally(() => { _running -= 1; pump(); });
    }
}

async function process_job(job: Job) {
    let dir: string | null = null;
    try {
        job.status = "downloading";
        log("job_downloading", { job_id: job.job_id, video_id: job.video_id });
        const dl = await download_video(job.video_id, { cookies_r2_key: job.cookies_r2_key });
        dir = dl.dir;
        job.size_bytes = dl.size_bytes;

        job.status = "uploading";
        const key = build_key();
        log("job_uploading", { job_id: job.job_id, key, bytes: dl.size_bytes });
        await upload_file(dl.file_path, key);

        job.r2_key = key;
        job.status = "completed";
        log("job_completed", { job_id: job.job_id, key });
    } catch (err: any) {
        job.status = "failed";
        job.error = String(err?.message ?? err).slice(0, 500);
        log("job_failed", { job_id: job.job_id, error: job.error });
    } finally {
        job.finished_at = new Date().toISOString();
        if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    await send_callback(job);
}

/** POST the result to the OTT backend, retrying with backoff. */
async function send_callback(job: Job) {
    const body = job.status === "completed"
        ? { job_id: job.job_id, video_id: job.video_id, status: "completed", r2_key: job.r2_key, size_bytes: job.size_bytes, content_type: "video/mp4" }
        : { job_id: job.job_id, video_id: job.video_id, status: "failed", error: job.error };
    const delays = [0, 5_000, 30_000, 120_000];
    for (let i = 0; i < delays.length; i++) {
        if (delays[i]) await new Promise(r => setTimeout(r, delays[i]));
        try {
            const res = await axios.post(job.callback_url, body, {
                timeout: 30_000,
                headers: { "x-callback-secret": config.callback_secret },
                validateStatus: () => true,
            });
            // 2xx = accepted; 4xx (except 408/429) = backend rejected it for
            // good (bad secret, unknown job) — retrying won't help.
            if (res.status < 300) { job.callback_ok = true; log("callback_ok", { job_id: job.job_id, status: res.status }); return; }
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
                job.callback_ok = false;
                log("callback_rejected", { job_id: job.job_id, status: res.status, body: res.data });
                return;
            }
            log("callback_retry", { job_id: job.job_id, attempt: i + 1, status: res.status });
        } catch (err: any) {
            log("callback_retry", { job_id: job.job_id, attempt: i + 1, error: err?.message });
        }
    }
    job.callback_ok = false;
    log("callback_gave_up", { job_id: job.job_id });
}

// Drop finished jobs after RETAIN_MS.
setInterval(() => {
    const cutoff = Date.now() - RETAIN_MS;
    for (const [id, job] of JOBS) {
        if (job.finished_at && new Date(job.finished_at).getTime() < cutoff) JOBS.delete(id);
    }
}, 60 * 60_000).unref();
