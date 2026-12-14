// "나의 도서관" reading log page (#books). Books live in public.reading_books
// (migrations 110-112) behind get_my_books / save_my_book / delete_my_book /
// restore_my_book / purge_my_book. Titles, authors, memos and cover links are
// encrypted server-side. Taking a book off the shelf only hides it
// (deleted_at); a hidden book can then be erased for good (purge).
(() => {
  const STATUS = { reading: '읽는 중', finished: '다 읽음', want: '읽고 싶음' };
  const SHELVES = [
    ['reading', '읽고 있는 책'],
    ['finished', '다 읽은 책'],
    ['want', '읽고 싶은 책'],
  ];
  let books = [], loadedFor = null, loading = null, unavailable = false;
  let formOpen = false, editingId = null, saving = false, freshForm = false;
  let openId = null, confirmingRemove = false, confirmingPurgeId = null;
  const brokenCovers = new Set();
  const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[ch]));
  const root = () => document.getElementById('bookLogRoot');
  const today = () => (typeof toProductivityDateString === 'function' ? toProductivityDateString() : new Date().toISOString().slice(0, 10));
  const isActive = () => typeof currentPage !== 'undefined' && currentPage === 'books';
  const stars = rating => rating ? '★'.repeat(rating) + '☆'.repeat(5 - rating) : '';
  const formatDate = value => value ? value.replaceAll('-', '. ') : '';
  const visibleBooks = () => books.filter(book => !book.deleted_at);
  const isHttpUrl = value => /^https?:\/\/\S+$/i.test(value || '');
  const coverOf = book => isHttpUrl(book.cover_url) && !brokenCovers.has(book.cover_url) ? book.cover_url : null;

  // Stable per-book look for books without a cover: spine color, height, width.
  function spineStyle(book) {
    let hash = 0;
    for (const ch of String(book.id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const hue = hash % 360, height = 128 + (hash >> 9) % 26;
    const width = Math.min(52, Math.max(34, 26 + Math.round([...(book.title || '')].length * 1.4)));
    return `--spine-hue:${hue};--spine-h:${height}px;--spine-w:${width}px`;
  }

  const sorters = {
    reading: (a, b) => (b.started_on || '').localeCompare(a.started_on || '') || b.created_at.localeCompare(a.created_at),
    finished: (a, b) => (b.finished_on || '').localeCompare(a.finished_on || '') || b.created_at.localeCompare(a.created_at),
    want: (a, b) => b.created_at.localeCompare(a.created_at),
  };

  async function load(user, { force = false } = {}) {
    if (!user || typeof supabaseClient === 'undefined' || !supabaseClient) return;
    if (!force && loadedFor === user.id) return;
    if (loading) return loading;
    loading = (async () => {
      const { data, error } = await supabaseClient.rpc('get_my_books');
      if (activeAuthUser?.id !== user.id) return;
      if (error) {
        if (error.code === 'PGRST202' || error.code === '42883') unavailable = true;
        else showToast('독서 기록 불러오기 실패');
        return;
      }
      unavailable = false;
      books = Array.isArray(data) ? data : [];
      loadedFor = user.id;
    })().catch(() => { showToast('독서 기록 불러오기 실패'); }).finally(() => {
      loading = null;
      render();
      window.TaskPlanner?.render();
    });
    return loading;
  }

  function reset() {
    books = []; loadedFor = null; formOpen = false; editingId = null; openId = null; confirmingRemove = false; confirmingPurgeId = null; unavailable = false;
    brokenCovers.clear();
    render();
  }

  // Books finished on a given day, for the calendar.
  function finishedOn(date) {
    return visibleBooks().filter(book => book.status === 'finished' && book.finished_on === date);
  }

  function formHtml() {
    const book = books.find(item => item.id === editingId) || {};
    const status = book.status || 'reading';
    const cover = isHttpUrl(book.cover_url) ? book.cover_url : '';
    return `
      <form class="book-form" id="bookForm" novalidate>
        <h2>${editingId ? '책 정보 수정' : '책장에 책 꽂기'}</h2>
        <div class="book-form-cover" aria-hidden="true">
          <div class="book-form-cover-frame">${cover ? `<img src="${escape(cover)}" alt="" referrerpolicy="no-referrer" data-book-form-preview />` : '<span>표지</span>'}</div>
        </div>
        <div class="book-form-fields">
          <label class="book-field book-field-wide">제목
            <input name="title" maxlength="200" required autocomplete="off" value="${escape(book.title)}" placeholder="책 제목" />
          </label>
          <label class="book-field">저자
            <input name="author" maxlength="100" autocomplete="off" value="${escape(book.author)}" placeholder="선택" />
          </label>
          <label class="book-field">상태
            <select name="status">${Object.entries(STATUS).map(([value, label]) => `<option value="${value}" ${value === status ? 'selected' : ''}>${label}</option>`).join('')}</select>
          </label>
          <label class="book-field book-field-wide">표지 이미지 링크
            <input type="url" name="cover_url" maxlength="2000" autocomplete="off" inputmode="url" value="${escape(cover)}" placeholder="https://… (선택)" />
          </label>
          <label class="book-field">시작한 날
            <input type="date" name="started_on" value="${escape(book.started_on || (editingId ? '' : today()))}" />
          </label>
          <label class="book-field" data-book-finished-field ${status === 'finished' ? '' : 'hidden'}>다 읽은 날
            <input type="date" name="finished_on" value="${escape(book.finished_on || '')}" />
          </label>
          <fieldset class="book-field book-rating-field book-field-wide" data-book-rating-field ${status === 'finished' ? '' : 'hidden'}>
            <legend>별점</legend>
            <div class="book-rating-input">
              ${[1, 2, 3, 4, 5].map(value => `<label title="${value}점"><input type="radio" name="rating" value="${value}" ${book.rating === value ? 'checked' : ''} /><span aria-hidden="true">★</span><span class="book-sr-only">${value}점</span></label>`).join('')}
              <button type="button" class="book-rating-clear" data-book-rating-clear>지우기</button>
            </div>
          </fieldset>
          <label class="book-field book-field-wide">메모
            <textarea name="memo" maxlength="2000" rows="3" placeholder="인상 깊은 문장, 한줄평 등">${escape(book.memo)}</textarea>
          </label>
          <div class="book-form-actions">
            <button class="secondary-button" type="button" data-book-cancel>취소</button>
            <button class="primary-button compact" type="submit" ${saving ? 'disabled' : ''}>${editingId ? '저장' : '꽂기'}</button>
          </div>
        </div>
      </form>`;
  }

  function shelfBookHtml(book) {
    const cover = coverOf(book);
    const label = `${book.title}${book.author ? `, ${book.author}` : ''} · ${STATUS[book.status] || ''}`;
    if (cover) {
      return `<button type="button" class="shelf-book shelf-cover" data-book-open="${escape(book.id)}" aria-label="${escape(label)}" title="${escape(book.title)}">
        <img src="${escape(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-book-cover-url="${escape(cover)}" />
      </button>`;
    }
    return `<button type="button" class="shelf-book shelf-spine" style="${spineStyle(book)}" data-book-open="${escape(book.id)}" aria-label="${escape(label)}" title="${escape(book.title)}">
      <span class="spine-band" aria-hidden="true"></span>
      <span class="spine-title">${escape(book.title)}</span>
      ${book.author ? `<span class="spine-author">${escape(book.author)}</span>` : ''}
    </button>`;
  }

  function shelfHtml([status, label]) {
    const items = visibleBooks().filter(book => book.status === status).sort(sorters[status]);
    return `
      <section class="bookshelf" aria-label="${label}">
        <header class="bookshelf-label"><h2>${label}</h2><span>${items.length}권</span></header>
        <div class="bookshelf-rows">
          ${items.length ? items.map(shelfBookHtml).join('') : `<p class="bookshelf-empty">${status === 'want' ? '읽고 싶은 책을 꽂아 두세요' : '아직 비어 있어요'}</p>`}
        </div>
      </section>`;
  }

  function detailHtml(book) {
    const cover = coverOf(book);
    const dates = [book.started_on && `${formatDate(book.started_on)} 시작`, book.finished_on && `${formatDate(book.finished_on)} 완독`].filter(Boolean).join(' · ');
    return `
      <div class="book-detail-backdrop" data-book-close></div>
      <section class="book-detail" role="dialog" aria-modal="true" aria-labelledby="bookDetailTitle">
        <button type="button" class="book-detail-close" data-book-close aria-label="닫기">✕</button>
        <div class="book-detail-cover">
          ${cover ? `<img src="${escape(cover)}" alt="" referrerpolicy="no-referrer" data-book-cover-url="${escape(cover)}" />`
            : `<div class="book-detail-plain" style="${spineStyle(book)}"><strong>${escape(book.title)}</strong>${book.author ? `<span>${escape(book.author)}</span>` : ''}</div>`}
        </div>
        <div class="book-detail-body">
          <span class="book-status ${book.status}">${STATUS[book.status] || ''}</span>
          <h2 id="bookDetailTitle">${escape(book.title)}</h2>
          ${book.author ? `<p class="book-author">${escape(book.author)}</p>` : ''}
          ${book.rating ? `<p class="book-stars" aria-label="별점 ${book.rating}점">${stars(book.rating)}</p>` : ''}
          ${dates ? `<p class="book-dates">${dates}</p>` : ''}
          ${book.memo ? `<p class="book-memo">${escape(book.memo)}</p>` : ''}
          <div class="book-detail-actions">
            ${confirmingRemove
              ? `<p class="book-remove-note">책장에서 빼도 기록은 그대로 남아 있고, 언제든 다시 꽂을 수 있어요.</p>
                 <button type="button" class="secondary-button" data-book-remove-cancel>취소</button>
                 <button type="button" class="book-danger" data-book-remove-confirm="${escape(book.id)}">책장에서 빼기</button>`
              : `<button type="button" class="secondary-button" data-book-remove="${escape(book.id)}">책장에서 빼기</button>
                 <button type="button" class="primary-button compact" data-book-edit="${escape(book.id)}">수정</button>`}
          </div>
        </div>
      </section>`;
  }

  function hiddenItemHtml(book) {
    const id = escape(book.id);
    const actions = confirmingPurgeId === book.id
      ? `<p class="book-remove-note">영구 삭제하면 이 책의 기록이 모두 지워지고 되돌릴 수 없어요.</p>
         <button type="button" class="secondary-button" data-book-purge-cancel>취소</button>
         <button type="button" class="book-danger" data-book-purge-confirm="${id}">영구 삭제</button>`
      : `<button type="button" class="secondary-button" data-book-purge="${id}">영구 삭제</button>
         <button type="button" class="secondary-button" data-book-restore="${id}">다시 꽂기</button>`;
    return `<div class="book-hidden-item"><div><strong>${escape(book.title)}</strong>${book.author ? `<small>${escape(book.author)}</small>` : ''}</div>
      <div class="book-hidden-actions">${actions}</div></div>`;
  }

  function render() {
    const container = root();
    if (!container || !isActive()) return;
    if (unavailable) {
      container.innerHTML = '<p class="bookshelf-empty">독서 기록 기능 준비 중이에요.</p>';
      return;
    }
    const shown = visibleBooks(), hidden = books.filter(book => book.deleted_at);
    const year = today().slice(0, 4);
    const finishedThisYear = shown.filter(book => book.status === 'finished' && (book.finished_on || '').startsWith(year)).length;
    const hiddenListOpen = !!container.querySelector('.book-hidden-list')?.open;
    if (confirmingPurgeId && !hidden.some(book => book.id === confirmingPurgeId)) confirmingPurgeId = null;
    const keptForm = formOpen && !freshForm ? container.querySelector('#bookForm') : null;
    const focused = keptForm?.contains(document.activeElement) ? document.activeElement : null;
    freshForm = false;
    const openBook = openId && books.find(book => book.id === openId && !book.deleted_at);
    if (!openBook) { openId = null; confirmingRemove = false; }
    container.innerHTML = `
      <div class="library-head">
        <div class="library-stats">
          <div><strong>${shown.length}</strong><span>책장의 책</span></div>
          <div><strong>${finishedThisYear}</strong><span>${year}년 완독</span></div>
          <div><strong>${shown.filter(book => book.status === 'finished').length}</strong><span>누적 완독</span></div>
        </div>
        ${formOpen ? '' : '<button class="add-button" type="button" data-book-add>+ 책 꽂기</button>'}
      </div>
      ${formOpen ? formHtml() : ''}
      ${loading && !books.length ? '<p class="bookshelf-empty">불러오는 중…</p>' : `<div class="library">${SHELVES.map(shelfHtml).join('')}</div>`}
      ${hidden.length ? `<details class="book-hidden-list"${hiddenListOpen ? ' open' : ''}>
        <summary>책장에서 뺀 책 ${hidden.length}권</summary>
        ${hidden.map(hiddenItemHtml).join('')}
      </details>` : ''}
      ${openBook ? detailHtml(openBook) : ''}`;
    if (keptForm) {
      container.querySelector('#bookForm')?.replaceWith(keptForm);
      focused?.focus({ preventScroll: true });
    }
  }

  function openForm(id = null) {
    formOpen = true; editingId = id; freshForm = true; openId = null; confirmingRemove = false;
    render();
    const form = document.getElementById('bookForm');
    form?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    form?.querySelector('[name="title"]')?.focus({ preventScroll: true });
  }

  function closeForm() {
    formOpen = false; editingId = null;
    render();
  }

  function openDetail(id) {
    openId = id; confirmingRemove = false;
    render();
    document.querySelector('.book-detail-close')?.focus({ preventScroll: true });
  }

  function closeDetail() {
    const id = openId;
    openId = null; confirmingRemove = false;
    render();
    document.querySelector(`[data-book-open="${CSS.escape(id || '')}"]`)?.focus({ preventScroll: true });
  }

  async function submit(form) {
    if (saving || !activeAuthUser) return;
    const values = Object.fromEntries(new FormData(form));
    const title = (values.title || '').trim();
    if (!title) { showToast('제목을 입력해 주세요'); form.querySelector('[name="title"]')?.focus(); return; }
    const coverUrl = (values.cover_url || '').trim();
    if (coverUrl && !isHttpUrl(coverUrl)) { showToast('표지 링크는 http(s)로 시작해야 해요'); form.querySelector('[name="cover_url"]')?.focus(); return; }
    const status = values.status;
    const startedOn = status === 'want' ? null : (values.started_on || null);
    const finishedOn = status === 'finished' ? (values.finished_on || today()) : null;
    if (startedOn && finishedOn && finishedOn < startedOn) { showToast('다 읽은 날이 시작한 날보다 빨라요'); return; }
    const payload = {
      p_id: editingId || crypto.randomUUID(),
      p_title: title,
      p_author: (values.author || '').trim() || null,
      p_status: status,
      p_rating: status === 'finished' && values.rating ? Number(values.rating) : null,
      p_started_on: startedOn,
      p_finished_on: finishedOn,
      p_memo: (values.memo || '').trim() || null,
      p_cover_url: coverUrl || null,
    };
    const userId = activeAuthUser.id;
    saving = true;
    form.querySelector('[type="submit"]').disabled = true;
    try {
      const { error } = await supabaseClient.rpc('save_my_book', payload);
      if (error) throw error;
      if (activeAuthUser?.id !== userId) return;
      brokenCovers.delete(coverUrl);
      showToast(editingId ? '책 정보 수정됨' : '책장에 꽂았어요');
      formOpen = false; editingId = null;
      await load(activeAuthUser, { force: true });
    } catch (error) {
      if (error?.code === 'PGRST202' || error?.code === '42883') { unavailable = true; render(); return; }
      showToast('책 저장 실패');
      const button = document.querySelector('#bookForm [type="submit"]');
      if (button) button.disabled = false;
    } finally {
      saving = false;
    }
  }

  async function setHidden(id, hide) {
    if (!activeAuthUser) return;
    const userId = activeAuthUser.id, book = books.find(item => item.id === id);
    if (!book) return;
    const previous = book.deleted_at;
    book.deleted_at = hide ? new Date().toISOString() : null;
    if (hide) { openId = null; confirmingRemove = false; }
    render();
    window.TaskPlanner?.render();
    try {
      const { error } = await supabaseClient.rpc(hide ? 'delete_my_book' : 'restore_my_book', { p_id: id });
      if (error) throw error;
      if (activeAuthUser?.id === userId) showToast(hide ? '책장에서 뺐어요 · 기록은 남아 있어요' : '다시 꽂았어요');
    } catch {
      if (activeAuthUser?.id !== userId) return;
      book.deleted_at = previous;
      render();
      window.TaskPlanner?.render();
      showToast(hide ? '책 빼기 실패' : '다시 꽂기 실패');
    }
  }

  async function purge(id) {
    if (!activeAuthUser) return;
    const userId = activeAuthUser.id, index = books.findIndex(item => item.id === id);
    if (index < 0 || !books[index].deleted_at) return;
    const [book] = books.splice(index, 1);
    confirmingPurgeId = null;
    render();
    window.TaskPlanner?.render();
    try {
      const { error } = await supabaseClient.rpc('purge_my_book', { p_id: id });
      if (error) throw error;
      if (activeAuthUser?.id === userId) showToast('영구 삭제했어요');
    } catch {
      if (activeAuthUser?.id !== userId) return;
      books.splice(Math.min(index, books.length), 0, book);
      render();
      window.TaskPlanner?.render();
      showToast('영구 삭제 실패');
    }
  }

  document.addEventListener('click', event => {
    const container = event.target.closest('#bookLogRoot');
    if (!container) return;
    const open = event.target.closest('[data-book-open]');
    if (open) { openDetail(open.dataset.bookOpen); return; }
    if (event.target.closest('[data-book-close]')) { closeDetail(); return; }
    if (event.target.closest('[data-book-add]')) { openForm(); return; }
    if (event.target.closest('[data-book-cancel]')) { closeForm(); return; }
    const edit = event.target.closest('[data-book-edit]');
    if (edit) { openForm(edit.dataset.bookEdit); return; }
    if (event.target.closest('[data-book-remove]')) { confirmingRemove = true; render(); return; }
    if (event.target.closest('[data-book-remove-cancel]')) { confirmingRemove = false; render(); return; }
    const confirmRemove = event.target.closest('[data-book-remove-confirm]');
    if (confirmRemove) { void setHidden(confirmRemove.dataset.bookRemoveConfirm, true); return; }
    const purgeAsk = event.target.closest('[data-book-purge]');
    if (purgeAsk) { confirmingPurgeId = purgeAsk.dataset.bookPurge; render(); return; }
    if (event.target.closest('[data-book-purge-cancel]')) { confirmingPurgeId = null; render(); return; }
    const purgeConfirm = event.target.closest('[data-book-purge-confirm]');
    if (purgeConfirm) { void purge(purgeConfirm.dataset.bookPurgeConfirm); return; }
    const restore = event.target.closest('[data-book-restore]');
    if (restore) { void setHidden(restore.dataset.bookRestore, false); return; }
    if (event.target.closest('[data-book-rating-clear]')) {
      container.querySelectorAll('#bookForm [name="rating"]').forEach(input => { input.checked = false; });
    }
  });

  document.addEventListener('change', event => {
    if (event.target.matches('#bookForm [name="status"]')) {
      const form = event.target.form, finished = event.target.value === 'finished';
      form.querySelector('[data-book-finished-field]').hidden = !finished;
      form.querySelector('[data-book-rating-field]').hidden = !finished;
      const finishedInput = form.querySelector('[name="finished_on"]');
      if (finished && !finishedInput.value) finishedInput.value = today();
    }
  });

  // Live cover preview while typing the link.
  document.addEventListener('input', event => {
    if (!event.target.matches('#bookForm [name="cover_url"]')) return;
    const frame = event.target.form.querySelector('.book-form-cover-frame');
    const url = event.target.value.trim();
    frame.innerHTML = isHttpUrl(url) ? `<img src="${escape(url)}" alt="" referrerpolicy="no-referrer" data-book-form-preview />` : '<span>표지</span>';
  });

  // A broken cover link falls back to a plain spine instead of a broken image.
  document.addEventListener('error', event => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.closest('#bookLogRoot')) return;
    if (image.hasAttribute('data-book-form-preview')) {
      image.replaceWith(Object.assign(document.createElement('span'), { textContent: '이미지를 불러올 수 없어요' }));
      return;
    }
    const url = image.dataset.bookCoverUrl;
    if (url && !brokenCovers.has(url)) { brokenCovers.add(url); render(); }
  }, true);

  document.addEventListener('submit', event => {
    if (event.target.id !== 'bookForm') return;
    event.preventDefault();
    void submit(event.target);
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !isActive()) return;
    if (openId) { closeDetail(); return; }
    if (formOpen && event.target.closest?.('#bookForm')) closeForm();
  });

  window.BookLog = { load, render, reset, finishedOn };
})();
