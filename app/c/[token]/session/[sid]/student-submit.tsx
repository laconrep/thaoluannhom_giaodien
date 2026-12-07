"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Image from "next/image"
import Link from "next/link"
import { toast } from "sonner"
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  FileText,
  Send,
  Users,
  User,
  X,
  Upload,
  ImageIcon,
  File as FileIcon,
  Presentation,
  Ban,
  Sparkles,
  Share2,
  BookOpen,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"
import { Label } from "@/components/ui/label"
import { RichTextEditor } from "@/components/rich-text-editor"
import { PromptView, promptHasText } from "@/components/prompt-view"
import { createClient } from "@/lib/supabase/client"
import { compressImageIfNeeded } from "@/lib/compress-image"
import { computeImageHash } from "@/lib/image-hash"
import { useCountdown } from "@/lib/use-countdown"
import { formatDuration } from "@/lib/utils-format"
import { isRichTextEmpty } from "@/lib/rich-text"
import { fireConfetti } from "@/lib/confetti"
import {
  studentClaimGroupAction,
  submitGroupReportAction,
  studentClaimSessionSlotAction,
  studentClaimSlotAction,
  submitIndividualReportAction,
} from "@/app/actions"
import { resolveStudentIdentityAction } from "@/app/student-privacy-actions"
import type {
  SessionRow,
  SessionGroupRow,
  SessionSlotRow,
  SubmissionFile,
  SubmissionFileKind,
} from "@/lib/types"

type Props = {
  kind: "group" | "individual"
  classId: string
  className: string
  session: SessionRow
  groups: SessionGroupRow[]
  slots: SessionSlotRow[]
  // Bảo mật 24/10/2026 (GĐ3): roster KHÔNG còn device_token — nhận diện
  // thiết bị chuyển sang server action resolveStudentIdentityAction.
  students: { id: string; slot_number: number; name: string | null }[]
  shareToken: string
}

function deviceId() {
  if (typeof window === "undefined") return ""
  const key = "tln_device_id"
  let id = localStorage.getItem(key)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(key, id)
  }
  return id
}

// Token thiết bị DÙNG CHUNG với sảnh lớp (key "device_token" — students.device_token
// được gắn bằng token này). Mọi kiểm tra danh tính HS phải dùng token này, khác
// với deviceId() ở trên vốn chỉ là định danh phiên nộp.
function lobbyDeviceToken() {
  if (typeof window === "undefined") return ""
  let t = localStorage.getItem("device_token")
  if (!t) {
    t = crypto.randomUUID()
    localStorage.setItem("device_token", t)
  }
  return t
}

// Khóa lưu trạng thái "đang chọn nhóm/ô" cho phiên — để tải lại trang không bị mất
function selectedKey(sessionId: string) {
  return `tln_selected_${sessionId}`
}

function detectKind(mime: string, name: string): SubmissionFileKind {
  const n = name.toLowerCase()
  if (mime.startsWith("image/") || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(n)) return "image"
  if (mime === "application/pdf" || n.endsWith(".pdf")) return "pdf"
  if (n.endsWith(".pptx") || mime.includes("presentation")) return "pptx"
  if (n.endsWith(".docx") || mime.includes("wordprocessingml")) return "docx"
  return "other"
}

function iconFor(kind: SubmissionFileKind) {
  switch (kind) {
    case "image":
      return <ImageIcon className="w-4 h-4" aria-hidden="true" />
    case "pdf":
      return <FileIcon className="w-4 h-4" aria-hidden="true" />
    case "pptx":
      return <Presentation className="w-4 h-4" aria-hidden="true" />
    case "docx":
      return <FileText className="w-4 h-4" aria-hidden="true" />
    default:
      return <FileIcon className="w-4 h-4" aria-hidden="true" />
  }
}

const ACCEPT =
  "image/*,.pdf,.docx,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation"

type StagedFile = {
  id: string
  file: File
  kind: SubmissionFileKind
  previewUrl: string | null
}

export function StudentSubmit({
  kind,
  classId,
  className,
  session: initialSession,
  groups: g0,
  slots: s0,
  students,
  shareToken,
}: Props) {
  const supabase = useMemo(() => createClient(), [])
  const [session, setSession] = useState(initialSession)
  const [groups, setGroups] = useState(g0)
  const [slots, setSlots] = useState(s0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [text, setText] = useState("")
  const [staged, setStaged] = useState<StagedFile[]>([])
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [selfStudentId, setSelfStudentId] = useState<string | null>(null)
  const [identityLoaded, setIdentityLoaded] = useState(false)
  const autoSubmitted = useRef(false)
  // Tự nộp sớm khi còn 30 giây (phương án B, chốt 12/11/2026) — ref riêng với
  // autoSubmitted để lần tự nộp lúc hết giờ vẫn chạy được nếu HS quay lại sửa
  // bài sau lần nộp sớm (lần đó sẽ lưu bản sửa cuối).
  const earlyAutoSubmitted = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)

  const remaining = useCountdown(session.ends_at ?? null, session.status)
  const ended = session.status === "ended" || (session.ends_at != null && remaining <= 0)
  const running = session.status === "running" && !ended
  const allowPaste = session.allow_paste
  const resultsShared = !!session.results_shared_at

  // Với phiên group "chia lại nhóm" (không dùng nhóm cố định), HS phải khai tên mình
  // để hệ thống biết ai thuộc nhóm nào, phục vụ tự động gán điểm sau khi GV chấm.
  const needsSelfIdentify =
    kind === "group" && !session.use_fixed_groups && students.length > 0 && !selfStudentId

  // Phiên cá nhân: HS phải được nhận diện (theo thiết bị/tên) TRƯỚC khi chọn ô,
  // để không ai bấm nhầm vào ô mang tên bạn khác. Danh tính lấy theo thứ tự:
  // tên đã chọn ở sảnh lớp trên chính thiết bị này → tên gắn với device_token
  // của thiết bị → tên đã tự nhận diện trong phiên (khi chưa bị thiết bị khác chiếm).
  const identityMode = kind === "individual" && students.length > 0
  const needsSelfIdentifyInd = identityMode && !selfStudentId

  // Load tên đã chọn từ localStorage
  useEffect(() => {
    if (kind !== "group" || session.use_fixed_groups) return
    if (typeof window === "undefined") return
    const key = `tln_self_${session.id}`
    const saved = localStorage.getItem(key)
    if (saved && students.some((s) => s.id === saved)) {
      setSelfStudentId(saved)
    }
    setIdentityLoaded(true)
  }, [kind, session.id, session.use_fixed_groups, students])

  // Load danh tính cho phiên cá nhân (cùng quy tắc tin cậy như sảnh lớp).
  // Bảo mật 24/10/2026 (GĐ3): đối chiếu device_token chuyển sang server
  // action — client không còn nhận device_token của cả lớp để tự so sánh.
  // Thứ tự như cũ: tên sảnh lớp (khớp token chính xác) → token thiết bị →
  // tên tự nhận trong phiên (chưa gắn thiết bị hoặc khớp token).
  useEffect(() => {
    if (kind !== "individual" || students.length === 0) return
    if (typeof window === "undefined") return
    let cancelled = false
    const dt = lobbyDeviceToken()
    const savedClass = localStorage.getItem(`class_${classId}_student`)
    const savedSelf = localStorage.getItem(`tln_self_${session.id}`)
    resolveStudentIdentityAction(classId, dt, savedClass, true).then((r) => {
      if (cancelled) return
      if (r.studentId) {
        setSelfStudentId(r.studentId)
        setIdentityLoaded(true)
        return
      }
      if (savedSelf) {
        resolveStudentIdentityAction(classId, dt, savedSelf).then((r2) => {
          if (cancelled) return
          if (r2.studentId) setSelfStudentId(r2.studentId)
          setIdentityLoaded(true)
        })
      } else {
        setIdentityLoaded(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [kind, classId, session.id, students])

  // Realtime
  useEffect(() => {
    const channel = supabase
      .channel(`stu_${session.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "sessions", filter: `id=eq.${session.id}` },
        (p: any) => {
          if (p.new) setSession(p.new)
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "session_groups", filter: `session_id=eq.${session.id}` },
        (p: any) => {
          if (p.eventType === "DELETE") setGroups((prev) => prev.filter((x) => x.id !== p.old?.id))
          else if (p.new) setGroups((prev) => prev.map((x) => (x.id === p.new.id ? p.new : x)))
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "session_slots", filter: `session_id=eq.${session.id}` },
        (p: any) => {
          if (p.eventType === "DELETE") setSlots((prev) => prev.filter((x) => x.id !== p.old?.id))
          else if (p.new) setSlots((prev) => prev.map((x) => (x.id === p.new.id ? p.new : x)))
        },
      )
      .subscribe()
    return () => {
      supabase.removeChannel(channel)
    }
  }, [session.id, supabase])

  // Khôi phục nhóm/ô đã chọn trước đó (tải lại trang không bị mất bài đang làm)
  useEffect(() => {
    if (typeof window === "undefined") return
    const saved = localStorage.getItem(selectedKey(session.id))
    if (!saved) return
    if (kind === "group") {
      if (groups.some((g) => g.id === saved)) setSelectedId(saved)
    } else {
      if (slots.some((s) => s.id === saved)) setSelectedId(saved)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, kind])

  useEffect(() => {
    if (kind !== "group" || !selectedId) return
    const g = groups.find((x) => x.id === selectedId)
    if (g && !g.claimed) {
      setSelectedId(null)
      setSubmitted(false)
      autoSubmitted.current = false
      if (typeof window !== "undefined") {
        localStorage.removeItem(selectedKey(session.id))
      }
    }
  }, [groups, kind, selectedId, session.id])

  // Phiên cá nhân: ô đang chọn không còn thuộc về mình nữa (GV mở lại ô →
  // student_id về null, hoặc bạn khác đã vào ô) → tự nhả chọn, quay về màn
  // chọn ô để chọn lại. Trước đây chỉ bản nhóm có cơ chế này.
  useEffect(() => {
    if (kind !== "individual" || !selectedId || !selfStudentId) return
    const s = slots.find((x) => x.id === selectedId)
    if (s && s.student_id !== selfStudentId) {
      setSelectedId(null)
      setSubmitted(false)
      autoSubmitted.current = false
      if (typeof window !== "undefined") {
        localStorage.removeItem(selectedKey(session.id))
      }
      toast("Giáo viên đã mở lại ô — em chọn lại ô của mình nhé.")
    }
  }, [slots, kind, selectedId, selfStudentId, session.id])

  // HS tự nhận diện ở phiên cá nhân: gắn tên với thiết bị này (như sảnh lớp).
  // Tên đã gắn thiết bị khác → action từ chối, HS nhờ GV mở khóa trong danh sách lớp.
  async function identifyStudent(studentId: string) {
    setBusy(true)
    try {
      const res = await studentClaimSlotAction(studentId, lobbyDeviceToken())
      if (!res.ok) {
        toast.error(res.error ?? "Không chọn được tên này.")
        return
      }
      setSelfStudentId(studentId)
      if (typeof window !== "undefined") {
        localStorage.setItem(`tln_self_${session.id}`, studentId)
        localStorage.setItem(`class_${classId}_student`, studentId)
      }
    } finally {
      setBusy(false)
    }
  }

  async function pickGroup(gid: string) {
    setBusy(true)
    try {
      const res = await studentClaimGroupAction(gid, deviceId(), selfStudentId)
      if (!res.ok) toast.error(res.error ?? "Không thể chọn nhóm.")
      else {
        // Cập nhật ngay state cục bộ. Nếu chờ Realtime/polling, effect bảo vệ bên dưới
        // sẽ thấy nhóm vẫn chưa claimed và xóa selectedId ngay sau khi click.
        setGroups((prev) =>
          prev.map((g) =>
            g.id === gid ? { ...g, claimed: true, claimed_at: new Date().toISOString() } : g,
          ),
        )
        setSelectedId(gid)
        if (typeof window !== "undefined") localStorage.setItem(selectedKey(session.id), gid)
      }
    } finally {
      setBusy(false)
    }
  }

  async function pickSlot(slotId: string) {
    setBusy(true)
    try {
      // Người bấm claim BẰNG DANH TÍNH CỦA CHÍNH MÌNH — trước đây code truyền
      // student_id của bạn đang chiếm ô nên chốt chặn "ô đã có chủ" bị vô hiệu,
      // bấm nhầm tên bạn là vào luôn bằng danh tính của bạn đó.
      const slot = slots.find((s) => s.id === slotId)
      const claimant = identityMode ? selfStudentId : (slot?.student_id ?? null)
      const token = identityMode ? lobbyDeviceToken() : deviceId()
      const res = await studentClaimSessionSlotAction(slotId, token, claimant)
      if (!res.ok) toast.error(res.error ?? "Không thể chọn ô.")
      else {
        // Cập nhật ngay state cục bộ (như pickGroup): nếu chờ realtime, effect
        // nhả chọn sẽ thấy ô chưa thuộc về mình và đá ra ngay sau khi chọn.
        if (claimant) {
          setSlots((prev) => prev.map((s) => (s.id === slotId ? { ...s, student_id: claimant } : s)))
        }
        setSelectedId(slotId)
        if (typeof window !== "undefined") localStorage.setItem(selectedKey(session.id), slotId)
      }
    } finally {
      setBusy(false)
    }
  }

  function addFiles(files: FileList | File[] | null) {
    if (!files) return
    const arr = Array.from(files).slice(0, 20)
    setStaged((prev) => {
      const next = [...prev]
      for (const f of arr) {
        const k = detectKind(f.type, f.name)
        const previewUrl = k === "image" ? URL.createObjectURL(f) : null
        next.push({
          id: `${f.name}-${f.size}-${f.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
          file: f,
          kind: k,
          previewUrl,
        })
      }
      return next
    })
  }

  function removeStaged(id: string) {
    setStaged((prev) => {
      const t = prev.find((x) => x.id === id)
      if (t?.previewUrl) URL.revokeObjectURL(t.previewUrl)
      return prev.filter((x) => x.id !== id)
    })
  }

  useEffect(() => {
    return () => {
      staged.forEach((s) => {
        if (s.previewUrl) URL.revokeObjectURL(s.previewUrl)
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function uploadAll(): Promise<SubmissionFile[]> {
    if (!staged.length) return []
    // T5: nén ảnh phía client trước khi upload (song song) — upload nhanh, nhẹ server.
    const toUpload = await Promise.all(
      staged.map(async (sf) =>
        sf.kind === "image" ? { ...sf, file: await compressImageIfNeeded(sf.file) } : sf,
      ),
    )
    try {
      const res = await fetch("/api/storage/ensure-bucket", { method: "POST" })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body?.ok) console.warn("ensure submissions bucket failed:", body?.error)
    } catch (e) {
      console.warn("ensure submissions bucket skipped:", e)
    }
    const uploaded: SubmissionFile[] = []
    for (const s of toUpload) {
      const ext = s.file.name.split(".").pop() ?? "bin"
      const path = `${session.id}/${selectedId}/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}.${ext}`
      const urlRes = await fetch("/api/submissions/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      })
      const urlBody = await urlRes.json().catch(() => ({}))
      if (!urlRes.ok || !urlBody?.upload?.uploadUrl) {
        throw new Error(urlBody?.error ?? "Không tạo được đường dẫn tải lên.")
      }
      // B2 (24/10/2026): PUT trực tiếp lên presigned URL — không còn
      // Authorization/apikey/x-upsert kiểu Supabase (header không nằm trong
      // chữ ký S3 thì vô hại nhưng thừa; chỉ giữ Content-Type).
      const putRes = await fetch(urlBody.upload.uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": s.file.type || "application/octet-stream",
        },
        body: s.file,
      })
      if (!putRes.ok) {
        throw new Error(`Không tải được tệp ${s.file.name}. Vui lòng thử lại.`)
      }
      // KHO LAI (07/12/2026): ghi song song lên Zrok ở NỀN — không await,
      // không chặn nộp bài; lỗi thì job đồng bộ đêm bù sau. Body File/Blob
      // đọc lại được nên dùng chung s.file với PUT B2 ở trên vẫn an toàn.
      const zrokUploadUrl = urlBody.upload?.zrokUploadUrl as string | undefined
      if (zrokUploadUrl) {
        fetch(zrokUploadUrl, {
          method: "PUT",
          headers: {
            "Content-Type": s.file.type || "application/octet-stream",
          },
          body: s.file,
        }).catch(() => {})
      }
      const signedRes = await fetch("/api/submissions/signed-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      })
      const signedBody = await signedRes.json().catch(() => ({}))
      if (!signedRes.ok || !signedBody?.signedUrl) {
        throw new Error(signedBody?.error ?? "Không tạo được link tệp.")
      }
      // aHash của ảnh (tính trên đúng file đã nén vừa upload) — server dùng để
      // cảnh báo trùng bài ngay lúc nộp. Lỗi thì bỏ qua, không chặn nộp bài.
      const hash = s.kind === "image" ? await computeImageHash(s.file) : undefined
      uploaded.push({
        url: signedBody.signedUrl,
        name: s.file.name,
        kind: s.kind,
        mime: s.file.type || "application/octet-stream",
        rotation: 0,
        hash,
      })
    }
    return uploaded
  }

  async function handleSubmit(auto = false) {
    if (!selectedId) return
    setBusy(true)
    try {
      const files = await uploadAll()
      let res: { ok: boolean; error?: string }
      if (kind === "group") {
        res = await submitGroupReportAction({
          sessionId: session.id,
          sessionGroupId: selectedId,
          textContent: isRichTextEmpty(text) ? null : text,
          files,
          isAuto: auto,
        })
      } else {
        res = await submitIndividualReportAction({
          sessionId: session.id,
          sessionSlotId: selectedId,
          textContent: isRichTextEmpty(text) ? null : text,
          files,
          isAuto: auto,
        })
      }
      if (!res.ok) throw new Error(res.error ?? "Không nộp được bài.")
      setSubmitted(true)
      if (!auto) fireConfetti()
    } catch (e: any) {
      const msg = e?.message ?? ""
      if (/bucket|storage|row-level security|RLS|denied/i.test(msg)) {
        toast.error("Kho lưu trữ bài nộp chưa được cấu hình. Giáo viên cần kiểm tra lại cấu hình kho lưu trữ.")
      } else {
        toast.error(msg || "Có lỗi xảy ra.")
      }
    } finally {
      setBusy(false)
    }
  }

  // Tự nộp sớm khi còn 30 giây (phương án B, chốt 12/11/2026): nộp khi phiên
  // vẫn đang chạy nên bài chắc chắn vào hệ thống trước khi bảng GV tự kết thúc
  // phiên (sau hạn +0,3s). HS vẫn bấm "Quay lại sửa bài" để sửa tiếp; lần tự
  // nộp lúc hết giờ bên dưới sẽ lưu bản sửa cuối. Chỉ chạy với phiên có hạn
  // (remaining = 0 với phiên không hạn hoặc đã kết thúc nên không chạm tới).
  useEffect(() => {
    if (!identityLoaded || submitted || !selectedId || !running) return
    if (earlyAutoSubmitted.current) return
    if (!session.ends_at || remaining <= 0 || remaining > 30) return
    if (isRichTextEmpty(text) && !staged.length) return
    earlyAutoSubmitted.current = true
    handleSubmit(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining, identityLoaded, selectedId, staged.length, submitted, text])

  useEffect(() => {
    if (!identityLoaded || !ended || autoSubmitted.current || submitted || !selectedId) return
    if (isRichTextEmpty(text) && !staged.length) return
    autoSubmitted.current = true
    handleSubmit(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ended, identityLoaded, selectedId, staged.length, submitted, text])

  if (submitted) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-6">
        <Card className="max-w-md w-full p-8 text-center space-y-4 float-card">
          <CheckCircle2 className="w-16 h-16 text-primary mx-auto" />
          <h2 className="font-heading text-2xl font-bold">Đã nộp bài!</h2>
          <p className="text-muted-foreground text-pretty">
            {staged.length > 1 ? `${staged.length} tệp` : "Bài của bạn"} đã gửi đến giáo viên.
          </p>
          <div className="flex flex-col gap-2">
            <Button variant="outline" className="w-full" onClick={() => setSubmitted(false)}>
              Quay lại sửa bài
            </Button>
            {resultsShared && (
              <Button asChild className="w-full gap-2">
                <Link href={`/c/${shareToken}/session/${session.id}/results`}>
                  <Sparkles className="size-4" />
                  Xem kết quả của em
                </Link>
              </Button>
            )}
          </div>
        </Card>
      </div>
    )
  }

  const returnHrefSafe =
    typeof window !== "undefined" ? `/c/${window.location.pathname.split("/")[2]}` : "/"

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b bg-card sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <Button asChild size="icon" variant="ghost">
            <Link href={returnHrefSafe}>
              <ArrowLeft className="w-5 h-5" />
            </Link>
          </Button>
          <div className="flex-1 min-w-0">
            <p className="text-xs text-muted-foreground truncate">{className}</p>
            <h1 className="font-heading font-semibold truncate">{session.title}</h1>
          </div>
          {running && session.ends_at && (
            <div
              className={`font-mono text-2xl font-bold tabular-nums rounded-lg px-2 py-1 ${
                remaining <= 15
                  ? "bg-destructive/10 text-destructive animate-pulse"
                  : "bg-primary/10 text-primary"
              }`}
            >
              {formatDuration(Math.max(0, remaining))}
            </div>
          )}
          {ended && <span className="text-xs bg-muted px-2 py-1 rounded-md">Đã hết giờ</span>}
        </div>
      </header>

      <main className="max-w-3xl mx-auto p-4 space-y-4">
        {resultsShared && (
          <Card className="p-3 flex items-center gap-3 bg-accent/15 border-accent/40">
            <Sparkles className="size-5 text-accent-foreground shrink-0" />
            <div className="flex-1 text-sm">
              <p className="font-semibold">Giáo viên đã chia sẻ kết quả</p>
              <p className="text-xs text-muted-foreground">Xem bài của em kèm điểm và nhận xét của giáo viên.</p>
            </div>
            <Button asChild size="sm" variant="secondary" className="gap-1">
              <Link href={`/c/${shareToken}/session/${session.id}/results`}>
                <Share2 className="size-3.5" />
                Xem
              </Link>
            </Button>
          </Card>
        )}

        {!selectedId && kind === "group" && needsSelfIdentify && (
          <div>
            <h2 className="font-heading font-semibold text-lg mb-2 flex items-center gap-2">
              <User className="w-5 h-5" /> Em là ai?
            </h2>
            <p className="text-sm text-muted-foreground mb-3">
              Chọn tên em trong danh sách lớp. Hệ thống cần biết để gán điểm đúng em khi giáo viên chấm.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-[60vh] overflow-y-auto">
              {students
                .slice()
                .sort((a, b) => (a.slot_number ?? 0) - (b.slot_number ?? 0))
                .map((st) => (
                  <Button
                    key={st.id}
                    variant="outline"
                    onClick={() => {
                      setSelfStudentId(st.id)
                      if (typeof window !== "undefined") {
                        localStorage.setItem(`tln_self_${session.id}`, st.id)
                      }
                    }}
                    className="h-auto py-3 flex-col items-start gap-0.5"
                  >
                    <span className="text-xs text-muted-foreground">Số {st.slot_number}</span>
                    <span className="font-medium text-sm text-left line-clamp-2">
                      {st.name || "Chưa đặt tên"}
                    </span>
                  </Button>
                ))}
            </div>
          </div>
        )}

        {!selectedId && kind === "group" && !needsSelfIdentify && (
          <div>
            {selfStudentId && (
              <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
                <User className="size-4" />
                <span>
                  Em là:{" "}
                  <strong className="text-foreground">
                    {students.find((s) => s.id === selfStudentId)?.name || "?"}
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelfStudentId(null)
                    if (typeof window !== "undefined") {
                      localStorage.removeItem(`tln_self_${session.id}`)
                    }
                  }}
                  className="text-xs text-primary hover:underline ml-auto"
                >
                  Đổi
                </button>
              </div>
            )}
            <h2 className="font-heading font-semibold text-lg mb-2 flex items-center gap-2">
              <Users className="w-5 h-5" /> Chọn nhóm của bạn
            </h2>
            <p className="text-sm text-muted-foreground mb-3">
              Bấm vào nhóm của mình. Tất cả các bạn trong cùng nhóm chọn cùng một ô.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {groups.map((g) => (
                <Button
                  key={g.id}
                  variant={g.claimed ? "secondary" : "default"}
                  disabled={busy || !running}
                  onClick={() => pickGroup(g.id)}
                  className="h-20 flex-col gap-1"
                >
                  <span className="font-heading font-semibold text-base">{g.label}</span>
                  {g.claimed && <span className="text-xs">Đã có người vào</span>}
                </Button>
              ))}
            </div>
            {!running && (
              <p className="text-sm text-muted-foreground mt-3">Chờ giáo viên bắt đầu phiên.</p>
            )}
          </div>
        )}

        {!selectedId && kind === "individual" && needsSelfIdentifyInd && (
          <div>
            <h2 className="font-heading font-semibold text-lg mb-2 flex items-center gap-2">
              <User className="w-5 h-5" /> Em là ai?
            </h2>
            <p className="text-sm text-muted-foreground mb-3">
              Chọn đúng tên em trong danh sách lớp. Chọn nhầm tên bạn là bài nộp sẽ ghi cho bạn đó —
              chọn sai sẽ phải nhờ giáo viên mở khóa mới chọn lại được.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-[60vh] overflow-y-auto">
              {students
                .slice()
                .sort((a, b) => (a.slot_number ?? 0) - (b.slot_number ?? 0))
                .map((st) => (
                  <Button
                    key={st.id}
                    variant="outline"
                    disabled={busy}
                    onClick={() => identifyStudent(st.id)}
                    className="h-auto py-3 flex-col items-start gap-0.5"
                  >
                    <span className="text-xs text-muted-foreground">Số {st.slot_number}</span>
                    <span className="font-medium text-sm text-left line-clamp-2">
                      {st.name || "Chưa đặt tên"}
                    </span>
                  </Button>
                ))}
            </div>
          </div>
        )}

        {!selectedId && kind === "individual" && !needsSelfIdentifyInd && (
          <div>
            {identityMode && selfStudentId && (
              <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
                <User className="size-4" />
                <span>
                  Em là:{" "}
                  <strong className="text-foreground">
                    {students.find((s) => s.id === selfStudentId)?.name || "?"}
                  </strong>
                </span>
                <span className="text-xs ml-auto">Sai tên? Nhờ giáo viên mở khóa trong danh sách lớp.</span>
              </div>
            )}
            <h2 className="font-heading font-semibold text-lg mb-2 flex items-center gap-2">
              <User className="w-5 h-5" /> Chọn ô của bạn
            </h2>
            <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
              {slots.map((s) => {
                const student = students.find((st) => st.id === s.student_id)
                const isMine = !!selfStudentId && s.student_id === selfStudentId
                const takenByOther = !!s.student_id && !isMine
                const iHaveSlot = !!selfStudentId && slots.some((x) => x.student_id === selfStudentId)
                const blockedEmpty = !s.student_id && iHaveSlot
                return (
                  <Button
                    key={s.id}
                    variant={isMine ? "default" : "secondary"}
                    disabled={busy || !running || takenByOther || blockedEmpty}
                    onClick={() => pickSlot(s.id)}
                    className="h-16 flex-col gap-1 px-1"
                  >
                    <span className="text-xs text-muted-foreground">#{s.slot_number}</span>
                    <span className="text-xs truncate max-w-full">
                      {isMine ? "Ô của em" : (student?.name ?? "Trống")}
                    </span>
                  </Button>
                )
              })}
            </div>
          </div>
        )}

        {kind === "individual" &&
          selfStudentId &&
          session.status !== "idle" &&
          (promptHasText(session.prompt_text) || session.prompt_file) && (
            <Card className="p-4 space-y-2">
              <h2 className="font-heading font-semibold text-lg flex items-center gap-2">
                <BookOpen className="w-5 h-5" aria-hidden="true" /> Đề bài
              </h2>
              <PromptView
                text={session.prompt_text ?? null}
                file={session.prompt_file ?? null}
                source={session.prompt_source ?? null}
                maxHeight="70vh"
              />
            </Card>
          )}

        {selectedId && (
          <div className="space-y-4">
            {!allowPaste && (
              <Card className="p-3 text-xs flex items-center gap-2 bg-accent/15 border-accent/40">
                <Ban className="size-4 shrink-0" aria-hidden="true" />
                <span>
                  Giáo viên không cho phép dán nội dung từ nơi khác. Hãy tự gõ bài hoặc tải tệp lên.
                </span>
              </Card>
            )}

            <Tabs defaultValue="text">
              <TabsList className="w-full">
                <TabsTrigger value="text" className="flex-1">
                  <FileText className="w-4 h-4 mr-2" /> Văn bản
                </TabsTrigger>
                <TabsTrigger value="files" className="flex-1">
                  <Upload className="w-4 h-4 mr-2" /> Tệp / Ảnh
                </TabsTrigger>
              </TabsList>

              <TabsContent value="text" className="space-y-2 mt-4">
                <Label className="text-base">Nội dung bài báo cáo</Label>
                <RichTextEditor
                  value={text}
                  onChange={setText}
                  disabled={!running || busy}
                  allowPaste={allowPaste}
                  placeholder={
                    kind === "group"
                      ? "Gõ nội dung báo cáo của nhóm..."
                      : "Gõ nội dung bài làm của em..."
                  }
                  minHeight="70vh"
                  className="font-sans text-lg leading-relaxed"
                  uploadContext={{ sessionId: session.id, targetId: selectedId }}
                />
                <p className="text-xs text-muted-foreground">
                  Có thể kẻ bảng và chèn ảnh. Chữ được hiển thị cỡ lớn để cả lớp xem rõ khi giáo
                  viên chiếu lên.
                </p>
              </TabsContent>

              <TabsContent value="files" className="space-y-3 mt-4">
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  multiple
                  className="hidden"
                  onChange={(e) => addFiles(e.target.files)}
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(e) => addFiles(e.target.files)}
                />

                {/* Drop zone nổi bật */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragOver(true)
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault()
                    setDragOver(false)
                    if (!running) return
                    addFiles(e.dataTransfer.files)
                  }}
                  className={`rounded-xl border-2 border-dashed transition ${
                    dragOver
                      ? "border-primary bg-primary/10"
                      : "border-border bg-muted/30 hover:bg-muted/50"
                  } p-6 flex flex-col items-center gap-3 text-center`}
                >
                  <div className="size-14 rounded-full bg-primary/15 text-primary grid place-items-center">
                    <Upload className="size-6" />
                  </div>
                  <div>
                    <p className="font-heading font-semibold text-base">
                      Kéo-thả tệp vào đây hoặc chọn bên dưới
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Ảnh (JPG/PNG/HEIC), PDF, Word (.docx), PowerPoint (.pptx)
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-2 w-full max-w-sm">
                    <Button
                      variant="default"
                      className="h-14 flex-col gap-0.5"
                      disabled={!running || busy}
                      onClick={() => cameraInputRef.current?.click()}
                    >
                      <Camera className="w-5 h-5" />
                      <span className="text-xs">Chụp ảnh</span>
                    </Button>
                    <Button
                      variant="outline"
                      className="h-14 flex-col gap-0.5"
                      disabled={!running || busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="w-5 h-5" />
                      <span className="text-xs">Word / PPT / PDF / Ảnh</span>
                    </Button>
                  </div>
                </div>

                {staged.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-muted-foreground">
                      {staged.length} tệp đang chờ nộp
                    </p>
                    <ul className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                      {staged.map((s) => (
                        <li
                          key={s.id}
                          className="relative rounded-md border bg-card overflow-hidden aspect-square"
                        >
                          {s.previewUrl ? (
                            <Image
                              src={s.previewUrl || "/placeholder.svg"}
                              alt={s.file.name}
                              fill
                              sizes="(max-width: 640px) 33vw, 25vw"
                              className="object-cover"
                              // blob: URL là preview cục bộ tạm thời, không qua optimize
                              unoptimized
                            />
                          ) : (
                            <div className="absolute inset-0 flex flex-col items-center justify-center p-2 text-center gap-1 bg-muted/40">
                              <div className="text-muted-foreground">{iconFor(s.kind)}</div>
                              <p className="text-[10px] leading-tight line-clamp-2 break-all">
                                {s.file.name}
                              </p>
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => removeStaged(s.id)}
                            className="absolute top-1 right-1 bg-card/90 hover:bg-destructive hover:text-destructive-foreground rounded-full p-0.5 border shadow"
                            aria-label={`Xóa ${s.file.name}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </TabsContent>
            </Tabs>

            <Button
              className="w-full h-14 text-base font-semibold"
              disabled={busy || !running || (isRichTextEmpty(text) && staged.length === 0)}
              onClick={() => handleSubmit(false)}
            >
              <Send className="w-5 h-5 mr-2" />
              {busy
                ? "Đang nộp..."
                : staged.length > 0
                  ? `Nộp bài (${staged.length} tệp)`
                  : "Nộp bài"}
            </Button>
            <p className="text-xs text-center text-muted-foreground">
              Bài của bạn sẽ tự động được nộp khi hết giờ.
            </p>
          </div>
        )}
      </main>
    </div>
  )
}
