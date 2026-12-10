-- Only the authenticated storage function accesses these tables.
create table public.vigia_reports (
 id bigint generated always as identity primary key,
 created_at timestamptz not null default now(),
 barrio_id text not null, cell_id text not null, lat double precision, lon double precision,
 label text not null, confidence double precision not null, severity text,
 predicted_level text not null, result text not null,
 scenario_extra_rain_mm double precision not null, scenario_month_rain_mm double precision,
 source text not null, photo text not null unique,
 scores text not null default '{}', note text not null default '' check(length(note)<=1000),
 note_updated_at timestamptz
);
create index vigia_reports_recent on public.vigia_reports(created_at, id);
create table public.vigia_gateway_auth (id boolean primary key default true check(id), token_hash text not null);
create table public.vigia_photo_gc (photo text primary key, created_at timestamptz not null default now());
alter table public.vigia_reports enable row level security;
alter table public.vigia_gateway_auth enable row level security;
alter table public.vigia_photo_gc enable row level security;
revoke all on public.vigia_reports, public.vigia_gateway_auth, public.vigia_photo_gc from anon, authenticated;
grant all on public.vigia_reports, public.vigia_gateway_auth, public.vigia_photo_gc to service_role;
grant usage, select on sequence public.vigia_reports_id_seq to service_role;
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
 values ('vigia-report-photos','vigia-report-photos',false,8388608,array['image/jpeg']);
-- Keep failed object removals queued, including across backend restarts.
create function public.vigia_queue_photo_delete() returns trigger language plpgsql
 security definer set search_path = '' as $$
 begin insert into public.vigia_photo_gc(photo) values(old.photo) on conflict do nothing; return old; end;
$$;
revoke all on function public.vigia_queue_photo_delete() from public, anon, authenticated;
create trigger vigia_photo_delete after delete on public.vigia_reports
 for each row execute function public.vigia_queue_photo_delete();
