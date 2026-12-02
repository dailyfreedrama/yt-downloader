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

/** Make YouTube's bot-check error actionable. */
function explain_failure(code: number | null, stderr: string, used_cookies: boolean): string {
    const last = stderr.trim().split("\n").filter(Boolean).pop() ?? "";
    if (/confirm you.re not a bot|Sign in to confirm/i.test(stderr)) {
        return used_cookies
            ? "YouTube bot check: cookies were sent but rejected (expired/rotated) — re-export cookies.txt and update YT_DLP_COOKIES / YT_DLP_COOKIES_BASE64, or set YT_DLP_PROXY"
            : "YouTube bot check: this server's IP is blocked — set YT_DLP_COOKIES or YT_DLP_COOKIES_BASE64 (and/or YT_DLP_PROXY)";
    }
    return `yt-dlp exit ${code}: ${last}`.slice(0, 500);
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
    const args = [
        "-f", `bv*[ext=mp4][height<=${h}]+ba[ext=m4a]/b[ext=mp4][height<=${h}]/bv*[height<=${h}]+ba/b`,
        "--merge-output-format", "mp4",
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--no-part",
        "--max-filesize", config.max_filesize,
        "-o", path.join(dir, "%(id)s.%(ext)s"),
    ];
    const ffmpeg = resolve_ffmpeg();
    if (ffmpeg) args.push("--ffmpeg-location", ffmpeg);
    if (config.yt_dlp_proxy) args.push("--proxy", config.yt_dlp_proxy);
    if (config.yt_dlp_extra_args) args.push(...config.yt_dlp_extra_args.split(/\s+/).filter(Boolean));
    args.push(`https://www.youtube.com/watch?v=${video_id}`);

    try {
        // Cookies go in the job's temp dir (inside try so a bad cookie
        // config still cleans the dir up).
        const cookies = await prepare_cookies(dir, opts.cookies_r2_key ?? null);
        if (cookies) args.splice(args.length - 1, 0, "--cookies", cookies);
        const used_cookies = !!cookies;
        log("yt_dlp_start", {
            video_id,
            cookies: opts.cookies_r2_key ? "uploaded" : used_cookies ? "env" : "none",
            proxy: !!config.yt_dlp_proxy,
        });
        await new Promise<void>((resolve, reject) => {
            const proc = spawn(bin, args, { windowsHide: true });
            let stderr = "";
            proc.stderr.on("data", d => { stderr = (stderr + d.toString()).slice(-4000); });
            const timer = setTimeout(() => {
                proc.kill("SIGKILL");
                reject(new Error(`yt-dlp timed out after ${Math.round(config.download_timeout_ms / 60_000)} min`));
            }, config.download_timeout_ms);
            proc.on("error", err => { clearTimeout(timer); reject(err); });
            proc.on("close", code => {
                clearTimeout(timer);
                if (code === 0) return resolve();
                reject(new Error(explain_failure(code, stderr, used_cookies)));
            });
        });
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
