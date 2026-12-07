import { createAdminClient } from "@/lib/supabase/admin"
import { gradeSubmissionWithGemini } from "@/lib/ai/gemini-grade"
import { gradeSubmissionWithMuse } from "@/lib/ai/muse-grade"
import { formatRubricForPrompt } from "@/lib/ai/rubric-format"
import { getFiles } from "@/lib/submission-files"
import { b2KeyFromUrl, isB2Configured, presignB2Download, B2_GRADE_EXPIRES_SECONDS } from "@/lib/b2"
import { isZrokConfigured, zrokPublicUrl } from "@/lib/zrok"
import { isZrokUrl } from "@/lib/file-url"
import { isZrokForced, shouldUseZrok } from "@/lib/storage-flag"
import type { SubmissionFile, SubmissionRow } from "@/lib/types"

const MAX_SWEEPS = 6
const SWEEP_GAP_MS = 1000
const inFlight = new Set<string>()

type AdminClient = NonNullable<ReturnType<typeof createAdminClient>>

function storagePathFromUrl(url: string): string | null {
  try {
    const u = new URL(url)
    const m = u.pathname.match(/\/storage\/v1\/object\/(?:sign|public)\/submissions\/(.+)$/)
    if (!m?.[1]) return null
    return decodeURIComponent(m[1])
  } catch {
    return null
  }
}

async function refreshFileUrls(files: SubmissionFile[], admin: AdminClient): Promise<SubmissionFile[]> {
  // Chuyển sang B2 (24/10/2026): ký lại URL tải cho grader qua B2.
  // - URL Supabase cũ trong DB: tách path kiểu cũ → ký B2 cho cùng key.
  // - URL B2 đã ký: tách key → ký lại (URL B2 cũng hết hạn sau 7 ngày).
  // - URL khác (Canva, ảnh remote): giữ nguyên như trước.
  // B2 chưa cấu hình → giữ nguyên URL gốc (grader tải link cũ nếu còn hạn).
  //
  // KHO LAI (07/12/2026):
  // - URL Zrok trong DB (file đã chuyển hẳn): dùng nguyên, không ký lại
  //   (URL công khai không hết hạn).
  // - Cờ b2_capped bật (hoặc ép FORCE_STORAGE=zrok): ký URL Zrok thay B2
  //   để grader không gặp 403 trần tải (đúng vụ 26/11).
  const useZrok = isZrokForced() || (await shouldUseZrok(admin))
  if (!isB2Configured() && !(useZrok && isZrokConfigured())) return files
  const next: SubmissionFile[] = []
  for (const file of files) {
    if (isZrokUrl(file.url)) {
      next.push(file)
      continue
    }
    const path = storagePathFromUrl(file.url) ?? b2KeyFromUrl(file.url)
    if (!path) {
      next.push(file)
      continue
    }
    if (useZrok && isZrokConfigured()) {
      next.push({ ...file, url: zrokPublicUrl(path) })
      continue
    }
    const signedUrl = await presignB2Download(path, B2_GRADE_EXPIRES_SECONDS)
    next.push({ ...file, url: signedUrl || file.url })
  }
  return next
}

async function countSuccessful(supabase: AdminClient, jobId: string): Promise<number> {
  const { count } = await supabase
    .from("ai_grade_results")
    .select("id", { count: "exact", head: true })
    .eq("job_id", jobId)
    .in("status", ["ready", "approved"])
  return count ?? 0
}

async function countErrors(supabase: AdminClient, jobId: string): Promise<number> {
  const { count } = await supabase
    .from("ai_grade_results")
    .select("id", { count: "exact", head: true })
    .eq("job_id", jobId)
    .eq("status", "error")
  return count ?? 0
}

type AiProvider = "gemini" | "muse"

type GradeKeys = {
  provider: AiProvider
  geminiApiKey: string
  museApiKey: string
}

async function gradeOneRow(
  supabase: AdminClient,
  row: { id: string; submission_id: string | null },
  keys: GradeKeys,
  session: { title: string; ai_rubric: string | null; ai_max_score: number | null },
): Promise<boolean> {
  if (!row.submission_id) {
    await supabase
      .from("ai_grade_results")
      .update({ status: "error", error_message: "Thiếu bài nộp." })
      .eq("id", row.id)
    return false
  }

  const { data: sub } = await supabase.from("submissions").select("*").eq("id", row.submission_id).maybeSingle()
  if (!sub) {
    await supabase
      .from("ai_grade_results")
      .update({ status: "error", error_message: "Không tìm thấy bài nộp." })
      .eq("id", row.id)
    return false
  }

  try {
    const files = await refreshFileUrls(getFiles(sub as SubmissionRow), supabase)
    const maxScore = Number(session.ai_max_score ?? 10)
    const out =
      keys.provider === "muse"
        ? await gradeSubmissionWithMuse({
            apiKey: keys.museApiKey,
            title: session.title,
            rubric: formatRubricForPrompt(session.ai_rubric),
            maxScore,
            textContent: sub.text_content,
            files,
          })
        : await gradeSubmissionWithGemini({
            apiKey: keys.geminiApiKey,
            title: session.title,
            rubric: formatRubricForPrompt(session.ai_rubric),
            maxScore,
            textContent: sub.text_content,
            files,
          })
    await supabase
      .from("ai_grade_results")
      .update({
        ai_score: out.score,
        ai_feedback: out.feedback,
        transcript: out.transcript,
        unreadable: out.unreadable,
        status: "ready",
        error_message: null,
      })
      .eq("id", row.id)
    return true
  } catch (e) {
    const message =
      e instanceof Error ? e.message : keys.provider === "muse" ? "Lỗi Muse AI" : "Lỗi Gemini"
    await supabase
      .from("ai_grade_results")
      .update({ status: "error", error_message: message.slice(0, 400) })
      .eq("id", row.id)
    return false
  }
}

export async function runAiGradeJob(jobId: string): Promise<{ ok: boolean; error?: string; completed?: number }> {
  if (inFlight.has(jobId)) return { ok: true, completed: 0 }
  inFlight.add(jobId)
  try {
    return await runAiGradeJobInner(jobId)
  } finally {
    inFlight.delete(jobId)
  }
}

async function runAiGradeJobInner(jobId: string): Promise<{ ok: boolean; error?: string; completed?: number }> {
  const supabase = createAdminClient()
  if (!supabase) return { ok: false, error: "Supabase chưa cấu hình" }

  const { data: job } = await supabase
    .from("ai_grade_jobs")
    .select("id, session_id, teacher_id, status, provider")
    .eq("id", jobId)
    .maybeSingle()
  if (!job) return { ok: false, error: "Không tìm thấy job" }
  if (job.status === "done" || job.status === "error") {
    return { ok: true, completed: 0 }
  }
  // Job chấm qua Muse chat do hook bên ngoài đảm nhận — app bỏ qua, giữ nguyên "queued".
  if ((job as { provider?: string | null }).provider === "muse_chat") {
    return { ok: true, completed: 0 }
  }

  await supabase.from("ai_grade_jobs").update({ status: "running" }).eq("id", jobId)

  try {
    const [{ data: settings }, { data: session }] = await Promise.all([
      supabase.from("teacher_ai_settings").select("gemini_api_key").eq("teacher_id", job.teacher_id).maybeSingle(),
      supabase.from("sessions").select("id, title, ai_rubric, ai_max_score").eq("id", job.session_id).maybeSingle(),
    ])

    const apiKey = settings?.gemini_api_key
    // Hai tùy chọn provider: giáo viên có key Gemini riêng thì dùng Gemini,
    // ngược lại mặc định dùng Muse AI (key hệ thống từ env).
    const museApiKey = process.env.MUSE_MODEL_API_KEY ?? ""
    const provider: AiProvider = apiKey ? "gemini" : "muse"
    const keys: GradeKeys = {
      provider,
      geminiApiKey: apiKey ?? "",
      museApiKey,
    }
    if (!session || (provider === "gemini" && !keys.geminiApiKey) || (provider === "muse" && !keys.museApiKey)) {
      await supabase
        .from("ai_grade_jobs")
        .update({
          status: "error",
          error_message: !session
            ? "Không tìm thấy phiên."
            : provider === "muse"
              ? "Thiếu API key Muse của hệ thống (MUSE_MODEL_API_KEY). Liên hệ quản trị viên, hoặc nhập key Gemini trong Cài đặt AI."
              : "Thiếu API key Gemini.",
          finished_at: new Date().toISOString(),
        })
        .eq("id", jobId)
      return { ok: false, error: "Thiếu cấu hình" }
    }

    let completed = await countSuccessful(supabase, jobId)

    for (let sweep = 1; sweep <= MAX_SWEEPS; sweep++) {
      if (sweep > 1) {
        const leftover = await countErrors(supabase, jobId)
        if (!leftover) break
        await supabase
          .from("ai_grade_results")
          .update({ status: "pending", error_message: null })
          .eq("job_id", jobId)
          .eq("status", "error")
        await new Promise((resolve) => setTimeout(resolve, SWEEP_GAP_MS))
      }

      const { data: pending } = await supabase
        .from("ai_grade_results")
        .select("id, submission_id")
        .eq("job_id", jobId)
        .eq("status", "pending")
        .order("created_at")

      const rows = pending ?? []
      if (rows.length === 0) break

      for (const row of rows) {
        const ok = await gradeOneRow(supabase, row, keys, session)
        if (ok) completed += 1
        await supabase.from("ai_grade_jobs").update({ completed }).eq("id", jobId)
      }
    }

    const errCount = await countErrors(supabase, jobId)
    completed = await countSuccessful(supabase, jobId)

    await supabase
      .from("ai_grade_jobs")
      .update({
        status: "done",
        completed,
        finished_at: new Date().toISOString(),
        error_message: errCount ? `${errCount} bài lỗi sau 6 lần quét` : null,
      })
      .eq("id", jobId)

    return { ok: true, completed }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Lỗi chấm AI"
    await supabase
      .from("ai_grade_jobs")
      .update({
        status: "error",
        error_message: message.slice(0, 400),
        finished_at: new Date().toISOString(),
      })
      .eq("id", jobId)
    return { ok: false, error: message }
  }
}
