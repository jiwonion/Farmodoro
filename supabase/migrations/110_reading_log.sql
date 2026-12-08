begin;

-- Reading log: books a user is reading, has finished, or wants to read.
-- Same shape as other personal content: RLS on, no direct table access,
-- text fields encrypted at rest (019) and only reachable through the RPCs
-- below. Rows go away with the account through the auth.users cascade.
create table if not exists public.reading_books (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null,
  author text,
  status text not null default 'reading',
  rating smallint,
  started_on date,
  finished_on date,
  memo text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint reading_books_status_value check (status in ('reading', 'finished', 'want')),
  constraint reading_books_rating_range check (rating is null or rating between 1 and 5),
  constraint reading_books_date_order check (started_on is null or finished_on is null or finished_on >= started_on)
);

create index if not exists reading_books_user_idx
  on public.reading_books (user_id, created_at desc);

drop trigger if exists reading_books_set_updated_at on public.reading_books;
create trigger reading_books_set_updated_at
  before update on public.reading_books
  for each row execute procedure public.set_row_updated_at();

alter table public.reading_books enable row level security;
revoke all on table public.reading_books from public, anon, authenticated;

create or replace function public.get_my_books()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', b.id,
      'title', private.farmodoro_decrypt_text(b.title),
      'author', private.farmodoro_decrypt_text(b.author),
      'status', b.status,
      'rating', b.rating,
      'started_on', b.started_on,
      'finished_on', b.finished_on,
      'memo', private.farmodoro_decrypt_text(b.memo),
      'created_at', b.created_at
    ) order by b.created_at desc)
    from public.reading_books b
    where b.user_id = uid
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_my_books() from public, anon;
grant execute on function public.get_my_books() to authenticated;

-- A client-generated id makes a retried save after a lost response
-- idempotent; the same call also edits an existing book.
create or replace function public.save_my_book(
  p_id uuid,
  p_title text,
  p_author text,
  p_status text,
  p_rating integer,
  p_started_on date,
  p_finished_on date,
  p_memo text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  clean_title text := btrim(coalesce(p_title, ''));
  clean_author text := nullif(btrim(coalesce(p_author, '')), '');
  clean_memo text := nullif(btrim(coalesce(p_memo, '')), '');
begin
  if uid is null then raise exception 'Authentication required'; end if;
  if p_id is null then raise exception 'Invalid book id'; end if;
  if char_length(clean_title) not between 1 and 200 then raise exception 'Invalid title'; end if;
  if char_length(coalesce(clean_author, '')) > 100 then raise exception 'Invalid author'; end if;
  if char_length(coalesce(clean_memo, '')) > 2000 then raise exception 'Invalid memo'; end if;
  if p_status is null or p_status not in ('reading', 'finished', 'want') then raise exception 'Invalid status'; end if;
  if p_rating is not null and p_rating not between 1 and 5 then raise exception 'Invalid rating'; end if;
  if p_started_on is not null and p_finished_on is not null and p_finished_on < p_started_on then
    raise exception 'Invalid dates';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(uid::text, 110));
  if exists (select 1 from public.reading_books where id = p_id and user_id <> uid) then
    raise exception 'Not found';
  end if;
  if not exists (select 1 from public.reading_books where id = p_id)
    and (select count(*) from public.reading_books where user_id = uid) >= 2000 then
    raise exception 'Too many books';
  end if;

  insert into public.reading_books (id, user_id, title, author, status, rating, started_on, finished_on, memo)
  values (
    p_id, uid,
    private.farmodoro_encrypt_text(clean_title),
    private.farmodoro_encrypt_text(clean_author),
    p_status, p_rating, p_started_on, p_finished_on,
    private.farmodoro_encrypt_text(clean_memo)
  )
  on conflict (id) do update
  set title = excluded.title,
      author = excluded.author,
      status = excluded.status,
      rating = excluded.rating,
      started_on = excluded.started_on,
      finished_on = excluded.finished_on,
      memo = excluded.memo
  where public.reading_books.user_id = uid;
end;
$$;
revoke all on function public.save_my_book(uuid, text, text, text, integer, date, date, text) from public, anon;
grant execute on function public.save_my_book(uuid, text, text, text, integer, date, date, text) to authenticated;

create or replace function public.delete_my_book(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.reading_books where id = p_id and user_id = auth.uid();
$$;
revoke all on function public.delete_my_book(uuid) from public, anon;
grant execute on function public.delete_my_book(uuid) to authenticated;

commit;
