# yt-downloader

Downloader service for **YouTube Auto Post**. The OTT backend sends a job, this service downloads the YouTube video with `yt-dlp`, uploads it to R2, and calls the backend back with the R2 key.

```
OTT backend ──POST /download──▶ yt-downloader ──yt-dlp──▶ MP4 ──▶ R2
     ▲                                                          │
     └──── POST {job_id, r2_key} (x-callback-secret) ◀──────────┘
```

## Run

```bash
cp .env.example .env   # fill in the values
npm install
npm run dev            # or: npm run build && npm start
```

`yt-dlp` is installed into `./bin` on first start if it isn't on PATH, and updated daily. ffmpeg comes from `ffmpeg-static`.

## Env pairing with `backend/.env`

| yt-downloader/.env | backend/.env |
|---|---|
| `API_KEY` | `YT_DOWNLOADER_API_KEY` (same value) |
| `CALLBACK_SECRET` | `AUTO_POST_CALLBACK_SECRET` (same value) |
| `CALLBACK_URL` | `AUTO_POST_CALLBACK_URL` (same value) |
| `http://<host>:PORT/download` | `YT_DOWNLOADER_API_URL` |
| `R2_*` | same bucket as the backend's `R2_*` |

## API

`POST /download` with header `x-api-key`. The body is `{ job_id, video_id | url, callback_url? }` and the response is `202`.

When the job finishes, the service POSTs to the callback URL with header `x-callback-secret`:

- Success: `{ job_id, video_id, status: "completed", r2_key, size_bytes, content_type }`
- Failure: `{ job_id, video_id, status: "failed", error }`

The callback is retried 4 times with backoff. Sending the same `job_id` again does not start a second download; for a finished job it just re-sends the callback.

`GET /jobs/:job_id` (needs `x-api-key`) returns the job status. `GET /health` returns config and queue status.

## Notes

- Jobs are kept in memory. If the service restarts mid-job, the backend marks that job failed after `YT_DOWNLOAD_TIMEOUT_MIN`.
- YouTube sometimes blocks server IPs ("Sign in to confirm you're not a bot"). If that happens, export cookies from a logged-in browser and set `YT_DLP_COOKIES`.
