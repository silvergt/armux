'use strict';

/**
 * 터미널에서 돌고 있는 Claude Code 를 "채팅 화면" 으로 보여 준다.
 *
 * 두 가지 모습으로 쓴다.
 *   붙어 보기   — 터미널에서 도는 claude 의 기록(jsonl)을 읽어 보여 준다. **읽기 전용**이다
 *                 (opts.send 가 없다). 터미널에 글을 쳐 넣지 않는다.
 *   armux 세션 — 우리가 띄운 헤드리스 세션의 줄(out.ndjson)을 읽고, 글은 그 세션으로
 *                 그대로 건넨다 (opts.send · opts.answer 가 있다).
 *
 * 어느 쪽이든 터미널을 끄거나 가로채지 않는다 — 버튼 하나로 터미널 화면과 오간다.
 *
 * 한계: 기록 파일은 "메시지가 끝났을 때" 쓰인다. 글자가 한 자씩 흘러나오는 모습은
 * 만들 수 없다 — 작업 중에는 위쪽에 "작업 중" 표시만 돈다.
 */
window.ClaudeChat = (function () {
  const POLL_FAST = 1200; // 작업 중이거나 방금 새 글이 붙었을 때
  const POLL_SLOW = 2500; // 조용할 때 (원격 서버에 쓸데없이 명령을 보내지 않는다)
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** 도구 호출을 한 줄로 요약한다 (Bash 는 명령, 파일 도구는 경로) */
  function toolSummary(name, inputText) {
    let o = null;
    try {
      o = JSON.parse(inputText);
    } catch (e) {
      /* 잘려 들어온 입력이면 요약 없이 */
    }
    if (!o) return '';
    if (o.command) return String(o.command).split('\n')[0].slice(0, 120);
    if (o.file_path || o.path) return String(o.file_path || o.path);
    if (o.pattern) return String(o.pattern).slice(0, 80);
    if (o.prompt) return String(o.prompt).split('\n')[0].slice(0, 100);
    if (o.description) return String(o.description).slice(0, 100);
    return '';
  }

  /**
   * @param {object} opts
   *   sessionId()   살아 있는 터미널 세션 id (기록을 읽을 때 쓴다)
   *   write(text)   그 판의 터미널로 글자를 보낸다
   *   isBusy()      지금 Claude 가 작업 중인가 (스피너용)
   *   isWaiting()   사용자 응답을 기다리는가 (승인 버튼용)
   *   cwd()         이 판의 작업 폴더 (기록 파일을 찾을 때 쓴다)
   *   transcript()  훅이 알려 준 기록 파일 경로 (있으면 가장 정확하다)
   *   onBackToTerminal() "터미널" 버튼
   */
  function create(opts) {
    const root = document.createElement('div');
    root.className = 'ccv';

    /* ------------------------------- 머리줄 ------------------------------- */
    const head = document.createElement('div');
    head.className = 'ccv-head';
    const title = document.createElement('span');
    title.className = 'ccv-title';
    title.textContent = 'Claude Code';
    const state = document.createElement('span');
    state.className = 'ccv-state';
    const spacer = document.createElement('span');
    spacer.style.flex = '1';
    const btnThink = document.createElement('button');
    btnThink.className = 'ccv-hbtn';
    btnThink.textContent = '생각 보기';
    const btnTerm = document.createElement('button');
    btnTerm.className = 'ccv-hbtn';
    btnTerm.textContent = '터미널';
    btnTerm.title = '터미널 화면으로 돌아가기';
    btnTerm.addEventListener('click', () => backToTerminal());
    /*
     * 세션 끝내기 — armux 세션에만 있다.
     *
     * "터미널" 로 나가면 세션은 서버에서 계속 돈다(그게 이 방식의 핵심이다). 그래서
     * 정말 끝내는 길이 따로 있어야 한다. 예전에는 끝낼 길이 없어 세션이 쌓이기만 했다.
     * 실수로 끊지 않도록 두 번 눌러야 끝난다 (한 번 누르면 "정말 끝낼까요?" 로 바뀐다).
     */
    const btnEnd = document.createElement('button');
    btnEnd.className = 'ccv-hbtn ccv-hbtn-danger hidden';
    btnEnd.textContent = '세션 끝내기';
    btnEnd.title = '이 Claude 세션을 서버에서 끝냅니다 (대화 기록은 남습니다)';
    let endArmed = 0;
    btnEnd.addEventListener('click', async () => {
      if (!opts.endSession) return;
      if (Date.now() - endArmed > 4000) {
        endArmed = Date.now();
        btnEnd.textContent = '정말 끝낼까요?';
        btnEnd.classList.add('on');
        setTimeout(() => {
          if (dead || Date.now() - endArmed < 4000) return;
          btnEnd.textContent = '세션 끝내기';
          btnEnd.classList.remove('on');
        }, 4200);
        return;
      }
      endArmed = 0;
      btnEnd.textContent = '끝내는 중…';
      const res = await Promise.resolve(opts.endSession()).catch((e) => ({ ok: false, error: String(e) }));
      const why = failedWhy(res);
      if (why) {
        btnEnd.textContent = '세션 끝내기';
        btnEnd.classList.remove('on');
        showNotice(`세션을 끝내지 못했습니다 — ${why}`);
      }
    });
    head.append(title, state, spacer, btnThink, btnEnd, btnTerm);

    /* -------------------------------- 본문 -------------------------------- */
    const log = document.createElement('div');
    log.className = 'ccv-log';
    const more = document.createElement('button');
    more.className = 'ccv-more hidden';
    more.textContent = '이전 대화 더 보기';
    log.appendChild(more);
    const empty = document.createElement('div');
    empty.className = 'ccv-empty';
    empty.textContent = '대화를 불러오는 중…';
    log.appendChild(empty);

    /* --------------------- 내 메시지로 건너뛰기 (↑ ↓) --------------------- */
    /*
     * 긴 대화에서 "내가 뭘 시켰더라" 를 찾아 올라가는 일이 잦다.
     * ↑ 는 지금 자리 바로 위의 내 메시지로, ↓ 는 바로 아래의 내 메시지로 간다.
     */
    const jump = document.createElement('div');
    jump.className = 'ccv-jump hidden';
    const jumpUp = document.createElement('button');
    jumpUp.className = 'ccv-jump-btn';
    jumpUp.type = 'button';
    jumpUp.title = '위쪽 내 메시지로';
    jumpUp.setAttribute('aria-label', '위쪽 내 메시지로');
    jumpUp.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 15l-6-6-6 6"/></svg>';
    const jumpDown = document.createElement('button');
    jumpDown.className = 'ccv-jump-btn';
    jumpDown.type = 'button';
    jumpDown.title = '아래쪽 내 메시지로';
    jumpDown.setAttribute('aria-label', '아래쪽 내 메시지로');
    jumpDown.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    jump.append(jumpUp, jumpDown);

    /** 내가 보낸 메시지들이 글칸 안에서 어느 높이에 있는가 */
    function myMessageTops() {
      const base = log.getBoundingClientRect().top - log.scrollTop;
      return Array.from(log.querySelectorAll('.ccv-msg.ccv-user')).map(
        (el) => el.getBoundingClientRect().top - base
      );
    }
    function jumpTo(dir) {
      const tops = myMessageTops();
      if (!tops.length) return;
      const here = log.scrollTop;
      /*
       * 지금 머물러 있는 메시지(바로 위 12px 자리)는 건너뛴다 —
       * 그러지 않으면 ↓ 가 제자리에서 멈춘다.
       */
      const target =
        dir < 0
          ? tops.filter((y) => y < here - 8).pop()
          : tops.find((y) => y > here + 24);
      if (target === undefined) return;
      scrollLog(Math.max(0, target - 12));
      newBtn.classList.toggle('hidden', atBottom());
    }
    jumpUp.addEventListener('click', () => jumpTo(-1));
    jumpDown.addEventListener('click', () => jumpTo(1));

    /* ------------------------------ 승인 버튼 ------------------------------ */
    const ask = document.createElement('div');
    ask.className = 'ccv-ask hidden';
    const askLabel = document.createElement('span');
    askLabel.className = 'ccv-ask-label';
    askLabel.textContent = 'Claude 가 답을 기다리고 있습니다';
    const askBtns = document.createElement('span');
    askBtns.className = 'ccv-ask-btns';
    ask.append(askLabel, askBtns);

    const mkAsk = (label, keys, tip) => {
      const b = document.createElement('button');
      b.className = 'ccv-askbtn';
      b.textContent = label;
      b.title = tip || '';
      b.addEventListener('click', () => opts.write(keys));
      return b;
    };

    /*
     * 승인 버튼은 터미널에 실제로 떠 있는 선택지를 그대로 옮긴다.
     *   "❯ 1. Yes"  "2. Yes, and don't ask again"  "3. No, and tell Claude what to do"
     * 예전에는 늘 "1 예 / 2 아니오" 로 고정이라, 선택지가 셋인 질문에서는 무엇을
     * 누르는지 알 수 없었다. 못 읽으면 예전처럼 기본 버튼을 둔다.
     */
    let askShown = null; // 아직 한 번도 안 만들었다 (빈 문자열이면 첫 번째를 건너뛴다)
    function syncAsk(waiting) {
      ask.classList.toggle('hidden', !waiting);
      if (!waiting) return;
      const opt = (opts.options && opts.options()) || [];
      const key = opt.map((o) => `${o.key}:${o.label}`).join('|');
      if (key === askShown) return;
      askShown = key;
      askBtns.innerHTML = '';
      if (opt.length) {
        for (const o of opt) askBtns.appendChild(mkAsk(`${o.key} ${o.label}`, o.key, `${o.key} 번을 고릅니다`));
        askBtns.appendChild(mkAsk('Esc 중단', '\x1b', '지금 작업을 끊습니다'));
      } else {
        askBtns.append(
          mkAsk('1 예', '1', '1 번을 고릅니다'),
          mkAsk('2 아니오', '2', '2 번을 고릅니다'),
          mkAsk('Enter', '\r', '그냥 Enter'),
          mkAsk('Esc 중단', '\x1b', '지금 작업을 끊습니다')
        );
      }
    }

    /*
     * 위쪽을 읽고 있을 때 새 글이 오면, 끌어내리지 않고 알려만 준다.
     * (끌어내리면 읽던 줄을 잃고, 아무 말이 없으면 새 글이 온 줄 모른다)
     */
    const newBtn = document.createElement('button');
    newBtn.className = 'ccv-new hidden';
    newBtn.textContent = '새 글 ↓';
    newBtn.addEventListener('click', () => {
      scrollLog(log.scrollHeight);
      newBtn.classList.add('hidden');
    });

    /* ------------------------------ 작업 중 줄 ----------------------------- */
    /*
     * 터미널 아래쪽에 떠 있는 Claude 의 작업 상태줄을 그대로 비춘다.
     *   "✻ Envisioning… (30s · ↓ 2.6k tokens · thinking more)"
     * 채팅만 보고 있어도 지금 일하는 중인지, 얼마나 됐는지 바로 알 수 있어야 한다.
     */
    /*
     * 따로 띠를 만들지 않고 대화의 맨 끝에 붙인다 — 웹 Claude 와 같은 구조다.
     * 말풍선들과 같은 흐름·같은 너비 안에 있어야 "지금 여기까지 왔다" 가 자연스럽다.
     */
    const work = document.createElement('div');
    work.className = 'ccv-msg ccv-assistant ccv-work hidden';
    const workRow = document.createElement('div');
    workRow.className = 'ccv-work-row';
    const workDot = document.createElement('span');
    workDot.className = 'ccv-work-dot';
    const workText = document.createElement('span');
    workText.className = 'ccv-work-text';
    workRow.append(workDot, workText);
    work.appendChild(workRow);

    /* ------------------------------- 입력창 ------------------------------- */
    /*
     * 채팅에서 글을 보낼 수 있는 것은 armux 세션(✳)뿐이다.
     *
     * 터미널에 붙어 보는 모드(tmux 의 claude 화면을 읽어 옮겨 주는 쪽)에서는 입력창을
     * 두지 않는다. 그 모드에서 글을 보내려면 결국 터미널 입력칸에 키를 쳐 넣어야 하는데,
     * 화면은 글이 아니라 그림이라 지금 거기에 무엇이 들어 있는지 정확히 알 수 없다.
     * 그 탓에 잘린 글이 가거나 같은 말이 두 번 올라가는 일이 되풀이됐다. 그래서
     * "보려면 채팅, 쓰려면 터미널" 로 나눈다 — 글 주입이 아예 없으니 입력 버그도 없다.
     * (승인 선택·멈춤처럼 키 하나짜리는 글이 아니므로 그대로 둔다)
     */
    const canType = typeof opts.send === 'function';
    btnEnd.classList.toggle('hidden', !opts.endSession);
    /*
     * 알림 줄 — "보내지 못했습니다" 처럼 사람이 반드시 봐야 하는 말.
     *
     * 머리줄의 상태 글자는 0.4초마다 다시 계산되므로(작업 중·승인 대기), 거기에 적으면
     * 한 박자 만에 지워진다. 그래서 입력칸 바로 위에 따로 두고, 사람이 다음 글을 치거나
     * 보낼 때까지 남겨 둔다.
     */
    const notice = document.createElement('div');
    notice.className = 'ccv-notice hidden';
    // "/" 로 시작할 때 뜨는 명령 목록 (입력창 바로 위)
    const slash = document.createElement('div');
    slash.className = 'ccv-slash hidden';
    const foot = document.createElement('div');
    foot.className = canType ? 'ccv-foot' : 'ccv-foot ccv-foot-read';
    const ta = document.createElement('textarea');
    ta.className = 'ccv-input';
    ta.rows = 1;
    ta.placeholder = '메시지 입력 (Enter 전송 · Shift+Enter 줄바꿈)';
    // 작업을 끊는 단추 — 돌고 있을 때만 보인다 (전송 버튼 바로 왼쪽)
    const stop = document.createElement('button');
    stop.className = 'ccv-stopbtn hidden';
    stop.title = '지금 작업을 멈춥니다 (Esc)';
    stop.setAttribute('aria-label', '작업 멈춤');
    stop.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
      '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"></rect></svg>';
    stop.addEventListener('click', () => (opts.interrupt ? opts.interrupt() : opts.write('\x1b')));

    const send = document.createElement('button');
    send.className = 'ccv-send';
    send.textContent = '전송';

    // 붙어 보기 모드의 아래줄 — 입력창 대신 "터미널에서 쓰세요" 안내 한 줄
    const readNote = document.createElement('span');
    readNote.className = 'ccv-readnote';
    readNote.textContent = '읽기 전용 · 글은 터미널 화면에서 씁니다';
    const readBtn = document.createElement('button');
    readBtn.className = 'ccv-readbtn';
    readBtn.textContent = '터미널에서 쓰기';
    readBtn.title = '터미널 화면으로 돌아가 글을 씁니다';
    readBtn.addEventListener('click', () => backToTerminal());

    if (canType) foot.append(ta, stop, send);
    else foot.append(readNote, stop, readBtn);

    log.appendChild(work); // 대화의 맨 끝 (새 글이 오면 다시 끝으로 옮긴다)
    root.append(head, log, newBtn, jump, ask, notice, slash, foot);

    /* ------------------------------- 상태 -------------------------------- */
    let file = null;
    let offset = -1;
    let paneKey = null; // 지금 보고 있는 tmux 창 (바뀌면 기록도 갈아탄다)
    let topOffset = null; // 지금 화면에 올라온 것 중 가장 앞 자리 (그 앞을 더 불러올 때 쓴다)
    let atStart = false; // 기록의 맨 처음까지 올라왔다
    let loadingOlder = false;
    let lastChangeAt = Date.now();
    let pollEvery = POLL_FAST;
    const RESOLVE_EVERY = 20000; // 어느 대화를 보여 줄지 다시 확인하는 주기
    const RESOLVE_SOON = 5000; // 보여 줄 것이 없을 때는 더 자주 확인한다
    /*
     * 한 번에 가져오는 개수. 적게 가져오면 위로 올릴 때마다 멈칫하고 또 눌러야 한다.
     * 170개를 앞에 끼워 넣는 데 107ms 쯤 걸리므로(측정값), 이 정도는 넉넉하다.
     */
    const FIRST = 60; // 열 때 먼저 그리는 개수
    const MORE = 200; // 위로 올릴 때 더 가져오는 개수
    let timer = null;
    let dead = false;
    let showThinking = false;
    let items = []; // 그린 메시지들 (uuid 로 중복을 막는다)
    const seen = new Set();
    const pendingThinking = []; // 감춰 둔 "생각만 있는 메시지" (보기를 켜면 그때 그린다)
    const openTools = new Set(); // 펼쳐 둔 도구 호출
    /*
     * 권한 질문의 답 (request_id → { ok, always }).
     * 화면을 다시 그려도 "이미 답한 질문" 이 다시 단추로 되살아나지 않게 들고 있는다.
     */
    const asksAnswered = new Map();
    let asksOpen = 0; // 아직 답하지 않은 질문 수 (있으면 세션이 우리를 기다리는 중이다)
    /*
     * 이 서버에서 쓸 수 있는 슬래시 명령 (/model · /clear …).
     * 세션이 뜰 때 claude 가 첫 인사의 답으로 알려 준다 — 우리가 지어내지 않는다.
     * 슬래시 명령 자체는 claude 가 알아서 처리하므로, 우리는 거들어 주기만 하면 된다.
     */
    let slashCmds = [];

    btnThink.addEventListener('click', () => {
      showThinking = !showThinking;
      btnThink.classList.toggle('on', showThinking);
      root.classList.toggle('ccv-thinking', showThinking);
      // 켜는 순간, 그동안 건너뛴 "생각만 있는 메시지" 까지 포함해 다시 그린다.
      // 읽던 자리는 지킨다 — 바닥에 있었으면 바닥으로, 아니면 보던 곳으로.
      const stick = atBottom();
      const keep = log.scrollTop;
      redrawAll(stick);
      if (!stick) scrollLog(keep);
    });

    /** 지금까지 받은 메시지로 화면을 처음부터 다시 그린다 */
    function redrawAll(toBottom = true) {
      const all = items.slice();
      log.innerHTML = '';
      log.appendChild(more); // "이전 대화 더 보기" 는 늘 맨 위에
      seen.clear();
      pendingThinking.length = 0;
      asksOpen = 0; // 질문 카드도 다시 센다 (답한 것은 asksAnswered 가 기억한다)
      askCards.clear();
      mainCtx.last = null;
      mainCtx.group = null;
      for (const it of all) addItem(it);
      log.appendChild(work);
      if (toBottom) scrollLog(log.scrollHeight);
    }

    /** 바닥에 붙어 있었는지 (새 글이 와도 읽던 자리를 뺏지 않는다) */
    const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;

    function setState(text, kind) {
      state.textContent = text || '';
      state.className = `ccv-state${kind ? ' ccv-' + kind : ''}`;
    }

    /* ------------------------------- 그리기 ------------------------------- */

    /*
     * 도구 줄 맨 앞의 아이콘. t3 는 lucide 아이콘을 쓰는데, 여기서는 같은 모양을
     * 직접 그린다(선 2px, 16px). 모르는 도구는 점 하나.
     */
    const ICONS = {
      terminal: '<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>',
      file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
      pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
      search: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.3-4.3"/>',
      spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>',
      globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15 15 0 0 1 0 20a15 15 0 0 1 0-20z"/>',
      list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
      chevron: '<path d="M9 18l6-6-6-6"/>',
      dot: '<circle cx="12" cy="12" r="3"/>'
    };
    const TOOL_ICON = {
      bash: 'terminal', shell: 'terminal', run: 'terminal',
      read: 'file', notebookread: 'file', view: 'file',
      edit: 'pencil', write: 'pencil', notebookedit: 'pencil', multiedit: 'pencil',
      glob: 'search', grep: 'search', search: 'search',
      task: 'spark', agent: 'spark', skill: 'spark',
      webfetch: 'globe', websearch: 'globe', fetch: 'globe',
      todowrite: 'list', todoread: 'list'
    };
    function iconEl(kind) {
      const span = document.createElement('span');
      span.className = 'ccv-tool-ico';
      span.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' + (ICONS[kind] || ICONS.dot) + '</svg>';
      return span;
    }
    const toolIcon = (name) => iconEl(TOOL_ICON[String(name || '').toLowerCase()] || 'dot');

    function blockEl(b) {
      if (b.t === 'text') {
        const d = document.createElement('div');
        // ac-md 를 같이 쓴다 — 표·코드블록·링크 스타일이 이미 거기에 맞춰져 있다
        d.className = 'ac-md ccv-md';
        if (window.Markdown) window.Markdown.into(d, b.text); // 링크·복사 버튼까지 묶어 준다
        else d.textContent = b.text;
        return d;
      }
      if (b.t === 'note') {
        // 사람이 보낸 글이 아니라 Claude Code 가 끼워 넣은 소식 (작업 알림 등)
        if (b.body) {
          const d = document.createElement('details');
          d.className = 'ccv-note';
          const sm = document.createElement('summary');
          sm.textContent = b.text;
          const pre = document.createElement('pre');
          pre.textContent = b.body;
          d.append(sm, pre);
          return d;
        }
        const d = document.createElement('div');
        d.className = 'ccv-note';
        d.textContent = b.text;
        return d;
      }
      if (b.t === 'cmd') {
        const d = document.createElement('div');
        d.className = 'ccv-cmd';
        d.textContent = b.text.startsWith('/') ? b.text : `/${b.text}`;
        d.title = '슬래시 명령';
        return d;
      }
      if (b.t === 'thinking') {
        const d = document.createElement('div');
        d.className = 'ccv-think';
        d.textContent = b.text;
        return d;
      }
      if (b.t === 'tool') {
        const d = document.createElement('div');
        d.className = 'ccv-tool';
        const sum = b.sum || toolSummary(b.name, b.input);
        const line = document.createElement('button');
        line.className = 'ccv-tool-line';
        line.appendChild(toolIcon(b.name));
        const nm = document.createElement('span');
        nm.className = 'ccv-tool-name';
        nm.textContent = b.name;
        line.appendChild(nm);
        if (sum) {
          const sm2 = document.createElement('span');
          sm2.className = 'ccv-tool-sum';
          sm2.textContent = sum;
          line.appendChild(sm2);
        }
        const caret = document.createElement('span');
        caret.className = 'ccv-caret';
        caret.textContent = '▸';
        line.appendChild(caret);
        const body = document.createElement('pre');
        body.className = 'ccv-tool-body hidden';
        body.textContent = b.input;
        line.addEventListener('click', () => {
          const open = body.classList.toggle('hidden') === false;
          line.querySelector('.ccv-caret').textContent = open ? '▾' : '▸';
          if (open) openTools.add(b.id);
          else openTools.delete(b.id);
        });
        if (openTools.has(b.id)) {
          body.classList.remove('hidden');
          line.querySelector('.ccv-caret').textContent = '▾';
        }
        d.append(line, body);
        return d;
      }
      if (b.t === 'result') {
        const d = document.createElement('details');
        d.className = `ccv-result${b.error ? ' ccv-err' : ''}`;
        const sm = document.createElement('summary');
        const text = String(b.text || '');
        const lines = text ? text.split('\n').length : 0;
        // 접힌 줄: "▸ 결과 · 42줄"  +  첫 줄 미리보기 (넘치면 … 로 자른다)
        const label = document.createElement('span');
        label.className = 'ccv-res-label';
        label.textContent = `${b.error ? '오류' : '결과'}${lines > 1 ? ` · ${lines}줄` : ''}`;
        const peek = document.createElement('span');
        peek.className = 'ccv-res-peek';
        peek.textContent = text.split('\n')[0].slice(0, 200);
        sm.append(label, peek);
        d.addEventListener('toggle', () => {
          peek.classList.toggle('hidden', d.open);
        });
        const pre = document.createElement('pre');
        pre.textContent = text;
        d.append(sm, pre);
        return d;
      }
      return document.createElement('span');
    }

    const mainCtx = { last: null, group: null }; // 아래로 쌓는 쪽의 상태 (직전 화자·열린 도구 묶음)
    let lastModel = '';

    /** 2026-12-10T05:21:33Z → "14:21" (못 읽으면 빈 글자) */
    function hhmm(ts) {
      if (!ts) return '';
      const d = new Date(ts);
      if (isNaN(d.getTime())) return '';
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    /**
     * claude-opus-5-5 → "Opus 5.5" 처럼 짧게.
     * 뒤쪽 숫자 토막은 판 번호라 점으로 잇는다 (예전에는 "Opus 5 5" 로 보였다).
     */
    function modelName(m) {
      const s2 = String(m || '');
      if (!s2 || s2 === '<synthetic>') return '';
      const base = s2
        .replace(/^claude-/, '')
        .replace(/-\d{8}$/, '') // 날짜 꼬리표
        .replace(/-latest$/, '');
      const words = []; // 이름 쪽 (opus · sonnet …)
      const nums = []; // 판 번호 쪽 (5 · 5 …)
      for (const w of base.split('-')) {
        if (/^\d+$/.test(w)) nums.push(w);
        else if (w) words.push(w.charAt(0).toUpperCase() + w.slice(1));
      }
      const name = words.join(' ');
      if (!nums.length) return name;
      return name ? `${name} ${nums.join('.')}` : nums.join('.');
    }

    /*
     * 도구 호출 묶음.
     *
     * Claude 가 명령을 연달아 돌리면 한 줄씩 쌓여서 대화가 끝없이 길어졌다.
     * 이어지는 도구 호출(과 그 결과)은 하나로 접어 두고, 눌러서 펼쳐 본다.
     * 하나뿐일 때는 접지 않는다 — 접었다 펴는 수고가 더 크다.
     */
    function ensureToolGroup(host, ctx) {
      if (ctx.group && ctx.group.el.parentNode === host) return ctx.group;
      const msg = document.createElement('div');
      msg.className = 'ccv-msg ccv-assistant ccv-tools';
      const head = document.createElement('button');
      head.className = 'ccv-tools-head hidden';
      head.appendChild(iconEl('dot'));
      head.innerHTML +=
        '<span class="ccv-tools-n"></span><span class="ccv-tools-last"></span>';
      const body = document.createElement('div');
      body.className = 'ccv-blocks ccv-tools-body';
      const g = { el: msg, head, body, count: 0, names: [], last: '', open: false };
      head.addEventListener('click', () => {
        g.open = !g.open;
        syncToolGroup(g);
      });
      msg.append(head, body);
      host.appendChild(msg);
      ctx.group = g;
      return g;
    }

    /** 묶음 머리(몇 개인지·마지막이 무엇인지)와 접힘 상태를 맞춘다 */
    function syncToolGroup(g) {
      const many = g.count > 1;
      g.head.classList.toggle('hidden', !many);
      // 하나뿐이면 그냥 보여 주고, 여럿이면 사용자가 펼쳤을 때만 보여 준다
      g.body.classList.toggle('hidden', many && !g.open);
      if (!many) return;
      const tally = Object.create(null);
      for (const n of g.names) tally[n] = (tally[n] || 0) + 1;
      const kinds = Object.keys(tally)
        .sort((a, b) => tally[b] - tally[a])
        .slice(0, 3)
        .map((n) => `${n} ${tally[n]}`)
        .join(' · ');
      g.head.querySelector('.ccv-tools-n').textContent = `도구 ${g.count}개`;
      g.head.querySelector('.ccv-tools-last').textContent = g.open ? kinds : `${kinds} · ${g.last}`;
    }

    /** 결과를 붙일 자리 — 바로 앞 말풍선, 없으면 하나 만들어 준다 */
    function blocksBoxIn(host) {
      const msgs = host.querySelectorAll ? host.querySelectorAll('.ccv-msg:not(.ccv-work)') : [];
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      const box = last && last.querySelector('.ccv-blocks');
      if (box) return box;
      /*
       * 앞 말풍선이 없을 수도 있다 (위로 올려 더 불러온 묶음의 첫 줄이 도구 결과인 경우).
       * 예전에는 그럴 때 글칸 밖(판 맨 왼쪽)에 그대로 붙어 버렸다.
       */
      const msg = document.createElement('div');
      msg.className = 'ccv-msg ccv-assistant';
      const fresh = document.createElement('div');
      fresh.className = 'ccv-blocks';
      msg.appendChild(fresh);
      host.appendChild(msg);
      return fresh;
    }

    /* ----------------------------- 권한 질문 ------------------------------ */
    /*
     * armux 세션에서 claude 가 "이 도구를 써도 되느냐" 고 물으면 그 자리에 카드를
     * 띄운다. 답하기 전까지 claude 는 우리를 기다리므로, 무엇을 하려는지와 단추를
     * 함께 보여 준다.
     *
     * 카드의 상태는 DOM 이 아니라 여기(askCards · asksAnswered)에 둔다. 화면은 다시
     * 그려지기도 하고(생각 보기·갈아타기), 위로 올려 불러온 덩이는 아직 화면에
     * 붙지 않은 채로 만들어지기도 한다 — DOM 을 뒤져 카드를 찾으면 그때 놓친다.
     *
     * "다음부터 묻지 않기" 는 우리가 규칙을 지어내지 않는다 — claude 가 질문과 함께
     * 보내 준 규칙 제안(suggestions)을 그대로 돌려보낸다.
     */
    const askCards = new Map(); // request_id → 그 카드를 닫는 함수

    /** 입력칸 위에 한 줄 남긴다 (빈 글이면 치운다) */
    function showNotice(text) {
      notice.textContent = text || '';
      notice.classList.toggle('hidden', !text);
    }

    /*
     * 보낸 결과 판정.
     * 서버를 거치는 길(agentSend · agentAnswer)은 { ok: true } 또는 { ok:false, error }
     * 를 돌려준다. 아무것도 돌려주지 않는 길(검사용 흉내 등)은 알 수 없으므로 성공으로 본다.
     */
    const failedWhy = (res) => {
      if (!res || typeof res !== 'object') return '';
      if (res.ok === true) return '';
      return String(res.error || res.message || '세션이 응답하지 않습니다');
    };

    function addAsk(host, q) {
      // 바깥은 다른 말풍선과 같은 칸(여백·너비), 테두리는 안쪽 상자에 둔다
      const wrap = document.createElement('div');
      wrap.className = 'ccv-msg ccv-assistant ccv-askwrap';
      wrap.dataset.ask = q.id;
      const card = document.createElement('div');
      card.className = 'ccv-askcard';
      wrap.appendChild(card);

      const row = document.createElement('div');
      row.className = 'ccv-askcard-head';
      row.innerHTML = '<span class="ccv-askcard-ico">⚠</span>';
      const t = document.createElement('span');
      t.className = 'ccv-askcard-t';
      t.textContent = `${q.tool} 사용을 허락할까요?`;
      row.appendChild(t);
      card.appendChild(row);

      if (q.sum) {
        const sum = document.createElement('div');
        sum.className = 'ccv-askcard-sum';
        sum.textContent = q.sum;
        card.appendChild(sum);
      }
      if (q.why && q.why !== q.sum) {
        const why = document.createElement('div');
        why.className = 'ccv-askcard-why';
        why.textContent = q.why;
        card.appendChild(why);
      }
      // 요약 줄에 이미 다 보인 것(Bash 의 명령 한 줄 같은)은 다시 펼쳐 보일 것이 없다
      if (q.detail && q.detail !== q.sum) {
        const more = document.createElement('details');
        more.className = 'ccv-askcard-more';
        const sm = document.createElement('summary');
        sm.textContent = '무엇을 넘기는지 보기';
        const pre = document.createElement('pre');
        pre.textContent = q.detail;
        more.append(sm, pre);
        card.appendChild(more);
      }

      const btns = document.createElement('div');
      btns.className = 'ccv-askcard-btns';
      const done = document.createElement('div');
      done.className = 'ccv-askcard-done hidden';
      card.append(btns, done);

      const word = (ok, always) =>
        ok ? (always ? '✓ 허락함 · 다음부터 묻지 않습니다' : '✓ 허락함') : '⨯ 거절함';

      /** 답이 정해졌다 — 단추를 치우고 결과만 남긴다 (보내는 일은 하지 않는다) */
      const close = (ok, always) => {
        asksAnswered.set(q.id, { ok, always });
        // 답이 끝난 카드는 더 이상 눈에 띌 까닭이 없다 (기다리는 것만 강조한다)
        card.classList.add('ccv-askcard-settled');
        btns.classList.add('hidden');
        done.classList.remove('hidden');
        done.classList.remove('ccv-askcard-bad');
        done.textContent = word(ok, always);
        card.classList.toggle('ccv-askcard-no', !ok);
      };

      /*
       * 사람이 단추를 눌렀다. 답은 서버(중계기)를 거쳐 claude 에게 간다 — 그 길이
       * 막혀 있으면(세션이 죽었거나 연결이 끊겼으면) claude 는 영영 기다린다.
       * 그래서 보내 본 뒤, 실패하면 단추를 되살리고 왜 안 됐는지 적는다.
       */
      const press = async (ok, always) => {
        if (!opts.answer) return;
        const waitText = '보내는 중…';
        btns.classList.add('hidden');
        done.classList.remove('hidden');
        done.classList.remove('ccv-askcard-bad');
        done.textContent = waitText;
        let res = null;
        try {
          res = await opts.answer({ requestId: q.id, ok, always, suggestions: q.suggestions || [] });
        } catch (e) {
          res = { ok: false, error: String((e && e.message) || e) };
        }
        const why = failedWhy(res);
        if (!why) {
          close(ok, always);
          asksOpen = Math.max(0, asksOpen - 1);
          streamBusy = true; // 답했으니 claude 가 다시 일하기 시작한다
          lastChangeAt = Date.now();
          reschedule();
          setTimeout(tick, 350);
          updateState();
          return;
        }
        // 못 보냈다 — 아직 답하지 않은 질문으로 그대로 둔다
        btns.classList.remove('hidden');
        done.classList.add('ccv-askcard-bad');
        done.textContent = `답을 보내지 못했습니다 (${why}) — 다시 눌러 주세요`;
        updateState();
      };

      const mk = (label, ok, always, cls) => {
        const b = document.createElement('button');
        b.className = `ccv-askcard-btn${cls ? ' ' + cls : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => press(ok, always));
        return b;
      };
      if (opts.answer) {
        btns.append(mk('예, 이번만', true, false, 'ccv-askcard-yes'));
        if ((q.suggestions || []).length) btns.append(mk('예, 다음부터 묻지 않기', true, true));
        btns.append(mk('아니요', false, false));
      } else {
        // 답할 길이 없는 화면(붙어 보기)에서는 사실만 알려 준다
        btns.classList.add('hidden');
        done.classList.remove('hidden');
        done.textContent = '터미널에서 답해 주세요';
      }

      host.appendChild(wrap);
      askCards.set(q.id, close);
      const already = asksAnswered.get(q.id);
      if (already) close(already.ok, already.always);
      else asksOpen += 1;
      updateState();
      return wrap;
    }

    /** 누군가 답했다는 소식이 기록에 붙었다 (우리가 눌렀든, 다른 창에서 눌렀든) */
    function markAnswered(ans) {
      if (!ans || !ans.id) return;
      const had = asksAnswered.has(ans.id);
      asksAnswered.set(ans.id, { ok: ans.ok, always: ans.always });
      const close = askCards.get(ans.id);
      if (close) close(ans.ok, ans.always);
      if (!had) asksOpen = Math.max(0, asksOpen - 1);
      updateState();
    }

    function addItem(it, into, ref) {
      const host = into || log;
      const ctx = ref || mainCtx;
      if (it.uuid && seen.has(it.uuid)) return;
      if (it.uuid) seen.add(it.uuid);
      /*
       * armux 세션 스트림에만 있는 줄 — 한 턴이 끝났는지, 세션이 끝났는지.
       * (그릴 것이 없는 줄이므로 아래 판정들보다 먼저 가른다. blocks 가 비면
       *  "생각만 있는 메시지" 로 잘못 읽혀 그대로 사라진다)
       */
      if (it.role === 'ask') {
        ctx.group = null;
        ctx.last = 'ask';
        addAsk(host, it.ask || {});
        return;
      }
      if (it.role === 'meta') {
        if (it.meta === 'ready') {
          if (Array.isArray(it.commands) && it.commands.length) slashCmds = it.commands;
          return;
        }
        if (it.meta === 'answered') {
          markAnswered(it.answer);
          return;
        }
        if (it.meta === 'end' || it.meta === 'exited' || it.meta === 'error') {
          /*
           * armux 세션은 턴이 끝날 때 든 토큰·비용을 숫자로 알려 준다
           * (붙어 보기 쪽은 화면의 상태줄에서 읽은 값을 쓴다).
           */
          if (it.meta === 'end') {
            if (it.tokens) turnTokens = fmtTokens(it.tokens);
            if (it.cost) turnCost = Number(it.cost);
            lastStopped = Boolean(it.stopped); // 내가 멈춘 턴이면 "중단됨" 으로 적는다
          }
          streamBusy = false;
          updateState();
        }
        if (!it.blocks.length) return;
      }
      /*
       * 방금 보낸 글이 기록에 올라왔다 — 잘려 들어가지 않았는지 본다.
       * "올라온 글이 보낸 글의 앞토막" 일 때만 알린다. 그 꼴이 바로 예전의 잘림이고,
       * 꼬리표가 붙거나 모양이 바뀐 경우(붙여넣기 묶음 등)는 앞토막이 될 수 없다.
       */
      if (it.role === 'user' && awaitingEcho) {
        if (Date.now() - echoAt > 60000) awaitingEcho = null;
        else {
          const got = it.blocks
            .filter((b) => b.t === 'text' || b.t === 'cmd')
            .map((b) => String(b.text || '').trim())
            .join(' ')
            .trim();
          if (got) {
            const sent = String(awaitingEcho).trim();
            if (sent.startsWith(got) && got.length < sent.length - 2) {
              showNotice('보낸 글이 터미널에서 잘린 것 같습니다 — 아래 올라온 글을 확인해 주세요.');
            }
            awaitingEcho = null;
          }
        }
      }
      // 생각만 있는 메시지는 "생각 보기" 를 켰을 때만 (안 그러면 빈 줄만 남는다)
      const onlyThinking = it.blocks.every((b) => b.t === 'thinking');  // 소식과 섞이는 일은 없다
      if (onlyThinking && !showThinking) {
        pendingThinking.push(it);
        return;
      }
      /*
       * 시스템 소식(작업 알림·이어쓰기 안내)은 사람이 보낸 말이 아니다.
       * 말풍선에 넣으면 "내가 쓰지도 않은 말" 이 내 쪽에 잔뜩 쌓인다 — 가운데
       * 작은 줄로 따로 둔다.
       */
      const noteBlocks = it.blocks.filter((b) => b.t === 'note');
      const rest = it.blocks.filter((b) => b.t !== 'note');
      if (noteBlocks.length) {
        ctx.group = null;
        const sys = document.createElement('div');
        sys.className = 'ccv-msg ccv-sys';
        for (const b of noteBlocks) sys.appendChild(blockEl(b));
        host.appendChild(sys);
        if (!rest.length) return;
      }

      // 도구 호출만 있는 답은 묶음에 쌓는다 (이어지는 것끼리 한 덩이로)
      const onlyTools = it.role === 'assistant' && rest.length > 0 && rest.every((b) => b.t === 'tool');
      if (onlyTools) {
        const g = ensureToolGroup(host, ctx);
        for (const b of rest) {
          g.body.appendChild(blockEl(b));
          g.count += 1;
          g.names.push(b.name || '도구');
          g.last = `${b.name || ''} ${b.sum || ''}`.trim();
        }
        syncToolGroup(g);
        if (it.model) lastModel = it.model;
        ctx.last = it.role;
        return;
      }
      /*
       * 슬래시 명령(/login …)과 그 결과는 사람이 "쓴 말" 이 아니라 명령이다.
       * 웹 Claude 처럼 말풍선 대신 왼쪽에 작은 줄로 둔다.
       */
      const onlyCmd = it.role === 'user' && rest.some((b) => b.t === 'cmd') &&
        rest.every((b) => b.t === 'cmd' || b.t === 'result');
      if (onlyCmd) {
        ctx.group = null;
        const row = document.createElement('div');
        row.className = 'ccv-msg ccv-assistant';
        const box = document.createElement('div');
        box.className = 'ccv-blocks';
        for (const b of rest) box.appendChild(blockEl(b));
        row.appendChild(box);
        host.appendChild(row);
        ctx.last = it.role;
        return;
      }

      // 도구 결과만 있는 사용자 메시지는 그 도구 아래에 붙인다 (말풍선을 만들지 않는다)
      const onlyResults = it.role === 'user' && rest.length > 0 && rest.every((b) => b.t === 'result');
      if (onlyResults) {
        const box = ctx.group && ctx.group.el.parentNode === host ? ctx.group.body : blocksBoxIn(host);
        for (const b of rest) box.appendChild(blockEl(b));
        if (ctx.group) syncToolGroup(ctx.group);
        return;
      }
      ctx.group = null; // 도구가 아닌 말이 끼어들면 묶음은 거기서 끝난다
      const msg = document.createElement('div');
      msg.className = `ccv-msg ccv-${it.role}`;
      // 같은 쪽이 연달아 말하면 이름을 한 번만 적는다 (시각은 그 줄 오른쪽에)
      if (it.role !== ctx.last) {
        const who = document.createElement('div');
        who.className = 'ccv-who';
        // 이름은 읽어 주는 기계만 읽는다 (웹 Claude 처럼 눈에는 안 보인다)
        const nameEl = document.createElement('span');
        nameEl.className = 'ccv-name';
        nameEl.textContent = it.role === 'user' ? '나' : 'Claude';
        who.appendChild(nameEl);
        const when = hhmm(it.ts);
        if (when) {
          const t = document.createElement('span');
          t.className = 'ccv-when';
          t.textContent = when;
          t.title = it.ts ? new Date(it.ts).toLocaleString('ko-KR') : '';
          who.appendChild(t);
        }
        msg.appendChild(who);
      }
      if (it.model) lastModel = it.model;
      ctx.last = it.role;
      const blocks = document.createElement('div');
      blocks.className = 'ccv-blocks';
      for (const b of rest) blocks.appendChild(blockEl(b));
      msg.appendChild(blocks);
      /*
       * 답 한 덩이를 통째로 복사하는 단추 (웹 Claude 처럼 평소에는 숨어 있다).
       * 글만 담는다 — 도구 호출·결과는 사람이 옮겨 쓸 글이 아니다.
       */
      const plain = rest.filter((b) => b.t === 'text' || b.t === 'cmd').map((b) => b.text).join('\n\n');
      if (it.role === 'assistant' && plain.trim()) {
        const acts = document.createElement('div');
        acts.className = 'ccv-acts';
        const copy = document.createElement('button');
        copy.className = 'ccv-act';
        copy.textContent = '복사';
        copy.title = '이 답을 클립보드로';
        copy.addEventListener('click', () => {
          api.util.clipboardWrite(plain);
          copy.textContent = '복사됨';
          setTimeout(() => { copy.textContent = '복사'; }, 1200);
        });
        acts.appendChild(copy);
        msg.appendChild(acts);
      }
      host.appendChild(msg);
    }

    /*
     * 눈에 보이는 것이 하나라도 그려졌는가.
     * armux 세션을 갓 띄우면 기록에는 "시작했다 · 준비됐다" 같은 소식 줄만 있다.
     * 그것들은 그릴 것이 없는데, 예전에는 그래도 안내 글을 지워 버려서 **빈 화면**만
     * 남았다 (새 세션을 열면 아무것도 없는 판이 떴다).
     */
    function syncEmpty() {
      const drawn = log.querySelector('.ccv-msg:not(.ccv-work), .ccv-sys');
      if (drawn) {
        if (empty.parentNode) empty.remove();
      } else if (!empty.parentNode) {
        log.insertBefore(empty, work.parentNode === log ? work : null);
      }
    }

    function render(newItems) {
      if (!newItems.length) return;
      lastChangeAt = Date.now();
      const stick = atBottom();
      if (!more.parentNode) log.insertBefore(more, log.firstChild);
      for (const it of newItems) addItem(it);
      log.appendChild(work); // 살아 있는 줄은 늘 맨 끝
      syncEmpty();
      items = items.concat(newItems);
      if (stick) {
        scrollLog(log.scrollHeight);
        newBtn.classList.add('hidden');
      } else {
        newBtn.classList.remove('hidden'); // 위를 보는 중 — 새 글이 왔다고만 알린다
      }
      // 아직 화면을 못 채웠으면 앞엣것을 더 가져온다 (스크롤이 없으면 올릴 수가 없다)
      setTimeout(fillView, 0);
    }

    /* ------------------------------- 불러오기 ------------------------------ */

    /** 다른 대화 기록으로 갈아탄다 (tmux 창을 바꿨거나 claude 를 다시 켠 경우) */
    function switchTo(next) {
      file = next;
      offset = -1;
      topOffset = null;
      atStart = false;
      fillTries = 0;
      more.classList.add('hidden');
      items = [];
      seen.clear();
      pendingThinking.length = 0;
      asksOpen = 0;
      askCards.clear();
      asksAnswered.clear(); // 다른 대화로 갈아탔다
      mainCtx.last = null;
      mainCtx.group = null;
      log.innerHTML = '';
      log.appendChild(empty);
      empty.textContent = '대화를 불러오는 중…';
      title.title = next;
    }

    let inFlight = false;
    let resolvedAt = 0; // 마지막으로 "어느 대화인가" 를 서버에 물어본 시각
    let gone = false; // 이 판의 대화가 다른 세션으로 넘어갔는데 그 기록이 없는 상태
    let streamBusy = false; // armux 세션: 보낸 뒤 "끝남" 줄이 올 때까지 작업 중
    let lastStopped = false; // 방금 끝난 턴을 내가 멈춘 것인가 (Esc·멈추기 단추)
    /*
     * 방금 보낸 글. 기록에 올라온 내 말과 견주어 **잘려 들어갔는지** 본다.
     * (터미널에 키로 넣는 길은 아무리 조심해도 화면 쪽 사정에 휘둘릴 수 있다.
     *  예전에는 잘린 채로 조용히 전송돼서, 사람이 다시 써 같은 말이 두 번 올라갔다.
     *  이제 잘리면 그 자리에서 알려 준다)
     */
    let awaitingEcho = null;
    let echoAt = 0;
    let notAgentSince = 0; // 화면에서 Claude 가 사라진 시각 (조금 기다렸다 터미널로 돌아간다)
    let sawAgent = false; // 이 채팅이 열린 뒤 Claude 화면을 한 번이라도 봤는가

    async function tick() {
      if (dead || inFlight) return; // 앞 요청이 아직 안 끝났으면 겹쳐 보내지 않는다
      // 채팅이 가려져 있으면(터미널 화면으로 갔거나 다른 탭) 서버를 두드리지 않는다
      if (!root.isConnected || root.classList.contains('hidden') || root.offsetParent === null) return;
      const sid = opts.sessionId();
      if (!sid) return;
      inFlight = true;
      try {
        /*
         * tmux 창을 바꿨으면 그 창의 claude 로 갈아탄다.
         * (한 연결 안에서 창마다 claude 를 돌리는 경우 — 보고 있는 것과 채팅이 달라지면 안 된다)
         */
        /*
         * armux 세션은 우리가 띄운 것이라 기록 파일을 이미 안다.
         * (붙어 보기 모드에서만 "어느 대화인가" 를 찾아야 한다)
         */
        if (opts.fixedFile) {
          if (!file) {
            file = opts.fixedFile();
            title.title = file;
            if (!file) return;
          }
        } else {
        const key = opts.paneKey ? opts.paneKey() : null;
        const hookedNow = (opts.transcript && opts.transcript()) || '';
        let paneChanged = false;
        if (key && paneKey && key !== paneKey) {
          paneKey = key;
          paneChanged = true;
          // 훅이 아는 창이면 곧바로 갈아타고(빠른 길), 아래에서 다시 확인한다
          if (hookedNow && hookedNow !== file) switchTo(hookedNow);
        } else if (!paneKey) {
          paneKey = key;
        } else if (hookedNow && file && hookedNow !== file) {
          // 같은 창인데 훅이 다른 기록을 알려 왔다 = claude 를 다시 켰다
          switchTo(hookedNow);
        }

        /*
         * 어느 대화를 보여 줄 것인가는 서버의 프로세스에게 묻는다.
         * 훅 경로는 한 번 기억하면 낡지 않아서, claude 를 다시 켜거나 훅이 안 붙은
         * 세션이면 옛 대화가 계속 열렸다. 한 서버에서 여러 claude 가 돌 때는
         * "가장 최근 파일" 도 남의 대화를 가리킨다.
         */
        /*
         * 훅이 알려 준 경로가 있으면 일단 그것으로 먼저 그린다(바로 보이는 쪽이 낫다).
         * 맞는지는 곧바로(다음 1.5초 안에) 서버에 확인해서, 다르면 갈아탄다.
         */
        if (!file && hookedNow) {
          file = hookedNow;
          title.title = file;
          resolvedAt = Date.now() - RESOLVE_EVERY + 1500;
        }

        /*
         * 보여 줄 것이 없으면(이어진 기록이 사라졌거나 아직 아무것도 못 그렸으면)
         * 더 자주 다시 찾아본다 — 화면 글로 맞추는 길은 화면이 바뀌면 통할 수 있다.
         */
        const every = gone || !items.length ? RESOLVE_SOON : RESOLVE_EVERY;
        if (!file || paneChanged || Date.now() - resolvedAt > every) {
          resolvedAt = Date.now();
          const found = await api.claudechat.find({
            sessionId: sid,
            cwd: opts.cwd ? opts.cwd() : '',
            tty: opts.tty ? opts.tty() : '',
            hint: hookedNow,
            screen: opts.screen ? opts.screen() : []
          });
          if (dead) return;
          if (found && found.file) {
            gone = Boolean(found.gone); // 이어진 기록이 사라진 경우 (아래에서 설명해 준다)
            if (!file) {
              file = found.file;
              title.title = file;
            } else if (found.file !== file && found.via !== 'mtime') {
              /*
               * 바뀌었으면 갈아탄다 — 단, 근거가 "가장 최근 파일" 뿐일 때는 두지 않는다.
               * 그 근거는 옆 창에서 도는 남의 대화를 가리킬 수 있기 때문이다.
               */
              switchTo(found.file);
            }
          } else if (!file) {
            empty.textContent = found && found.error === 'no-node'
              ? '이 서버에서 node 를 찾지 못해 대화 기록을 읽을 수 없습니다.'
              : 'Claude 대화 기록을 찾지 못했습니다. 이 판에서 claude 를 한 번 실행하면 보입니다.';
            return;
          }
        }
        } // fixedFile 분기 끝
        /*
         * 처음에는 "최근 몇 개" 만 가져와 바로 그린다.
         * 예전에는 뒤에서 400KB 를 통째로 가져와 수백 개를 한 번에 그렸는데, 원격
         * 서버에서는 그 데이터를 받아 오는 것도, 받아서 그리는 것도 오래 걸려
         * "대화를 불러오는 중…" 이 한참 떠 있었다.
         */
        const first = offset < 0;
        const res = await api.claudechat.read(
          first
            ? { sessionId: sid, file, mode: 'tail', n: FIRST }
            : { sessionId: sid, file, mode: 'follow', pos: offset }
        );
        if (dead) return;
        if (res && res.error === 'no-file') {
          file = null; // 세션이 바뀌었을 수 있다 — 다음 번에 다시 찾는다
          return;
        }
        /*
         * 못 읽었으면 왜 못 읽었는지 적는다.
         * 예전에는 조용히 실패해서 "대화를 불러오는 중…" 이 영영 떠 있었다
         * (서버에 node 가 PATH 에 없는 경우가 대표적이다).
         */
        if (res && res.error) {
          if (!items.length) {
            empty.textContent =
              res.error === 'no-node'
                ? '이 서버에서 node 를 찾지 못했습니다. Claude Code 가 도는 서버라면 보통 있습니다 — 로그인 셸의 PATH 를 확인해 주세요.'
                : `대화를 읽지 못했습니다 (${res.error}). 잠시 뒤 다시 시도합니다.`;
          }
          return;
        }
        // 읽긴 했는데 그릴 것이 없을 때 (소식 줄만 있는 새 세션 포함)
        if (first && !log.querySelector('.ccv-msg:not(.ccv-work), .ccv-sys')) {
          const name = String(file || '').split('/').pop();
          empty.textContent = gone
            ? '이 대화는 새 세션으로 이어졌는데, 아직 그 기록이 없습니다 ' +
              '(/clear 처럼 새로 시작했거나, 옛 기록이 지워진 경우입니다). ' +
              '새 글이 오면 바로 이어서 보여 드립니다.'
            : canType
              ? '새 Claude 세션입니다. 아래에 무엇부터 할지 적어 보세요.'
              : `이 대화에는 아직 주고받은 말이 없습니다. (${name})`;
        }
        if (res && typeof res.nextOffset === 'number') offset = res.nextOffset;
        if (first) {
          topOffset = res && typeof res.startOffset === 'number' ? res.startOffset : null;
          atStart = Boolean(res && res.atStart);
          more.classList.toggle('hidden', atStart || topOffset == null);
        }
        render((res && res.items) || []);
      } catch (e) {
        /* 한 번 못 읽어도 다음 틱에 다시 본다 */
      } finally {
        inFlight = false;
        updateState();
        reschedule();
      }
    }

    /** 위쪽(더 오래된 쪽)을 더 불러와 앞에 붙인다 */
    async function loadOlder() {
      if (loadingOlder || atStart || topOffset == null || !file) return;
      const sid = opts.sessionId();
      if (!sid) return;
      loadingOlder = true;
      more.textContent = '불러오는 중…';
      try {
        const res = await api.claudechat.read({ sessionId: sid, file, mode: 'older', pos: topOffset, n: MORE });
        if (dead) return;
        const older = (res && res.items) || [];
        if (res && typeof res.startOffset === 'number') topOffset = res.startOffset;
        atStart = Boolean(res && res.atStart) || !older.length;
        more.classList.toggle('hidden', atStart);
        if (older.length) {
          /*
           * 앞에 끼워 넣는다 — 통째로 다시 그리면 대화가 쌓일수록 눌러 둔 도구가
           * 접히고 점점 느려진다(170개에서 이미 체감된다).
           * 보고 있던 자리는 늘어난 높이만큼 내려 그대로 둔다.
           */
          const before = log.scrollHeight;
          const keep = log.scrollTop;
          const frag = document.createDocumentFragment();
          const olderCtx = { last: null, group: null };
          for (const it of older) addItem(it, frag, olderCtx);
          log.insertBefore(frag, more.nextSibling);
          items = older.concat(items);
          scrollLog(keep + (log.scrollHeight - before));
        }
      } catch (e) {
        /* 못 불러와도 아래 대화는 그대로 */
      } finally {
        loadingOlder = false;
        more.textContent = '이전 대화 더 보기';
      }
    }
    more.addEventListener('click', loadOlder);

    /*
     * 화면을 다 못 채웠는데 앞에 더 남아 있으면 스스로 더 불러온다.
     *
     * 짧은 대화에서는 스크롤이 생기지 않아 사람이 위로 올릴 길이 없다. 그러면 위에
     * "이전 대화 더 보기" 가 떠 있어도 **손으로 눌러야만** 볼 수 있었다.
     * 채워질 때까지(또는 기록의 처음까지) 몇 번 더 가져온다.
     */
    let fillTries = 0;
    function fillView() {
      if (dead || atStart || loadingOlder || topOffset == null || !file) return;
      if (log.scrollHeight > log.clientHeight + 8) { // 이미 넘친다 — 사람이 올리면 된다
        fillTries = 0;
        return;
      }
      if (fillTries >= 20) return; // 안전장치: 끝없이 부르지 않는다
      fillTries += 1;
      Promise.resolve(loadOlder()).then(() => {
        if (!dead) setTimeout(fillView, 60);
      });
    }
    /*
     * 위로 올리면 그 앞을 더 불러온다.
     *
     * 예전에는 "스크롤이 위로 움직였을 때" 만 불러왔는데, 대화가 짧으면 그 움직임이
     * 아예 오지 않아 영영 안 불러왔다. 두 가지가 겹친 탓이다.
     *   1. 바닥으로 내리는 것은 우리(프로그램)인데 lastScrollTop 을 안 맞춰 놔서,
     *      사람이 처음 위로 올린 한 번이 "내려간 것" 으로 잘못 읽혔다.
     *   2. 내용이 화면을 못 채우면 스크롤 이벤트 자체가 없다 — 휠을 아무리 굴려도
     *      scroll 이 일어나지 않는다.
     * 그래서 (1) 자리를 옮길 때마다 같이 맞추고, (2) 맨 위에서는 휠만으로도 받고,
     * (3) 화면을 못 채우면 채워질 때까지 스스로 더 불러온다.
     */
    let lastScrollTop = 0;

    /** 스크롤 자리를 옮긴다 (마지막 자리 기록도 함께 맞춘다) */
    function scrollLog(top) {
      log.scrollTop = top;
      lastScrollTop = log.scrollTop;
    }

    log.addEventListener('scroll', () => {
      const up = log.scrollTop < lastScrollTop;
      lastScrollTop = log.scrollTop;
      if (atBottom()) newBtn.classList.add('hidden');
      // 맨 위에 닿았으면 올라온 방향을 따지지 않는다 (첫 한 번을 놓치지 않게)
      if (log.scrollTop <= 0 || (up && log.scrollTop < 40)) loadOlder();
    });

    /*
     * 스크롤이 생기지 않거나 이미 맨 위일 때는 scroll 이 오지 않는다 — 휠로 받는다.
     * (터치패드의 관성까지 들어오므로 너무 자주 부르지 않게 loadOlder 가 스스로 막는다)
     */
    log.addEventListener('wheel', (e) => {
      if (e.deltaY < 0 && log.scrollTop <= 0) loadOlder();
    }, { passive: true });

    function updateState() {
      const busy = streamBusy || (opts.isBusy && opts.isBusy());
      // 승인을 기다리는 중 — 화면에서 읽었거나(붙어 보기), 카드로 띄운 질문(세션)이거나
      const waiting = Boolean((opts.isWaiting && opts.isWaiting()) || asksOpen > 0);
      // 머리줄: 무엇이 답하고 있는지(모델)와, 글을 보낼 수 있는 상태인지
      const mn = modelName(lastModel);
      title.textContent = mn ? `Claude Code · ${mn}` : 'Claude Code';
      const ready = !opts.isReady || opts.isReady();
      if (canType) {
        ta.disabled = !ready;
        send.disabled = !ready;
        ta.placeholder = !ready
          ? '연결이 끊겨 보낼 수 없습니다'
          : opts.tmuxKeys
            ? '메시지 입력 — 이 창의 Claude 에게 바로 들어갑니다 (Enter 전송)'
            : '메시지 입력 (Enter 전송 · Shift+Enter 줄바꿈 · / 로 명령)';
      } else {
        readNote.textContent = ready
          ? '읽기 전용 · 글은 터미널 화면에서 씁니다'
          : '연결이 끊겼습니다 · 다시 이어지면 계속 볼 수 있습니다';
        readBtn.disabled = !ready;
      }
      foot.classList.toggle('ccv-off', !ready);
      /*
       * 키로 답하는 승인 줄은 **터미널이 아래에 있는 모드**(붙어 보기)만 쓴다.
       * armux 세션은 그 자리에 승인 카드를 띄우고 단추로 답한다.
       */
      /*
       * 승인 단추는 화면에 정말 물음이 떠 있을 때만 띄운다.
       * (훅의 "응답 대기" 는 한참 놀고 있을 때도 오므로, 그것만 보고 띄우면
       *  물어본 것이 없는데 "1 예 / 2 아니오" 가 떠 있었다)
       */
      const asking = opts.isAsking ? Boolean(opts.isAsking()) : waiting;
      syncAsk(asking && Boolean(opts.tmuxKeys));
      const live = syncWorking(busy); // 지금 정말 일하는 중인가 (상태줄까지 보고 판단한 값)
      stop.classList.toggle('hidden', !live); // 돌고 있을 때만 멈춤 단추
      /*
       * 머리줄의 상태 글자는 대화 끝의 상태 줄이 화면 밖으로 밀렸을 때만 쓴다.
       * 둘 다 보이면 같은 말이 두 번 뜬다 (웹 Claude 에는 머리줄 표시가 없다).
       */
      jump.classList.toggle('hidden', !log.querySelector('.ccv-msg.ccv-user'));
      if (asksOpen > 0) setState('승인을 기다립니다', 'wait');
      else if (waiting) setState('응답 대기 중', 'wait');
      else if (live && !workInView()) setState('작업 중…', 'busy');
      else setState('', '');
    }

    /** 대화 끝의 상태 줄이 지금 눈에 보이는가 */
    function workInView() {
      if (work.classList.contains('hidden') || !work.isConnected) return false;
      const a = work.getBoundingClientRect();
      const b = log.getBoundingClientRect();
      return a.bottom > b.top + 4 && a.top < b.bottom - 4;
    }

    /*
     * 아래쪽 한 줄로 "지금 무슨 상태인지" 를 알려 준다.
     *
     *   작업 중 — 터미널에 떠 있는 상태줄을 그대로 (✻ Envisioning… (30s · ↓ 2.6k tokens))
     *   끝남   — 방금 끝났으면 걸린 시간과 함께 (✓ 완료 · 2분 13초)
     *   중단됨 — 사용자가 ESC 로 끊었으면 (⨯ 중단됨 · 41초)
     *
     * 끝난 표시는 다음 일이 시작될 때까지 남겨 둔다 — 자리를 비우면 "끝난 건지
     * 아직인지" 를 다시 알 수 없기 때문이다.
     */
    let turnStart = 0; // 지금 턴이 시작한 시각
    let turnTokens = ''; // 마지막으로 본 상태줄의 토큰 표시
    let lastResult = null; // { kind: 'done' | 'cancel', ms, tokens }
    let turnCost = 0; // 이 세션에 지금까지 든 돈 (claude 가 알려 준 누적값)

    const fmtSpan = (ms) => {
      const sec = Math.max(1, Math.round(ms / 1000));
      if (sec < 60) return `${sec}초`;
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      return r ? `${m}분 ${r}초` : `${m}분`;
    };

    /** 12345 → "12.3k 토큰" (천 미만은 그대로) */
    function fmtTokens(n) {
      const v = Number(n || 0);
      if (!v) return '';
      return v < 1000 ? `${v} 토큰` : `${Math.round(v / 100) / 10}k 토큰`;
    }

    /** 상태줄에서 토큰 표시만 뽑는다 ("↓ 2.6k tokens") */
    function tokensOf(line) {
      const m = /[↑↓]\s*([\d.]+[kKmM]?)\s*tokens?/.exec(line || '');
      // 세션 쪽("294 토큰")과 같은 말로 적는다 (한쪽만 영어로 보이던 것)
      return m ? `${m[1]} 토큰` : '';
    }

    /** 상태 줄을 갱신하고, 지금 일하는 중인지 돌려준다 */
    function syncWorking(busyHint) {
      const line = (opts.workingLine && opts.workingLine()) || '';
      const busy = Boolean(line || busyHint);

      const stick = atBottom();
      const after = () => { if (stick) scrollLog(log.scrollHeight); };

      if (busy) {
        if (!turnStart) turnStart = Date.now();
        if (line) turnTokens = tokensOf(line) || turnTokens;
        lastResult = null;
        lastStopped = false;
        work.classList.remove('hidden');
        work.classList.remove('ccv-done', 'ccv-cancel');
        /*
         * 승인 질문이 떠 있는 동안은 "작업 중" 이 아니라 **우리를 기다리는 중**이다.
         * 그걸 "작업 중…" 이라고 적으면, 왜 아무 일도 안 일어나는지 알 수 없다.
         */
        workText.textContent = asksOpen > 0 ? '승인을 기다리는 중…' : (line || '작업 중…');
        after();
        return true;
      }

      // 방금 끝났다 — 어떻게 끝났는지 적는다
      if (turnStart) {
        const ms = Date.now() - turnStart;
        const cancelledAt = (opts.cancelAt && opts.cancelAt()) || 0;
        const cancelled = lastStopped || cancelledAt >= turnStart - 1000;
        lastResult = { kind: cancelled ? 'cancel' : 'done', ms, tokens: turnTokens };
        turnStart = 0;
        turnTokens = '';
      }

      if (!lastResult) {
        work.classList.add('hidden');
        return false;
      }
      work.classList.remove('hidden');
      work.classList.toggle('ccv-done', lastResult.kind === 'done');
      work.classList.toggle('ccv-cancel', lastResult.kind === 'cancel');
      const span = fmtSpan(lastResult.ms);
      const tok = lastResult.tokens ? ` · ${lastResult.tokens}` : '';
      // 비용은 세션 누적값이라 "누적" 이라고 적는다 (이 턴에 든 돈이 아니다)
      const won = turnCost ? ` · 누적 $${turnCost < 0.1 ? turnCost.toFixed(3) : turnCost.toFixed(2)}` : '';
      workText.textContent = lastResult.kind === 'done'
        ? `✓ 완료 · ${span}${tok}${won}`
        : `⨯ 중단됨 · ${span}${tok}${won}`;
      after();
      return false;
    }

    /* -------------------------------- 보내기 ------------------------------- */

    /*
     * 글을 보낸다 (armux 세션 전용).
     *
     * 보내는 길은 서버의 중계기를 거친다. 그 길이 막혀 있으면(세션이 끝났거나 연결이
     * 끊겼으면) 글이 조용히 사라지고 스피너만 영영 돌았다. 그래서 보낸 결과를 보고,
     * 실패하면 **쓰던 글을 입력창에 돌려주고** 까닭을 적는다.
     */
    async function sendText() {
      if (!canType) return; // 붙어 보기 모드는 읽기 전용이다
      const text = ta.value;
      if (!text.trim()) return;
      ta.value = '';
      ta.style.height = '';
      slash.classList.add('hidden');
      showNotice('');
      /*
       * "작업 중" 을 우리가 켜는 것은 armux 세션뿐이다. 그쪽은 턴이 끝나면 끝남 줄이
       * 와서 저절로 꺼진다. 붙어 보기 쪽은 훅·화면이 알려 주므로(opts.isBusy) 우리가
       * 켜면 끌 사람이 없어 스피너가 영영 돈다.
       */
      if (!opts.isBusy) streamBusy = true;
      awaitingEcho = text; // 터미널에 그대로 들어갔는지 뒤에서 대조한다
      echoAt = Date.now();
      lastChangeAt = Date.now(); // 방금 보냈으니 한동안 자주 들여다본다
      updateState();
      reschedule();
      let res = null;
      try {
        res = await opts.send(text);
      } catch (e) {
        res = { ok: false, error: String((e && e.message) || e) };
      }
      const why = failedWhy(res);
      if (why) {
        streamBusy = false;
        // 글을 돌려준다 (사람이 다시 치게 하지 않는다)
        ta.value = ta.value ? `${text}\n${ta.value}` : text;
        autosize();
        showNotice(`보내지 못했습니다 — ${why}. 글은 그대로 두었습니다.`);
        updateState();
        return;
      }
      setTimeout(tick, 350);
    }
    send.addEventListener('click', sendText);

    /*
     * tmux 단축키(Ctrl+B 등)는 채팅 화면에서도 그대로 통해야 한다.
     *
     * 채팅은 터미널 위에 덮인 화면일 뿐, 그 아래 tmux 는 살아 있다. 그래서 Ctrl+<글자>
     * 는 입력창에 적지 않고 터미널로 그대로 보낸다. tmux 는 "앞키 → 다음 키" 두 번에
     * 나눠 받으므로, 앞키를 보낸 뒤 3초 동안은 다음 키 하나도 터미널로 넘긴다
     * (Ctrl+B 다음의 s · c · % 같은 것들).
     */
    let prefixUntil = 0;
    const CTRL_WORD = /^[a-zA-Z[\]\\^_]$/;
    /*
     * 입력창이 없는 모드(앞으로 생길 수 있다)에서도 단축키는 통해야 하므로,
     * 그때는 화면 자체가 키를 받는다 (root.tabIndex = -1 → focus() 로만 손이 간다).
     */
    const keyTarget = canType ? ta : root;
    if (!canType) {
      root.tabIndex = -1;
      root.addEventListener('mouseup', () => {
        const sel = window.getSelection && String(window.getSelection());
        if (sel) return; // 글을 고르는 중이면 그대로 둔다
        if (root.contains(document.activeElement) && document.activeElement !== document.body) return;
        try { root.focus({ preventScroll: true }); } catch (e) { root.focus(); }
      });
    }

    /*
     * Ctrl+<글자> 를 터미널로 넘기는 것은 **그 아래에 진짜 터미널이 있는 모드**
     * (붙어 보기)에서만 한다. armux 세션 화면에는 넘길 터미널이 없어(opts.write 가
     * 빈 함수다), 거기서도 가로채면 입력창의 Ctrl+A(전체 선택) 같은 글자 편집 키가
     * 먹지 않고 "tmux 키 전달 중…" 만 떴다.
     */
    if (opts.tmuxKeys) {
      keyTarget.addEventListener('keydown', (e) => {
        const now = Date.now();
        // 앞키를 막 눌렀으면 다음 키 하나는 tmux 몫이다
        if (now < prefixUntil && !e.metaKey && !e.altKey) {
          if (e.key === 'Shift' || e.key === 'Control') return;
          prefixUntil = 0;
          /*
           * 한글 입력기가 켜져 있으면 keydown 의 key 가 'Process' 로 온다.
           * 그러면 tmux 앞키 다음 글자(s · c · % …)를 못 알아봐서 단축키가 먹지 않았다.
           * 그때는 자판 자리(code)로 글자를 되살린다.
           */
          const byCode = /^Key([A-Z])$/.exec(e.code || '');
          const ch = e.key.length === 1 ? e.key : byCode ? byCode[1].toLowerCase() : '';
          if (ch || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
            e.preventDefault();
            e.stopPropagation();
            const seq =
              e.key === 'ArrowLeft' ? '\x1b[D' : e.key === 'ArrowRight' ? '\x1b[C'
              : e.key === 'ArrowUp' ? '\x1b[A' : e.key === 'ArrowDown' ? '\x1b[B' : ch;
            opts.write(seq);
            setState('tmux 로 보냈습니다', '');
            setTimeout(updateState, 1200);
            return;
          }
        }
        if (e.ctrlKey && !e.metaKey && !e.altKey && CTRL_WORD.test(e.key)) {
          // 글을 고르거나 입력창에서 편집하는 중의 복사·붙여넣기는 그대로 둔다
          const keep = ['a', 'c', 'v', 'x', 'z', 'y'];
          const low = e.key.toLowerCase();
          if (keep.includes(low) && !e.shiftKey && window.getSelection && String(window.getSelection())) return;
          if (canType && ['c', 'v', 'x', 'z', 'y'].includes(low) && ta.selectionStart !== ta.selectionEnd) return;
          e.preventDefault();
          e.stopPropagation();
          const code = low.charCodeAt(0) - 96; // a→1 … z→26
          opts.write(String.fromCharCode(code > 0 && code < 27 ? code : e.key.charCodeAt(0) & 31));
          prefixUntil = Date.now() + 3000; // tmux 앞키일 수 있다 — 다음 키도 넘긴다
          setState('tmux 키 전달 중…', '');
          setTimeout(updateState, 1500);
        }
      }, true);
    }

    /* ------------------------- 슬래시 명령 거들기 -------------------------- */
    /*
     * /model · /clear 같은 명령은 claude 가 알아서 처리한다 (우리는 글을 그대로
     * 넘길 뿐이다). 다만 어떤 명령이 있는지는 세션이 뜰 때 받아 두었으므로,
     * "/" 로 시작하면 그 목록에서 골라 넣게 거들어 준다.
     */
    let slashPick = 0; // 지금 짚고 있는 줄
    function slashMatches() {
      const m = /^\/([^\s]*)$/.exec(ta.value || '');
      if (!m || !slashCmds.length) return [];
      const q = m[1].toLowerCase();
      return slashCmds.filter((n) => n.toLowerCase().startsWith(q)).slice(0, 8);
    }
    function syncSlash() {
      const list = canType ? slashMatches() : [];
      slash.innerHTML = '';
      slash.classList.toggle('hidden', !list.length);
      if (!list.length) return;
      if (slashPick >= list.length) slashPick = 0;
      list.forEach((name, i) => {
        const b = document.createElement('button');
        b.className = `ccv-slash-row${i === slashPick ? ' on' : ''}`;
        b.textContent = `/${name}`;
        b.addEventListener('click', () => takeSlash(name));
        slash.appendChild(b);
      });
    }
    /** 고른 명령을 입력창에 넣는다 (보내지는 않는다 — 뒤에 말을 더 붙일 수 있다) */
    function takeSlash(name) {
      ta.value = `/${name} `;
      slash.classList.add('hidden');
      ta.focus();
      autosize();
    }

    keyTarget.addEventListener('keydown', (e) => {
      // 슬래시 목록이 떠 있으면 위·아래·Tab·Enter 는 그 목록의 것이다
      const open = canType && !slash.classList.contains('hidden');
      if (open && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        const list = slashMatches();
        if (!list.length) return;
        slashPick = e.key === 'ArrowUp'
          ? (slashPick - 1 + list.length) % list.length
          : (slashPick + 1) % list.length;
        syncSlash();
        return;
      }
      // Tab 은 고른 것을 입력창에 채워 넣는다 (claude 터미널과 같게)
      if (open && e.key === 'Tab') {
        e.preventDefault();
        const list = slashMatches();
        if (list.length) takeSlash(list[slashPick] || list[0]);
        return;
      }
      if (open && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        const list = slashMatches();
        if (list.length) {
          e.preventDefault();
          takeSlash(list[slashPick] || list[0]);
          return;
        }
      }
      if (open && e.key === 'Escape') {
        e.preventDefault();
        slash.classList.add('hidden');
        return;
      }
      if (canType && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        sendText();
      }
      /*
       * Esc — 돌고 있는 작업만 끊는다.
       *
       * 붙어 보기(터미널에 붙은 Claude)는 Esc 를 그대로 터미널에 흘려 보낸다 —
       * 그쪽에서는 메뉴를 닫거나 입력줄을 비우는 평범한 키다.
       * armux 세션은 일하고 있지 않을 때 Esc 를 보내지 않는다. 쓰던 글만 비운다.
       */
      if (e.key === 'Escape') {
        e.preventDefault();
        const busy = streamBusy || (opts.isBusy && opts.isBusy());
        if (busy) {
          if (opts.interrupt) opts.interrupt();
          else opts.write('\x1b');
          return;
        }
        if (opts.tmuxKeys) {
          opts.write('\x1b');
          return;
        }
        if (canType && ta.value) {
          ta.value = '';
          autosize();
          slash.classList.add('hidden');
        }
      }
    });
    const autosize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
      // 글이 한 줄일 때도 줄자(스크롤바)가 비치던 것 — 넘칠 때만 보인다
      ta.style.overflowY = ta.scrollHeight > 160 ? 'auto' : 'hidden';
    };
    ta.style.overflowY = 'hidden'; // 처음부터 (아래 autosize 가 필요할 때만 켠다)
    ta.addEventListener('input', () => {
      autosize();
      slashPick = 0;
      syncSlash();
      showNotice(''); // 다시 쓰기 시작했으면 지난 알림은 치운다
    });

    /* ----------------------- 파일·그림 붙여넣기 ---------------------------- */
    /*
     * 터미널에서 하던 것과 같다 — 내 PC 의 파일(또는 클립보드 그림)을 서버의
     * ~/.armux/dropped 에 올리고, 그 "서버 경로" 를 입력창에 적어 준다.
     * Claude 는 경로를 받아 그 파일을 읽는다.
     */
    function insertAtCaret(text) {
      const at = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
      const to = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : at;
      ta.value = ta.value.slice(0, at) + text + ta.value.slice(to);
      const pos = at + text.length;
      try { ta.setSelectionRange(pos, pos); } catch (e) { /* 포커스가 없으면 그만 */ }
      autosize();
    }

    /** 올린 경로들을 입력창에 적는다 (공백이 든 경로는 따옴표로 감싼다) */
    function putPaths(paths) {
      const list = (paths || []).filter(Boolean);
      if (!list.length) return;
      const quoted = list.map((p) => (/[^\w./\-가-힣]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p));
      const pad = ta.value && !/\s$/.test(ta.value.slice(0, ta.selectionStart || 0)) ? ' ' : '';
      insertAtCaret(`${pad}${quoted.join(' ')} `);
    }

    /** 이벤트에서 내 PC 파일 경로들을 뽑는다 */
    function pathsFrom(list) {
      if (!opts.pathForFile) return [];
      return Array.from(list || [])
        .map((f) => opts.pathForFile(f))
        .filter(Boolean);
    }

    ta.addEventListener('paste', (e) => {
      const types = Array.from((e.clipboardData && e.clipboardData.types) || []);
      const files = pathsFrom(e.clipboardData && e.clipboardData.files);
      if (files.length && opts.attachFiles) {
        e.preventDefault();
        setState('파일을 올리는 중…', '');
        opts.attachFiles(files)
          .then((paths) => putPaths(paths))
          .catch((err) => showNotice(`파일을 올리지 못했습니다 — ${String((err && err.message) || err)}`))
          .then(() => setTimeout(() => { if (!dead) updateState(); }, 2500));
        return;
      }
      // 스크린샷처럼 경로가 없는 그림은 본체(main)가 클립보드에서 직접 읽는다
      if (types.includes('Files') && opts.attachClipboardImage) {
        e.preventDefault();
        setState('그림을 올리는 중…', '');
        opts.attachClipboardImage()
          .then((r) => { if (r && r.paths) putPaths(r.paths); })
          .catch((err) => showNotice(`그림을 올리지 못했습니다 — ${String((err && err.message) || err)}`))
          .then(() => setTimeout(() => { if (!dead) updateState(); }, 2500));
      }
    });

    // 입력창(과 채팅 화면)에 파일을 끌어다 놓아도 같다
    const onDrag = (e) => {
      if (!Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      root.classList.add('ccv-dragging');
    };
    root.addEventListener('dragover', onDrag);
    root.addEventListener('dragenter', onDrag);
    root.addEventListener('dragleave', () => root.classList.remove('ccv-dragging'));
    root.addEventListener('drop', (e) => {
      root.classList.remove('ccv-dragging');
      const files = pathsFrom(e.dataTransfer && e.dataTransfer.files);
      if (!canType || !files.length || !opts.attachFiles) return; // 적을 입력창이 없으면 그만
      e.preventDefault();
      e.stopPropagation();
      setState('파일을 올리는 중…', '');
      opts.attachFiles(files)
        .then((paths) => { putPaths(paths); ta.focus(); })
        .catch((err) => showNotice(`파일을 올리지 못했습니다 — ${String((err && err.message) || err)}`))
        .then(() => setTimeout(() => { if (!dead) updateState(); }, 2500));
    });

    /* --------------------- 터미널 화면에서 읽는 것 --------------------------- */
    /*
     * 이 채팅은 터미널에 **글을 쳐 넣지 않는다.** 화면은 글이 아니라 그림이라,
     * 접히거나 잘린 글을 다시 글로 되돌리면 꼭 어딘가 어긋났다 (앞부분만 보내지거나
     * 같은 말이 두 번 올라가는 버그의 뿌리였다). 그래서 글을 보내는 길은 하나뿐이다 —
     * armux 세션(✳)으로 한 줄을 그대로 건네는 것.
     *
     * 화면에서 읽는 것은 "지금 승인 질문이 떠 있는가" 와 "선택지가 무엇인가" 뿐이고,
     * 거기에 보내는 것도 키 하나(1 · 2 · Esc)다.
     */
    /*
     * 다시 볼 간격은 상황에 맞춘다.
     * 조용할 때까지 1.2초마다 두드리면, 원격 서버에 그만큼 명령을 계속 보내는 셈이다.
     * (작업 중이거나 방금 글이 붙었으면 빠르게, 아니면 느리게)
     */
    function reschedule() {
      const busy = streamBusy || (opts.isBusy && opts.isBusy()) || Date.now() - lastChangeAt < 10000;
      const want = busy ? POLL_FAST : POLL_SLOW;
      if (want === pollEvery) return;
      pollEvery = want;
      if (timer) clearInterval(timer);
      timer = setInterval(tick, pollEvery);
    }

    timer = setInterval(tick, pollEvery);
    /*
     * 화면에서 바로 읽는 것들(작업 상태줄 · 승인 선택지 · 연결 상태)은 서버에 묻지
     * 않으므로 자주 다시 본다. 선택지는 질문이 뜨고 한 박자 뒤에 그려지기 때문에,
     * 한 번만 보고 말면 "1 예 / 2 아니오" 기본 버튼에서 바뀌지 않는다.
     */
    const workTimer = setInterval(() => {
      if (!root.isConnected || root.offsetParent === null) return; // 가려져 있으면 쉰다
      updateState();
      leaveIfNotAgent(); // 터미널이 Claude 를 벗어났으면 따라 나간다
    }, 400);

    /*
     * 터미널 화면이 Claude 를 벗어나면(Ctrl+B s 로 tmux 메뉴를 열거나 다른 창으로
     * 넘어가면) 채팅 화면도 같이 내려온다. 프로세스는 그대로라 "claude 가 도는 판"
     * 이지만, 지금 보고 있는 화면이 Claude 가 아니면 채팅만 떠 있어 봐야 소용없다.
     * 한두 프레임 다시 그리는 사이를 넘기려고 잠깐(1.2초) 기다렸다 나간다.
     */
    /** 터미널 화면으로 돌아간다 (채팅은 덮개일 뿐, 그 아래 터미널은 그대로다) */
    function backToTerminal() {
      if (opts.onBackToTerminal) opts.onBackToTerminal();
    }

    function leaveIfNotAgent() {
      if (!opts.isAgentScreen || !opts.onBackToTerminal) return;
      if (opts.isAgentScreen()) {
        sawAgent = true;
        notAgentSince = 0;
        return;
      }
      // 한 번도 Claude 화면을 본 적이 없으면 내보내지 않는다 (잘못 짚고 쫓아내지 않게)
      if (!sawAgent) return;
      if (!notAgentSince) {
        notAgentSince = Date.now();
        return;
      }
      if (Date.now() - notAgentSince < 1200) return;
      notAgentSince = 0;
      backToTerminal(); // 지금 화면은 Claude 가 아니다
    }
    tick();

    return {
      el: root,
      focus: () => (canType ? ta : root).focus(),
      refresh: () => tick(),
      sync: () => updateState(),
      dispose: () => {
        dead = true;
        if (timer) clearInterval(timer);
        clearInterval(workTimer);
        timer = null;
      }
    };
  }

  return { create };
})();
