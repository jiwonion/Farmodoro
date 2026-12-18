// Run manually with Node 22+ and CHROME_PATH (optional on Windows).
// Drives the real app's 독서 page against an in-memory fake of the three
// reading-log RPCs (no network, no account).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { spawn } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const captureRoot = process.env.BOOK_CAPTURE_DIR || path.join(os.tmpdir(), "farmodoro-book-log");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "farmodoro-ui-"));
const chromePath = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const fakeSupabase = `<script>
  window.__books = [];
  window.__rpcCalls = [];
  const fakeClient = {
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    async rpc(name, args) {
      window.__rpcCalls.push(name);
      if (name === 'get_my_books') return { data: JSON.parse(JSON.stringify(window.__books)), error: null };
      if (name === 'save_my_book') {
        const row = { id: args.p_id, title: args.p_title, author: args.p_author, status: args.p_status, rating: args.p_rating,
          started_on: args.p_started_on, finished_on: args.p_finished_on, memo: args.p_memo, cover_url: args.p_cover_url,
          deleted_at: null, created_at: new Date().toISOString() };
        const index = window.__books.findIndex(book => book.id === row.id);
        if (index >= 0) window.__books[index] = { ...window.__books[index], ...row, created_at: window.__books[index].created_at };
        else window.__books.unshift(row);
        return { data: null, error: null };
      }
      // Like migration 111: hiding only sets deleted_at, the row stays.
      if (name === 'delete_my_book' || name === 'restore_my_book') {
        const book = window.__books.find(item => item.id === args.p_id);
        if (book) book.deleted_at = name === 'delete_my_book' ? new Date().toISOString() : null;
        return { data: null, error: null };
      }
      // Like migration 112: only a hidden book can be erased.
      if (name === 'purge_my_book') {
        window.__books = window.__books.filter(item => !(item.id === args.p_id && item.deleted_at));
        return { data: null, error: null };
      }
      return { data: null, error: { code: 'PGRST202' } };
    },
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    removeChannel() {},
  };
  window.supabase = { createClient: () => fakeClient };
</script>`;
const html = fs.readFileSync(path.join(root, "index.html"), "utf8")
  .replace(/<script\b[^>]*src="(?:https:[^"]*|\.\/pwa-register\.js[^"]*)"[^>]*>[\s\S]*?<\/script>/gi, "")
  .replace('<script defer src="./supabase-config.js', `${fakeSupabase}\n    <script defer src="./supabase-config.js`);
const server = http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  const file = path.resolve(root, "." + pathname);
  if (pathname === "/") { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(html); return; }
  if (!file.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
  try {
    response.setHeader("Content-Type", file.endsWith(".css") ? "text/css" : file.endsWith(".js") ? "text/javascript" : file.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream");
    response.end(fs.readFileSync(file));
  } catch { response.writeHead(404).end(); }
});
let chrome;
let ws;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  assert.ok(html.includes("window.supabase = { createClient"), "fake Supabase client was not injected");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-sandbox", "--disable-crash-reporter", "--no-first-run", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank"], { windowsHide: true, stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await pause(50);
  const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(tabs.find((tab) => tab.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  let id = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const next = ++id;
    const timeout = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 10000);
    pending.set(next, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
    });
    ws.send(JSON.stringify({ id: next, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const shot = async (name) => {
    fs.mkdirSync(captureRoot, { recursive: true });
    const { data } = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(path.join(captureRoot, name), Buffer.from(data, "base64"));
  };
  await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await call("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
  for (let i = 0; i < 100 && !(await evaluate('document.readyState === "complete" && !!window.BookLog')); i++) await pause(50);
  await evaluate(`
    document.documentElement.className = "";
    document.body.classList.remove("auth-gated");
    document.querySelector("#authGate").hidden = true;
    document.querySelector(".auth-boot")?.remove();
    activeAuthUser = { id: "reader-1" };
    location.hash = "#books";
    true`);
  await pause(300);
  await evaluate("window.BookLog.load(activeAuthUser, { force: true })");
  await pause(100);

  assert.equal(await evaluate("document.querySelector('#booksPage').classList.contains('active')"), true, "books page is not shown");
  assert.equal(await evaluate("document.querySelector('.page-subnav:not([hidden]) [data-page=\"books\"]').classList.contains('active')"), true, "books tab is not active");
  assert.equal(await evaluate("document.querySelector('.main-nav [data-page=\"habits\"]').classList.contains('active')"), true, "records menu is not active");
  assert.equal(await evaluate("document.querySelectorAll('.bookshelf').length"), 3, "three empty shelves");
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book').length"), 0);
  const origin = `http://127.0.0.1:${server.address().port}`;

  // Add a finished book with rating and memo (no cover -> spine).
  await evaluate("document.querySelector('[data-book-add]').click()");
  await evaluate(`(() => {
    const form = document.querySelector('#bookForm');
    form.title.value = '데미안';
    form.author.value = '헤르만 헤세';
    form.status.value = 'finished';
    form.status.dispatchEvent(new Event('change', { bubbles: true }));
    form.started_on.value = '2026-11-20';
    form.querySelector('[name="rating"][value="4"]').checked = true;
    form.memo.value = '새는 알에서 나오려고 투쟁한다.';
    return true; })()`);
  assert.equal(await evaluate("document.querySelector('[data-book-finished-field]').hidden"), false, "finished date field stays hidden");
  await shot("book-form.png");
  await evaluate("document.querySelector('#bookForm').requestSubmit()");
  await pause(200);
  const saved = await evaluate("window.__books[0]");
  assert.equal(saved.title, "데미안");
  assert.equal(saved.status, "finished");
  assert.equal(saved.rating, 4);
  assert.ok(saved.finished_on, "finished_on defaults to today");
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book.shelf-spine').length"), 1, "book without cover shows as a spine");
  assert.match(await evaluate("document.querySelector('.bookshelf[aria-label=\"다 읽은 책\"]').textContent"), /데미안/);

  // Add a reading book with a working cover and a want-to-read with a broken cover.
  await evaluate("document.querySelector('[data-book-add]').click()");
  await evaluate(`(() => { const f = document.querySelector('#bookForm'); f.title.value = '행복은 멀리 있다'; f.author.value = '저작운동';
    f.cover_url.value = '${origin}/assets/icons/pixel-clock-192.png'; f.cover_url.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await pause(200);
  assert.equal(await evaluate("!!document.querySelector('#bookForm [data-book-form-preview]')"), true, "cover preview shows while typing");
  await evaluate("document.querySelector('#bookForm').requestSubmit()");
  await pause(300);
  assert.equal(await evaluate("window.__books[0].cover_url"), `${origin}/assets/icons/pixel-clock-192.png`);
  await evaluate("document.querySelector('[data-book-add]').click()");
  await evaluate(`(() => { const f = document.querySelector('#bookForm'); f.title.value = '코스모스'; f.status.value = 'want';
    f.status.dispatchEvent(new Event('change', { bubbles: true })); f.cover_url.value = '${origin}/missing-cover.png'; f.requestSubmit(); return true; })()`);
  await pause(400);
  assert.equal(await evaluate("window.__books.find(b => b.title === '코스모스').started_on"), null, "want-to-read keeps no start date");
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book').length"), 3);
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book.shelf-cover').length"), 1, "only the working cover is shown face-out");
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book.shelf-spine').length"), 2, "broken cover falls back to a spine");

  // Reject a non-http cover link on the client.
  await evaluate("document.querySelector('[data-book-add]').click()");
  await evaluate("(() => { const f = document.querySelector('#bookForm'); f.title.value = 'x'; f.cover_url.value = 'javascript:alert(1)'; f.requestSubmit(); return true; })()");
  await pause(100);
  assert.equal(await evaluate("window.__books.length"), 3, "non-http cover link is not saved");

  // A background reload while the form is open must not wipe what's typed.
  await evaluate("document.querySelector('#bookForm').title.value = '작성 중'");
  await evaluate("window.BookLog.load(activeAuthUser, { force: true })");
  assert.equal(await evaluate("document.querySelector('#bookForm').title.value"), "작성 중");
  await evaluate("document.querySelector('[data-book-cancel]').click()");
  await shot("book-shelf.png");

  // Open the detail, check it, edit from there.
  const demianId = await evaluate("window.__books.find(b => b.title === '데미안').id");
  await evaluate(`document.querySelector('[data-book-open="${demianId}"]').click()`);
  assert.equal(await evaluate("document.querySelector('.book-detail h2').textContent"), "데미안");
  assert.equal(await evaluate("document.querySelector('.book-detail .book-stars').textContent"), "★★★★☆");
  await shot("book-detail.png");
  await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  assert.equal(await evaluate("!!document.querySelector('.book-detail')"), false, "Escape closes detail");
  const cosmosId = await evaluate("window.__books.find(b => b.title === '코스모스').id");
  await evaluate(`document.querySelector('[data-book-open="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-edit="${cosmosId}"]').click()`);
  assert.equal(await evaluate("document.querySelector('#bookForm').title.value"), "코스모스");
  await evaluate("(() => { const f = document.querySelector('#bookForm'); f.author.value = '칼 세이건'; f.status.value = 'reading'; f.cover_url.value = ''; f.requestSubmit(); return true; })()");
  await pause(200);
  assert.equal(await evaluate("window.__books.length"), 3, "editing must not duplicate");
  assert.equal(await evaluate(`window.__books.find(b => b.id === '${cosmosId}').author`), "칼 세이건");

  // Removing only hides the book; it can be put back.
  await evaluate(`document.querySelector('[data-book-open="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-remove="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-remove-confirm="${cosmosId}"]').click()`);
  await pause(200);
  assert.equal(await evaluate("window.__books.length"), 3, "the record is kept");
  assert.ok(await evaluate(`window.__books.find(b => b.id === '${cosmosId}').deleted_at`), "the record is only hidden");
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book').length"), 2);
  assert.match(await evaluate("document.querySelector('.book-hidden-list summary').textContent"), /1권/);
  await evaluate(`document.querySelector('[data-book-restore="${cosmosId}"]').click()`);
  await pause(200);
  assert.equal(await evaluate(`window.__books.find(b => b.id === '${cosmosId}').deleted_at`), null);
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book').length"), 3);

  // A hidden book can be erased for good, after a confirm step.
  await evaluate(`document.querySelector('[data-book-open="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-remove="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-remove-confirm="${cosmosId}"]').click()`);
  await pause(200);
  await evaluate("document.querySelector('.book-hidden-list').open = true");
  await evaluate(`document.querySelector('[data-book-purge="${cosmosId}"]').click()`);
  assert.equal(await evaluate("document.querySelector('.book-hidden-list').open"), true, "the list stays open while confirming");
  await shot("book-purge-confirm.png");
  await evaluate("document.querySelector('[data-book-purge-cancel]').click()");
  assert.equal(await evaluate("window.__books.length"), 3, "cancel keeps the record");
  await evaluate(`document.querySelector('[data-book-purge="${cosmosId}"]').click()`);
  await evaluate(`document.querySelector('[data-book-purge-confirm="${cosmosId}"]').click()`);
  await pause(200);
  assert.equal(await evaluate("window.__books.length"), 2, "purge erases the record");
  assert.equal(await evaluate("!!document.querySelector('.book-hidden-list')"), false);
  assert.equal(await evaluate("document.querySelectorAll('.shelf-book').length"), 2);

  // The finish date shows on the calendar.
  const finishedOn = await evaluate("window.__books.find(b => b.title === '데미안').finished_on");
  await evaluate("location.hash = '#calendar'");
  await pause(300);
  assert.match(await evaluate(`document.querySelector('[data-calendar-date="${finishedOn}"]').textContent`), /📖 데미안/);
  await evaluate(`document.querySelector('[data-calendar-date="${finishedOn}"]').click()`);
  assert.match(await evaluate("document.querySelector('.calendar-day-detail').textContent"), /데미안.*다 읽음/s);
  await shot("book-calendar.png");
  await evaluate("location.hash = '#books'");
  await pause(300);

  // Mobile layout: nothing overflows horizontally.
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await pause(200);
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true, "mobile page overflows");
  await shot("book-mobile.png");
  assert.deepEqual(exceptions, []);
  console.log(`book log UI smoke passed; screenshots in ${captureRoot}`);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  ws?.close(); chrome?.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
});
