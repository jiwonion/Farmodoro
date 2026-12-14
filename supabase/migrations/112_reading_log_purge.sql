begin;

-- Reading log follow-up to 111: a book taken off the shelf (deleted_at set)
-- can now also be erased for good. Only already-hidden books can be purged,
-- so a single mistaken click on the shelf never destroys a record.
create or replace function public.purge_my_book(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.reading_books
  where id = p_id and user_id = auth.uid() and deleted_at is not null;
$$;
revoke all on function public.purge_my_book(uuid) from public, anon;
grant execute on function public.purge_my_book(uuid) to authenticated;

commit;
