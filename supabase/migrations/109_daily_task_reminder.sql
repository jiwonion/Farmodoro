begin;

-- 22:00 Korea time: users who turned on push notifications get one reminder
-- when today's to-do list still has unfinished tasks. The reminder is queued
-- server-side into scheduled_push_notifications (063) and delivered by the
-- existing minutely dispatch-scheduled-push tick, so it arrives even when
-- the app is closed. Clients still cannot queue this kind themselves:
-- schedule_my_push_notification (089) only accepts 'timer_end'.
alter table public.scheduled_push_notifications
  drop constraint if exists scheduled_push_notifications_kind_value;
alter table public.scheduled_push_notifications
  add constraint scheduled_push_notifications_kind_value
  check (kind in ('timer_end', 'plot_water_ready', 'task_reminder'));

create or replace function private.queue_daily_task_reminders()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := public.productivity_today();
  queued integer;
  -- One line per day, rotating by date so consecutive nights differ.
  -- {n} becomes the number of unfinished tasks.
  messages text[] := array[
    '오늘 {n}개의 일이 남았는데 잘 수 있겠어요??',
    '할 일 {n}개가 아직 기다리고 있어요. 이대로 눈 감을 수 있어요?',
    '오늘의 나에게 {n}개의 숙제가 남았어요. 내일의 나한테 미룰 건가요?',
    '{n}개만 더 하면 오늘 완벽한 하루인데… 진짜 그냥 잘 거예요?',
    '이불 속으로 들어가기 전에! 남은 할 일 {n}개, 한 번만 봐줘요.',
    '{n}개의 할 일이 당신을 빤히 쳐다보고 있어요 👀',
    '농장 문 닫기 전 점검 시간! 아직 {n}개가 밭에 남아 있어요.',
    '오늘 하루 수고했어요. 그런데… {n}개 남은 건 알고 있죠?',
    '잠들기 전 마지막 기회! 할 일 {n}개 중 하나라도 끝내볼까요?',
    '내일 아침의 나는 오늘 밤의 나를 원망할까요? 남은 일 {n}개.',
    '{n}개 남았어요. 딱 하나만 끝내고 자면 기분 좋게 잘 수 있어요.',
    '하루가 두 시간 남았어요. 할 일은 {n}개 남았고요. 승부해볼까요?',
    '오늘 할 일 {n}개가 퇴근을 못 하고 있어요. 보내줄 거죠?',
    '양 세기 전에 할 일부터 세볼까요? 하나, 둘… {n}개!',
    '굿나잇 인사하려다 말았어요. 할 일이 {n}개 남아서요 🙂',
    '오늘의 할 일 {n}개: "우리 오늘 안 만나요?"',
    '자려고 누웠죠? 알아요. 근데 {n}개 남았어요. 그냥 알려드리는 거예요~',
    '축하합니다! 오늘도 할 일 {n}개를 내일로 무사히 미루는 데 성공하실 예정입니다 🎉',
    '내일의 나: "어제의 나 뭐 했냐…" (남은 일 {n}개)',
    '이 알림을 무시하면 남은 할 일 {n}개가 꿈에 나옵니다.',
    '오늘 할 일 {n}개 남음. 근데 유튜브는 몇 개 봤어요? 🤔',
    '할 일 {n}개가 서운하대요. 오늘 한 번도 안 쳐다봐줬다고.',
    '"내일 하지 뭐" 이 말 어제도 했던 거 기억나요? 남은 일 {n}개.',
    '양 대신 할 일을 세면 금방 잠들 수 있어요. 1, 2… 아 {n}개나 되네?',
    '혹시 할 일 {n}개 남겨두고 침대에 계신 분? 🙋 손 들어보세요.',
    '할 일 {n}개: 저희 오늘 야근인가요? 아니면 그냥 버려지는 건가요?',
    '폰 내려놓고 자려던 참이었죠? 잠깐만요, {n}개 남았어요 😇',
    '오늘 미룬 {n}개가 내일 할 일이랑 합쳐지면… 생각만 해도 짜릿하죠?',
    '지금 이 알림 보고 "아 맞다" 했으면 {n}개 남은 거 맞아요.',
    '체크리스트가 {n}칸 비어 있어요. 빈칸 보면서 잠이 와요?'
  ];
  message text := messages[1 + ((today - date '2026-01-01') % cardinality(messages) + cardinality(messages)) % cardinality(messages)];
begin
  -- Only the count goes into the message: task titles are stored encrypted
  -- (019), and copying them into this table would leave plaintext at rest.
  with pending as (
    select t.user_id, count(*)::integer as remaining
    from public.tasks t
    where t.status <> 'done'
      and t.archived_at is null
      and (t.scheduled_on is null or t.scheduled_on <= today)
      and exists (select 1 from public.push_subscriptions s where s.user_id = t.user_id)
    group by t.user_id
  )
  insert into public.scheduled_push_notifications (user_id, kind, subject_key, fire_at, title, body)
  select pending.user_id, 'task_reminder', '', now(),
    '남은 할 일 ' || pending.remaining || '개',
    replace(message, '{n}', pending.remaining::text)
  from pending
  on conflict (user_id, kind, subject_key) do update
  set fire_at = excluded.fire_at,
      title = excluded.title,
      body = excluded.body,
      sent_at = null;
  get diagnostics queued = row_count;
  return queued;
end;
$$;
revoke all on function private.queue_daily_task_reminders() from public, anon, authenticated;

-- Runs hourly and checks the hour in Asia/Seoul itself (same approach as the
-- task lifecycle job in 005), so it does not depend on pg_cron's timezone.
create or replace function private.run_daily_task_reminder_tick()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if extract(hour from (now() at time zone 'Asia/Seoul')) = 22 then
    perform private.queue_daily_task_reminders();
  end if;
end;
$$;
revoke all on function private.run_daily_task_reminder_tick() from public, anon, authenticated;

select cron.unschedule(jobid)
from cron.job
where jobname = 'farmodoro-daily-task-reminder';

select cron.schedule(
  'farmodoro-daily-task-reminder',
  '0 * * * *',
  'select private.run_daily_task_reminder_tick();'
);

commit;
