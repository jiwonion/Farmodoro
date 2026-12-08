begin;

-- Reading log follow-up to 110:
-- * cover_url: an optional http(s) image link shown as the book's cover.
-- * deleted_at: books are never removed from the database by the app.
--   "Deleting" a book only hides it, and it can be restored at any time.
--   There is no cleanup job; rows only go away with the account itself
--   (auth.users cascade).
alter table public.reading_books add column if not exists cover_url text;
alter table public.reading_books add column if not exists deleted_at timestamptz;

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
      'cover_url', private.farmodoro_decrypt_text(b.cover_url),
      'deleted_at', b.deleted_at,
      'created_at', b.created_at
    ) order by b.created_at desc)
    from public.reading_books b
    where b.user_id = uid
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_my_books() from public, anon;
grant execute on function public.get_my_books() to authenticated;

drop function if exists public.save_my_book(uuid, text, text, text, integer, date, date, text);

create or replace function public.save_my_book(
  p_id uuid,
  p_title text,
  p_author text,
  p_status text,
  p_rating integer,
  p_started_on date,
  p_finished_on date,
  p_memo text,
  p_cover_url text default null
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
  clean_cover text := nullif(btrim(coalesce(p_cover_url, '')), '');
begin
  if uid is null then raise exception 'Authentication required'; end if;
  if p_id is null then raise exception 'Invalid book id'; end if;
  if char_length(clean_title) not between 1 and 200 then raise exception 'Invalid title'; end if;
  if char_length(coalesce(clean_author, '')) > 100 then raise exception 'Invalid author'; end if;
  if char_length(coalesce(clean_memo, '')) > 2000 then raise exception 'Invalid memo'; end if;
  if clean_cover is not null and (char_length(clean_cover) > 2000 or clean_cover !~* '^https?://[^\s]+$') then
    raise exception 'Invalid cover url';
  end if;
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

  insert into public.reading_books (id, user_id, title, author, status, rating, started_on, finished_on, memo, cover_url)
  values (
    p_id, uid,
    private.farmodoro_encrypt_text(clean_title),
    private.farmodoro_encrypt_text(clean_author),
    p_status, p_rating, p_started_on, p_finished_on,
    private.farmodoro_encrypt_text(clean_memo),
    private.farmodoro_encrypt_text(clean_cover)
  )
  on conflict (id) do update
  set title = excluded.title,
      author = excluded.author,
      status = excluded.status,
      rating = excluded.rating,
      started_on = excluded.started_on,
      finished_on = excluded.finished_on,
      memo = excluded.memo,
      cover_url = excluded.cover_url
  where public.reading_books.user_id = uid;
end;
$$;
revoke all on function public.save_my_book(uuid, text, text, text, integer, date, date, text, text) from public, anon;
grant execute on function public.save_my_book(uuid, text, text, text, integer, date, date, text, text) to authenticated;

-- Hide only; the row and everything in it stays.
create or replace function public.delete_my_book(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.reading_books
  set deleted_at = coalesce(deleted_at, now())
  where id = p_id and user_id = auth.uid();
$$;
revoke all on function public.delete_my_book(uuid) from public, anon;
grant execute on function public.delete_my_book(uuid) to authenticated;

create or replace function public.restore_my_book(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.reading_books
  set deleted_at = null
  where id = p_id and user_id = auth.uid();
$$;
revoke all on function public.restore_my_book(uuid) from public, anon;
grant execute on function public.restore_my_book(uuid) to authenticated;

commit;
