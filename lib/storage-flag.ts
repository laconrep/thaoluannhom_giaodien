// Cờ trạng thái kho LAI (B2 chính / Zrok phụ) — xem kế hoạch
// ~/workspace/your_files/Ke-hoach-kho-lai-B2-Zrok_2026-12-07.md §B3.
//
// Cờ `b2_capped` lưu trong bảng `storage_status` (migration
// scripts/120_storage_hybrid.sql), KHÔNG lưu trong bộ nhớ — Vercel
// serverless chạy nhiều instance, cờ bộ nhớ sẽ lệch nhau.
// Bảng chưa chạy migration → mọi hàm đọc trả null/false (mặc định B2),
// app chạy như trước khi có kho lai, không vỡ.
//
// Probe (app/api/storage/probe) là nơi duy nhất ghi cờ: gặp 403 "cap
// exceeded" thì bật, probe lại thành công thì tắt.
// Cờ test FORCE_STORAGE=zrok: ép toàn app dùng Zrok (chỉ dùng ở preview
// để kiểm thử chuyển đổi, không bật ở production thật).

import type { SupabaseClient } from "@supabase/supabase-js"

type AnyClient = SupabaseClient<any, any, any> | null | undefined

/** Ép dùng Zrok — chỉ dùng để kiểm thử ở preview (env FORCE_STORAGE=zrok). */
export function isZrokForced(): boolean {
  return (process.env.FORCE_STORAGE ?? "").trim().toLowerCase() === "zrok"
}

function isMissingTableError(error: unknown): boolean {
  const msg = String((error as { message?: unknown })?.message ?? error ?? "").toLowerCase()
  return (
    msg.includes("42p01") ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table")
  )
}

/**
 * Đọc cờ b2_capped: true = B2 đang chạm trần tải, false = B2 bình thường,
 * null = không đọc được (bảng chưa có / lỗi DB) → caller coi như B2 thường.
 */
export async function getB2Capped(admin: AnyClient): Promise<boolean | null> {
  if (!admin) return null
  try {
    const { data, error } = await admin
      .from("storage_status")
      .select("value")
      .eq("key", "b2_capped")
      .maybeSingle()
    if (error) {
      if (!isMissingTableError(error)) {
        console.warn("[storage-flag] read b2_capped failed:", error.message)
      }
      return null
    }
    return data?.value === "true"
  } catch (e) {
    console.warn("[storage-flag] read b2_capped threw:", e)
    return null
  }
}

/** Ghi cờ b2_capped. Trả false nếu ghi lỗi (vd bảng chưa chạy migration). */
export async function setB2Capped(admin: AnyClient, capped: boolean): Promise<boolean> {
  if (!admin) return false
  try {
    const { error } = await admin.from("storage_status").upsert(
      { key: "b2_capped", value: capped ? "true" : "false", updated_at: new Date().toISOString() },
      { onConflict: "key" },
    )
    if (error) {
      console.warn("[storage-flag] write b2_capped failed:", error.message)
      return false
    }
    return true
  } catch (e) {
    console.warn("[storage-flag] write b2_capped threw:", e)
    return false
  }
}

/**
 * Có nên dùng Zrok cho lượt ký/xem/chấm này không?
 * true khi: ép test (FORCE_STORAGE=zrok) hoặc cờ b2_capped đang bật.
 */
export async function shouldUseZrok(admin: AnyClient): Promise<boolean> {
  if (isZrokForced()) return true
  const capped = await getB2Capped(admin)
  return capped === true
}
