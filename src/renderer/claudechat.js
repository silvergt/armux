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
  const POLL_MS = 1200;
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

    root.append(head, log, ask, foot);

    /* ------------------------------- 상태 -------------------------------- */
    let file = null;
    let offset = -1;
    let paneKey = null; // 지금 보고 있는 tmux 창 (바뀌면 기록도 갈아탄다)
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
    function redrawAll() {
      const all = items.slice();
      log.innerHTML = '';
      seen.clear();
      pendingThinking.length = 0;
      lastRole = null;
      for (const it of all) addItem(it);
      log.scrollTop = log.scrollHeight;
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
      const stick = atBottom();
      if (empty.parentNode) empty.remove();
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
              empty.textContent =
                'Claude 대화 기록을 찾지 못했습니다. 이 판에서 claude 를 한 번 실행하면 보입니다.';
              return;
            }
            file = found.file;
          }
          title.title = file;
        }
        const res = await api.claudechat.read({ sessionId: sid, file, offset });
        if (dead) return;
        if (res && res.error === 'no-file') {
          file = null; // 세션이 바뀌었을 수 있다 — 다음 번에 다시 찾는다
          return;
        }
        if (res && typeof res.nextOffset === 'number') offset = res.nextOffset;
        render((res && res.items) || []);
      } catch (e) {
        /* 한 번 못 읽어도 다음 틱에 다시 본다 */
      } finally {
        updateState();
      }
    }

    function updateState() {
      const busy = opts.isBusy && opts.isBusy();
      const waiting = opts.isWaiting && opts.isWaiting();
      ask.classList.toggle('hidden', !waiting);
      if (waiting) setState('응답 대기 중', 'wait');
      else if (busy) setState('작업 중…', 'busy');
      else setState('', '');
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

    timer = setInterval(tick, POLL_MS);
    tick();

    return {
      el: root,
      focus: () => ta.focus(),
      refresh: () => tick(),
      sync: () => updateState(),
      dispose: () => {
        dead = true;
        if (timer) clearInterval(timer);
        timer = null;
      }
    };
  }

  return { create };
})();
