// Kho phụ SeaweedFS (tương thích S3) mở qua Zrok — kho LAI với B2
// (xem kế hoạch ~/workspace/your_files/Ke-hoach-kho-lai-B2-Zrok_2026-12-07.md).
// B2 vẫn là kho chính; Zrok chỉ làm kho phụ: ghi song song lúc upload,
// fallback khi B2 chạm trần tải, và lưu trữ ảnh đã chấm quá 60 ngày.
//
// CHỈ dùng trong route handler / server action. Không import vào client
// component: file này đọc application key từ env phía server.
//
// Env vars (đặt trên Vercel, KHÔNG commit giá trị thật vào repo):
//   ZROK_ENDPOINT, ZROK_REGION, ZROK_BUCKET, ZROK_KEY_ID, ZROK_SECRET_KEY
// ZROK_ENDPOINT là host của share, vd thaoluannhom-s3.shares.zrok.io
// (không kèm scheme). Bucket Zrok để PUBLIC READ — ảnh xem được qua URL
// công khai, mọi lượt ghi/xóa đều phải ký bằng key app.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

/** 1 giờ — đủ cho 1 lần upload của HS/GV (mirror song song). */
export const ZROK_UPLOAD_EXPIRES_SECONDS = 60 * 60
/** 1 giờ — grader tải file qua Zrok khi B2 chạm trần. */
export const ZROK_GRADE_EXPIRES_SECONDS = 60 * 60

function readEnv(name: string): string {
  return (process.env[name] ?? "").trim()
}

/** Host của share Zrok (mặc định theo share đã mở 07/12/2026). */
export function zrokEndpointHost(): string {
  return readEnv("ZROK_ENDPOINT") || "thaoluannhom-s3.shares.zrok.io"
}

export function zrokBucket(): string {
  return readEnv("ZROK_BUCKET") || "thaoluannhom"
}

/** Đủ 5 env var thì mới ký/ghi được. Thiếu → các hàm trả null/false. */
export function isZrokConfigured(): boolean {
  return Boolean(
    readEnv("ZROK_ENDPOINT") &&
      readEnv("ZROK_REGION") &&
      readEnv("ZROK_BUCKET") &&
      readEnv("ZROK_KEY_ID") &&
      readEnv("ZROK_SECRET_KEY"),
  )
}

let cached: S3Client | null = null

export function zrokClient(): S3Client | null {
  if (!isZrokConfigured()) return null
  if (!cached) {
    cached = new S3Client({
      endpoint: `https://${zrokEndpointHost()}`,
      region: readEnv("ZROK_REGION"),
      credentials: {
        accessKeyId: readEnv("ZROK_KEY_ID"),
        secretAccessKey: readEnv("ZROK_SECRET_KEY"),
      },
      // BẮT BUỘC path-style: URL dạng
      // https://<share>/<bucket>/<key>. Kiểu virtual-host
      // (https://<bucket>.<share>/...) không phân giải được qua share.
      forcePathStyle: true,
      // BẮT BUỘC cho presigned PUT: mặc định SDK tự tính checksum cho
      // PutObject; lúc ký chưa có body nên nó ký MD5 của body rỗng, và
      // weed kiểm tra Content-MD5 lúc PUT thật → BadDigest (400).
      // Tắt checksum tự động: chỉ tính khi operation bắt buộc.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    })
  }
  return cached
}

/**
 * URL công khai để xem file trên Zrok — không cần ký (bucket public read).
 * File đã chuyển hẳn sang Zrok dùng URL này, không hết hạn.
 */
export function zrokPublicUrl(key: string): string {
  const clean = key.replace(/^\/+/, "")
  return `https://${zrokEndpointHost()}/${encodeURIComponent(zrokBucket())}/${clean
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/")}`
}

/** Presigned PUT để client tải file trực tiếp lên Zrok (mirror song song). */
export async function presignZrokUpload(key: string): Promise<string | null> {
  const client = zrokClient()
  if (!client) return null
  try {
    return await getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: zrokBucket(), Key: key }),
      { expiresIn: ZROK_UPLOAD_EXPIRES_SECONDS },
    )
  } catch (e) {
    console.error("[zrok] presign upload failed", e)
    return null
  }
}

/** Presigned GET (dự phòng — thường dùng zrokPublicUrl cho lượt xem). */
export async function presignZrokDownload(key: string, expiresIn: number): Promise<string | null> {
  const client = zrokClient()
  if (!client) return null
  try {
    return await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: zrokBucket(), Key: key }),
      { expiresIn },
    )
  } catch (e) {
    console.error("[zrok] presign download failed", e)
    return null
  }
}

export type ZrokHead = {
  exists: boolean
  contentLength?: number
  etag?: string
}

/** HEAD 1 object — rẻ, không tốn lượt tải; dùng cho job đồng bộ/vòng đời. */
export async function zrokHead(key: string): Promise<ZrokHead> {
  const client = zrokClient()
  if (!client) return { exists: false }
  try {
    const out = await client.send(new HeadObjectCommand({ Bucket: zrokBucket(), Key: key }))
    return {
      exists: true,
      contentLength: out.ContentLength,
      etag: out.ETag?.replace(/"/g, ""),
    }
  } catch {
    return { exists: false }
  }
}

export async function zrokObjectExists(key: string): Promise<boolean> {
  return (await zrokHead(key)).exists
}

/** Tải toàn bộ object về server (job đồng bộ/vòng đời) — trả Buffer. */
export async function zrokGetObject(key: string): Promise<Buffer | null> {
  const client = zrokClient()
  if (!client) return null
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: zrokBucket(), Key: key }))
    if (!out.Body) return null
    const chunks: Uint8Array[] = []
    for await (const chunk of out.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } catch (e) {
    console.error("[zrok] get object failed", key, e)
    return null
  }
}

/** Ghi object lên Zrok từ server (job đồng bộ/vòng đời). */
export async function zrokPutObject(
  key: string,
  body: Buffer,
  contentType?: string,
): Promise<boolean> {
  const client = zrokClient()
  if (!client) return false
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: zrokBucket(),
        Key: key,
        Body: body,
        ...(contentType ? { ContentType: contentType } : {}),
      }),
    )
    return true
  } catch (e) {
    console.error("[zrok] put object failed", key, e)
    return false
  }
}

export async function zrokDeleteObject(key: string): Promise<boolean> {
  const client = zrokClient()
  if (!client) return false
  try {
    await client.send(new DeleteObjectCommand({ Bucket: zrokBucket(), Key: key }))
    return true
  } catch (e) {
    console.error("[zrok] delete object failed", key, e)
    return false
  }
}

/**
 * Tách object key từ URL công khai Zrok do app tạo ra:
 *   https://<share>/<bucket>/<key>
 * URL không phải Zrok → null (để caller giữ nguyên URL gốc).
 */
export function zrokKeyFromUrl(url: string | undefined | null): string | null {
  if (!url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const host = u.hostname
  if (host !== zrokEndpointHost() && !host.endsWith(".shares.zrok.io")) return null
  const segments = u.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })
  if (segments.length < 2) return null
  // Đoạn đầu là tên bucket (path-style) → bỏ đi, còn lại là key.
  return segments.slice(1).join("/")
}
