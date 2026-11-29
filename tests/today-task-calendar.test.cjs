const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const today = '2026-11-25';
function harness(extra = {}) {
  const state = { tasks: [
    { id: 'past', scheduledDate: '2026-11-24', status: 'waiting', groupId: 'work' },
    { id: 'today', scheduledDate: today, status: 'waiting', groupId: 'work' },
    { id: 'future', scheduledDate: '2026-11-26', status: 'waiting', groupId: 'work' },
    { id: 'undated', scheduledDate: '', status: 'waiting', groupId: null },
    { id: 'past-archived', scheduledDate: '2026-11-24', status: 'done', archived: true, groupId: 'work' },
    { id: 'undated-archived', scheduledDate: '', status: 'done', archived: true, groupId: null },
  ] };
  const ctx = vm.createContext({ state, selectedTaskDate: null, currentPage: 'today', taskArchiveView: false,
    taskGroupFilter: 'all', toProductivityDateString: () => today, window: {}, ...extra });
  for (const name of ['getTaskViewDate', 'isTaskVisibleOnDate', 'getVisibleTasks']) {
    vm.runInContext(source.match(new RegExp(`function ${name}\\([^]*?^\\}`, 'm'))[0], ctx);
  }
  return ctx;
}
const ids = (ctx, status = 'waiting') => Array.from(ctx.getVisibleTasks(status), task => task.id);

test('Today includes overdue unfinished tasks alongside today and undated tasks, excluding future dates', () => {
  const ctx = harness();
  const before = JSON.stringify(ctx.state);
  assert.deepEqual(ids(ctx), ['past', 'today', 'undated']);
  assert.deepEqual(ids(ctx, 'done'), []);
  assert.equal(JSON.stringify(ctx.state), before, 'showing overdue tasks preserves their scheduled dates');
});

test('overdue tasks disappear when completed and reappear when completion is undone', () => {
  const ctx = harness();
  const task = ctx.state.tasks.find(task => task.id === 'past');
  task.status = 'done';
  assert.deepEqual(ids(ctx), ['today', 'undated']);
  assert.deepEqual(ids(ctx, 'done'), []);
  task.status = 'waiting';
  assert.deepEqual(ids(ctx), ['past', 'today', 'undated']);
  assert.equal(task.scheduledDate, '2026-11-24');
});

test('overdue in-progress and recurring tasks remain actionable while archives stay hidden', () => {
  const ctx = harness();
  ctx.state.tasks.push(
    { id: 'old-in-progress', scheduledDate: '2025-12-31', status: 'in_progress' },
    { id: 'past-recurring', scheduledDate: '2026-11-23', status: 'waiting', recurrenceId: 'daily' },
    { id: 'past-archived-waiting', scheduledDate: '2026-11-24', status: 'waiting', archived: true },
  );
  assert.deepEqual(ids(ctx), ['past', 'today', 'undated', 'old-in-progress', 'past-recurring']);
});

test('Today group filters include overdue tasks from the selected group', () => {
  const ctx = harness({ taskGroupFilter: 'work' });
  assert.deepEqual(ids(ctx), ['past', 'today']);
  ctx.taskGroupFilter = 'none';
  assert.deepEqual(ids(ctx), ['undated']);
});

test('today summary includes overdue unfinished tasks independently of calendar and group selection', () => {
  const elements = new Map(), progress = new Map();
  const ctx = harness({ currentPage: 'tasks', selectedTaskDate: '2026-11-26', taskGroupFilter: 'none',
    document: { querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, { style: {}, classList: { toggle() {} } });
      return elements.get(selector);
    } },
    isHabitScheduledToday: () => true, isHabitCompleteToday: () => false,
    getHabitProgressRatio: () => 0,
    renderSummaryProgress: (selector, ratio) => progress.set(selector, ratio),
  });
  Object.assign(ctx.state, { habits: [], coins: 0, farmMoney: 0, focusRewardSeconds: 0 });
  ctx.state.tasks.push(
    { id: 'past-done', scheduledDate: '2026-11-24', status: 'done' },
    { id: 'today-done', scheduledDate: today, status: 'done' },
  );
  vm.runInContext(source.match(/function renderSummary\([^]*?^\}/m)[0], ctx);
  ctx.renderSummary();
  assert.equal(elements.get('#todoTotal').textContent, 4);
  assert.equal(elements.get('#todoDone').textContent, 1);
  assert.equal(elements.get('#progressPercent').textContent, '25%');
  assert.equal(progress.get('#stripTaskProgress'), 0.25);
});

test('a past date includes its archived completion without restoring it or undated archives', () => {
  const ctx = harness({ selectedTaskDate: '2026-11-24' });
  const before = JSON.stringify(ctx.state);
  assert.deepEqual(ids(ctx), ['past', 'undated']);
  assert.deepEqual(ids(ctx, 'done'), ['past-archived']);
  assert.equal(JSON.stringify(ctx.state), before);
});

test('future recurrence previews belong to the selected date and never enter saved tasks', () => {
  const calls = [];
  const ctx = harness({ selectedTaskDate: '2026-11-26', window: { TaskPlanner: {
    eventsFor(date) { calls.push(date); return [{ id: 'recurrence:' + date, scheduledDate: date, groupId: 'work', planned: true }]; },
  } } });
  const before = JSON.stringify(ctx.state);
  assert.deepEqual(ids(ctx), ['future', 'undated', 'recurrence:2026-11-26']);
  assert.deepEqual(ids(ctx, 'done'), []);
  assert.ok(calls.every(date => date === '2026-11-26'));
  assert.equal(JSON.stringify(ctx.state), before);
});

test('group filters apply equally to selected-date tasks, undated tasks and recurrence previews', () => {
  const ctx = harness({ selectedTaskDate: '2026-11-26', window: { TaskPlanner: {
    eventsFor: date => [{ id: 'planned', scheduledDate: date, groupId: 'work', planned: true }],
  } } });
  ctx.taskGroupFilter = 'work';
  assert.deepEqual(ids(ctx), ['future', 'planned']);
  ctx.taskGroupFilter = 'none';
  assert.deepEqual(ids(ctx), ['undated']);
});

test('the all-tasks menu keeps its archive behavior independently of the Today date', () => {
  const ctx = harness({ currentPage: 'tasks', selectedTaskDate: '2026-11-26' });
  assert.deepEqual(ids(ctx), ['past', 'today', 'future', 'undated']);
  ctx.taskArchiveView = true;
  assert.deepEqual(ids(ctx, 'done'), ['past-archived', 'undated-archived']);
});

test('the default view follows the productivity day while a chosen date stays fixed', () => {
  const ctx = harness();
  assert.equal(ctx.getTaskViewDate(), today);
  ctx.toProductivityDateString = () => '2026-11-26';
  assert.equal(ctx.getTaskViewDate(), '2026-11-26');
  ctx.selectedTaskDate = '2026-11-24';
  assert.equal(ctx.getTaskViewDate(), '2026-11-24');
});
