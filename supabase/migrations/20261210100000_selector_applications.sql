-- Applications to join the selection team (/selectors/ on the site).
--
-- Same shape as the pass tables: RLS on with no policy at all, so the anon key
-- that is public in /vote/ opens nothing here. The only way in is the
-- `selector-apply` edge function, which runs with the service role, validates
-- every field and mails the office a copy.
--
-- The checks below repeat the function's limits on purpose: if the function is
-- ever bypassed or rewritten, the table still refuses an empty name or a
-- forty-page essay.

create table if not exists public.selector_applications (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  -- Which edition the call was for, so next year's applications do not mix
  -- with this year's.
  edition smallint not null default 2027,
  locale text not null default 'en' check (locale in ('it', 'en', 'fr', 'de')),

  first_name text not null check (char_length(first_name) between 1 and 80),
  last_name text not null check (char_length(last_name) between 1 and 80),
  email text not null check (char_length(email) between 3 and 254 and email = lower(email)),
  -- E.164-ish, as typed: "+41 79 123 45 67". Optional.
  phone text check (phone is null or char_length(phone) between 6 and 32),
  age smallint not null check (age between 14 and 99),
  -- ISO 3166-1 alpha-2 of the country they live in.
  country char(2) not null check (country ~ '^[A-Z]{2}$'),
  -- ISO 639-1 codes ticked in the form, plus whatever they typed in "other".
  languages text[] not null default '{}' check (cardinality(languages) <= 12),
  languages_other text check (languages_other is null or char_length(languages_other) <= 200),
  experience text not null check (char_length(experience) between 1 and 4000),
  availability text not null check (availability in ('half_day', 'one_day', 'two_days', 'three_plus')),
  motivation text not null check (char_length(motivation) between 1 and 4000),
  notes text check (notes is null or char_length(notes) <= 2000),

  -- For the office: new -> test_sent (the review film went out) -> accepted /
  -- declined. Nothing on the site reads it.
  status text not null default 'new' check (status in ('new', 'test_sent', 'accepted', 'declined')),

  constraint selector_applications_some_language
    check (cardinality(languages) > 0 or coalesce(char_length(languages_other), 0) > 0)
);

create index if not exists selector_applications_created_idx
  on public.selector_applications (edition, created_at desc);

alter table public.selector_applications enable row level security;
revoke all on table public.selector_applications from public, anon, authenticated;
grant all on table public.selector_applications to service_role;
