// Xác thực cho các route job kho lai (probe / sync / lifecycle) — gọi từ
// cron máy ảo, KHÔNG qua đăng nhập người dùng.
//
// Cách gọi: POST kèm header `x-cron-secret: <giá trị STORAGE_CRON_SECRET>`.
// Secret lưu 2 nơi: env Vercel STORAGE_CRON_SECRET + file 0600 trên máy ảo
// (dùng cho cron gọi route). KHÔNG commit giá trị thật vào repo.
// So sánh constant-time để chống dò từng ký tự qua thời gian phản hồi.

import type { NextRequest } from "next/server"
import { timingSafeEqual } from "node:crypto"

export function checkStorageCronSecret(request: NextRequest): boolean {
  const expected = (process.env.STORAGE_CRON_SECRET ?? "").trim()
  if (!expected) return false
  const got = (request.headers.get("x-cron-secret") ?? "").trim()
  if (!got) return false
  const a = Buffer.from(got)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/**
 * Cờ xóa B2 sau ân hạn (§C4.6): MẶC ĐỊNH TẮT. Chỉ bật khi user đã chốt
 * phương án backup cho file đã chuyển hẳn (env STORAGE_DELETE_ENABLED=true).
 */
export function isStorageDeleteEnabled(): boolean {
  return (process.env.STORAGE_DELETE_ENABLED ?? "").trim().toLowerCase() === "true"
}
