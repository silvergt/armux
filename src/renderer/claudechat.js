'use strict';

/**
 * 터미널에서 돌고 있는 Claude Code 를 "채팅 화면" 으로 보여 준다.
 *
 * 서버에서 도는 것은 그대로다(tmux 안의 claude). 보는 방식만 바꾼다.
 *   읽기 — Claude Code 가 남기는 대화 기록(jsonl)을 1.2초마다 새로 붙은 만큼만 읽어 그린다
 *   쓰기 — 입력창에 쓴 글을 그 판의 터미널로 그대로 넣는다 (사람이 친 것과 똑같다)
 *
 * 그래서 터미널을 끄거나 가로채지 않는다. 버튼 하나로 터미널 화면과 오갈 수 있고,
 * 채팅 화면에서 한 말은 터미널에도 그대로 남는다.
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
    btnTerm.addEventListener('click', () => opts.onBackToTerminal && opts.onBackToTerminal());
    head.append(title, state, spacer, btnThink, btnTerm);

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

    /* ------------------------------ 승인 버튼 ------------------------------ */
    const ask = document.createElement('div');
    ask.className = 'ccv-ask hidden';
    const askLabel = document.createElement('span');
    askLabel.textContent = 'Claude 가 답을 기다리고 있습니다';
    const mkAsk = (label, keys, tip) => {
      const b = document.createElement('button');
      b.className = 'ccv-askbtn';
      b.textContent = label;
      b.title = tip || '';
      b.addEventListener('click', () => opts.write(keys));
      return b;
    };
    ask.append(
      askLabel,
      mkAsk('1 예', '1', '1 번을 고릅니다'),
      mkAsk('2 아니오', '2', '2 번을 고릅니다'),
      mkAsk('Enter', '\r', '그냥 Enter'),
      mkAsk('Esc 중단', '\x1b', '지금 작업을 끊습니다')
    );

    /* ------------------------------ 작업 중 줄 ----------------------------- */
    /*
     * 터미널 아래쪽에 떠 있는 Claude 의 작업 상태줄을 그대로 비춘다.
     *   "✻ Envisioning… (30s · ↓ 2.6k tokens · thinking more)"
     * 채팅만 보고 있어도 지금 일하는 중인지, 얼마나 됐는지 바로 알 수 있어야 한다.
     */
    const work = document.createElement('div');
    work.className = 'ccv-work hidden';
    const workDot = document.createElement('span');
    workDot.className = 'ccv-work-dot';
    const workText = document.createElement('span');
    workText.className = 'ccv-work-text';
    const workStop = document.createElement('button');
    workStop.className = 'ccv-work-stop';
    workStop.textContent = 'Esc 중단';
    workStop.title = '지금 작업을 끊습니다';
    workStop.addEventListener('click', () => opts.write('\x1b'));
    work.append(workDot, workText, workStop);

    /* ------------------------------- 입력창 ------------------------------- */
    const foot = document.createElement('div');
    foot.className = 'ccv-foot';
    const ta = document.createElement('textarea');
    ta.className = 'ccv-input';
    ta.rows = 1;
    ta.placeholder = '메시지 입력 (Enter 전송 · Shift+Enter 줄바꿈)';
    const send = document.createElement('button');
    send.className = 'ccv-send';
    send.textContent = '전송';
    foot.append(ta, send);

    root.append(head, log, work, ask, foot);

    /* ------------------------------- 상태 -------------------------------- */
    let file = null;
    let offset = -1;
    let paneKey = null; // 지금 보고 있는 tmux 창 (바뀌면 기록도 갈아탄다)
    let topOffset = null; // 지금 화면에 올라온 것 중 가장 앞 자리 (그 앞을 더 불러올 때 쓴다)
    let atStart = false; // 기록의 맨 처음까지 올라왔다
    let loadingOlder = false;
    let lastChangeAt = Date.now();
    let pollEvery = POLL_FAST;
    const FIRST = 20; // 열 때 먼저 그리는 개수
    const MORE = 30; // 위로 올릴 때 더 가져오는 개수
    let timer = null;
    let dead = false;
    let showThinking = false;
    let items = []; // 그린 메시지들 (uuid 로 중복을 막는다)
    const seen = new Set();
    const pendingThinking = []; // 감춰 둔 "생각만 있는 메시지" (보기를 켜면 그때 그린다)
    const openTools = new Set(); // 펼쳐 둔 도구 호출

    btnThink.addEventListener('click', () => {
      showThinking = !showThinking;
      btnThink.classList.toggle('on', showThinking);
      root.classList.toggle('ccv-thinking', showThinking);
      // 켜는 순간, 그동안 건너뛴 "생각만 있는 메시지" 까지 포함해 처음부터 다시 그린다
      redrawAll();
    });

    /** 지금까지 받은 메시지로 화면을 처음부터 다시 그린다 */
    function redrawAll(toBottom = true) {
      const all = items.slice();
      log.innerHTML = '';
      log.appendChild(more); // "이전 대화 더 보기" 는 늘 맨 위에
      seen.clear();
      pendingThinking.length = 0;
      lastRole = null;
      for (const it of all) addItem(it);
      if (toBottom) log.scrollTop = log.scrollHeight;
    }

    /** 바닥에 붙어 있었는지 (새 글이 와도 읽던 자리를 뺏지 않는다) */
    const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;

    function setState(text, kind) {
      state.textContent = text || '';
      state.className = `ccv-state${kind ? ' ccv-' + kind : ''}`;
    }

    /* ------------------------------- 그리기 ------------------------------- */

    function blockEl(b) {
      if (b.t === 'text') {
        const d = document.createElement('div');
        // ac-md 를 같이 쓴다 — 표·코드블록·링크 스타일이 이미 거기에 맞춰져 있다
        d.className = 'ac-md ccv-md';
        if (window.Markdown) window.Markdown.into(d, b.text); // 링크·복사 버튼까지 묶어 준다
        else d.textContent = b.text;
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
        line.innerHTML = `<span class="ccv-tool-name">${esc(b.name)}</span>${sum ? `<span class="ccv-tool-sum">${esc(sum)}</span>` : ''}<span class="ccv-caret">▸</span>`;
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
        const first = String(b.text || '').split('\n')[0].slice(0, 100);
        sm.textContent = `${b.error ? '오류' : '결과'}${first ? ` · ${first}` : ''}`;
        const pre = document.createElement('pre');
        pre.textContent = b.text;
        d.append(sm, pre);
        return d;
      }
      return document.createElement('span');
    }

    let lastRole = null;

    function addItem(it) {
      if (it.uuid && seen.has(it.uuid)) return;
      if (it.uuid) seen.add(it.uuid);
      // 생각만 있는 메시지는 "생각 보기" 를 켰을 때만 (안 그러면 빈 줄만 남는다)
      const onlyThinking = it.blocks.every((b) => b.t === 'thinking');
      if (onlyThinking && !showThinking) {
        pendingThinking.push(it);
        return;
      }
      // 도구 결과만 있는 사용자 메시지는 바로 앞 도구 호출 아래에 붙인다(말풍선을 만들지 않는다)
      const onlyResults = it.role === 'user' && it.blocks.every((b) => b.t === 'result');
      if (onlyResults) {
        const host = log.querySelector('.ccv-msg:last-child .ccv-blocks') || log;
        for (const b of it.blocks) host.appendChild(blockEl(b));
        return;
      }
      const msg = document.createElement('div');
      msg.className = `ccv-msg ccv-${it.role}`;
      // 같은 쪽이 연달아 말하면 이름을 한 번만 적는다
      if (it.role !== lastRole) {
        const who = document.createElement('div');
        who.className = 'ccv-who';
        who.textContent = it.role === 'user' ? '나' : 'Claude';
        msg.appendChild(who);
      }
      lastRole = it.role;
      const blocks = document.createElement('div');
      blocks.className = 'ccv-blocks';
      for (const b of it.blocks) blocks.appendChild(blockEl(b));
      msg.appendChild(blocks);
      log.appendChild(msg);
    }

    function render(newItems) {
      if (!newItems.length) return;
      lastChangeAt = Date.now();
      const stick = atBottom();
      if (empty.parentNode) empty.remove();
      if (!more.parentNode) log.insertBefore(more, log.firstChild);
      for (const it of newItems) addItem(it);
      items = items.concat(newItems);
      if (stick) log.scrollTop = log.scrollHeight;
    }

    /* ------------------------------- 불러오기 ------------------------------ */

    let switchedByUser = false;

    /** 다른 대화 기록으로 갈아탄다 (tmux 창을 바꿨거나 claude 를 다시 켠 경우) */
    function switchTo(next) {
      file = next;
      offset = -1;
      topOffset = null;
      atStart = false;
      more.classList.add('hidden');
      items = [];
      seen.clear();
      pendingThinking.length = 0;
      lastRole = null;
      log.innerHTML = '';
      log.appendChild(empty);
      empty.textContent = '대화를 불러오는 중…';
      title.title = next;
    }

    async function tick() {
      if (dead) return;
      const sid = opts.sessionId();
      if (!sid) return;
      try {
        /*
         * tmux 창을 바꿨으면 그 창의 claude 로 갈아탄다.
         * (한 연결 안에서 창마다 claude 를 돌리는 경우 — 보고 있는 것과 채팅이 달라지면 안 된다)
         */
        const key = opts.paneKey ? opts.paneKey() : null;
        const hookedNow = (opts.transcript && opts.transcript()) || '';
        if (key && paneKey && key !== paneKey) {
          paneKey = key;
          if (hookedNow && hookedNow !== file) switchTo(hookedNow);
        } else if (!paneKey) {
          paneKey = key;
        } else if (hookedNow && file && hookedNow !== file && !switchedByUser) {
          // 같은 창인데 기록이 바뀌었다 = claude 를 다시 켰다
          switchTo(hookedNow);
        }

        if (!file) {
          const hooked = hookedNow;
          if (hooked) file = hooked;
          else {
            const found = await api.claudechat.find({ sessionId: sid, cwd: opts.cwd ? opts.cwd() : '' });
            if (!found || !found.file) {
              empty.textContent = found && found.error === 'no-node'
                ? '이 서버에서 node 를 찾지 못해 대화 기록을 읽을 수 없습니다.'
                : 'Claude 대화 기록을 찾지 못했습니다. 이 판에서 claude 를 한 번 실행하면 보입니다.';
              return;
            }
            file = found.file;
          }
          title.title = file;
        }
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
        // 읽긴 했는데 아무것도 없을 때 (이제 막 시작한 세션)
        if (first && !(res.items || []).length && !items.length) {
          empty.textContent = '이 대화에는 아직 주고받은 말이 없습니다.';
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
          // 보고 있던 자리를 지키며 위에 끼워 넣는다
          const before = log.scrollHeight;
          const keep = log.scrollTop;
          items = older.concat(items);
          redrawAll(false);
          log.scrollTop = keep + (log.scrollHeight - before);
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
     * 사람이 직접 위로 올렸을 때만 그 앞을 더 불러온다.
     * 그냥 "맨 위에 있다" 로 판단하면, 대화가 짧아 스크롤이 생기지 않는 경우에도
     * 계속 불러오게 된다.
     */
    let lastScrollTop = 0;
    log.addEventListener('scroll', () => {
      const up = log.scrollTop < lastScrollTop;
      lastScrollTop = log.scrollTop;
      if (up && log.scrollTop < 40) loadOlder();
    });

    function updateState() {
      const busy = opts.isBusy && opts.isBusy();
      const waiting = opts.isWaiting && opts.isWaiting();
      ask.classList.toggle('hidden', !waiting);
      if (waiting) setState('응답 대기 중', 'wait');
      else if (busy) setState('작업 중…', 'busy');
      else setState('', '');
      syncWorking(busy);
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

    const fmtSpan = (ms) => {
      const sec = Math.max(1, Math.round(ms / 1000));
      if (sec < 60) return `${sec}초`;
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      return r ? `${m}분 ${r}초` : `${m}분`;
    };

    /** 상태줄에서 토큰 표시만 뽑는다 ("↓ 2.6k tokens") */
    function tokensOf(line) {
      const m = /[↑↓]\s*[\d.]+[kKmM]?\s*tokens?/.exec(line || '');
      return m ? m[0].trim() : '';
    }

    function syncWorking(busyHint) {
      const line = (opts.workingLine && opts.workingLine()) || '';
      const busy = Boolean(line || busyHint);

      if (busy) {
        if (!turnStart) turnStart = Date.now();
        if (line) turnTokens = tokensOf(line) || turnTokens;
        lastResult = null;
        work.classList.remove('hidden');
        work.classList.remove('ccv-done', 'ccv-cancel');
        workStop.classList.remove('hidden');
        workText.textContent = line || '작업 중…';
        return;
      }

      // 방금 끝났다 — 어떻게 끝났는지 적는다
      if (turnStart) {
        const ms = Date.now() - turnStart;
        const cancelledAt = (opts.cancelAt && opts.cancelAt()) || 0;
        const cancelled = cancelledAt >= turnStart - 1000;
        lastResult = { kind: cancelled ? 'cancel' : 'done', ms, tokens: turnTokens };
        turnStart = 0;
        turnTokens = '';
      }

      if (!lastResult) {
        work.classList.add('hidden');
        return;
      }
      work.classList.remove('hidden');
      work.classList.toggle('ccv-done', lastResult.kind === 'done');
      work.classList.toggle('ccv-cancel', lastResult.kind === 'cancel');
      workStop.classList.add('hidden'); // 끝난 일은 끊을 것이 없다
      const span = fmtSpan(lastResult.ms);
      const tok = lastResult.tokens ? ` · ${lastResult.tokens}` : '';
      workText.textContent = lastResult.kind === 'done' ? `✓ 완료 · ${span}${tok}` : `⨯ 중단됨 · ${span}${tok}`;
    }

    /* -------------------------------- 보내기 ------------------------------- */

    function sendText() {
      const text = ta.value;
      if (!text.trim()) return;
      ta.value = '';
      ta.style.height = '';
      /*
       * 사람이 친 것과 똑같이 그 판의 터미널로 넣는다.
       * 여러 줄은 "붙여넣기" 로 감싸야 한다 — 그냥 넣으면 줄마다 Enter 가 되어
       * 문장이 토막 난 채로 여러 번 전송된다.
       */
      if (text.includes('\n')) opts.write(`\x1b[200~${text}\x1b[201~\r`);
      else opts.write(`${text}\r`);
      lastChangeAt = Date.now(); // 방금 보냈으니 한동안 자주 들여다본다
      reschedule();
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
    ta.addEventListener('keydown', (e) => {
      const now = Date.now();
      // 앞키를 막 눌렀으면 다음 키 하나는 tmux 몫이다
      if (now < prefixUntil && !e.metaKey && !e.altKey) {
        if (e.key === 'Shift' || e.key === 'Control') return;
        prefixUntil = 0;
        if (e.key.length === 1 || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          e.preventDefault();
          e.stopPropagation();
          const seq =
            e.key === 'ArrowLeft' ? '\x1b[D' : e.key === 'ArrowRight' ? '\x1b[C'
            : e.key === 'ArrowUp' ? '\x1b[A' : e.key === 'ArrowDown' ? '\x1b[B' : e.key;
          opts.write(seq);
          setState('tmux 로 보냈습니다', '');
          setTimeout(updateState, 1200);
          return;
        }
      }
      // Ctrl+<글자> 는 터미널(tmux)로. 단, 글자 편집에 쓰는 몇 가지는 그대로 둔다.
      if (e.ctrlKey && !e.metaKey && !e.altKey && CTRL_WORD.test(e.key)) {
        const keep = ['a', 'c', 'v', 'x', 'z', 'y'];
        if (keep.includes(e.key.toLowerCase()) && !e.shiftKey && window.getSelection && String(window.getSelection())) return;
        if (['c', 'v', 'x', 'z', 'y'].includes(e.key.toLowerCase()) && ta.selectionStart !== ta.selectionEnd) return;
        e.preventDefault();
        e.stopPropagation();
        const code = e.key.toLowerCase().charCodeAt(0) - 96; // a→1 … z→26
        opts.write(String.fromCharCode(code > 0 && code < 27 ? code : e.key.charCodeAt(0) & 31));
        prefixUntil = Date.now() + 3000; // tmux 앞키일 수 있다 — 다음 키도 넘긴다
        setState('tmux 키 전달 중…', '');
        setTimeout(updateState, 1500);
      }
    }, true);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        sendText();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        opts.write('\x1b'); // 작업 끊기
      }
    });
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
    });

    /*
     * 다시 볼 간격은 상황에 맞춘다.
     * 조용할 때까지 1.2초마다 두드리면, 원격 서버에 그만큼 명령을 계속 보내는 셈이다.
     * (작업 중이거나 방금 글이 붙었으면 빠르게, 아니면 느리게)
     */
    function reschedule() {
      const busy = (opts.isBusy && opts.isBusy()) || Date.now() - lastChangeAt < 10000;
      const want = busy ? POLL_FAST : POLL_SLOW;
      if (want === pollEvery) return;
      pollEvery = want;
      if (timer) clearInterval(timer);
      timer = setInterval(tick, pollEvery);
    }

    timer = setInterval(tick, pollEvery);
    // 상태줄은 터미널 화면에서 바로 읽으므로 서버에 묻지 않는다 — 자주 갱신해도 된다
    const workTimer = setInterval(() => syncWorking(opts.isBusy && opts.isBusy()), 400);
    tick();

    return {
      el: root,
      focus: () => ta.focus(),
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
