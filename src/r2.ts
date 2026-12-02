import fs from "fs";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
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

/** `<prefix>/<YYYYMMDD-HHmmss>-<4 random digits>.mp4` (UTC), e.g.
 *  auto-post/youtube/20261202-143015-4821.mp4 */
export function build_key(): string {
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");
    const rand = String(Math.floor(1000 + Math.random() * 9000));
    return [config.r2.key_prefix, `${stamp}-${rand}.mp4`].filter(Boolean).join("/");
}

/** Read a small object (e.g. cookies.txt) as text. */
export async function read_text(key: string): Promise<string> {
    const res = await client().send(new GetObjectCommand({ Bucket: config.r2.bucket_name, Key: key }));
    if (!res.Body) throw new Error(`R2 object is empty: ${key}`);
    return await (res.Body as any).transformToString("utf-8");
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
