// Job vòng đời 2 tháng (§C): ảnh đã chấm + quá 60 ngày thì chuyển hẳn
// sang Zrok, rồi (sau 7 ngày ân hạn) mới xóa bản B2.
//
// Cách gọi (từ cron máy ảo, 07:30 +07 hằng ngày, sau job đồng bộ):
//   POST /api/storage/lifecycle  header x-cron-secret: <STORAGE_CRON_SECRET>
//   body JSON: { dryRun?: boolean, limitBytes?: number, batchSize?: number }
// Mặc định: tối đa 500 MB tải B2/lần, 30 file/lần. Ngân sách tải B2 chia
// sẻ với job đồng bộ: cron truyền limitBytes = phần còn lại của 500 MB
// sau khi job đồng bộ chạy. Ngày nào cờ b2_capped bật thì job tự dừng.
//
// Định nghĩa "đã chấm": trạng thái MỚI NHẤT của bài nộp trong
// ai_grade_results là ready/approved. "Qua 2 tháng" = lần chấm đó đã quá
// 60 ngày. Bài giảng presentations KHÔNG chuyển.
//
// Thứ tự bắt buộc mỗi file (§C4): tải B2 → SHA-256 → PUT Zrok → GET lại
// so SHA → PATCH DB → ghi storage_move_log. Bước nào lỗi thì dừng ngay,
// để nguyên B2 + DB, sang file khác. File đã mirror sẵn thì không tải lại.
// Xóa B2 chỉ ở phase riêng, sau 7 ngày ân hạn, và CHỈ khi env
// STORAGE_DELETE_ENABLED=true (mặc định TẮT — chưa chốt phương án backup).

import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { b2DeleteObject, b2Head } from "@/lib/b2"
import { getB2Capped } from "@/lib/storage-flag"
import { checkStorageCronSecret, isStorageDeleteEnabled } from "@/lib/storage-cron-auth"
import {
  extractStorageKey,
  mirrorKeyToZrok,
  zrokUrlForKey,
} from "@/lib/storage-jobs"
import { zrokHead } from "@/lib/zrok"

export const maxDuration = 300

const DEFAULT_LIMIT_BYTES = 500 * 1024 * 1024
const DEFAULT_BATCH_SIZE = 30
const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000
const GRACE_DAYS_MS = 7 * 24 * 60 * 60 * 1000

type MoveLogRow = {
  object_key: string
  submission_id: string | null
  session_id: string | null
  bytes: number | null
  sha256: string | null
}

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
    return NextResponse.json({ ok: true, skipped: "b2_capped" })
  }

  const cutoff = new Date(Date.now() - SIXTY_DAYS_MS)
  let bytesUsed = 0
  let checked = 0
  let moved = 0
  let wouldMove = 0
  let already = 0
  let budgetHit = false
  const errors: { key: string; error: string }[] = []

  // --- Tìm bài nộp đủ điều kiện: lần chấm mới nhất ready/approved, quá 60 ngày.
  const { data: grades, error: gradeError } = await admin
    .from("ai_grade_results")
    .select("submission_id, status, created_at")
    .in("status", ["ready", "approved"])
    .order("created_at", { ascending: false })
    .limit(5000)
  if (gradeError) {
    return NextResponse.json({ error: `Không đọc được ai_grade_results: ${gradeError.message}` }, { status: 500 })
  }
  const latestBySubmission = new Map<string, string>()
  for (const g of (grades ?? []) as any[]) {
    if (!g.submission_id || latestBySubmission.has(g.submission_id)) continue
    latestBySubmission.set(g.submission_id, g.created_at)
  }
  const eligibleIds = [...latestBySubmission.entries()]
    .filter(([, at]) => new Date(at).getTime() <= cutoff.getTime())
    .map(([id]) => id)

  // --- Phase 1: chuyển file bài nộp.
  const moveOne = async (
    key: string,
    mime: string | undefined,
    applyDb: () => Promise<{ ok: boolean; error?: string }>,
    logRow: MoveLogRow,
  ): Promise<boolean> => {
    // Dry-run: chỉ HEAD 2 kho để biết file nào đã có / sẽ chuyển — KHÔNG
    // tải từ B2 (tải thật sẽ tốn trần 1 GB/ngày) và không đổi DB/log.
    if (dryRun) {
      const [zHead, bHead] = await Promise.all([zrokHead(key), b2Head(key)])
      if (!bHead.exists) {
        errors.push({ key, error: "Không còn trên B2." })
        return true
      }
      if (zHead.exists && zHead.etag && bHead.etag && zHead.etag === bHead.etag) {
        already++
      } else {
        wouldMove++
      }
      return true
    }
    const res = await mirrorKeyToZrok(key, mime, limitBytes - bytesUsed)
    if (res.status === "budget") {
      budgetHit = true
      return false
    }
    if (res.status === "missing_b2") {
      errors.push({ key, error: "Không còn trên B2." })
      return true
    }
    if (res.status === "error") {
      errors.push({ key, error: res.error })
      return true
    }
    if (res.status === "already") already++
    if (res.status === "mirrored") {
      moved++
      bytesUsed += res.bytes
    }
    const applied = await applyDb()
    if (!applied.ok) {
      errors.push({ key, error: applied.error ?? "DB đã đổi, bỏ qua lần này." })
      return true
    }
    const { error: logError } = await admin.from("storage_move_log").insert({
      object_key: logRow.object_key,
      submission_id: logRow.submission_id,
      session_id: logRow.session_id,
      moved_at: new Date().toISOString(),
      bytes: res.status === "mirrored" ? res.bytes : null,
      sha256: res.status === "mirrored" ? res.sha256 : null,
      status: "moved",
    })
    if (logError) {
      console.warn("[storage/lifecycle] log move failed:", logError.message)
    }
    return true
  }

  for (let i = 0; i < eligibleIds.length && checked < batchSize && !budgetHit; i += 100) {
    const chunk = eligibleIds.slice(i, i + 100)
    const { data: subs } = await admin
      .from("submissions")
      .select("id, files, image_url")
      .in("id", chunk)
    for (const sub of (subs ?? []) as any[]) {
      if (checked >= batchSize || budgetHit) break
      const files = Array.isArray(sub.files) ? sub.files : []
      for (const f of files) {
        if (checked >= batchSize || budgetHit) break
        checked++
        const ex = extractStorageKey(f?.url)
        if (!ex || ex.alreadyOnZrok) continue
        const key = ex.key
        const snapshot = JSON.stringify(files)
        const oldImageUrl = sub.image_url as string | undefined
        const go = await moveOne(
          key,
          f?.mime,
          async () => {
            // Đọc lại dòng ngay trước PATCH — HS nộp lại làm đổi files thì bỏ qua.
            const { data: fresh } = await admin
              .from("submissions")
              .select("files, image_url")
              .eq("id", sub.id)
              .maybeSingle()
            if (!fresh || JSON.stringify(fresh.files) !== snapshot) {
              return { ok: false, error: "Dòng đã đổi sau khi đọc, để lần sau." }
            }
            const nextFiles = (fresh.files as any[]).map((ff) =>
              extractStorageKey(ff?.url)?.key === key ? { ...ff, url: zrokUrlForKey(key) } : ff,
            )
            const nextImageUrl =
              oldImageUrl && extractStorageKey(oldImageUrl)?.key === key
                ? zrokUrlForKey(key)
                : fresh.image_url
            const { error } = await admin
              .from("submissions")
              .update({ files: nextFiles, image_url: nextImageUrl })
              .eq("id", sub.id)
            if (error) return { ok: false, error: error.message }
            return { ok: true }
          },
          { object_key: key, submission_id: String(sub.id), session_id: null, bytes: null, sha256: null },
        )
        if (!go) break
      }
    }
  }

  // --- Phase 1b: file đề prompts/ — chuyển cùng phiên khi bài nộp mới nhất
  // đã chấm của phiên đó quá 60 ngày.
  if (!budgetHit && checked < batchSize) {
    const { data: sessions } = await admin.from("sessions").select("id, prompt_file")
    for (const s of (sessions ?? []) as any[]) {
      if (checked >= batchSize || budgetHit) break
      const url = typeof s.prompt_file === "string" ? s.prompt_file : s.prompt_file?.url
      const ex = extractStorageKey(url)
      if (!ex || ex.alreadyOnZrok) continue
      const { data: subs } = await admin
        .from("submissions")
        .select("id")
        .eq("session_id", s.id)
      const subIds = ((subs ?? []) as any[]).map((r) => r.id)
      if (subIds.length === 0) continue
      const { data: g } = await admin
        .from("ai_grade_results")
        .select("created_at")
        .in("submission_id", subIds)
        .in("status", ["ready", "approved"])
        .order("created_at", { ascending: false })
        .limit(1)
      const latest = (g ?? [])[0]?.created_at as string | undefined
      if (!latest || new Date(latest).getTime() > cutoff.getTime()) continue
      checked++
      const key = ex.key
      const sessionSnapshot = JSON.stringify(s.prompt_file)
      await moveOne(
        key,
        undefined,
        async () => {
          const { data: fresh } = await admin
            .from("sessions")
            .select("prompt_file")
            .eq("id", s.id)
            .maybeSingle()
          if (!fresh || JSON.stringify(fresh.prompt_file) !== sessionSnapshot) {
            return { ok: false, error: "Phiên đã đổi, để lần sau." }
          }
          const { error } = await admin
            .from("sessions")
            .update({ prompt_file: zrokUrlForKey(key) })
            .eq("id", s.id)
          if (error) return { ok: false, error: error.message }
          return { ok: true }
        },
        { object_key: key, submission_id: null, session_id: String(s.id), bytes: null, sha256: null },
      )
    }
  }

  // --- Phase 2: xóa B2 sau 7 ngày ân hạn — CHỈ khi STORAGE_DELETE_ENABLED=true.
  const deleteEnabled = isStorageDeleteEnabled()
  let deleted = 0
  let pendingDelete = 0
  if (!dryRun && deleteEnabled) {
    const graceCutoff = new Date(Date.now() - GRACE_DAYS_MS).toISOString()
    const { data: due } = await admin
      .from("storage_move_log")
      .select("id, object_key")
      .eq("status", "moved")
      .lte("moved_at", graceCutoff)
      .order("moved_at", { ascending: true })
      .limit(50)
    for (const row of (due ?? []) as any[]) {
      const head = await zrokHead(row.object_key)
      if (!head.exists) {
        await admin
          .from("storage_move_log")
          .update({ status: "zrok_missing", note: "Không thấy trên Zrok lúc xóa, giữ bản B2." })
          .eq("id", row.id)
        errors.push({ key: row.object_key, error: "Không thấy trên Zrok, không xóa B2." })
        continue
      }
      if (await b2DeleteObject(row.object_key)) {
        deleted++
        await admin.from("storage_move_log").update({ status: "deleted" }).eq("id", row.id)
      } else {
        errors.push({ key: row.object_key, error: "Xóa B2 lỗi." })
      }
    }
  } else if (!dryRun) {
    const graceCutoff = new Date(Date.now() - GRACE_DAYS_MS).toISOString()
    const { count } = await admin
      .from("storage_move_log")
      .select("id", { count: "exact", head: true })
      .eq("status", "moved")
      .lte("moved_at", graceCutoff)
    pendingDelete = count ?? 0
  }

  return NextResponse.json({
    ok: true,
    dryRun,
    eligibleSubmissions: eligibleIds.length,
    checked,
    moved,
    wouldMove,
    alreadyMirrored: already,
    bytesDownloadedFromB2: bytesUsed,
    limitBytes,
    budgetHit,
    deleteEnabled,
    deleted,
    pendingDelete,
    errors: errors.slice(0, 20),
  })
}
