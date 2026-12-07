// Logic dùng chung cho 2 job kho lai: đồng bộ đêm (§B2) và vòng đời
// 2 tháng (§C). Chỉ chạy phía server (route admin có xác thực cron secret).
//
// Nguyên tắc an toàn xuyên suốt (§C4):
// - Chỉ động vào key có trong DB thaoluannhom, tuyệt đối không liệt kê
//   rồi xóa toàn bucket (bucket B2 có thể dùng chung với app khác).
// - Chưa xong thì KHÔNG xóa B2: xóa chỉ ở phase riêng sau 7 ngày ân hạn
//   và chỉ khi STORAGE_DELETE_ENABLED=true.
// - Mirror là idempotent: chạy lại PUT đè cùng key, không tạo trùng.

import { createHash } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  b2GetObject,
  b2Head,
  b2KeyFromUrl,
} from "@/lib/b2"
import {
  zrokGetObject,
  zrokHead,
  zrokKeyFromUrl,
  zrokPublicUrl,
  zrokPutObject,
} from "@/lib/zrok"
import { isZrokUrl, parseSignUrl } from "@/lib/file-url"

type AnyClient = SupabaseClient<any, any, any>

export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

/**
 * Tách object key từ URL file lưu trong DB.
 * - URL B2 đã ký → key B2 (cần tải từ B2).
 * - URL Supabase cũ → path (key giữ nguyên khi dời sang B2).
 * - URL Zrok → { key, alreadyOnZrok: true } (file đã chuyển, không tải B2).
 * - URL khác → null.
 */
export function extractStorageKey(
  url: string | undefined | null,
): { key: string; alreadyOnZrok: boolean } | null {
  if (!url) return null
  const zrokKey = zrokKeyFromUrl(url)
  if (zrokKey) return { key: zrokKey, alreadyOnZrok: true }
  if (isZrokUrl(url)) return null
  const b2Key = b2KeyFromUrl(url)
  if (b2Key) return { key: b2Key, alreadyOnZrok: false }
  const sign = parseSignUrl(url)
  if (sign) return { key: sign.path, alreadyOnZrok: false }
  return null
}

export type MirrorResult =
  | { status: "already"; bytes: 0; sha256?: string }
  | { status: "mirrored"; bytes: number; sha256: string }
  | { status: "budget"; bytes: 0 }
  | { status: "missing_b2"; bytes: 0 }
  | { status: "error"; bytes: 0; error: string }

/**
 * Mirror 1 key từ B2 sang Zrok (cùng key), kiểm chứng đúng byte.
 * - Đã có trên Zrok và ETag khớp B2 → bỏ qua, không tải lại (§C4.8).
 * - Chưa có / ETag lệch → tải B2 → SHA-256 → PUT Zrok → GET lại → so SHA.
 * - budgetBytesLeft: số byte B2 còn được tải trong lần chạy này; vượt thì
 *   trả "budget" và KHÔNG tải (để lần chạy sau tiếp tục).
 * Không bao giờ xóa B2 ở đây.
 */
export async function mirrorKeyToZrok(
  key: string,
  mime: string | undefined,
  budgetBytesLeft: number,
): Promise<MirrorResult> {
  const [zHead, bHead] = await Promise.all([zrokHead(key), b2Head(key)])
  if (!bHead.exists) return { status: "missing_b2", bytes: 0 }
  if (
    zHead.exists &&
    zHead.etag &&
    bHead.etag &&
    zHead.etag === bHead.etag
  ) {
    return { status: "already", bytes: 0 }
  }
  if (
    zHead.exists &&
    zHead.contentLength !== undefined &&
    bHead.contentLength !== undefined &&
    zHead.contentLength === bHead.contentLength &&
    !zHead.etag &&
    !bHead.etag
  ) {
    return { status: "already", bytes: 0 }
  }
  const size = bHead.contentLength ?? 0
  if (size > 0 && size > budgetBytesLeft) return { status: "budget", bytes: 0 }
  const data = await b2GetObject(key)
  if (!data) return { status: "error", bytes: 0, error: "Không tải được từ B2." }
  if (data.length > budgetBytesLeft) {
    return { status: "budget", bytes: 0 }
  }
  const sha = sha256Hex(data)
  const putOk = await zrokPutObject(key, data, mime)
  if (!putOk) return { status: "error", bytes: 0, error: "PUT lên Zrok lỗi." }
  const back = await zrokGetObject(key)
  if (!back) return { status: "error", bytes: 0, error: "GET lại từ Zrok lỗi." }
  if (back.length !== data.length || sha256Hex(back) !== sha) {
    return { status: "error", bytes: 0, error: "SHA Zrok không khớp B2." }
  }
  return { status: "mirrored", bytes: data.length, sha256: sha }
}

/** URL Zrok công khai cho 1 key (sau khi mirror/xoay DB sang Zrok). */
export function zrokUrlForKey(key: string): string {
  return zrokPublicUrl(key)
}

export type B2KeyRef = {
  key: string
  mime?: string
  source: "submission" | "presentation" | "prompt"
  refId: string
  createdAt: string | null
}

/**
 * Liệt kê mọi key B2 trong DB (chỉ key có trong DB, không quét bucket).
 * Thứ tự: cũ nhất trước để backfill tiến triển đều.
 */
export async function collectB2Keys(admin: AnyClient): Promise<B2KeyRef[]> {
  const refs: B2KeyRef[] = []
  const seen = new Set<string>()
  const push = (key: string, mime: string | undefined, source: B2KeyRef["source"], refId: string, createdAt: string | null) => {
    const k = `${source}:${key}`
    if (seen.has(k)) return
    seen.add(k)
    refs.push({ key, mime, source, refId, createdAt })
  }

  // Bài nộp — phân trang 500 dòng/lần (1.058 dòng). Bảng submissions KHÔNG
  // có created_at (chỉ có submitted_at) — order sai cột là query lỗi và
  // vòng lặp dừng ngay, mất toàn bộ key bài nộp.
  let offset = 0
  for (;;) {
    const { data, error } = await admin
      .from("submissions")
      .select("id, files, submitted_at")
      .order("submitted_at", { ascending: true })
      .range(offset, offset + 499)
    if (error) {
      console.warn("[storage-jobs] list submissions failed:", error.message)
      break
    }
    if (!data || data.length === 0) break
    for (const row of data as any[]) {
      const files = Array.isArray(row.files) ? row.files : []
      for (const f of files) {
        const ex = extractStorageKey(f?.url)
        if (ex && !ex.alreadyOnZrok) push(ex.key, f?.mime, "submission", String(row.id), row.submitted_at ?? null)
      }
    }
    offset += data.length
    if (data.length < 500) break
  }

  // Bài giảng — key nằm sẵn trong storage_path.
  const { data: pres } = await admin
    .from("presentations")
    .select("id, storage_path, created_at")
    .order("created_at", { ascending: true })
  for (const p of (pres ?? []) as any[]) {
    if (typeof p.storage_path === "string" && p.storage_path) {
      push(p.storage_path, undefined, "presentation", String(p.id), p.created_at ?? null)
    }
  }

  // File đề — sessions.prompt_file (URL B2 dạng prompts/...).
  const { data: sessions } = await admin
    .from("sessions")
    .select("id, prompt_file")
    .order("created_at", { ascending: true })
  for (const s of (sessions ?? []) as any[]) {
    const pf = (s as any).prompt_file
    const url = typeof pf === "string" ? pf : pf?.url
    const ex = extractStorageKey(url)
    if (ex && !ex.alreadyOnZrok) push(ex.key, undefined, "prompt", String(s.id), null)
  }

  return refs
}
