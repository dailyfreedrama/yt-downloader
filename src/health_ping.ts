/**
 * Self health ping — every HEALTH_PING_INTERVAL_SEC (default 60s) call our
 * own GET /health via SELF_URL and log the result. Going through the
 * public URL keeps hosts that sleep idle services (Render etc.) awake and
 * proves the service is reachable from outside, not just listening.
 */

import axios from "axios";
import { config, log } from "./config";

let _timer: NodeJS.Timeout | null = null;
let _last_ok: boolean | null = null;

function target(): string {
    const base = config.self_url || `http://127.0.0.1:${config.port}`;
    return `${base}/health`;
}

async function ping() {
    const url = target();
    const started = Date.now();
    try {
        const res = await axios.get(url, { timeout: 15_000, validateStatus: () => true });
        const ms = Date.now() - started;
        const d = res.data ?? {};
        if (res.status === 200 && d.ok) {
            log("health_ok", {
                message: "Service is running fine",
                ms,
                uptime_sec: d.uptime_sec,
                running: d.running,
                queued: d.queued,
            });
            _last_ok = true;
        } else {
            log("health_degraded", {
                message: res.status === 200 ? "Service is up but not fully configured" : `Health returned HTTP ${res.status}`,
                ms,
                missing_config: d.missing_config,
            });
            _last_ok = false;
        }
    } catch (err: any) {
        log("health_failed", { message: "Service is NOT reachable", url, error: err?.message });
        _last_ok = false;
    }
}

export function start_health_ping() {
    if (_timer || config.health_ping_interval_sec <= 0) return;
    const every_ms = Math.max(10, config.health_ping_interval_sec) * 1000;
    log("health_ping_started", { url: target(), every_sec: every_ms / 1000 });
    setTimeout(() => { void ping(); }, 5_000);
    _timer = setInterval(() => { void ping(); }, every_ms);
}

export function last_health_ok(): boolean | null {
    return _last_ok;
}
