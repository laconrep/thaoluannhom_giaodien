-- ============================================================
-- KHO LAI B2 + ZROK (07/12/2026)
-- Cờ trạng thái b2_capped + nhật ký chuyển file sang Zrok.
-- Chạy trong Supabase SQL Editor (idempotent). Xem kế hoạch:
-- ~/workspace/your_files/Ke-hoach-kho-lai-B2-Zrok_2026-12-07.md
-- ============================================================

-- Cờ b2_capped: 'true' = B2 đang chạm trần tải 1 GB/ngày, app tự đổi
-- sang ký URL Zrok; 'false' = B2 bình thường. Probe ghi cờ này
-- (app/api/storage/probe). Không dùng cờ bộ nhớ (Vercel nhiều instance).
create table if not exists public.storage_status (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

-- Nhật ký chuyển file B2 -> Zrok (job vòng đời 2 tháng): 1 dòng / file,
-- để đối soát + làm mốc 7 ngày ân hạn trước khi xóa bản B2.
create table if not exists public.storage_move_log (
  id bigint generated always as identity primary key,
  object_key text not null,
  submission_id uuid,
  session_id uuid,
  moved_at timestamptz not null default now(),
  bytes bigint,
  sha256 text,
  status text not null default 'moved',
  note text
);
create index if not exists storage_move_log_key_idx
  on public.storage_move_log (object_key);
create index if not exists storage_move_log_status_idx
  on public.storage_move_log (status, moved_at);

-- Chỉ server (service role) đọc/ghi 2 bảng này; không có policy cho
-- anon/authenticated nên client không tự động vào được.
alter table public.storage_status enable row level security;
alter table public.storage_move_log enable row level security;
