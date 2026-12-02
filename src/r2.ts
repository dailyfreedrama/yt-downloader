import fs from "fs";
import { S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { config } from "./config";

let _client: S3Client | null = null;

function client(): S3Client {
    if (_client) return _client;
    _client = new S3Client({
        region: config.r2.region || "auto",
        endpoint: config.r2.endpoint,
        credentials: {
            accessKeyId: config.r2.access_key_id,
            secretAccessKey: config.r2.secret_access_key,
        },
    });
    return _client;
}

/** `<prefix>/<YYYY-MM>/<video_id>-<job_id>.mp4` */
export function build_key(video_id: string, job_id: string): string {
    const month = new Date().toISOString().slice(0, 7);
    const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, "");
    return [config.r2.key_prefix, month, `${safe(video_id)}-${safe(job_id)}.mp4`].filter(Boolean).join("/");
}

/** Multipart streaming upload — no full-file buffering. */
export async function upload_file(file_path: string, key: string, content_type = "video/mp4"): Promise<void> {
    const upload = new Upload({
        client: client(),
        params: {
            Bucket: config.r2.bucket_name,
            Key: key,
            Body: fs.createReadStream(file_path),
            ContentType: content_type,
        },
        queueSize: 4,
        partSize: 16 * 1024 * 1024,
    });
    await upload.done();
}
