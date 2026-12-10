// Job đồng bộ đêm B2 → Zrok (§B2): backfill file cũ + bắt file sót sau
// khi ghi song song lúc upload.
//
// Cách gọi (từ cron máy ảo, 07:30 +07 hằng ngày — ngay sau khi trần B2
// đặt lại lúc 00:00 UTC):
//   POST /api/storage/sync  header x-cron-secret: <STORAGE_CRON_SECRET>
//   body JSON: { dryRun?: boolean, limitBytes?: number, batchSize?: number }
// Mặc định: tối đa 500 MB tải B2/lần, 30 file/lần (khớp timeout Vercel).
// Ngày nào cờ b2_capped đang bật thì job tự dừng (không tải thêm từ B2).
//
// Mỗi key: HEAD Zrok (đã có → bỏ qua) → HEAD B2 lấy dung lượng → tải B2
// → SHA-256 → PUT Zrok → GET lại so SHA. Idempotent: chạy lại PUT đè
// cùng key. Dry-run chỉ liệt kê + HEAD, không PUT/DELETE.

import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { getB2Capped } from "@/lib/storage-flag"
import { checkStorageCronSecret } from "@/lib/storage-cron-auth"
import { collectB2Keys, mirrorKeyToZrok } from "@/lib/storage-jobs"
import { zrokHead } from "@/lib/zrok"

export const maxDuration = 300

const DEFAULT_LIMIT_BYTES = 500 * 1024 * 1024
const DEFAULT_BATCH_SIZE = 30

export async function POST(request: NextRequest) {
  if (!checkStorageCronSecret(request)) {
    return NextResponse.json({ error: "Không có quyền." }, { status: 401 })
  }
  const body = (await request.json().catch(() => ({}))) as {
    dryRun?: boolean
    limitBytes?: number
    batchSize?: number
  }
  const dryRun = body.dryRun === true
  const limitBytes =
    typeof body.limitBytes === "number" && body.limitBytes > 0 ? body.limitBytes : DEFAULT_LIMIT_BYTES
  const batchSize =
    typeof body.batchSize === "number" && body.batchSize > 0 ? Math.min(body.batchSize, 100) : DEFAULT_BATCH_SIZE

  const admin = createAdminClient()
  if (!admin) {
    return NextResponse.json({ error: "Thiếu quyền service role." }, { status: 500 })
  }
  const capped = await getB2Capped(admin)
  if (capped === true) {
    return NextResponse.json({ ok: true, skipped: "b2_capped", checked: 0 })
  }

  const refs = await collectB2Keys(admin)
  let bytesUsed = 0
  let checked = 0
  let already = 0
  let synced = 0
  let wouldSync = 0
  let missing = 0
  let budgetHit = false
  const errors: { key: string; error: string }[] = []

  // Quét tối đa 400 key/lần; file missing trên B2 (file cũ thời Supabase,
  // ~309 file) KHÔNG tính vào mẻ 30 — nếu tính, backfill kẹt mãi ở vùng
  // file cũ và không bao giờ tới file B2 thật.
  let scanned = 0
  for (const ref of refs) {
    if (checked >= batchSize || scanned >= 400) break
    scanned++
    if (dryRun) {
      // Dry-run vẫn HEAD Zrok để biết file nào đã có / chưa có.
      checked++
      const head = await zrokHead(ref.key)
      if (head.exists) already++
      else wouldSync++
      continue
    }
    const res = await mirrorKeyToZrok(ref.key, ref.mime, limitBytes - bytesUsed)
    if (res.status !== "missing_b2") checked++
    if (res.status === "already") {
      already++
    } else if (res.status === "mirrored") {
      synced++
      bytesUsed += res.bytes
    } else if (res.status === "budget") {
      budgetHit = true
      break
    } else if (res.status === "missing_b2") {
      missing++
      errors.push({ key: ref.key, error: "Không còn trên B2." })
    } else {
      errors.push({ key: ref.key, error: res.error })
    }
  }

  return NextResponse.json({
    ok: true,
    dryRun,
    totalKeys: refs.length,
    checked,
    alreadyMirrored: already,
    synced,
    wouldSync,
    missingOnB2: missing,
    bytesDownloadedFromB2: bytesUsed,
    limitBytes,
    budgetHit,
    errors: errors.slice(0, 20),
  })
}
