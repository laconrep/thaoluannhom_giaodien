import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { validateStoragePath } from "@/lib/route-guards"
import { checkApiRateLimit } from "@/lib/rate-limit"
import { isB2Configured, presignB2Download, B2_VIEW_EXPIRES_SECONDS } from "@/lib/b2"
import { isZrokConfigured, zrokPublicUrl } from "@/lib/zrok"
import { isZrokForced, shouldUseZrok } from "@/lib/storage-flag"

const SUBMISSIONS_BUCKET = "submissions"
// Bucket logic được phép ký URL qua API này (allowlist — không ký bừa bucket
// khác). Cả 2 đều nằm trong cùng 1 bucket B2; tham số này chỉ để
// validateStoragePath chọn đúng quy tắc (xem lib/route-guards.ts).
// submission-media KHÔNG có ở đây: ảnh nhúng dùng public URL, không qua route.
const ALLOWED_BUCKETS = ["submissions", "presentations"] as const

export async function POST(request: NextRequest) {
  // Bảo mật 24/10/2026 (GĐ4): chặn spam route ký URL.
  if (!checkApiRateLimit(request)) {
    return NextResponse.json(
      { error: "Gửi quá nhiều yêu cầu, thử lại sau." },
      { status: 429 },
    )
  }
  try {
    const body = (await request.json().catch(() => ({}))) as {
      path?: string
      bucket?: string
      /** Client xin thẳng bản Zrok (retry khi ảnh B2 lỗi tải). */
      forceZrok?: boolean
    }
    const path = typeof body.path === "string" && body.path ? body.path : ""

    if (!path) {
      return NextResponse.json({ error: "Thiếu đường dẫn tệp." }, { status: 400 })
    }

    const bucket: string = ALLOWED_BUCKETS.includes(body.bucket as (typeof ALLOWED_BUCKETS)[number])
      ? (body.bucket as string)
      : SUBMISSIONS_BUCKET

    // Bảo mật 24/10/2026 (GĐ2): trước đây route ký URL cho bất kỳ path nào.
    // Giờ path phải gắn với phiên thật (và GV thì phải là phiên của mình).
    // DB vẫn ở Supabase nên bước validate này không đổi.
    const userClient = await createClient()
    const {
      data: { user },
    } = await userClient.auth.getUser()
    const pathError = await validateStoragePath(userClient, bucket, path, user?.id ?? null)
    if (pathError) {
      return NextResponse.json({ error: pathError }, { status: 403 })
    }

    // KHO LAI (07/12/2026): thứ tự ký là Zrok (khi B2 chạm trần / ép test
    // / client xin thẳng) → B2 → Supabase (cuối, gần như không còn file).
    // Trước đây Supabase đứng đầu nhưng bucket Supabase giờ gần như trống,
    // mỗi lượt xem tốn 1 lần gọi lỗi. URL Zrok là công khai, không hết hạn.
    const admin = createAdminClient()
    const useZrok =
      body.forceZrok === true || isZrokForced() || (await shouldUseZrok(admin))
    if (useZrok && isZrokConfigured()) {
      return NextResponse.json({ ok: true, signedUrl: zrokPublicUrl(path), storage: "zrok" })
    }
    if (useZrok && !isZrokConfigured()) {
      console.warn("[signed-url] zrok requested but not configured, fallback b2")
    }

    // Ký B2 (từ 24/10/2026): GET 7 ngày, khớp hạn signed URL cũ.
    // URL Supabase cũ trong DB tự chữa được: client tách path từ URL cũ rồi
    // gọi route này, nhận về URL B2 cho cùng object key.
    if (isB2Configured()) {
      const signedUrl = await presignB2Download(path, B2_VIEW_EXPIRES_SECONDS)
      if (signedUrl) {
        return NextResponse.json({ ok: true, signedUrl, storage: "b2" })
      }
      console.error("[signed-url] b2 presign failed")
    }

    // Cầu nối Supabase để cuối: file nào không còn trên B2 (vd file thời
    // Supabase chưa dời) thì thử ký Supabase. Bucket Supabase gần như
    // trống nên nhánh này hiếm khi chạy.
    if (admin) {
      const { data, error } = await admin.storage
        .from(bucket)
        .createSignedUrl(path, 60 * 60 * 24 * 7)
      if (!error && data?.signedUrl) {
        return NextResponse.json({ ok: true, signedUrl: data.signedUrl, storage: "supabase" })
      }
      console.warn("[signed-url] supabase sign failed:", error?.message)
    }

    return NextResponse.json(
      { error: "Không tạo được link tệp." },
      { status: 502 },
    )
  } catch (e: any) {
    console.error("[signed-url]", e)
    return NextResponse.json(
      { error: "Không tạo được link tệp." },
      { status: 502 },
    )
  }
}
