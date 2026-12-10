-- Short-lived photo analysis jobs, consumed by the owner's local computer.
create table public.vigia_photo_jobs (
 id uuid primary key, created_at timestamptz not null default now(),
 image text not null check(length(image)<=11200000),
 lease_id uuid, leased_at timestamptz, result jsonb
);
create table public.vigia_worker (id boolean primary key default true check(id), seen_at timestamptz not null);
alter table public.vigia_photo_jobs enable row level security;
alter table public.vigia_worker enable row level security;
revoke all on public.vigia_photo_jobs, public.vigia_worker from anon, authenticated;
grant all on public.vigia_photo_jobs, public.vigia_worker to service_role;
create function public.vigia_claim_photo_job() returns setof public.vigia_photo_jobs
 language plpgsql security definer set search_path='' as $$
 declare picked uuid;
 begin
   insert into public.vigia_worker(id,seen_at) values(true,now())
     on conflict(id) do update set seen_at=excluded.seen_at;
   delete from public.vigia_photo_jobs where created_at < now()-interval '5 minutes';
   select id into picked from public.vigia_photo_jobs
     where result is null and (leased_at is null or leased_at < now()-interval '60 seconds')
     order by created_at for update skip locked limit 1;
   return query update public.vigia_photo_jobs
     set leased_at=now(), lease_id=gen_random_uuid() where id=picked returning *;
 end;
 $$;
revoke all on function public.vigia_claim_photo_job() from public, anon, authenticated;
grant execute on function public.vigia_claim_photo_job() to service_role;
