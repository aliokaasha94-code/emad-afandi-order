-- Daily Takeaway Order Logs & Prep-Time Tracking
create table if not exists public.order_logs (
  id uuid primary key default gen_random_uuid(),
  order_number text not null,
  customer_name text default '',
  status text not null default 'preparing',
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  done_at timestamptz,
  prep_seconds integer,
  pickup_seconds integer
);

create index if not exists idx_order_logs_created_at on public.order_logs (created_at desc);

alter table public.orders add column if not exists log_id uuid;

alter table public.order_logs enable row level security;

drop policy if exists "public select order_logs" on public.order_logs;
create policy "public select order_logs" on public.order_logs
  for select using (true);

drop policy if exists "public insert order_logs" on public.order_logs;
create policy "public insert order_logs" on public.order_logs
  for insert with check (true);

drop policy if exists "public update order_logs" on public.order_logs;
create policy "public update order_logs" on public.order_logs
  for update using (true) with check (true);
