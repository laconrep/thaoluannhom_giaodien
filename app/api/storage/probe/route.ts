// Probe B2 chạm trần tải — kho LAI (§B3).
//
// B2 miễn phí giới hạn tải 1 GB/ngày; vượt mức thì mọi GET đều 403
// "download bandwidth or transaction cap exceeded" (comment 25/10/2026
// trong signed-url). Presign URL là ký offline nên server không biết trần
// lúc ký — route này thăm dò bằng HeadObject lên 1 key thật và ghi cờ
// `b2_capped` vào bảng storage_status để route ký + grader đọc.
//
// Cách gọi (từ cron máy ảo, mỗi 15 phút — KHÔNG dùng Vercel Cron vì
// Hobby chỉ cho cron 1 lần/ngày):
//   POST /api/storage/probe  với header  x-cron-secret: <STORAGE_CRON_SECRET>
// GET (không cần secret) chỉ trả cờ hiện tại để theo dõi.
// HeadObject không tải byte nào nên không tốn trần tải của B2.

import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { b2KeyFromUrl, b2ProbeGetRange, isB2Configured } from "@/lib/b2"
import { parseSignUrl } from "@/lib/file-url"
import { getB2Capped, isZrokForced, setB2Capped } from "@/lib/storage-flag"
import { checkStorageCronSecret } from "@/lib/storage-cron-auth"

export const maxDuration = 60

function isCapError(error: unknown): boolean {
  const status =
    (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ??
    (error as { statusCode?: number })?.statusCode
  if (status !== 403) return false
  const msg = String(
    (error as { message?: unknown })?.message ??
      (error as { Code?: unknown })?.Code ??
      error ??
      "",
  ).toLowerCase()
  // B2 trả 403 cho cả "sai key" — chỉ kết luận chạm trần khi thông điệp
  // nhắc tới trần/băng thông; 403 lạ thì để nguyên cờ, không đoán mò.
  return msg.includes("cap") || msg.includes("bandwidth") || msg.includes("exceeded")
}

/** Lấy 1 key B2 thật để probe (bài nộp mới nhất); không có thì key ảo. */
async function probeKey(): Promise<string> {
  try {
    const admin = createAdminClient()
    if (admin) {
      const { data } = await admin
        .from("submissions")
        .select("files")
        .order("submitted_at", { ascending: false })
        .limit(5)
      const files = (data ?? []).flatMap((r) => (Array.isArray((r as any).files) ? (r as any).files : []))
      for (const f of files) {
        const key = b2KeyFromUrl(f?.url) ?? parseSignUrl(f?.url)?.path
        if (key) return key
      }
    }
  } catch {
    // Không lấy được key thật → dùng key ảo bên dưới (404 = B2 vẫn sống).
  }
  return `__probe__/nonexistent-${Math.random().toString(36).slice(2, 10)}`
}

export async function GET() {
  const admin = createAdminClient()
  const capped = await getB2Capped(admin)
  return NextResponse.json({ ok: true, b2_capped: capped === true, forced_zrok: isZrokForced() })
}

export async function POST(request: NextRequest) {
  if (!checkStorageCronSecret(request)) {
    return NextResponse.json({ error: "Không có quyền." }, { status: 401 })
  }
  if (!isB2Configured()) {
    return NextResponse.json({ error: "B2 chưa được cấu hình." }, { status: 500 })
  }
  const admin = createAdminClient()
  if (!admin) {
    return NextResponse.json({ error: "Thiếu quyền service role." }, { status: 500 })
  }
  const before = await getB2Capped(admin)
  const key = await probeKey()
  try {
    // GET Range 1 byte thành công (206) hoặc 404 (key ảo không có) đều
    // nghĩa là B2 vẫn nhận request → chưa chạm trần. Không dùng
    // HeadObject: chạm trần HEAD trả 403 không body, không đọc được lý do
    // (kiểm chứng 10/12/2026).
    await b2ProbeGetRange(key)
    if (before !== false) await setB2Capped(admin, false)
    return NextResponse.json({ ok: true, b2_capped: false, changed: before !== false, probe: "ok" })
  } catch (e: unknown) {
    const status =
      (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ??
      (e as { statusCode?: number })?.statusCode
    // 404 = key không có nhưng B2 vẫn trả lời → chưa chạm trần.
    if (status === 404) {
      if (before !== false) await setB2Capped(admin, false)
      return NextResponse.json({ ok: true, b2_capped: false, changed: before !== false, probe: "not_found" })
    }
    if (isCapError(e)) {
      if (before !== true) await setB2Capped(admin, true)
      return NextResponse.json({ ok: true, b2_capped: true, changed: before !== true, probe: "cap_exceeded" })
    }
    // Lỗi khác (mạng, 5xx...) → không kết luận, để nguyên cờ.
    console.warn("[storage/probe] unknown probe error, flag unchanged:", e)
    return NextResponse.json({
      ok: true,
      b2_capped: before === true,
      changed: false,
      probe: "unknown",
      detail: `${status ?? "?"} ${(e as { name?: unknown })?.name ?? ""} ${String((e as { message?: unknown })?.message ?? e)} key=${key}`.trim(),
    })
  }
}
