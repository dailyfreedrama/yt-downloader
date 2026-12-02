/**
 * yt-dlp wrapper.
 *
 * Binary resolution (first that works):
 *   1. YT_DLP_PATH
 *   2. ./bin/yt-dlp[.exe] (auto-downloaded standalone release)
 *   3. `yt-dlp` on PATH
 *   4. download the standalone release for this OS into ./bin
 *
 * The standalone builds (yt-dlp.exe / yt-dlp_linux / yt-dlp_macos) need no
 * Python. ffmpeg (for merging video+audio) comes from FFMPEG_PATH or the
 * bundled ffmpeg-static binary.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import axios from "axios";
import { config, log } from "./config";
import { read_text } from "./r2";

const BIN_DIR = path.resolve(__dirname, "..", "bin");
const LOCAL_BIN = path.join(BIN_DIR, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
const RELEASE_BASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

let _resolved: string | null = null;

function release_asset(): string {
    if (process.platform === "win32") return "yt-dlp.exe";
    if (process.platform === "darwin") return "yt-dlp_macos";
    return process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
}

function run_version(bin: string): Promise<string | null> {
    return new Promise(resolve => {
        try {
            const p = spawn(bin, ["--version"], { windowsHide: true });
            let out = "";
            p.stdout.on("data", d => { out += d.toString(); });
            p.on("error", () => resolve(null));
            p.on("close", code => resolve(code === 0 ? out.trim() : null));
        } catch { resolve(null); }
    });
}

async function download_release(): Promise<string> {
    await fs.promises.mkdir(BIN_DIR, { recursive: true });
    const url = `${RELEASE_BASE}/${release_asset()}`;
    log("yt_dlp_downloading", { url });
    const res = await axios.get(url, { responseType: "arraybuffer", maxRedirects: 5, timeout: 120_000 });
    const tmp = `${LOCAL_BIN}.tmp`;
    await fs.promises.writeFile(tmp, Buffer.from(res.data));
    if (process.platform !== "win32") await fs.promises.chmod(tmp, 0o755);
    await fs.promises.rename(tmp, LOCAL_BIN);
    return LOCAL_BIN;
}

let _resolving: Promise<string> | null = null;

/** Resolve a working yt-dlp binary, installing one if necessary. Concurrent
 *  callers share one attempt (no double download); a failure can be retried. */
export function ensure_yt_dlp(): Promise<string> {
    if (_resolved) return Promise.resolve(_resolved);
    if (!_resolving) _resolving = resolve_yt_dlp().finally(() => { _resolving = null; });
    return _resolving;
}

async function resolve_yt_dlp(): Promise<string> {
    const candidates = [config.yt_dlp_path, LOCAL_BIN, "yt-dlp"].filter(Boolean);
    for (const bin of candidates) {
        const v = await run_version(bin);
        if (v) { _resolved = bin; log("yt_dlp_ready", { bin, version: v }); return bin; }
    }
    if (config.yt_dlp_path) throw new Error(`YT_DLP_PATH (${config.yt_dlp_path}) is not a working yt-dlp binary`);
    const bin = await download_release();
    const v = await run_version(bin);
    if (!v) throw new Error("Downloaded yt-dlp binary does not run");
    _resolved = bin;
    log("yt_dlp_ready", { bin, version: v, installed: true });
    return bin;
}

/** Update the auto-installed binary (YouTube breaks old versions often). */
export async function self_update_yt_dlp(): Promise<void> {
    const bin = await ensure_yt_dlp();
    if (bin !== LOCAL_BIN) return; // don't touch system / user-managed installs
    await new Promise<void>(resolve => {
        const p = spawn(bin, ["-U"], { windowsHide: true });
        p.on("error", () => resolve());
        p.on("close", () => resolve());
    });
    log("yt_dlp_updated", { version: await run_version(bin) });
}

function resolve_ffmpeg(): string | null {
    if (config.ffmpeg_path) return config.ffmpeg_path;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const p = require("ffmpeg-static") as string | null;
        if (p && fs.existsSync(p)) return p;
    } catch { /* not installed */ }
    return null;
}

/**
 * Write a private, writable copy of the cookies into `dir` (yt-dlp saves
 * refreshed cookies back to the file, which fails on read-only Render
 * Secret Files and races between parallel jobs). Returns null if none set.
 */
async function prepare_cookies(dir: string, cookies_r2_key: string | null): Promise<string | null> {
    const target = path.join(dir, "cookies.txt");
    // 1. Per-user file uploaded in the app (stored in R2).
    if (cookies_r2_key) {
        let text: string;
        try {
            text = await read_text(cookies_r2_key);
        } catch (err: any) {
            throw new Error(`Could not read uploaded cookies from R2 (${err?.name ?? err?.message}) — upload the cookies file again`);
        }
        await fs.promises.writeFile(target, text, { mode: 0o600 });
        return target;
    }
    // 2./3. Service-wide fallback from env.
    if (config.yt_dlp_cookies_base64) {
        const text = Buffer.from(config.yt_dlp_cookies_base64, "base64").toString("utf8");
        if (!/youtube\.com/i.test(text)) throw new Error("YT_DLP_COOKIES_BASE64 does not decode to a YouTube cookies.txt");
        await fs.promises.writeFile(target, text, { mode: 0o600 });
        return target;
    }
    if (config.yt_dlp_cookies) {
        if (!fs.existsSync(config.yt_dlp_cookies)) throw new Error(`YT_DLP_COOKIES file not found: ${config.yt_dlp_cookies}`);
        await fs.promises.copyFile(config.yt_dlp_cookies, target);
        await fs.promises.chmod(target, 0o600).catch(() => {});
        return target;
    }
    return null;
}

/**
 * JS runtime for YouTube's player challenges. Without one, yt-dlp can't
 * unlock most formats (esp. with cookies → web client) and fails with
 * "Requested format is not available". Default: the Node binary running
 * this service, so nothing extra needs installing. Override with
 * YT_DLP_JS_RUNTIME (e.g. "deno", "node:/usr/bin/node"), or "none".
 */
function js_runtime_args(): string[] {
    const v = (process.env.YT_DLP_JS_RUNTIME || "").trim();
    if (v.toLowerCase() === "none") return [];
    return ["--js-runtimes", v || `node:${process.execPath}`];
}

const FORMAT_UNAVAILABLE_RE = /Requested format is not available/i;

/** Make yt-dlp failures actionable. */
function explain_failure(code: number | null, stderr: string, used_cookies: boolean): string {
    const lines = stderr.trim().split("\n").map(l => l.trim()).filter(Boolean);
    const last = lines.filter(l => l.startsWith("ERROR")).pop() ?? lines.pop() ?? "";
    if (/confirm you.re not a bot|Sign in to confirm/i.test(stderr)) {
        return used_cookies
            ? "YouTube bot check: cookies were sent but rejected (expired/rotated) — re-export cookies.txt and update YT_DLP_COOKIES / YT_DLP_COOKIES_BASE64, or set YT_DLP_PROXY"
            : "YouTube bot check: this server's IP is blocked — set YT_DLP_COOKIES or YT_DLP_COOKIES_BASE64 (and/or YT_DLP_PROXY)";
    }
    // Surface the most useful warning (JS runtime / challenge problems).
    const hint = lines.find(l => /WARNING/.test(l) && /JavaScript|runtime|challenge|n challenge|signature/i.test(l));
    return `yt-dlp exit ${code}: ${last}${hint ? ` | ${hint}` : ""}`.slice(0, 600);
}

function run_yt_dlp(bin: string, args: string[], used_cookies: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const proc = spawn(bin, args, { windowsHide: true });
        let stderr = "";
        proc.stderr.on("data", d => { stderr = (stderr + d.toString()).slice(-6000); });
        const timer = setTimeout(() => {
            proc.kill("SIGKILL");
            reject(new Error(`yt-dlp timed out after ${Math.round(config.download_timeout_ms / 60_000)} min`));
        }, config.download_timeout_ms);
        proc.on("error", err => { clearTimeout(timer); reject(err); });
        proc.on("close", code => {
            clearTimeout(timer);
            if (code === 0) return resolve();
            const err: any = new Error(explain_failure(code, stderr, used_cookies));
            err.format_unavailable = FORMAT_UNAVAILABLE_RE.test(stderr);
            reject(err);
        });
    });
}

export interface DownloadResult {
    file_path: string;
    dir: string;
    size_bytes: number;
}

/** Download `video_id` as MP4 into a fresh temp dir. Caller removes `dir`. */
export async function download_video(video_id: string, opts: { cookies_r2_key?: string | null } = {}): Promise<DownloadResult> {
    const bin = await ensure_yt_dlp();
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-dl-"));
    const h = config.yt_dlp_max_height;
    // Shared args (no format selection).
    const base = [
        "--merge-output-format", "mp4",
        "--no-playlist",
        "--no-progress",
        "--no-part",
        "--max-filesize", config.max_filesize,
        "-o", path.join(dir, "%(id)s.%(ext)s"),
        ...js_runtime_args(),
    ];
    const ffmpeg = resolve_ffmpeg();
    if (ffmpeg) base.push("--ffmpeg-location", ffmpeg);
    if (config.yt_dlp_proxy) base.push("--proxy", config.yt_dlp_proxy);
    if (config.yt_dlp_extra_args) base.push(...config.yt_dlp_extra_args.split(/\s+/).filter(Boolean));
    const url = `https://www.youtube.com/watch?v=${video_id}`;

    // Attempt 1: best video+audio, PREFERRING ≤max height and mp4/m4a via
    // sort (-S) instead of hard filters — never "not available" if any
    // format exists. Attempt 2 (only on format error): yt-dlp defaults.
    const attempts: string[][] = [
        ["-f", "bv*+ba/b", "-S", `res:${h},ext:mp4:m4a`],
        [],
    ];

    try {
        // Cookies go in the job's temp dir (inside try so a bad cookie
        // config still cleans the dir up).
        const cookies = await prepare_cookies(dir, opts.cookies_r2_key ?? null);
        if (cookies) base.push("--cookies", cookies);
        const used_cookies = !!cookies;
        log("yt_dlp_start", {
            video_id,
            cookies: opts.cookies_r2_key ? "uploaded" : used_cookies ? "env" : "none",
            proxy: !!config.yt_dlp_proxy,
            js_runtime: js_runtime_args()[1] ?? "none",
        });
        for (let i = 0; i < attempts.length; i++) {
            try {
                await run_yt_dlp(bin, [...base, ...attempts[i]!, url], used_cookies);
                break;
            } catch (err: any) {
                if (!err?.format_unavailable || i === attempts.length - 1) throw err;
                log("yt_dlp_retry_default_format", { video_id, error: err.message });
            }
        }
        const file = (await fs.promises.readdir(dir)).find(f => f.startsWith(video_id) && f.endsWith(".mp4"));
        if (!file) throw new Error("yt-dlp finished but produced no MP4 (file over MAX_FILESIZE, or ffmpeg missing?)");
        const file_path = path.join(dir, file);
        const { size } = await fs.promises.stat(file_path);
        return { file_path, dir, size_bytes: size };
    } catch (err) {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw err;
    }
}
