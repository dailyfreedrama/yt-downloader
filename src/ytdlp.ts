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

export interface DownloadResult {
    file_path: string;
    dir: string;
    size_bytes: number;
}

/** Download `video_id` as MP4 into a fresh temp dir. Caller removes `dir`. */
export async function download_video(video_id: string): Promise<DownloadResult> {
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
    if (config.yt_dlp_cookies) args.push("--cookies", config.yt_dlp_cookies);
    args.push(`https://www.youtube.com/watch?v=${video_id}`);

    try {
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
                const last = stderr.trim().split("\n").filter(Boolean).pop() ?? "";
                reject(new Error(`yt-dlp exit ${code}: ${last}`.slice(0, 500)));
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
