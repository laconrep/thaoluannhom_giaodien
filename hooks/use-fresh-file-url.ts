"use client"

import { useEffect, useState } from "react"
import { parseB2Url, parseSignUrl } from "@/lib/file-url"

// Signed URL lưu trong DB có hạn 7 ngày — mở chấm sau hạn là ảnh vỡ.
// Hook đổi URL ký cũ lấy URL mới qua API; URL thường giữ nguyên.
// Khi đang chờ cấp mới, trả về undefined để UI hiện placeholder thay vì ảnh vỡ.
//
// Từ 24/10/2026 route ký trả URL B2: URL B2 hết hạn cũng được đổi mới qua
// cùng route (tách path từ URL B2, bucket logic luôn là "submissions" vì
// mọi chỗ dùng hook này đều là file bài nộp / file đề prompts/ — bài giảng
// presentations có viewer riêng gọi route với bucket "presentations").
// URL Supabase cũ trong DB vẫn đổi được: tách path từ URL cũ, route ký mới
// trả URL B2 cho cùng object key (key giữ nguyên khi di dời sang B2).
//
// KHO LAI (07/12/2026):
// - URL Zrok trong DB (file đã chuyển hẳn): công khai, không hết hạn →
//   dùng nguyên, không gọi route ký.
// - Retry Zrok: nếu route ký lỗi thì xin lại 1 lần với forceZrok; nếu URL
//   B2 nhận về tải lỗi 403 (B2 chạm trần nhưng probe chưa kịp bật cờ —
//   tối đa 15 phút) thì xin lại bản Zrok. Kiểm tra bằng Range GET 1 byte
//   (không tốn băng thông đáng kể); CORS/lỗi khác thì giữ URL gốc.

async function fetchSignedUrl(
  path: string,
  bucket: string,
  forceZrok: boolean,
): Promise<string | null> {
  try {
    const r = await fetch("/api/submissions/signed-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, bucket, ...(forceZrok ? { forceZrok: true } : {}) }),
    })
    const b = await r.json().catch(() => ({}))
    return r.ok && b?.signedUrl ? (b.signedUrl as string) : null
  } catch {
    return null
  }
}

/** Range GET 1 byte để biết URL B2 có tải được không (403 = chạm trần). */
async function b2UrlLoadable(url: string): Promise<boolean | null> {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" } })
    if (r.status === 403) return false
    return true
  } catch {
    return null
  }
}

export function useFreshFileUrl(rawUrl: string | undefined): string | undefined {
  const [url, setUrl] = useState<string | undefined>(() =>
    parseSignUrl(rawUrl) || parseB2Url(rawUrl) ? undefined : rawUrl,
  )

  useEffect(() => {
    const parsed = parseSignUrl(rawUrl)
    const b2 = !parsed ? parseB2Url(rawUrl) : null
    if (!parsed && !b2) {
      // URL thường hoặc URL Zrok (công khai, không hết hạn) → dùng nguyên.
      setUrl(rawUrl)
      return
    }
    let cancelled = false
    setUrl(undefined)
    const path = parsed ? parsed.path : b2!.path
    const bucket = parsed ? parsed.bucket : "submissions"
    ;(async () => {
      let fresh = await fetchSignedUrl(path, bucket, false)
      if (!fresh) {
        // Cấp mới thất bại → xin thẳng bản Zrok 1 lần.
        fresh = await fetchSignedUrl(path, bucket, true)
      }
      if (!fresh) {
        if (!cancelled) setUrl(rawUrl)
        return
      }
      // URL B2 nhận về mà tải lỗi 403 (trần tải chưa kịp bật cờ) → đổi Zrok.
      if (parseB2Url(fresh)) {
        const loadable = await b2UrlLoadable(fresh)
        if (!cancelled && loadable === false) {
          const zrok = await fetchSignedUrl(path, bucket, true)
          if (zrok) fresh = zrok
        }
      }
      if (!cancelled) setUrl(fresh)
    })().catch(() => {
      if (!cancelled) setUrl(rawUrl)
    })
    return () => {
      cancelled = true
    }
  }, [rawUrl])

  return url
}
