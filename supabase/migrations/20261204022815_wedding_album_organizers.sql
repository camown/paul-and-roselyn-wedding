begin;
create table public.wedding_host_emails (
  email text primary key check (email = lower(email)),
  event_id uuid not null references public.wedding_events(id) on delete cascade
);
alter table public.wedding_host_emails enable row level security;
revoke all on public.wedding_host_emails from public, anon, authenticated;
grant select on public.wedding_host_emails to service_role;
create index wedding_host_emails_event_idx on public.wedding_host_emails(event_id);
commit;
