// Kho file Backblaze B2 (tương thích S3) — thay Supabase Storage cho 2 bucket
// `submissions` (bài nộp + file đề prompts/) và `presentations` (bài giảng).
// Cả 2 "bucket logic" này cùng nằm trong MỘT bucket B2 duy nhất; route vẫn
// nhận tham số bucket logic như cũ để validateStoragePath phân biệt quy tắc
// (presentations: teacherId đầu path; submissions: sessionId/targetId).
//
// CHỈ dùng trong route handler / server action. Không import vào client
// component: file này đọc application key từ env phía server.
//
// Env vars (đặt trên Vercel, KHÔNG commit giá trị thật vào repo):
//   B2_ENDPOINT, B2_REGION, B2_BUCKET, B2_KEY_ID, B2_APPLICATION_KEY
// Bucket B2 để PRIVATE — mọi lượt đọc/ghi đều qua presigned URL có hạn.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

/** 7 ngày — khớp hạn signed URL Supabase cũ mà DB đang lưu. */
export const B2_VIEW_EXPIRES_SECONDS = 60 * 60 * 24 * 7
/** 1 giờ — đủ cho 1 lần upload của HS/GV. */
export const B2_UPLOAD_EXPIRES_SECONDS = 60 * 60
/** 1 giờ — grader tải file về chấm. */
export const B2_GRADE_EXPIRES_SECONDS = 60 * 60

function readEnv(name: string): string {
  return (process.env[name] ?? "").trim()
}

/** Đủ 5 env var thì mới ký được URL. Thiếu → route trả 500, không đoán mò. */
export function isB2Configured(): boolean {
  return Boolean(
    readEnv("B2_ENDPOINT") &&
      readEnv("B2_REGION") &&
      readEnv("B2_BUCKET") &&
      readEnv("B2_KEY_ID") &&
      readEnv("B2_APPLICATION_KEY"),
  )
}

export function b2Bucket(): string {
  return readEnv("B2_BUCKET")
}

let cached: S3Client | null = null

export function b2Client(): S3Client | null {
  if (!isB2Configured()) return null
  if (!cached) {
    cached = new S3Client({
      endpoint: `https://${readEnv("B2_ENDPOINT")}`,
      region: readEnv("B2_REGION"),
      credentials: {
        accessKeyId: readEnv("B2_KEY_ID"),
        secretAccessKey: readEnv("B2_APPLICATION_KEY"),
      },
      // B2 hỗ trợ cả 2 kiểu; để mặc định virtual-host
      // (https://<bucket>.s3.<region>.backblazeb2.com/<key>) cho URL gọn.
      forcePathStyle: false,
    })
  }
  return cached
}

/** Presigned PUT để client tải file trực tiếp lên B2 (không qua server). */
export async function presignB2Upload(key: string): Promise<string | null> {
  const client = b2Client()
  if (!client) return null
  try {
    return await getSignedUrl(client, new PutObjectCommand({ Bucket: b2Bucket(), Key: key }), {
      expiresIn: B2_UPLOAD_EXPIRES_SECONDS,
    })
  } catch (e) {
    console.error("[b2] presign upload failed", e)
    return null
  }
}

/** Presigned GET để trình xem / grader tải file qua HTTPS thuần. */
export async function presignB2Download(key: string, expiresIn: number): Promise<string | null> {
  const client = b2Client()
  if (!client) return null
  try {
    return await getSignedUrl(client, new GetObjectCommand({ Bucket: b2Bucket(), Key: key }), {
      expiresIn,
    })
  } catch (e) {
    console.error("[b2] presign download failed", e)
    return null
  }
}

export type B2Head = {
  exists: boolean
  contentLength?: number
  etag?: string
}

/**
 * HEAD 1 object trên B2 — lấy dung lượng + ETag (job đồng bộ/vòng đời
 * dùng để tính ngân sách và so khớp bản mirror mà không cần tải).
 * Trả exists=false khi object không có HOẶC probe lỗi (kể cả khi B2
 * chạm trần — HeadObject lúc đó cũng 403; caller phân biệt bằng mã lỗi).
 */
export async function b2Head(key: string): Promise<B2Head> {
  const client = b2Client()
  if (!client) return { exists: false }
  try {
    const out = await client.send(new HeadObjectCommand({ Bucket: b2Bucket(), Key: key }))
    return {
      exists: true,
      contentLength: out.ContentLength,
      etag: out.ETag?.replace(/"/g, ""),
    }
  } catch {
    return { exists: false }
  }
}

/** HEAD kèm lỗi gốc — probe chạm trần cần đọc mã/thông điệp lỗi (403 cap). */
export async function b2HeadOrThrow(key: string): Promise<B2Head> {
  const client = b2Client()
  if (!client) throw new Error("B2 chưa cấu hình.")
  const out = await client.send(new HeadObjectCommand({ Bucket: b2Bucket(), Key: key }))
  return {
    exists: true,
    contentLength: out.ContentLength,
    etag: out.ETag?.replace(/"/g, ""),
  }
}

/**
 * Probe chạm trần bằng GET Range 1 byte thay HeadObject: B2 chạm trần thì
 * HEAD trả 403 không body (SDK báo "UnknownError", không phân biệt được
 * với sai key), còn GET trả XML "download bandwidth or transaction
 * (Class B) cap exceeded" — đọc được để kết luận. Kiểm chứng 10/12/2026
 * đúng ngày B2 chạm trần thật. Tốn 1 byte trần tải mỗi lần probe.
 */
export async function b2ProbeGetRange(key: string): Promise<void> {
  const client = b2Client()
  if (!client) throw new Error("B2 chưa cấu hình.")
  const out = await client.send(
    new GetObjectCommand({ Bucket: b2Bucket(), Key: key, Range: "bytes=0-0" }),
  )
  // Đọc hết body 1 byte để đóng kết nối sạch.
  if (out.Body) {
    for await (const _chunk of out.Body as AsyncIterable<Uint8Array>) {
      // bỏ qua
    }
  }
}

/** Tải toàn bộ object về server (job đồng bộ/vòng đời) — trả Buffer. */
export async function b2GetObject(key: string): Promise<Buffer | null> {
  const client = b2Client()
  if (!client) return null
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: b2Bucket(), Key: key }))
    if (!out.Body) return null
    const chunks: Uint8Array[] = []
    for await (const chunk of out.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } catch (e) {
    console.error("[b2] get object failed", key, e)
    return null
  }
}

/**
 * Xóa object trên B2 — CHỈ job vòng đời gọi, sau 7 ngày ân hạn và chỉ khi
 * env STORAGE_DELETE_ENABLED=true (mặc định tắt, xem lib/storage-cron-auth).
 */
export async function b2DeleteObject(key: string): Promise<boolean> {
  const client = b2Client()
  if (!client) return false
  try {
    await client.send(new DeleteObjectCommand({ Bucket: b2Bucket(), Key: key }))
    return true
  } catch (e) {
    console.error("[b2] delete object failed", key, e)
    return false
  }
}

/**
 * Kiểm tra object đã tồn tại chưa — thay cho upsert:false của Supabase.
 * Trả true nếu đã có, false nếu chưa có HOẶC probe lỗi (không chặn upload
 * vì lỗi probe; key upload vẫn duy nhất theo timestamp + random).
 */
export async function b2ObjectExists(key: string): Promise<boolean> {
  const client = b2Client()
  if (!client) return false
  try {
    await client.send(new HeadObjectCommand({ Bucket: b2Bucket(), Key: key }))
    return true
  } catch {
    return false
  }
}

/**
 * Tách object key từ URL presigned B2 do chính app ký ra.
 * Nhận cả 2 kiểu: virtual-host (<bucket>.s3.<region>.backblazeb2.com/<key>)
 * và path-style (s3.<region>.backblazeb2.com/<bucket>/<key>).
 * URL không phải B2 presigned → null (để caller giữ nguyên URL gốc).
 */
export function b2KeyFromUrl(url: string | undefined | null): string | null {
  if (!url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (!u.hostname.endsWith(".backblazeb2.com")) return null
  if (!u.searchParams.has("X-Amz-Signature")) return null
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
  if (segments.length === 0) return null
  // Path-style: đoạn đầu là tên bucket → bỏ đi.
  if (segments[0] === b2Bucket()) segments.shift()
  if (segments.length === 0) return null
  return segments.join("/")
}
