'use strict';

/**
 * AI 공유보드.
 *
 * 판 헤더의 "⇄ 전환 ▸ ✓ AI공유보드" 로 연다. 보이는 것은 **접속한 그 서버의** 프로젝트다.
 *
 * 흐름
 * ----
 *   프로젝트 만들기(이름만) → 할 일 적기 → 작업 시작 →
 *   작업자(Claude)들이 스스로 하나씩 가져가 일하면서
 *     · 알아낸 것은 "Agent 공유보드" 에 쌓고
 *     · 애매한 것은 "Agent 질문" 으로 올리고 다음 일로 넘어가고
 *     · 끝나면 "결과리포트" 를 남긴다
 *   사람은 끝난 일을 확인하고 "완료된 일" 로 보낸다.
 *
 * 칸 여섯
 *   할 일 · 진행중인 일 · 완료된 일 · 결과리포트 · Agent 질문 · Agent 공유보드
 */

window.TodoBoard = (function () {
  const api = window.armux;
  const md = window.Markdown;

  /** 사람이 읽는 시각 — YYYY-MM-DD HH:MM (서버 쪽 board.js 와 같은 꼴) */
  function stamp(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /*
   * 상태로는 '할 일' 이지만, 사람이 방금 답해 준 일은 화면에서 따로 다룬다.
   * (진행중인 일 칸에 '답 보냄' 으로 남는다 — 답하자마자 사라지지 않게)
   */
  const awaitingPickup = (t) => t.status === 'todo' && Boolean(t.answeredAt);

  /** 완료됐지만 사람이 결과리포트를 아직 안 열어 본 것 */
  /** 끝난 작업 (사람이 확인했든 아니든) */
  const isDone = (t) => t.status === 'done' || t.status === 'archived';
  /** 끝났지만 결과리포트를 아직 안 열어 본 것 */
  const unseen = (t) => isDone(t) && !t.seenAt;

  /** 두 경로가 겹치는가 (폴더는 그 아래 전부) — 서버 쪽 pathsClash 와 같은 규칙 */
  function clash(a, b) {
    for (const x of a || []) {
      for (const y of b || []) {
        if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) return true;
      }
    }
    return false;
  }

  /**
   * 이 일이 지금 잠긴 경로 때문에 못 돌고 있는가.
   * 돌려주는 것은 그 경로를 들고 있는 일 — 할 일 줄에 "왜 안 집어 가는지" 를 적으려는 것이다.
   */
  function lockedBy(t, all) {
    if (t.status !== 'todo' || !(t.paths || []).length) return null;
    return (
      (all || []).find(
        (o) => o.id !== t.id && o.status === 'doing' && (o.leaseUntil || 0) > Date.now() && clash(t.paths, o.paths)
      ) || null
    );
  }

  /** 걸린 시간 — HH:MM (하루를 넘으면 시간을 그대로 늘려 적는다) */
  function dur(ms) {
    if (!ms || ms < 0) return '';
    const m = Math.floor(ms / 60000);
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }

  const STATUS_LABEL = {
    todo: '할 일',
    doing: '진행중',
    waiting: '답변 대기',
    blocked: '보류',
    done: '완료',
    archived: '확인함'
  };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function button(label, cls, onClick, title) {
    const b = el('button', cls || 'ex-btn', label);
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function field(labelText, placeholder, rows) {
    const wrap = el('div', 'tb-field');
    if (labelText) wrap.appendChild(el('label', 'tb-label', labelText));
    const input = rows ? el('textarea', 'tb-input tb-area') : el('input', 'tb-input');
    if (rows) input.rows = rows;
    input.placeholder = placeholder || '';
    input.spellcheck = false;
    input.addEventListener('keydown', (e) => e.stopPropagation()); // 앱 단축키로 새지 않게
    wrap.appendChild(input);
    return { el: wrap, input };
  }

  function create(opts) {
    const o = opts || {};
    const tb = {
      view: 'list', // list | new | board
      tab: 'todo', // todo | doing | archived | report | ask | info
      pid: '',
      data: null,
      projects: [],
      openPost: '', // 결과리포트에서 펼쳐 둔 글
      openQ: '', // 질문 칸에서 펼쳐 둔 질문
      onlyAsking: false, // 진행중인 일 칸의 "사용자 결정 필요" 거르개
      selTodo: '', // 진행중인 일 칸에서 고른 일 — 오른쪽은 이 일의 것만 보여 준다
      selDone: '', // 완료된 일 칸에서 고른 일 — 오른쪽에 그 일의 리포트만 띄운다
      onlySay: false, // 현재 진행상황에서 "출력만 모아보기"
      stickBottom: true, // 진행상황을 맨 아래에 붙여 둘지 (사람이 올리면 꺼진다)
      side: 'progress', // 오른쪽 작은 탭: progress | ask
      query: '', // 위쪽 검색칸에 적은 말 (보고 있는 표를 거른다)
      sort: Object.create(null), // 표마다 어느 칸으로 줄을 세웠는지
      drafts: Object.create(null), // 적다 만 글 (되그려도 날아가지 않게)
      postText: Object.create(null), // 한 번 읽은 리포트 본문
      busy: false,
      el: null,
      refresh,
      focus: () => root.focus(),
      dispose
    };

    /* --------------------------------- 뼈대 --------------------------------- */

    const root = el('div', 'todo');
    root.tabIndex = 0;
    const bar = el('div', 'ex-bar');
    const tabs = el('div', 'tb-tabs');
    const body = el('div', 'tb-body');
    const note = el('div', 'tb-note');
    root.append(bar, tabs, body, note);

    const ro = new ResizeObserver(() => {
      const w = root.clientWidth;
      root.classList.toggle('narrow', w < 760);
      root.classList.toggle('very-narrow', w < 520);
    });
    ro.observe(root);

    /*
     * 표를 거르는 검색칸.
     * 되그릴 때마다 새로 만들면 글자를 치는 중에 포커스가 날아간다. 그래서 한 번만
     * 만들어 두고 머리줄에 다시 꽂는다. 글자가 바뀌면 본문만 다시 그린다.
     */
    const searchBox = el('div', 'tb-searchbox');
    const searchInput = el('input', 'tb-search');
    searchInput.placeholder = '검색';
    searchInput.spellcheck = false;
    const clearBtn = el('button', 'tb-search-x', '✕');
    clearBtn.title = '찾기 지우기';
    const syncClear = () => clearBtn.classList.toggle('hidden', !searchInput.value);
    const clearSearch = () => {
      searchInput.value = '';
      tb.query = '';
      syncClear();
      paintBody();
    };
    clearBtn.addEventListener('click', clearSearch);
    searchInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        clearSearch();
      }
    });
    searchInput.addEventListener('input', () => {
      tb.query = searchInput.value;
      syncClear();
      paintBody();
    });
    syncClear();
    searchBox.append(searchInput, clearBtn);

    const say = (msg, bad) => {
      note.textContent = msg || '';
      note.classList.toggle('bad', Boolean(bad));
    };

    /* ------------------------------ 서버에 말 걸기 ------------------------------ */

    async function cmd(name, args, timeout) {
      const t = o.getTarget ? o.getTarget() : null;
      if (!t || !t.sessionId) return { ok: false, message: '이 서버에 아직 접속되지 않았습니다' };
      const a = Object.assign({}, args || {});
      if (tb.pid && a.p === undefined) a.p = tb.pid;
      try {
        return (await api.todo.call(t.sessionId, name, a, timeout)) || { ok: false, message: '답이 없습니다' };
      } catch (e) {
        return { ok: false, message: String((e && e.message) || e) };
      }
    }

    async function run(name, args, timeout) {
      const res = await cmd(name, args, timeout);
      if (!res || res.ok !== true) say((res && (res.message || res.reason)) || '실패했습니다', true);
      return res;
    }

    /* --------------------------------- 되읽기 --------------------------------- */

    let timer = null;
    let disposed = false;

    /*
     * 3초마다 화면을 통째로 다시 그리면 글을 쓰던 칸이 날아가고 목록이 맨 위로 튄다.
     * 그래서 바뀐 것이 있을 때만 다시 그린다.
     */
    function sig(d) {
      if (!d) return '';
      return [
        d.rev,
        (d.posts || []).length,
        (d.questions || []).map((q) => q.id + q.status + q.thread.length).join(','),
        (d.info || []).map((x) => x.id + (x.updatedAt || 0)).join(','),
        d.project && d.project.updatedAt,
        d.runner && d.runner.running ? 1 : 0,
        (d.agents || []).filter((x) => x.alive).length,
        tb.tab,
        tb.openPost,
        tb.openQ,
        tb.onlyAsking ? 1 : 0,
        tb.onlySay ? 1 : 0,
        tb.query,
        tb.selTodo,
        tb.selDone,
        tb.side,
        (tb.data && tb.data.progress ? tb.data.progress.length : 0),
        JSON.stringify(tb.sort)
      ].join('|');
    }
    let lastSig = null;

    async function refresh(force) {
      if (disposed) return;
      if (tb.view === 'list') {
        const res = await cmd('projects', { p: undefined });
        if (res && res.ok) {
          tb.projects = res.items || [];
          tb.root = res.root || '';
          say('');
        } else if (res) say(res.message || '프로젝트 목록을 불러오지 못했습니다', true);
        paint();
        return;
      }
      if (tb.view !== 'board' || !tb.pid) return;
      // 고른 일이 있으면 그 일의 진행상황까지 한 번에 받아 온다 (왕복 하나로)
      const res = await cmd('state', tb.selTodo ? { t: tb.selTodo } : {});
      if (res && res.ok) {
        tb.data = res;
        say('');
      } else if (res) say(res.message || '판을 불러오지 못했습니다', true);
      const s = sig(tb.data);
      if (!force && s === lastSig) return;
      lastSig = s;
      paint();
    }

    function startPolling() {
      stopPolling();
      timer = setInterval(() => {
        if (disposed || tb.busy) return;
        // 가려져 있으면 쉰다 (한 번에 SSH 왕복 하나다)
        if (root.classList.contains('hidden') || root.offsetParent === null) return;
        refresh();
      }, 3000);
    }
    function stopPolling() {
      if (timer) clearInterval(timer);
      timer = null;
    }

    /* ================================ 그리기 ================================ */

    function paint() {
      bar.textContent = '';
      tabs.textContent = '';
      tabs.classList.toggle('hidden', tb.view !== 'board');
      if (tb.view === 'board') paintBoardBar();
      paintBody();
    }

    /** 머리줄은 그대로 두고 본문만 다시 그린다 (검색창의 포커스를 지키려고) */
    function paintBody() {
      const keep = {};
      for (const sel of ['.tb-list-scroll', '.tb-plist']) {
        body.querySelectorAll(sel).forEach((n, i) => {
          keep[sel + i] = n.scrollTop;
        });
      }
      body.textContent = '';
      if (tb.view === 'list') paintList();
      else if (tb.view === 'new') paintNew();
      else if (tb.tab === 'todo') paintTodoTab(tb.data);
      else if (tb.tab === 'doing') paintDoingTab(tb.data);
      else if (tb.tab === 'archived') paintArchivedTab(tb.data);
      else paintInfoTab(tb.data);
      for (const sel of ['.tb-list-scroll', '.tb-plist']) {
        body.querySelectorAll(sel).forEach((n, i) => {
          if (keep[sel + i] !== undefined) n.scrollTop = keep[sel + i];
        });
      }
      stickProgress();
    }

    /*
     * 진행상황은 늘 맨 아래가 보이게 한다 — 새 줄이 들어와도 최근 것이 눈앞에 있어야 한다.
     * 다만 사람이 위로 올려 옛것을 읽고 있으면 따라 내리지 않는다. 다시 바닥까지 내리면
     * 그때부터 또 따라 내린다.
     */
    function stickProgress() {
      const sc = body.querySelector('.tb-col.side .tb-list-scroll');
      if (!sc || !sc.querySelector('.tb-prog')) return;
      if (tb.stickBottom) sc.scrollTop = sc.scrollHeight;
      if (sc.dataset.stickWired) return;
      sc.dataset.stickWired = '1';
      sc.addEventListener('scroll', () => {
        const atBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 24;
        tb.stickBottom = atBottom;
      });
    }

    /* ------------------------------ 찾기 · 줄 세우기 ------------------------------ */

    /*
     * 표마다 어느 칸으로 줄을 세웠는지 따로 기억한다.
     * 기본은 작업시각 내림차순 — 방금 손댄 것이 위로 온다.
     */
    function sortOf(key) {
      if (!tb.sort[key]) tb.sort[key] = { col: 'time', asc: false };
      return tb.sort[key];
    }

    function cmpVal(a, b) {
      if (typeof a === 'number' && typeof b === 'number') return a - b;
      return String(a == null ? '' : a).localeCompare(String(b == null ? '' : b), 'ko');
    }

    function applySort(list, key, getters) {
      const st = sortOf(key);
      const g = getters[st.col];
      if (!g) return list;
      const out = list.slice().sort((x, y) => cmpVal(g(x), g(y)));
      return st.asc ? out : out.reverse();
    }

    /** 검색창에 적은 말이 이 줄 어딘가에 있는가 */
    function hit(...parts) {
      const q = tb.query.trim().toLowerCase();
      if (!q) return true;
      return parts
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q);
    }

    /*
     * 표 칸 너비는 사람이 끌어서 바꾼다. 바꾼 값은 이 PC 에 남겨 두고 다음에도 쓴다.
     * (브라우저 저장소가 막힌 환경에서도 그냥 기본값으로 돌아갈 뿐 깨지지 않게 감싼다)
     */
    const COLW_KEY = 'armux.board.colw';
    let colw = {};
    try {
      colw = JSON.parse(localStorage.getItem(COLW_KEY) || '{}') || {};
    } catch (e) {
      colw = {};
    }
    const saveColw = () => {
      try {
        localStorage.setItem(COLW_KEY, JSON.stringify(colw));
      } catch (e) {
        /* 못 남겨도 이번 판에서는 그대로 쓴다 */
      }
    };

    /** 이 표의 칸 너비를 grid-template-columns 로 (마지막 앞의 늘어나는 칸은 1fr) */
    function colTemplate(key, cols) {
      const mine = colw[key] || {};
      return cols
        .map((c, i) => {
          if (c.grow) return 'minmax(0, 1fr)';
          const w = Number(mine[i]);
          return `${w > 0 ? w : c.w || 100}px`;
        })
        .join(' ');
    }

    /**
     * 표 머리줄. 칸 이름을 누르면 그 칸으로 줄을 세운다(다시 누르면 거꾸로).
     * 칸과 칸 사이를 끌면 너비가 바뀐다.
     *   cols: [{ col, label, w, grow }] — col 이 없으면 단추 칸(이름 없음)
     */
    function thead(key, cols) {
      const st = sortOf(key);
      const head = el('div', 'tb-thead');
      cols.forEach((c, i) => {
        const cell = el('div', 'tb-thcell');
        if (c.col) {
          const b = el('button', `tb-th${st.col === c.col ? ' on' : ''}`);
          b.appendChild(el('span', '', c.label));
          b.appendChild(el('span', 'tb-th-ar', st.col === c.col ? (st.asc ? '▲' : '▼') : ''));
          b.addEventListener('click', () => {
            if (st.col === c.col) st.asc = !st.asc;
            else {
              st.col = c.col;
              st.asc = c.col !== 'time'; // 시각만 기본이 내림차순
            }
            paintBody();
          });
          cell.appendChild(b);
        } else if (c.label) {
          cell.appendChild(el('span', 'tb-th', c.label));
        }
        // 늘어나는 칸은 남는 자리를 먹으므로 그 칸의 오른쪽 경계는 끌지 않는다
        if (!c.grow && i < cols.length - 1) cell.appendChild(grip(key, cols, i));
        head.appendChild(cell);
      });
      return head;
    }

    /** 칸 경계를 끄는 손잡이 */
    function grip(key, cols, i) {
      const g = el('div', 'tb-grip');
      g.title = '끌어서 칸 너비 바꾸기';
      g.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const table = g.closest('.tb-table');
        const start = e.clientX;
        const mine = colw[key] || (colw[key] = {});
        const base = Number(mine[i]) > 0 ? Number(mine[i]) : cols[i].w || 100;
        const move = (ev) => {
          mine[i] = Math.max(44, Math.min(520, base + (ev.clientX - start)));
          if (table) table.style.gridTemplateColumns = colTemplate(key, cols);
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          saveColw();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
      return g;
    }

    /**
     * 머리줄 + 줄들을 담는 표 한 장.
     * 칸 너비를 표 바깥쪽 한 곳에서 정해 머리줄과 줄이 어긋나지 않게 한다.
     */
    function tableBox(key, cols, rows, emptyText) {
      const box = el('div', 'tb-table');
      box.style.gridTemplateColumns = colTemplate(key, cols);
      box.appendChild(thead(key, cols));
      if (!rows.length) box.appendChild(el('div', 'tb-empty-desc', emptyText));
      for (const r of rows) box.appendChild(r);
      return box;
    }

    /* ------------------------------- 프로젝트 목록 ------------------------------- */

    function paintList() {
      bar.textContent = '';
      bar.append(
        button('+ 새 프로젝트', 'ex-btn on', () => {
          tb.view = 'new';
          paint();
        }),
        button('⟳', 'ex-btn', () => refresh(true), '새로고침')
      );
      const where = el('span', 'tb-where', tb.root ? `저장 위치 ${tb.root}` : '');
      where.title = '이 서버에서 프로젝트가 저장되는 곳';
      bar.appendChild(where);

      if (!tb.projects.length) {
        const empty = el('div', 'tb-empty');
        empty.append(
          el('div', 'tb-empty-title', '프로젝트 없음'),
          el('div', 'tb-empty-desc', '프로젝트를 만들어 시작하세요.')
        );
        body.appendChild(empty);
        return;
      }

      const list = el('div', 'tb-plist');
      for (const p of tb.projects) {
        const card = el('button', 'tb-pcard');
        const top = el('div', 'tb-pcard-top');
        top.append(el('span', 'tb-pname', p.name));
        if (p.running) top.appendChild(el('span', 'tb-chip run', '돌고 있음'));
        if (p.asking) top.appendChild(el('span', 'tb-chip ask', `질문 ${p.asking}`));
        card.appendChild(top);
        const c = p.counts || {};
        const line = el('div', 'tb-pcounts');
        const add = (n, label, cls) => {
          if (n) line.appendChild(el('span', `tb-count ${cls || ''}`, `${label} ${n}`));
        };
        add(c.todo + c.blocked, '할 일', 's-todo');
        add(c.doing + c.waiting, '진행중', 's-doing');
        add(c.done, '확인 대기', 's-done');
        add(c.archived, '완료', '');
        if (!p.total) line.appendChild(el('span', 'tb-count', '할 일 없음'));
        card.appendChild(line);
        card.appendChild(el('div', 'tb-pwhen', `마지막 손댄 때 ${stamp(p.updatedAt)}`));
        card.addEventListener('click', () => openProject(p.id));
        list.appendChild(card);
      }
      body.appendChild(list);
    }

    async function openProject(pid) {
      tb.pid = pid;
      tb.data = null;
      tb.tab = 'todo';
      tb.query = '';
      searchInput.value = '';
      syncClear();
      tb.busy = true;
      const res = await cmd('state');
      tb.busy = false;
      if (!res || res.ok !== true) return say((res && res.message) || '프로젝트를 열지 못했습니다', true);
      tb.data = res;
      tb.view = 'board';
      lastSig = sig(res);
      paint();
    }

    /* ------------------------------- 새 프로젝트 ------------------------------- */

    /*
     * 적을 것은 **이름 하나**뿐이다.
     * 이 프로젝트가 무엇이고 어느 경로에 무엇이 있는지는, 작업자가 첫 일을 하면서
     * 알아내 Agent 공유보드에 적는다. 시작을 무겁게 만들지 않는 것이 요점이다.
     */
    function paintNew() {
      bar.textContent = '';
      bar.append(
        button('← 목록', 'ex-btn', () => {
          tb.view = 'list';
          paint();
        })
      );
      bar.appendChild(el('span', 'tb-title', '새 프로젝트'));

      const form = el('div', 'tb-form');
      const name = field('이름', '');
      form.appendChild(name.el);

      const guessed = (o.getCwd && o.getCwd()) || '';
      const pathRow = el('div', 'tb-pathrow');
      const pathLabel = el('span', 'tb-pathtext');
      let cwd = guessed;
      const paintPath = () => {
        pathLabel.textContent = `작업 경로 ${cwd || '(이 서버의 홈)'}`;
      };
      paintPath();
      const pathInput = el('input', 'tb-input');
      pathInput.style.display = 'none';
      pathInput.placeholder = '/root/…';
      pathInput.addEventListener('keydown', (e) => e.stopPropagation());
      const changeBtn = button('바꾸기', 'ex-btn tiny', () => {
        if (pathInput.style.display === 'none') {
          pathInput.value = cwd;
          pathInput.style.display = '';
          pathInput.focus();
          changeBtn.textContent = '정하기';
        } else {
          cwd = pathInput.value.trim();
          pathInput.style.display = 'none';
          changeBtn.textContent = '바꾸기';
          paintPath();
        }
      });
      pathRow.append(pathLabel, changeBtn);
      form.append(pathRow, pathInput);

      const go = button('만들기', 'ex-btn on', async () => {
        const nm = name.input.value.trim();
        if (!nm) return say('이름을 적어 주세요', true);
        if (go.disabled) return; // 두 번 눌러 프로젝트가 둘 생기지 않게
        go.disabled = true;
        tb.busy = true;
        say('만드는 중…');
        const res = await cmd('create', { p: undefined, name: nm, cwd });
        tb.busy = false;
        go.disabled = false;
        if (!res || res.ok !== true) return say((res && res.message) || '만들지 못했습니다', true);
        say('');
        openProject(res.project.id);
      });
      const row = el('div', 'tb-row-end');
      row.appendChild(go);
      form.appendChild(row);

      name.input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          go.click();
        }
      });
      body.appendChild(form);
      setTimeout(() => name.input.focus(), 0);
    }

    /* ------------------------------ 판 — 머리줄과 칸 ------------------------------ */

    function paintBoardBar() {
      const d = tb.data;
      if (!d) return;
      const p = d.project || {};
      const running = Boolean(d.runner && d.runner.running);
      const live = (d.agents || []).filter((x) => x.alive);

      bar.append(
        button('← 목록', 'ex-btn', () => {
          tb.view = 'list';
          tb.pid = '';
          tb.data = null;
          paint();
          refresh(true);
        })
      );
      bar.appendChild(el('span', 'tb-title', p.name || tb.pid));

      /* 작업자 수 — 누르면 누가 무엇을 하고 있는지 펼친다 */
      const who = el('button', 'tb-agents');
      if (live.length) {
        who.append(el('span', 'tb-dot run'), el('span', '', `작업자 ${live.length}명이 일하는 중`));
        who.appendChild(el('span', 'tb-agents-ar', '▾'));
        who.addEventListener('click', () => openAgents(d));
      } else if (running) {
        who.append(el('span', 'tb-dot wait'), el('span', '', '할 일을 기다리는 중'));
      }
      bar.appendChild(who);

      bar.appendChild(searchBox); // 표를 걸러 보는 칸 (늘 같은 물건이라 포커스가 안 날아간다)
      bar.appendChild(
        running
          ? button('■ 작업 멈추기', 'ex-btn stop', async () => {
              const res = await run('stop');
              if (res && res.ok) {
                say('멈췄습니다.');
                refresh(true);
              }
            })
          : button(
              '▶ 작업 시작',
              'ex-btn go',
              async () => {
                const res = await run('start');
                if (res && res.ok) {
                  say('시작했습니다.');
                  refresh(true);
                }
              },
              '할 일이 생기면 작업자를 띄웁니다'
            )
      );
      bar.appendChild(button('⚙', 'ex-btn icon', () => openSettings(), '설정'));
      bar.appendChild(button('⟳', 'ex-btn icon', () => refresh(true), '새로고침'));

      /* ------------------------------- 칸 고르기 ------------------------------- */
      const all = d.todos || [];
      const sentBack = all.filter(awaitingPickup).length; // 답은 갔고 아직 아무도 안 가져간 일
      const c = d.counts || {};
      const asking = (d.questions || []).filter((q) => q.status === 'open').length;
      /*
       * 칸은 넷이다.
       *   진행중인 일 ─ 오른쪽에 Agent 질문이 붙는다 (묻고 답하는 일도 '지금 하는 일' 이다)
       *   완료된 일  ─ 오른쪽에 결과리포트가 붙는다 (끝난 일과 그 보고는 같이 본다)
       */
      const newDone = all.filter(unseen).length; // 아직 안 열어 본 완료 작업
      const defs = [
        ['todo', '할 일', c.todo + c.blocked - sentBack, false, false],
        ['doing', '진행중인 일', c.doing + c.waiting + sentBack, asking > 0, false],
        ['archived', '완료된 일', c.done + c.archived, false, newDone > 0],
        ['info', 'Agent 공유보드', (d.info || []).length, false, false]
      ];
      for (const [key, label, n, hot, bang] of defs) {
        const b = el('button', `tb-tab${tb.tab === key ? ' on' : ''}${hot ? ' hot' : ''}`);
        // 사람이 답해야 할 것이 있으면 노란 물음표, 아직 안 본 결과가 있으면 빨간 느낌표
        if (hot) b.appendChild(el('span', 'tb-qicon', '?'));
        if (bang) b.appendChild(el('span', 'tb-bang', '!'));
        b.appendChild(el('span', '', label));
        if (n) b.appendChild(el('span', 'tb-tab-n', String(n)));
        b.addEventListener('click', () => {
          tb.tab = key;
          paintBody();
          paint();
        });
        tabs.appendChild(b);
      }
    }

    /**
     * 두 쪽을 나란히 놓는 틀 (좁은 판에서는 위아래로 쌓인다).
     * 왼쪽이 주인공이고 오른쪽이 곁딸린 것 — 진행중/질문, 완료/리포트.
     */
    function splitPane(leftTitle, leftNode, leftFoot, rightTitle, rightNode) {
      const wrap = el('div', 'tb-split');
      const mk = (title, node, foot, cls) => {
        const col = el('div', `tb-col ${cls}`);
        const head = el('div', 'tb-colhead');
        if (typeof title === 'string') head.appendChild(el('span', 'tb-colhead-t', title));
        else head.appendChild(title);
        col.appendChild(head);
        const scroll = el('div', 'tb-list-scroll');
        scroll.appendChild(node);
        col.appendChild(scroll);
        if (foot) col.appendChild(foot);
        return col;
      };
      wrap.append(mk(leftTitle, leftNode, leftFoot, 'main'), mk(rightTitle, rightNode, null, 'side'));
      body.appendChild(wrap);
    }

    /** 칸 하나의 틀: 스크롤되는 목록 + (있으면) 아래 입력칸 */
    function pane(listNode, footNode) {
      const wrap = el('div', 'tb-pane');
      const scroll = el('div', 'tb-list-scroll');
      scroll.appendChild(listNode);
      wrap.appendChild(scroll);
      if (footNode) wrap.appendChild(footNode);
      body.appendChild(wrap);
    }

    /** 아래쪽 글 적는 칸 (적다 만 것은 drafts 에 들고 있는다) */
    function composer(key, placeholder, onSend, sendLabel) {
      const wrap = el('div', 'tb-add');
      const input = el('textarea', 'tb-input tb-add-input');
      input.rows = 2;
      input.placeholder = placeholder;
      input.spellcheck = false;
      input.value = tb.drafts[key] || '';
      input.addEventListener('input', () => {
        tb.drafts[key] = input.value;
      });
      const fire = async () => {
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        tb.drafts[key] = '';
        await onSend(text);
      };
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          fire();
        }
      });
      const row = el('div', 'tb-row-end');
      row.appendChild(button(sendLabel || '보내기', 'ex-btn on', fire));
      wrap.append(input, row);
      return wrap;
    }

    /* ------------------------------- 할 일 한 줄 ------------------------------- */

    /*
     * 표의 한 줄 — [상태] [작업명] [작업시각] [단추들].
     * 머리줄(thead)과 같은 칸 나눔을 쓰므로 세로줄이 맞는다.
     */
    function todoRow(t, opt) {
      const o2 = opt || {};
      const suggested = t.origin === 'agent' && t.approved === false;
      const row = el('div', `tb-todo s-${t.status}${o2.cls ? ' ' + o2.cls : ''}${suggested ? ' suggested' : ''}`);

      /*
       * AI 가 스스로 건 제안은 한눈에 갈려야 하고, 사람이 수락해야 비로소 돈다.
       * 그래서 맨 왼쪽에 빨간 AI 딱지와 받기/물리기 두 단추를 둔다.
       */
      if (o2.aiCell) {
        const ai = el('div', 'tb-cell-ai');
        if (suggested) {
          ai.appendChild(el('span', 'tb-ai-mark', 'AI'));
          ai.appendChild(
            button('✓', 'tb-mini ok', async () => {
              const res = await run('approve', { t: t.id });
              if (res && res.ok) {
                say('수락했습니다. 이제 작업자가 가져갑니다.');
                refresh(true);
              }
            }, '수락 — 작업자가 가져갈 수 있게 한다')
          );
          ai.appendChild(
            button('✕', 'tb-mini bad', async () => {
              const okq = await api.util.confirm(`"${t.title}" 제안을 물릴까요?`, '목록에서 사라집니다.', '물리기');
              if (!okq) return;
              const res = await run('del', { t: t.id });
              if (res && res.ok) refresh(true);
            }, '물리기 — 목록에서 지운다')
          );
        }
        row.appendChild(ai);
      }

      const st = el('div', 'tb-cell-st');
      if (o2.mark) st.appendChild(el('span', 'tb-qicon row', '?'));
      if (o2.bang) st.appendChild(el('span', 'tb-bang row', '!'));
      st.appendChild(
        el('span', `tb-badge ${o2.badgeCls || 's-' + t.status}`, o2.statusLabel || STATUS_LABEL[t.status] || t.status)
      );
      row.appendChild(st);

      const mid = el('div', 'tb-todo-mid');
      mid.appendChild(el('div', 'tb-todo-title', t.title));
      if (t.detail) mid.appendChild(el('div', 'tb-todo-detail', t.detail));
      if ((t.paths || []).length) {
        const p = el('div', 'tb-todo-paths');
        p.append(el('span', 'tb-lockmark', '🔒'), el('span', '', t.paths.join(' · ')));
        mid.appendChild(p);
      }
      if (o2.waitPath) {
        mid.appendChild(el('div', 'tb-todo-note', `경로 대기 — "${o2.waitPath.title}" 가 들고 있습니다`));
      }
      if (t.note && (o2.showNote || t.status === 'blocked')) mid.appendChild(el('div', 'tb-todo-note', t.note));
      row.appendChild(mid);

      // 걸린 시간 (진행중이면 지금까지, 끝났으면 처음 집은 때부터 끝난 때까지)
      if (o2.spent !== undefined) row.appendChild(el('div', 'tb-cell-when', o2.spent || ''));
      row.appendChild(el('div', 'tb-cell-when', stamp(o2.time || t.updatedAt || t.createdAt)));

      const right = el('div', 'tb-todo-right');
      for (const b of o2.buttons || []) right.appendChild(b);
      right.appendChild(button('✕', 'ex-btn danger', () => removeTodo(t), '지우기'));
      row.appendChild(right);
      if (o2.onClick) {
        row.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          o2.onClick();
        });
      }
      return row;
    }

    async function removeTodo(t) {
      const okq = await api.util.confirm(`"${t.title}" 을 지울까요?`, '남긴 리포트와 질문은 그대로 있습니다.', '지우기');
      if (!okq) return;
      const res = await run('del', { t: t.id });
      if (res && res.ok) refresh(true);
    }

    /* 표마다 쓰는 칸 묶음. w 는 처음 너비(사람이 끌어 바꾸면 그 값을 기억한다) */
    const COLS_TODO = [
      { label: 'AI 제안', w: 96 },
      { col: 'status', label: '상태', w: 86 },
      { col: 'title', label: '작업명', grow: true },
      { col: 'time', label: '작업시각', w: 124 },
      { w: 210 }
    ];
    const COLS_DOING = [
      { col: 'status', label: '상태', w: 86 },
      { col: 'title', label: '작업명', grow: true },
      { col: 'spent', label: '경과시간', w: 76 },
      { col: 'time', label: '작업시각', w: 124 },
      { w: 150 }
    ];
    const COLS_DONE = [
      { col: 'status', label: '상태', w: 86 },
      { col: 'title', label: '작업명', grow: true },
      { col: 'spent', label: '작업시간', w: 74 },
      { col: 'time', label: '완료시각', w: 124 },
      { w: 200 }
    ];
    const COLS_INFO = [{ col: 'key', label: '제목', grow: true }, { col: 'time', label: '고친 때', w: 124 }, { w: 34 }];
    const TODO_GET = {
      status: (x) => STATUS_LABEL[x.status] || x.status,
      title: (x) => x.title,
      spent: (x) => (x.startedAt ? (x.doneAt || Date.now()) - x.startedAt : 0),
      time: (x) => x.updatedAt || x.createdAt || 0
    };

    /* ------------------------------- 칸: 할 일 ------------------------------- */

    function paintTodoTab(d) {
      const items = (d.todos || []).filter((x) => hit(x.title, x.detail, x.note));
      // 답을 기다리는 일은 '진행중인 일' 칸에서 질문과 나란히 본다
      // 답을 받고 작업자를 기다리는 일은 '진행중인 일' 칸에 남겨 둔다
      const open = applySort(
        items.filter((x) => ['todo', 'blocked'].includes(x.status) && !awaitingPickup(x)),
        'todo',
        TODO_GET
      );


      /*
       * 'AI 제안' 칸은 제안이 하나라도 있을 때만 낸다 — 늘 비어 있는 칸이 자리를
       * 차지하지 않도록. 칸 수가 달라지므로 너비도 따로 기억한다.
       */
      const hasSuggest = open.some((x) => x.approved === false);
      const cols = hasSuggest ? COLS_TODO : COLS_TODO.slice(1);

      const wrap = el('div');
      wrap.appendChild(
        tableBox(
          hasSuggest ? 'todo-ai' : 'todo',
          cols,
          open.map((t) => {
            /*
             * 보류된 일이 "권한 필요: <명령>" 이면 그 자리에서 열어 줄 수 있게 한다.
             * (작업자는 못 쓰는 도구를 만나면 질문을 올리고 이렇게 둔다)
             */
            const needs = /권한\s*필요\s*[:：]\s*(.+)$/.exec(String(t.note || ''));
            const wait = lockedBy(t, d.todos);
            return todoRow(t, {
              aiCell: hasSuggest,
              waitPath: wait,
              statusLabel: wait ? '경로 대기' : undefined,
              badgeCls: wait ? 's-waitpath' : '',
              buttons: [
                ...(t.status === 'blocked' && needs
                  ? [button('허용', 'ex-btn', () => openAllow(needs[1].trim(), t.id))]
                  : []),
                // 아직 아무도 시작하지 않았으니 요청문을 고칠 수 있다
                button('✎', 'ex-btn', () => openEditTodo(t, false), '요청문 수정')
              ]
            });
          }),
          tb.query ? '검색 결과 없음' : '할 일 없음'
        )
      );

      pane(
        wrap,
        composer(
          'todo',
          '할 일 추가',
          async (text) => {
            // 적은 그대로 한 건으로 넣는다 — 제목·상세를 나눠 적게 하지 않는다
            const res = await run('add', { T: text.trim() });
            if (res && res.ok) {
              say('추가했습니다.');
              refresh(true);
            }
          },
          '추가 (Ctrl+Enter)'
        )
      );
    }

    /* --------------------- 칸: 진행중인 일 (오른쪽에 Agent 질문) --------------------- */

    /*
     * '지금 돌고 있는 일' 과 '사람 답을 기다리는 일' 을 한자리에서 본다.
     * 답을 기다리는 줄은 노란 물음표와 노란 바탕으로 눈에 띄게 하고, 누르면
     * 오른쪽 질문 칸이 그 물음으로 열린다.
     */
    function paintDoingTab(d) {
      const qs = d.questions || [];
      const openIds = new Set(qs.filter((q) => q.status === 'open').map((q) => q.todo).filter(Boolean));
      let all = (d.todos || []).filter(
        (x) => x.status === 'doing' || x.status === 'waiting' || awaitingPickup(x)
      );
      all = all.filter((x) => hit(x.title, x.detail, x.note));
      if (tb.onlyAsking) all = all.filter((x) => openIds.has(x.id));
      const items = applySort(all, 'doing', TODO_GET);

      /*
       * 고른 일이 없거나 사라졌으면 하나 골라 둔다 — 오른쪽 칸이 늘 무언가를 보여 주게.
       * 답을 기다리는 일이 있으면 그것부터.
       */
      if (!items.some((x) => x.id === tb.selTodo)) {
        const first = items.find((x) => openIds.has(x.id)) || items[0];
        tb.selTodo = first ? first.id : '';
        tb.openQ = '';
      }
      // 고른 작업에 물음이 있으면 펼쳐 둔다 (닫혀 있으면 한 번 더 눌러야 해서)
      const selQs = qs.filter((q) => q.todo === tb.selTodo);
      if (selQs.length && !selQs.some((q) => q.id === tb.openQ)) {
        const openOne = selQs.find((q) => q.status === 'open') || selQs[selQs.length - 1];
        tb.openQ = openOne.id;
      }

      /* 왼쪽 머리줄: 제목 + "사용자 결정 필요" 거르개 */
      const head = el('div', 'tb-colhead-in');
      head.appendChild(el('span', 'tb-colhead-t', '진행중인 일'));
      const lab = el('label', 'tb-check');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = tb.onlyAsking;
      cb.addEventListener('change', () => {
        tb.onlyAsking = cb.checked;
        paintBody();
      });
      lab.append(cb, el('span', '', '사용자 결정 필요'));
      if (openIds.size) lab.appendChild(el('span', 'tb-tab-n hot', String(openIds.size)));
      head.appendChild(lab);

      /*
       * 작업을 고르면 오른쪽이 그 작업 것으로 바뀐다.
       * 물음이 달려 있으면 **바로 펼쳐** 둔다 — 한 번 더 눌러야 내용이 보이면 번거롭다.
       */
      const pick = (id, side) => {
        const changed = tb.selTodo !== id;
        tb.selTodo = id;
        if (side) tb.side = side;
        if (changed) {
          const mine = qs.filter((q) => q.todo === id);
          const openOne = mine.find((q) => q.status === 'open') || mine[mine.length - 1];
          tb.openQ = openOne ? openOne.id : '';
        }
        paintBody();
        if (changed) refresh(true); // 그 일의 진행상황을 받아 온다
      };

      const live = new Set((d.agents || []).filter((x) => x.alive).map((x) => x.name));
      const rows = items.map((t) => {
        const asking = openIds.has(t.id);
        const sent = !asking && awaitingPickup(t); // 답은 갔고 작업자를 기다리는 중
        /*
         * '진행중' 인데 그 일을 들고 있던 작업자가 살아 있지 않은 경우.
         * (작업 시작을 안 눌렀거나, 중간에 멈춘 것) 임차가 끝나면 할 일로 돌아간다.
         */
        const stalled = t.status === 'doing' && !live.has(t.owner);
        return todoRow(t, {
          cls: `${asking ? 'needs-ask' : sent ? 'sent' : ''}${tb.selTodo === t.id ? ' sel' : ''}`,
          mark: asking,
          statusLabel: asking ? '답변 대기' : sent ? '답 보냄' : stalled ? '멈춤' : '진행중',
          badgeCls: sent ? 's-sent' : stalled ? 's-stalled' : '',
          showNote: asking,
          onClick: () => pick(t.id, asking ? 'ask' : tb.side),
          spent: t.startedAt ? dur(Date.now() - t.startedAt) : '',
          time: sent ? t.answeredAt : t.updatedAt,
          buttons: asking
            ? [button('답변', 'ex-btn on', () => pick(t.id, 'ask'))]
            : sent
              ? [button('대화 보기', 'ex-btn', () => pick(t.id, 'ask'))]
              : []
        });
      });
      const left = tableBox(
        'doing',
        COLS_DOING,
        rows,
        tb.onlyAsking ? '답변할 항목 없음' : tb.query ? '검색 결과 없음' : '진행중인 일 없음'
      );

      /* ---------------- 오른쪽: 고른 일 하나에 대한 것만 ---------------- */
      const sel = items.find((x) => x.id === tb.selTodo) || null;
      const myQs = sel ? qs.filter((q) => q.todo === sel.id) : [];
      const myOpen = myQs.filter((q) => q.status === 'open').length;

      const sideHead = el('div', 'tb-colhead-in tabs');
      const mkSide = (key, label, n, hot, spin) => {
        const b = el('button', `tb-stab${tb.side === key ? ' on' : ''}`);
        // 돌고 있으면 숫자 대신 도는 표시 — 몇 줄인지보다 "지금 움직인다" 가 알고 싶은 것이다
        if (spin) b.appendChild(el('span', 'tb-spin'));
        if (hot) b.appendChild(el('span', 'tb-qicon', '?'));
        b.appendChild(el('span', '', label));
        if (n) b.appendChild(el('span', `tb-tab-n${hot ? ' hot' : ''}`, String(n)));
        b.addEventListener('click', () => {
          tb.side = key;
          paintBody();
        });
        return b;
      };
      const selRunning = Boolean(sel && sel.status === 'doing' && live.has(sel.owner));
      sideHead.append(
        mkSide('progress', '현재 진행상황', 0, false, selRunning),
        mkSide('ask', 'Agent 질문', myQs.length, myOpen > 0, false)
      );

      const right = el('div');
      if (!sel) {
        right.appendChild(el('div', 'tb-empty-desc', '왼쪽에서 작업을 선택하세요.'));
      } else {
        right.appendChild(el('div', 'tb-selhead', sel.title));
        if (tb.side === 'ask') {
          if (!myQs.length) right.appendChild(el('div', 'tb-empty-desc', '질문 없음'));
          for (const q of myQs.slice().reverse()) right.appendChild(questionRow(q, d));
        } else {
          right.appendChild(progressList(d.progress || []));
        }
      }

      splitPane(head, left, null, sideHead, right);
    }

    /* ------------------------------ 현재 진행상황 ------------------------------ */

    const PROG_LABEL = { text: '말', thinking: '생각', tool: '도구', result: '마무리', lock: '잠금' };

    function progressList(all) {
      const wrap = el('div', 'tb-progwrap');

      /* 맨 위에 고정 — 작업자가 사람에게 한 말만 추려 본다 */
      const bar = el('div', 'tb-progbar');
      const only = button(
        '출력만 모아보기',
        `ex-btn${tb.onlySay ? ' on' : ''}`,
        () => {
          tb.onlySay = !tb.onlySay;
          paintBody();
        },
        '작업자가 사람에게 한 말(말·마무리)만 봅니다'
      );
      bar.appendChild(only);
      wrap.appendChild(bar);

      const items = tb.onlySay ? all.filter((m) => m.kind === 'text' || m.kind === 'result') : all;
      const box = el('div', 'tb-prog');
      wrap.appendChild(box);
      if (!items.length) {
        box.appendChild(el('div', 'tb-empty-desc', tb.onlySay ? '남긴 말이 없습니다' : '기록 없음'));
        return wrap;
      }
      for (const m of items) {
        const line = el('div', `tb-prog-item k-${m.kind}`);
        const head = el('div', 'tb-prog-head');
        head.append(
          el('span', `tb-prog-kind k-${m.kind}`, m.kind === 'tool' ? m.tool || '도구' : PROG_LABEL[m.kind] || m.kind),
          el('span', 'tb-cell-when', stamp(m.at))
        );
        line.appendChild(head);
        const txt = el('div', 'tb-prog-text');
        if (m.kind === 'tool') txt.textContent = m.text || '';
        else md.into(txt, String(m.text || ''));
        line.appendChild(txt);
        box.appendChild(line);
      }
      return wrap;
    }

    /* --------------------- 칸: 완료된 일 (오른쪽에 결과리포트) --------------------- */

    /*
     * 아직 결과를 안 열어 본 작업에는 빨간 느낌표를 단다. 한 번 눌러 리포트를 보면
     * 사라진다 — 무엇이 새로 끝났는지 훑기만 해도 알 수 있게.
     * 오른쪽에는 **고른 작업의 리포트만** 띄운다.
     */
    function paintArchivedTab(d) {
      const items = applySort(
        (d.todos || []).filter((x) => isDone(x) && hit(x.title, x.detail)),
        'archived',
        Object.assign({}, TODO_GET, { time: (x) => x.doneAt || x.updatedAt || 0 })
      );
      if (!items.some((x) => x.id === tb.selDone)) {
        const first = items.find(unseen) || items[0];
        tb.selDone = first ? first.id : '';
      }

      const pick = async (t) => {
        tb.selDone = t.id;
        paintBody();
        if (unseen(t)) {
          // 열어 본 것으로 표시하고 보관으로 올린다 — 확인은 누르는 것으로 끝난다
          await cmd('seen', { t: t.id });
          if (t.status === 'done') await cmd('edit', { t: t.id, status: 'archived' });
          refresh(true);
        }
      };

      /* 완료시각으로 줄을 세웠을 때 날짜가 바뀌는 자리에 굵은 선을 넣는다 */
      const byTime = sortOf('archived').col === 'time';
      let lastDay = '';
      const rows = [];
      for (const t of items) {
        const day = stamp(t.doneAt || t.updatedAt).slice(0, 10);
        if (byTime && lastDay && day !== lastDay) rows.push(el('div', 'tb-daysep'));
        lastDay = day;
        rows.push(oneDone(t));
      }
      function oneDone(t) {
        return todoRow(t, {
          cls: `${tb.selDone === t.id ? 'sel' : ''}${unseen(t) ? ' fresh' : ''}`,
          bang: unseen(t),
          statusLabel: unseen(t) ? '확인 전' : '확인함',
          badgeCls: unseen(t) ? 's-fresh' : 's-done',
          spent: t.startedAt && t.doneAt ? dur(t.doneAt - t.startedAt) : '',
          time: t.doneAt || t.updatedAt,
          onClick: () => pick(t),
          buttons: [
            button('다시 걸기', 'ex-btn', () => openEditTodo(t, true), '요청문을 고쳐서 할 일로 되돌립니다')
          ]
        });
      }
      const left = tableBox(
        'archived',
        COLS_DONE,
        rows,
        tb.query ? '검색 결과 없음' : '완료된 일 없음'
      );

      /* 오른쪽: 고른 작업의 리포트만 */
      const sel = items.find((x) => x.id === tb.selDone) || null;
      const right = el('div');
      if (!sel) {
        right.appendChild(el('div', 'tb-empty-desc', '왼쪽에서 작업을 선택하세요.'));
      } else {
        right.appendChild(el('div', 'tb-selhead', sel.title));
        /* 무엇이 몇 줄 바뀌었나 · 이 일만 되돌리기 */
        if (sel.diffstat || sel.commit) {
          const box = el('div', 'tb-change');
          const head = el('div', 'tb-change-h');
          head.appendChild(el('span', 'tb-change-t', '바꾼 것'));
          if (sel.commit) {
            head.appendChild(el('span', 'tb-commit', sel.commit.slice(0, 8)));
            head.appendChild(
              button('코드 되돌리기', 'ex-btn danger', async () => {
                const okq = await api.util.confirm(
                  `"${sel.title}" 이 고친 코드를 되돌릴까요?`,
                  `커밋 ${sel.commit.slice(0, 8)} 하나를 revert 합니다. 깨끗이 안 되면 손대지 않고 까닭을 알려 줍니다.`,
                  '코드 되돌리기'
                );
                if (!okq) return;
                const res = await run('revert', { t: sel.id });
                if (res && res.ok) {
                  say('되돌렸습니다.');
                  refresh(true);
                }
              })
            );
          }
          box.appendChild(head);
          if (sel.diffstat) box.appendChild(el('pre', 'tb-diff', sel.diffstat));
          right.appendChild(box);
        }
        const mine = (d.posts || []).filter((m) => m.todo === sel.id);
        if (!mine.length) right.appendChild(el('div', 'tb-empty-desc', '리포트 없음'));
        for (const m of mine) right.appendChild(postRow(m, true));
      }

      splitPane('완료된 일', left, null, '결과리포트', right);
    }

    /* ---------------------- 결과리포트 한 줄 (완료된 일 칸의 오른쪽) ---------------------- */

    function postRow(m, alwaysOpen) {
      const open = alwaysOpen || tb.openPost === m.id;
      const row = el('div', `tb-post ${open ? 'open' : ''}`);
      const head = el('button', 'tb-post-head');
      head.append(el('span', 'tb-post-title', m.title), el('span', 'tb-cell-when', stamp(m.at)));
      if (!alwaysOpen) {
        head.addEventListener('click', () => {
          tb.openPost = open ? '' : m.id;
          paintBody();
        });
      } else {
        head.disabled = true;
      }
      row.appendChild(head);
      if (open) {
        const box = el('div', 'tb-post-body');
        row.appendChild(box);
        const cached = tb.postText[m.id];
        if (cached !== undefined) md.into(box, cached);
        else {
          box.textContent = '불러오는 중…';
          cmd('read', { i: m.id }).then((res) => {
            if (!res || res.ok !== true || !res.post) {
              box.textContent = (res && res.message) || '읽지 못했습니다';
              return;
            }
            const text = String(res.post.text || '').replace(/^---[\s\S]*?---\n?/, '');
            tb.postText[m.id] = text;
            box.textContent = '';
            md.into(box, text);
          });
        }
      }
      return row;
    }

    /* ----------------------- 질문 한 줄 (진행중인 일 칸의 오른쪽) ----------------------- */

    /*
     * 작업자가 일하다 애매한 것을 만나면 여기로 올린다. 올리는 순간 그 일은
     * '답 기다림' 이 되고 작업자는 다음 일로 넘어간다. 사람이 답하면 그 일이
     * 다시 할 일로 올라오고, 다음 작업자가 **오간 말을 통째로** 받는다.
     */
    function questionRow(q, d) {
      const open = tb.openQ === q.id;
      const row = el('div', `tb-q ${open ? 'open' : ''} ${q.status}`);
      const head = el('button', 'tb-q-head');
      head.append(
        el('span', `tb-qmark ${q.status}`, q.status === 'open' ? '답변 대기' : '답변함'),
        el('span', 'tb-q-title', q.title),
        el('span', 'tb-cell-when', stamp(q.updatedAt || q.at))
      );
      head.addEventListener('click', () => {
        tb.openQ = open ? '' : q.id;
        paintBody();
      });
      row.appendChild(head);
      if (!open) return row;

      const box = el('div', 'tb-q-body');

      // 어느 작업에서 나온 물음인지
      const src = (d.todos || []).find((x) => x.id === q.todo);
      if (src) {
        const o = el('div', 'tb-q-origin');
        o.append(el('div', 'tb-q-origin-h', '작업'));
        o.append(el('div', 'tb-q-origin-t', src.title));
        if (src.detail) o.append(el('div', 'tb-q-origin-d', src.detail));
        box.appendChild(o);
      }

      // 묻는 말 — 본문 소제목보다 먼저 읽히게
      box.appendChild(el('div', 'tb-q-ask', q.title));

      // 오간 말
      const thread = el('div', 'tb-thread');
      for (const m of q.thread || []) {
        const line = el('div', `tb-msg ${m.by === 'me' ? 'me' : 'agent'}`);
        line.appendChild(el('div', 'tb-msg-who', `${m.by === 'me' ? '나' : '작업자'} · ${stamp(m.at)}`));
        const txt = el('div', 'tb-msg-text');
        md.into(txt, String(m.text || ''));
        line.appendChild(txt);
        thread.appendChild(line);
      }
      box.appendChild(thread);

      /*
       * 답하기 — 작업자가 선택지를 줬으면 **눌러서 고른다.**
       * 매번 긴 글을 쓰게 하지 않으려는 것이다. 맨 아래에는 늘 "직접 적기" 가 있어서,
       * 어느 선택지에도 없는 답을 줄 수 있다.
       */
      const sendAnswer = async (args, label) => {
        const res = await run('answer', Object.assign({ i: q.id }, args));
        if (res && res.ok) {
          tb.drafts[`q${q.id}`] = '';
          say(label || '답변을 보냈습니다.');
          refresh(true);
        }
      };

      if (q.status === 'answered') {
        row.appendChild(box);
        return row;
      }

      const opts = Array.isArray(q.options) ? q.options : [];
      const freeKey = `qfree${q.id}`;
      let freeOpen = Boolean(tb.drafts[freeKey]);

      const choices = el('div', 'tb-choices');
      const paintChoices = () => {
        choices.textContent = '';
        for (const op of opts) {
          const b = el('button', 'tb-choice');
          b.appendChild(el('span', 'tb-choice-n', String(op.n)));
          const t = el('span', 'tb-choice-text');
          t.appendChild(el('span', 'tb-choice-label', op.label));
          if (op.detail) t.appendChild(el('span', 'tb-choice-detail', op.detail));
          b.appendChild(t);
          b.addEventListener('click', () => sendAnswer({ c: op.n }, `${op.n}번으로 답변했습니다.`));
          choices.appendChild(b);
        }

        // 맨 마지막 — 직접 적기
        if (!freeOpen) {
          const b = el('button', 'tb-choice free');
          b.appendChild(el('span', 'tb-choice-n', '✎'));
          const t = el('span', 'tb-choice-text');
          t.appendChild(el('span', 'tb-choice-label', '직접 입력'));
          b.appendChild(t);
          b.addEventListener('click', () => {
            freeOpen = true;
            paintChoices();
            const ta = choices.querySelector('textarea');
            if (ta) ta.focus();
          });
          choices.appendChild(b);
          return;
        }

        const ans = el('textarea', 'tb-input tb-area');
        ans.rows = 3;
        ans.placeholder = '직접 입력 (Ctrl+Enter)';
        ans.spellcheck = false;
        ans.value = tb.drafts[freeKey] || '';
        ans.addEventListener('input', () => {
          tb.drafts[freeKey] = ans.value;
        });
        const send = () => {
          const text = ans.value.trim();
          if (!text) return;
          sendAnswer({ b: text });
        };
        ans.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            send();
          }
        });
        choices.appendChild(ans);
        const r2 = el('div', 'tb-row-end');
        if (opts.length) {
          r2.appendChild(
            button('취소', 'ex-btn', () => {
              freeOpen = false;
              tb.drafts[freeKey] = '';
              paintChoices();
            })
          );
        }
        r2.appendChild(button('보내기', 'ex-btn on', send));
        choices.appendChild(r2);
      };
      paintChoices();
      box.appendChild(choices);

      row.appendChild(box);
      return row;
    }

    /* --------------------------- 칸: Agent 공유보드 --------------------------- */

    /*
     * 작업자들끼리 보는 메모장. 사람이 읽어도 되지만, 주인은 작업자다.
     * 같은 제목으로 다시 적으면 덮어쓰므로 메모가 끝없이 늘지 않는다.
     */
    function paintInfoTab(d) {
      const list = el('div');
      const items = applySort((d.info || []).filter((x) => hit(x.key, x.text)), 'info', {
        key: (x) => x.key,
        time: (x) => x.updatedAt || x.at || 0
      });
      const rows = items.map((x) => {
        const card = el('div', 'tb-info');
        const head = el('div', 'tb-info-head');
        head.append(el('span', 'tb-info-key', x.key), el('span', 'tb-cell-when', stamp(x.updatedAt || x.at)));
        head.appendChild(
          button('✕', 'ex-btn danger tiny', async () => {
            const okq = await api.util.confirm(`"${x.key}" 메모를 지울까요?`, '', '지우기');
            if (!okq) return;
            const res = await run('info-del', { k: x.key });
            if (res && res.ok) refresh(true);
          })
        );
        card.appendChild(head);
        const bodyEl = el('div', 'tb-info-text');
        md.into(bodyEl, String(x.text || ''));
        card.appendChild(bodyEl);
        return card;
      });
      /*
       * 메모는 작업자들이 계속 덧쓰기 때문에 내버려 두면 겹치고 길어진다.
       * 쓴 횟수가 차면 AI 가 한 번 추려 다시 쓴다 — 지금 얼마나 찼는지 보이게 하고,
       * 기다리지 않고 바로 시키고 싶을 때를 위해 단추도 둔다.
       */
      const head = el('div', 'tb-colhead-in');
      const wrote = Number(d.infoWrites || 0);
      const every = Number(d.infoEvery || 0);
      const cmp = d.infoCompact || {};
      head.appendChild(
        el(
          'span',
          'tb-colhead-t',
          cmp.status === 'running'
            ? '정리하는 중'
            : every
              ? `정리까지 ${Math.max(0, every - wrote)}번`
              : '메모'
        )
      );
      if (cmp.status === 'done' && cmp.before) {
        head.appendChild(el('span', 'tb-colhead-s', `${cmp.before} → ${cmp.after}`));
      } else if (cmp.status === 'failed' && cmp.message) {
        head.appendChild(el('span', 'tb-colhead-s bad', cmp.message));
      }
      head.appendChild(
        button('지금 정리', 'ex-btn push', async () => {
          const res = await run('info-compact', {});
          if (res && res.ok) {
            say(res.already ? '이미 정리하는 중입니다.' : '정리를 시작했습니다.');
            refresh(true);
          }
        })
      );
      list.appendChild(head);
      list.appendChild(
        tableBox('info', COLS_INFO, rows, tb.query ? '검색 결과 없음' : '내용 없음')
      );

      /* 사람이 직접 적어 두기 — 첫 줄이 제목 */
      const foot = composer(
        'info',
        '첫 줄 제목, 아래 내용',
        async (text) => {
          const lines = text.split('\n');
          const key = lines[0].trim().slice(0, 60);
          const bodyTxt = lines.slice(1).join('\n').trim() || key;
          const res = await run('info-set', { k: key, b: bodyTxt, a: '사람' });
          if (res && res.ok) {
            say(res.replaced ? '덮어썼습니다.' : '저장했습니다.');
            refresh(true);
          }
        },
        '저장'
      );
      pane(list, foot);
    }

    /* ------------------------------ 작업자 보기 ------------------------------ */

    /** 지금 도는 작업자들이 각각 무슨 일을 들고 있는지 */
    function openAgents(d) {
      const back = el('div', 'tb-modal-back');
      const box = el('div', 'tb-modal');
      box.appendChild(el('div', 'tb-modal-title', '지금 도는 작업자'));
      const live = (d.agents || []).filter((x) => x.alive);
      if (!live.length) box.appendChild(el('div', 'tb-empty-desc', '도는 작업자가 없습니다'));
      for (const ag of live) {
        const t = (d.todos || []).find((x) => x.status === 'doing' && x.owner === ag.name);
        const card = el('div', 'tb-agent');
        const head = el('div', 'tb-agent-h');
        head.append(el('span', 'tb-dot run'), el('div', 'tb-agent-t', t ? t.title : '일을 고르는 중'));
        card.appendChild(head);
        if (t) {
          const sub = el('div', 'tb-agent-s');
          if (t.startedAt) sub.appendChild(el('span', '', `이 일에 ${dur(Date.now() - t.startedAt)}`));
          sub.appendChild(el('span', '', `작업자 ${dur(Date.now() - ag.startedAt)} 째`));
          if ((t.paths || []).length) sub.appendChild(el('span', 'tb-agent-p', `🔒 ${t.paths.join(' · ')}`));
          card.appendChild(sub);
          card.appendChild(
            button('진행상황 보기 →', 'ex-btn', () => {
              back.remove();
              tb.tab = 'doing';
              tb.selTodo = t.id;
              tb.side = 'progress';
              paint();
              refresh(true);
            })
          );
        } else {
          card.appendChild(el('div', 'tb-agent-s', `작업자 ${dur(Date.now() - ag.startedAt)} 째`));
        }
        box.appendChild(card);
      }
      const row = el('div', 'tb-row-end');
      row.appendChild(button('닫기', 'ex-btn', () => back.remove()));
      box.appendChild(row);
      back.appendChild(box);
      back.addEventListener('mousedown', (e) => {
        if (e.target === back) back.remove();
      });
      root.appendChild(back);
    }

    /* ------------------------------ 요청문 고치기 ------------------------------ */

    /*
     * 작업의 제목과 상세를 고친다.
     * 완료된 일에서 "되돌리기" 를 누르면 그냥 되돌리지 않고 이 창을 띄운다 —
     * 되돌리는 까닭은 대개 "요청이 모자랐다" 이기 때문이다. 고쳐서 다시 걸게 한다.
     */
    function openEditTodo(t, revert) {
      const back = el('div', 'tb-modal-back');
      const box = el('div', 'tb-modal');
      box.appendChild(el('div', 'tb-modal-title', revert ? '요청문 고쳐서 다시 걸기' : '요청문 수정'));

      const title = field('제목', '');
      title.input.value = t.title || '';
      const detail = field('상세', '', 6);
      detail.input.value = t.detail || '';
      const paths = field('건드릴 경로 — 쉼표로 구분. 비워 두면 작업자가 정합니다', 'trex/backtest/x.py, trex/data/');
      paths.input.value = (t.paths || []).join(', ');
      box.append(title.el, detail.el, paths.el);
      if (revert) box.appendChild(el('div', 'tb-hint', '저장하면 이 작업이 할 일로 돌아갑니다.'));

      const save = async () => {
        const nt = title.input.value.trim();
        if (!nt) return say('제목을 적어 주세요', true);
        const res = await run('edit', {
          t: t.id,
          title: nt,
          detail: detail.input.value,
          paths: paths.input.value,
          ...(revert ? { status: 'todo' } : {})
        });
        back.remove();
        if (res && res.ok) {
          say(revert ? '고쳐서 할 일로 되돌렸습니다.' : '수정했습니다.');
          refresh(true);
        }
      };
      title.input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          save();
        }
      });

      const row = el('div', 'tb-row-end');
      row.append(button('취소', 'ex-btn', () => back.remove()), button('저장', 'ex-btn on', save));
      box.appendChild(row);
      back.appendChild(box);
      back.addEventListener('mousedown', (e) => {
        if (e.target === back) back.remove();
      });
      root.appendChild(back);
      setTimeout(() => title.input.focus(), 0);
    }

    /* --------------------------------- 설정 창 --------------------------------- */

    function openSettings() {
      const d = tb.data;
      if (!d) return;
      const p = d.project || {};
      const back = el('div', 'tb-modal-back');
      const box = el('div', 'tb-modal');
      box.appendChild(el('div', 'tb-modal-title', '프로젝트 설정'));

      const cwdF = field('작업 경로', '/root/…');
      cwdF.input.value = p.cwd || '';
      box.appendChild(cwdF.el);

      const agentsSel = el('select', 'tb-sel');
      for (const n of [1, 2, 3, 4, 6, 8]) {
        const op = el('option', '', `작업자 ${n}명까지 동시에`);
        op.value = String(n);
        if (Number(p.maxAgents) === n) op.selected = true;
        agentsSel.appendChild(op);
      }
      const modeSel = el('select', 'tb-sel');
      for (const [v, label] of [
        ['edits', '파일 고치기는 작업자가 알아서'],
        ['ask', '파일 고치기도 허용한 것만']
      ]) {
        const op = el('option', '', label);
        op.value = v;
        if ((p.editMode || 'edits') === v) op.selected = true;
        modeSel.appendChild(op);
      }
      const row1 = el('div', 'tb-optrow');
      row1.append(agentsSel, modeSel);
      box.appendChild(row1);

      /* 같은 파일을 둘이 열지 못하게 · 일마다 커밋 하나 */
      const flags = el('div', 'tb-flags');
      const mkFlag = (label, on, hint) => {
        const lab = el('label', 'tb-flag');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = on;
        lab.append(cb, el('span', '', label));
        if (hint) lab.appendChild(el('span', 'tb-flag-hint', hint));
        flags.appendChild(lab);
        return cb;
      };
      const lockCb = mkFlag('경로 잠금', p.lockPaths !== false, '같은 파일을 둘이 동시에 못 고치게');
      const commitCb = mkFlag(
        '작업당 커밋 하나',
        Boolean(p.commitPerTask),
        '잠근 경로만 담습니다. 켜야 되돌리기를 쓸 수 있습니다'
      );
      box.appendChild(flags);

      const extra = field('추가 허용 도구 (한 줄에 하나)', 'Bash(pytest:*)', 4);
      extra.input.value = (p.allowExtra || []).join('\n');
      box.appendChild(extra.el);
      box.appendChild(el('div', 'tb-hint', `허용됨 — ${(d.allow || []).join(' · ')}`));
      box.appendChild(el('div', 'tb-hint', `저장 위치 — ${d.dir || ''}`));

      const row = el('div', 'tb-row-end');
      row.append(
        button('닫기', 'ex-btn', () => back.remove()),
        button('프로젝트 지우기', 'ex-btn danger', async () => {
          const okq = await api.util.confirm(
            `"${p.name}" 프로젝트를 지울까요?`,
            '할 일 · 리포트 · 질문 · 공유정보가 모두 사라집니다. 작업 경로의 파일은 그대로 둡니다.',
            '지우기'
          );
          if (!okq) return;
          const res = await run('remove');
          back.remove();
          if (res && res.ok) {
            tb.view = 'list';
            tb.pid = '';
            tb.data = null;
            paint();
            refresh(true);
          }
        }),
        button('저장', 'ex-btn on', async () => {
          const res = await run('update', {
            cwd: cwdF.input.value.trim(),
            maxAgents: Number(agentsSel.value),
            editMode: modeSel.value,
            lockPaths: lockCb.checked,
            commitPerTask: commitCb.checked,
            allowExtra: extra.input.value.split('\n').map((x) => x.trim()).filter(Boolean)
          });
          back.remove();
          if (res && res.ok) {
            say('저장했습니다. 다음 작업자부터 적용됩니다.');
            refresh(true);
          }
        })
      );
      box.appendChild(row);
      back.appendChild(box);
      back.addEventListener('mousedown', (e) => {
        if (e.target === back) back.remove();
      });
      root.appendChild(back);
    }

    /** 막힌 일이 바라는 명령을 그 자리에서 열어 준다 */
    function openAllow(what, todoId) {
      const d = tb.data;
      if (!d) return;
      const p = d.project || {};
      const back = el('div', 'tb-modal-back');
      const box = el('div', 'tb-modal');
      box.appendChild(el('div', 'tb-modal-title', '작업자에게 열어 주기'));
      box.appendChild(el('div', 'tb-hint', `"${what}" 가 필요해 보류되었습니다.`));
      const f = field('허용할 도구', 'Bash(pytest:*)', 2);
      const first = String(what).trim().split(/\s+/)[0].replace(/[^\w.\-/]/g, '');
      f.input.value = first ? `Bash(${first}:*)` : '';
      box.appendChild(f.el);
      const row = el('div', 'tb-row-end');
      row.append(
        button('그만', 'ex-btn', () => back.remove()),
        button('허용하고 다시 걸기', 'ex-btn on', async () => {
          const add = f.input.value.split('\n').map((x) => x.trim()).filter(Boolean);
          const next = (p.allowExtra || []).concat(add).filter((v, i, arr) => arr.indexOf(v) === i);
          const res = await run('update', { allowExtra: next });
          if (res && res.ok) await run('edit', { t: todoId, status: 'todo' });
          back.remove();
          say('허용하고 할 일로 되돌렸습니다.');
          refresh(true);
        })
      );
      box.appendChild(row);
      back.appendChild(box);
      back.addEventListener('mousedown', (e) => {
        if (e.target === back) back.remove();
      });
      root.appendChild(back);
    }

    /* ---------------------------------- 마무리 ---------------------------------- */

    function dispose() {
      disposed = true;
      stopPolling();
      try {
        ro.disconnect();
      } catch (e) {
        /* 이미 끊겼으면 그만 */
      }
      root.remove();
    }

    root.addEventListener('keydown', (e) => {
      if (e.key === 'F5') {
        e.preventDefault();
        refresh(true);
      }
    });

    tb.el = root;
    paint();

    /*
     * 서버에 공유보드를 깔아 둔다.
     * 판을 복원하면서 열릴 때는 아직 셸이 안 붙어 있을 수 있다. 그때는 붙을 때까지
     * 잠깐씩 다시 해 본다 — 예전에는 한 번 놓치면 그대로 지나가, 옛 보드가 서버에
     * 남아 있어도 모른 채 쓰게 됐다.
     */
    let installed = false;
    const tryInstall = () => {
      if (disposed || installed) return;
      const t0 = o.getTarget ? o.getTarget() : null;
      if (!t0 || !t0.sessionId) {
        say('접속 대기 중…');
        setTimeout(tryInstall, 1500);
        return;
      }
      say('준비 중…');
      api.todo
        .install(t0.sessionId)
        .then((res) => {
          if (res && res.ok) {
            installed = true;
            say('');
          } else {
            say((res && res.message) || '공유보드를 설치하지 못했습니다', true);
          }
          refresh(true);
        })
        .catch(() => say('공유보드를 설치하지 못했습니다', true));
    };
    tryInstall();
    startPolling();
    return tb;
  }

  return { create };
})();
