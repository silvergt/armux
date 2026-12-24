'use strict';
/*
 * 대화 기록 한 줄 → 화면에 쓸 메시지.
 *
 * 예전에는 이 일을 "서버에서" 했다(원격 node 스크립트). 그런데 Claude Code 는 혼자
 * 도는 실행 파일이라, node 가 아예 없는 서버가 흔하다 — 그런 곳에서는 채팅이
 * "node 를 찾지 못했습니다" 로 멈췄다.
 *
 * 그래서 서버에서는 바이트만 잘라 오고(POSIX 도구면 충분하다) 뜻풀이는 여기,
 * 즉 앱 안에서 한다. 서버에 아무것도 깔려 있지 않아도 채팅이 열린다.
 */

const CUT = 4000; // 도구 입력·결과 한 덩어리 최대 글자

/** 객체를 줄 맞춰 적는다 (한 줄짜리 JSON 은 읽기 어렵다) */
function prettyJson(o) {
  try {
    return JSON.stringify(o, null, 1);
  } catch (e) {
    return String(o);
  }
}

const cut = (s) => {
  s = typeof s === 'string' ? s : JSON.stringify(s);
  if (s == null) return '';
  return s.length > CUT ? s.slice(0, CUT) + '\n… (' + (s.length - CUT) + '자 더)' : s;
};

/*
 * 도구 이름을 사람이 읽을 꼴로.
 *   mcp__linear__create_issue → linear · create_issue
 */
function toolLabel(name) {
  const n = String(name || '도구');
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(n);
  return m ? m[1] + ' · ' + m[2] : n;
}

/*
 * 도구 줄에 한 줄로 적을 요약. 도구마다 "그게 뭘 하는 건지" 를 가장 잘 말해 주는
 * 칸이 다르다 — Grep 은 찾는 말, WebFetch 는 주소, Task 는 시킨 일처럼.
 */
function toolSum(name, inp) {
  const n = String(name || '').toLowerCase();
  const one = (v) => String(v == null ? '' : v).split('\n')[0].slice(0, 140);
  if (/bash|shell/.test(n)) return one(inp.command || inp.description);
  if (/^(read|write|edit|multiedit|notebookedit|notebookread)$/.test(n)) {
    return one(inp.file_path || inp.notebook_path || inp.path);
  }
  if (/glob|grep|search$/.test(n) && inp.pattern) {
    return one(inp.pattern + (inp.path ? '  (' + inp.path + ')' : ''));
  }
  if (/webfetch|fetch/.test(n) && inp.url) return one(inp.url);
  if (/websearch/.test(n) && inp.query) return one(inp.query);
  if (/^task$/.test(n) || /agent/.test(n)) {
    const who = inp.subagent_type ? inp.subagent_type + ': ' : '';
    return one(who + (inp.description || inp.prompt || ''));
  }
  if (/todo/.test(n) && Array.isArray(inp.todos)) {
    const now = inp.todos.find((x) => x && x.status === 'in_progress');
    const done = inp.todos.filter((x) => x && x.status === 'completed').length;
    return one(done + '/' + inp.todos.length + (now ? ' · ' + (now.content || '') : ''));
  }
  if (/skill/.test(n)) return one(inp.skill || inp.name || inp.args);
  return one(
    inp.command || inp.file_path || inp.path || inp.pattern || inp.url || inp.query ||
    inp.prompt || inp.description || inp.title || inp.name || ''
  );
}

/** 기록 한 줄 → 화면에 쓸 메시지 (아니면 null) */
function compact(line) {
  let d;
  try { d = JSON.parse(line); } catch (e) { return null; }
  /*
   * armux 세션(헤드리스)에서 오는 줄들. 대화 기록에는 없고 스트림에만 있다.
   *   result       — 한 턴이 끝났다 (스피너를 내리는 근거)
   *   armux        — 중계기가 남긴 소식 (시작·끝남·오류)
   * 그릴 것이 없는 줄은 blocks 를 비워 돌려주고, 화면 쪽에서 상태로만 쓴다.
   */
  if (d.type === 'result') {
    // 오류로 끝난 턴은 그 사실을 적어 준다 (그냥 조용히 끝나면 왜 멈췄는지 알 수 없다)
    const err = /error/i.test(String(d.subtype || '')) || d.is_error === true;
    const why = String(d.result || d.error || d.subtype || '').slice(0, 200);
    /*
     * 내가 멈춘 턴.
     * Esc(멈추기)를 누르면 claude 는 subtype 'error_during_execution' 에 할 말 없이
     * 끝낸다 — 그걸 "오류로 끝났습니다" 라고 적으면 멀쩡히 멈춘 것을 고장으로 읽는다.
     */
    const stopped = /interrupt/i.test(String(d.subtype || '')) ||
      (String(d.subtype || '') === 'error_during_execution' && !d.result && !d.error);
    /*
     * 이 턴에 든 토큰과 지금까지의 비용.
     *
     * 캐시에서 **읽어 온** 양(cache_read)은 세지 않는다 — 대화가 길어지면 그 값이
     * 수만으로 불어나, 한 일이 작아도 "52.6k 토큰" 처럼 보여 뜻이 없어진다.
     * 비용은 세션 누적값이라 화면에도 "누적" 이라고 적는다.
     */
    const u = d.usage || {};
    const tokens =
      Number(u.input_tokens || 0) + Number(u.output_tokens || 0) +
      Number(u.cache_creation_input_tokens || 0);
    return {
      uuid: d.uuid,
      role: 'meta',
      meta: 'end',
      ts: d.timestamp || '',
      tokens,
      cost: Number(d.total_cost_usd || 0),
      stopped,
      blocks: stopped
        ? []
        : err ? [{ t: 'note', text: '이 턴이 오류로 끝났습니다' + (why ? ' — ' + why : '') }] : []
    };
  }
  /*
   * 권한 승인 요청(붙어 보기 쪽 기록에 남는 날것). armux 세션에서는 중계기가
   * armux/ask 로 바꿔 주므로 여기로 오지 않는다 — 혹시 오면 사실만 적어 준다.
   */
  if (d.type === 'control_request') {
    const req = d.request || {};
    const what = String(req.tool_name || req.subtype || '').slice(0, 60);
    return {
      uuid: d.uuid,
      role: 'meta',
      meta: 'ask',
      ts: d.timestamp || '',
      blocks: [{ t: 'note', text: '권한 승인이 필요합니다' + (what ? ' — ' + what : '') + ' (터미널에서 확인해 주세요)' }]
    };
  }
  if (d.type === 'rate_limit_event') {
    const info = d.rate_limit_info || {};
    if (String(info.status || '') === 'allowed') return null; // 아직 여유가 있으면 알릴 것이 없다
    const at = Number(info.resetsAt || 0);
    const when = at ? new Date(at * 1000).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '';
    return {
      uuid: d.uuid,
      role: 'meta',
      meta: 'limit',
      ts: d.timestamp || '',
      blocks: [{ t: 'note', text: '사용량 한도에 걸렸습니다' + (when ? ' — ' + when + ' 에 풀립니다' : '') }]
    };
  }
  if (d.type === 'armux') {
    /*
     * 권한 질문 — 채팅에 승인 단추를 띄운다.
     *   ask      : claude 가 물었다 (아직 답이 없다)
     *   answered : 누군가 답했다 (그 단추를 치운다)
     * 둘을 짝지어야 하므로 request_id 를 그대로 들고 간다.
     */
    if (d.event === 'ask') {
      const tool = String(d.tool || '');
      const input = d.input || {};
      const sum = toolSum(tool, input);
      const why = String(d.description || '');
      /*
       * 넘기는 값을 접어 두는 칸은 **요약에 안 보인 것이 있을 때만** 만든다.
       * Bash 처럼 명령 한 줄이 전부인 경우에는 같은 말이 두 번 적히기 때문이다.
       */
      const shown = `${sum} ${why}`;
      const hasMore = Object.keys(input).some((k) => {
        const v = input[k];
        if (v == null) return false;
        const text = typeof v === 'string' ? v : JSON.stringify(v);
        if (text.length < 4) return false; // 아주 짧은 값은 굳이 또 펼쳐 보일 것이 없다
        return !shown.includes(text.slice(0, 80));
      });
      return {
        uuid: d.uuid,
        role: 'ask',
        ts: d.timestamp || '',
        ask: {
          id: String(d.request_id || ''),
          tool: toolLabel(tool),
          sum,
          // 넘기는 값 통째로 — 요약에 없는 것이 있을 때만, 줄을 맞춰 적는다
          detail: hasMore ? cut(prettyJson(input)) : '',
          why,
          // "다음부터 묻지 않기" 에 쓸 규칙 제안 (claude 가 준 것을 그대로 돌려보낸다)
          suggestions: Array.isArray(d.suggestions) ? d.suggestions : []
        },
        blocks: []
      };
    }
    if (d.event === 'answered') {
      return {
        uuid: d.uuid,
        role: 'meta',
        meta: 'answered',
        ts: d.timestamp || '',
        answer: { id: String(d.request_id || ''), ok: d.behavior === 'allow', always: Boolean(d.always) },
        blocks: []
      };
    }
    /*
     * 첫 인사의 답으로 받은 슬래시 명령 목록 (/model · /clear …).
     * 그려 둘 글은 없고, 입력창의 자동 완성에만 쓴다.
     */
    if (d.event === 'ready') {
      return {
        uuid: d.uuid,
        role: 'meta',
        meta: 'ready',
        ts: d.timestamp || '',
        commands: Array.isArray(d.commands) ? d.commands.map((x) => String(x)) : [],
        blocks: []
      };
    }
    const msg = d.event === 'exited'
      ? '이 세션이 끝났습니다'
      : d.event === 'error'
        ? '세션 오류: ' + String(d.message || '')
        : '';
    return {
      uuid: d.uuid,
      role: 'meta',
      meta: d.event || 'armux',
      ts: d.timestamp || '',
      blocks: msg ? [{ t: 'note', text: msg }] : []
    };
  }
  if (d.type !== 'user' && d.type !== 'assistant') return null;
  // 하위 에이전트(sub agent)의 속 대화는 본 대화에 섞지 않는다
  if (d.isSidechain) return null;
  const content = (d.message || {}).content;
  const blocks = [];
  /*
   * 사람이 쓴 글에는 Claude Code 가 끼워 넣는 꼬리표가 섞여 온다.
   *   <system-reminder>…</system-reminder>   — 도구에 주는 귀띔. 사람 말이 아니다 → 버린다
   *   <command-name>/model</command-name>    — 슬래시 명령을 쓴 것 → "/model" 한 줄로
   *   <local-command-stdout>…</local-command-stdout> — 그 명령의 결과 → 결과 칸으로
   * 그대로 두면 채팅에 꺾쇠 태그가 그대로 보인다.
   */
  const tidy = (raw) => {
    let t = String(raw == null ? '' : raw);
    t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
    /*
     * 사람이 보낸 글이 아니라 Claude Code 가 끼워 넣는 소식들.
     *   <task-notification>…</task-notification>  백그라운드 작업이 끝났다는 알림
     *   <…-hook> · <…-notification>               훅이 끼워 넣은 알림
     * 그냥 두면 "내가 보낸 말" 인 양 말풍선으로 떠서, 사용자가 쓴 적 없는 글이
     * 대화에 잔뜩 쌓였다. 작은 소식 줄로 따로 뺀다.
     */
    const notes = [];
    t = t.replace(/<task-notification>([\s\S]*?)<\/task-notification>/g, (m, body) => {
      const sum = /<summary>([\s\S]*?)<\/summary>/.exec(body);
      const st = /<status>([\s\S]*?)<\/status>/.exec(body);
      const head = sum ? sum[1].trim() : (body.trim().split('\n')[0] || '').trim();
      // 상태는 요약에 이미 들어 있는 경우가 많다 (completed … (exit code 0))
      const state = st ? st[1].trim() : '';
      const tail = state && head.toLowerCase().indexOf(state.toLowerCase()) < 0 ? ' (' + state + ')' : '';
      notes.push({ text: ('작업 알림' + (head ? ' · ' + head : '') + tail).trim() });
      return '';
    });
    /*
     * 다른 Claude 세션이나 하위 에이전트가 보낸 글. 사람이 쓴 말이 아니다.
     *   Another Claude session sent a message:
     *   <agent-message from="…">…</agent-message>
     * 그대로 두면 "내가 보낸 메시지" 처럼 오른쪽 말풍선으로 떴다.
     */
    t = t.replace(/<agent-message([^>]*)>([\s\S]*?)<\/agent-message>/g, (m, attrs, body) => {
      const who = /from="([^"]*)"/.exec(attrs || '');
      const first = (body || '').trim().split('\n').find((x) => x.trim()) || '';
      notes.push({
        text: '다른 세션에서 온 글' + (who ? ' (' + who[1].slice(0, 20) + ')' : '') +
          (first ? ' — ' + first.replace(/^\[[^\]]*\]\s*/, '').slice(0, 60) : ''),
        body: (body || '').trim()
      });
      return '';
    });
    t = t.replace(/^\s*Another Claude session sent a message:\s*$/gm, '');
    t = t.replace(/<([a-z][a-z-]*(?:notification|hook))>([\s\S]*?)<\/\1>/g, (m, tag, body) => {
      notes.push({ text: tag.replace(/-/g, ' '), body: body.trim() });
      return '';
    });
    /*
     * 멈췄을 때 claude 가 기록에 끼워 넣는 줄.
     *   [Request interrupted by user] · [Request interrupted by user for tool use]
     * 사람이 쓴 말이 아니므로 내 말풍선으로 띄우지 않고 작은 소식 줄로 적는다.
     */
    if (/^\[Request interrupted by user[^\]]*\]$/.test(t.trim())) {
      return { notes: notes.concat([{ text: '여기서 멈췄습니다' }]) };
    }
    // 대화가 길어져 요약으로 이어 붙은 자리 — 이것도 사람이 쓴 글이 아니다
    if (/^This session is being continued from a previous conversation/.test(t.trim())) {
      return { notes: [{ text: '이전 대화에서 이어집니다 (요약)', body: t.trim() }] };
    }
    const cmdName = /<command-name>([^<]*)<\/command-name>/.exec(t);
    const cmdOut = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(t);
    if (cmdName || cmdOut) {
      const name = cmdName ? cmdName[1].trim() : '';
      const out = cmdOut ? cmdOut[1].trim() : '';
      return { cmd: name, out, notes };
    }
    return { text: t.trim(), notes };
  };

  /** tidy 가 뽑아낸 소식 줄들을 블록으로 */
  const pushNotes = (r) => {
    for (const n of (r && r.notes) || []) {
      blocks.push({ t: 'note', text: cut(n.text), body: n.body ? cut(n.body) : '' });
    }
  };

  if (typeof content === 'string') {
    const r = tidy(content);
    pushNotes(r);
    if (r.cmd || r.out) {
      if (r.cmd) blocks.push({ t: 'cmd', text: r.cmd });
      if (r.out) blocks.push({ t: 'result', text: cut(r.out) });
    } else if (r.text) blocks.push({ t: 'text', text: cut(r.text) });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'text') {
        const r = tidy(b.text);
        pushNotes(r);
        if (r.cmd) blocks.push({ t: 'cmd', text: r.cmd });
        if (r.out) blocks.push({ t: 'result', text: cut(r.out) });
        if (r.text) blocks.push({ t: 'text', text: cut(r.text) });
      }
      else if (b.type === 'thinking') blocks.push({ t: 'thinking', text: cut(b.thinking) });
      else if (b.type === 'tool_use') {
        blocks.push({
          t: 'tool',
          id: b.id,
          name: toolLabel(b.name),
          sum: toolSum(b.name, b.input || {}),
          input: cut(JSON.stringify(b.input || {}, null, 1))
        });
      } else if (b.type === 'tool_result') {
        let out = b.content;
        if (Array.isArray(out)) {
          out = out
            .map((x) => {
              if (x && x.type === 'text') return x.text;
              if (x && x.type === 'image') return '[그림]';
              return '[' + ((x && x.type) || '?') + ']';
            })
            .join('\n');
        }
        blocks.push({ t: 'result', id: b.tool_use_id, error: !!b.is_error, text: cut(out) });
      }
    }
  }
  if (!blocks.length) return null; // 그릴 것이 없는 보통 줄은 버린다 (meta 는 위에서 이미 돌려줬다)
  // 모델 이름은 화면 위에 "무엇이 답하고 있는지" 를 적는 데 쓴다
  const model = (d.message || {}).model || '';
  return { uuid: d.uuid, role: d.type, ts: d.timestamp || '', model, blocks };
}


/**
 * 받아 온 글(NDJSON 여러 줄) → 메시지 목록.
 *   text        잘라 온 글
 *   from        그 글이 파일에서 시작하는 자리(바이트)
 *   dropPartial 앞부분이 줄 중간에서 잘렸으면 그 줄은 버린다
 * 돌려주는 offsets[i] 는 items[i] 가 시작하는 자리다 ("이 앞을 더" 에 쓴다).
 */
function parseChunk(text, from, dropPartial) {
  let at = from;
  let body = String(text == null ? '' : text);
  if (dropPartial) {
    const i = body.indexOf('\n');
    if (i < 0) return { items: [], offsets: [], end: from + Buffer.byteLength(body, 'utf8') };
    at += Buffer.byteLength(body.slice(0, i + 1), 'utf8');
    body = body.slice(i + 1);
  }
  const items = [];
  const offsets = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const size = Buffer.byteLength(line, 'utf8') + 1;
    // 마지막 조각이 줄바꿈으로 끝나지 않으면 아직 다 안 쓰인 줄이다 — 다음에 읽는다
    const complete = i < lines.length - 1;
    if (complete && line.trim()) {
      const it = compact(line);
      if (it) {
        items.push(it);
        offsets.push(at);
      }
    }
    if (complete) at += size;
  }
  return { items, offsets, end: at };
}

module.exports = { compact, parseChunk, cut, toolLabel, toolSum, CUT };
