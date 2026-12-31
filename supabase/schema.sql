-- Run this once in the Supabase SQL editor.
-- One row per user per book; each user can only see and change their own rows.

create table if not exists public.progress (
  user_id       uuid not null references auth.users on delete cascade,
  book_id       text not null,
  title         text,
  track_index   integer not null,
  track_time    double precision not null,
  book_position double precision not null,
  duration      double precision not null,
  finished      boolean not null default false,
  updated_at    bigint not null, -- device clock, milliseconds since 1970
  primary key (user_id, book_id)
);

alter table public.progress enable row level security;

grant select, insert, update, delete on public.progress to authenticated;

drop policy if exists "Users manage their own progress" on public.progress;
create policy "Users manage their own progress"
  on public.progress
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
