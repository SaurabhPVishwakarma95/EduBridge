create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  role text not null default 'research_associate'
    check (role in ('admin', 'lawyer', 'research_associate')),
  created_at timestamptz not null default now()
);

create table if not exists public.cases (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  case_number text,
  court text,
  description text not null default '',
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.case_members (
  case_id uuid not null references public.cases(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (case_id, user_id)
);

create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.cases(id) on delete cascade,
  filename text not null,
  content_type text not null,
  storage_path text not null unique,
  status text not null default 'processing'
    check (status in ('processing', 'processed', 'failed')),
  uploaded_by uuid not null references auth.users(id),
  summary text not null default '',
  extracted_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.document_chunks (
  id bigserial primary key,
  document_id uuid not null references public.documents(id) on delete cascade,
  case_id uuid not null references public.cases(id) on delete cascade,
  page_number integer not null default 1,
  chunk_index integer not null,
  content text not null,
  embedding extensions.vector(1536) not null
);

create index if not exists document_chunks_case_id_idx
  on public.document_chunks(case_id);
create index if not exists document_chunks_embedding_idx
  on public.document_chunks using hnsw (embedding extensions.vector_cosine_ops);

create table if not exists public.research_queries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  case_id uuid not null references public.cases(id) on delete cascade,
  question text not null,
  answer text not null,
  sources jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'full_name', ''));
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.create_profile_for_new_user();

create or replace function public.match_case_chunks(
  query_embedding extensions.vector(1536),
  match_case uuid,
  match_count integer default 6,
  min_similarity double precision default 0.25
)
returns table (
  chunk_id bigint,
  document_id uuid,
  filename text,
  page_number integer,
  content text,
  similarity double precision
)
language sql
stable
set search_path = public, extensions
as $$
  select c.id, c.document_id, d.filename, c.page_number, c.content,
         1 - (c.embedding OPERATOR(extensions.<=>) query_embedding) as similarity
  from public.document_chunks c
  join public.documents d on d.id = c.document_id
  where c.case_id = match_case
    and d.status = 'processed'
    and 1 - (c.embedding OPERATOR(extensions.<=>) query_embedding) >= min_similarity
  order by c.embedding OPERATOR(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 12);
$$;

revoke all on function public.match_case_chunks(extensions.vector, uuid, integer, double precision)
  from public, anon, authenticated;
grant execute on function public.match_case_chunks(extensions.vector, uuid, integer, double precision)
  to service_role;

alter table public.profiles enable row level security;
alter table public.cases enable row level security;
alter table public.case_members enable row level security;
alter table public.documents enable row level security;
alter table public.document_chunks enable row level security;
alter table public.research_queries enable row level security;

drop policy if exists "Users read own profile" on public.profiles;
create policy "Users read own profile" on public.profiles
  for select to authenticated using (id = auth.uid());
drop policy if exists "Case members read cases" on public.cases;
create policy "Case members read cases" on public.cases
  for select to authenticated using (
    exists (
      select 1 from public.case_members m
      where m.case_id = cases.id and m.user_id = auth.uid()
    )
    or exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.role = 'admin'
    )
  );
drop policy if exists "Members read own membership" on public.case_members;
create policy "Members read own membership" on public.case_members
  for select to authenticated using (user_id = auth.uid());
drop policy if exists "Case members read documents" on public.documents;
create policy "Case members read documents" on public.documents
  for select to authenticated using (
    exists (
      select 1 from public.case_members m
      where m.case_id = documents.case_id and m.user_id = auth.uid()
    )
    or exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.role = 'admin'
    )
  );
drop policy if exists "Case members read chunks" on public.document_chunks;
create policy "Case members read chunks" on public.document_chunks
  for select to authenticated using (
    exists (
      select 1 from public.case_members m
      where m.case_id = document_chunks.case_id and m.user_id = auth.uid()
    )
    or exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.role = 'admin'
    )
  );
drop policy if exists "Users read own research queries" on public.research_queries;
create policy "Users read own research queries" on public.research_queries
  for select to authenticated using (user_id = auth.uid());

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'case-documents',
  'case-documents',
  false,
  20971520,
  array[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
on conflict (id) do update
  set public = false,
      file_size_limit = 20971520,
      allowed_mime_types = excluded.allowed_mime_types;

-- Promote a user to admin after registration by replacing the UUID below.
-- update public.profiles set role = 'admin' where id = 'YOUR_AUTH_USER_UUID';
