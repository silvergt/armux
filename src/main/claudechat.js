'use strict';

/**
 * 터미널에서 돌고 있는 Claude Code 를 "채팅 화면" 으로 보여 주기 위한 읽기 담당.
 *
 * 화면(터미널 그림)을 긁지 않는다. Claude Code 가 남기는 대화 기록
 * (~/.claude/projects/<폴더>/<세션>.jsonl)을 그대로 읽는다. 거기에는 그림이 아니라
 * 내용이 들어 있다 — 사용자 말, 답변, 생각, 도구 호출과 그 결과.
 *
 * 두 가지만 한다.
 *   find  — 이 판에서 도는 Claude 의 기록 파일을 찾는다(훅이 알려 준 경로가 우선)
 *   read  — 그 파일에서 "지난번에 읽은 자리 다음" 만 읽어 간추려 돌려준다
 *
 * 파일이 100MB 를 넘기도 한다. 그래서 늘 끝부분만 읽고(처음에는 마지막 400KB),
 * 그 뒤로는 바이트 자리(offset)를 들고 다니며 새로 붙은 만큼만 읽는다.
 * 큰 도구 결과는 서버에서 잘라서 보낸다 — 화면에 다 보여 줄 것도 아니고,
 * 그대로 들고 오면 느려진다.
 */

const { runRemoteNode } = require('./claudehooks');

const MAX_CHUNK = 2 * 1024 * 1024; // 한 번에 읽을 최대 바이트
const CUT = 4000; // 도구 입력·결과 한 덩어리 최대 글자

/**
 * 서버에서 돌릴 node 스크립트.
 * node 는 Claude Code 가 도는 서버라면 반드시 있다(Claude Code 가 node 로 돈다).
 */
function readerScript() {
  return `
const fs = require('fs');
// 인자는 스크립트 앞머리에 실려 온다 (로그인 셸을 거쳐 실행하므로 argv 를 못 쓴다)
const A = ARMUX_ARGS;
const file = A.file;
const mode = A.mode;             // 'tail'(최근 N개) | 'older'(그 앞 N개) | 'follow'(자리 이후 전부)
const pos = Number(A.pos);       // follow: 읽기 시작할 자리 / older: 이 자리 앞을 읽는다
const tailN = Number(A.n);       // 가져올 메시지 수
const MAX = Number(A.max), CUT = Number(A.cut);
const WINDOW = 256 * 1024;       // 한 번에 훑을 바이트

let st;
try { st = fs.statSync(file); } catch (e) { console.log(JSON.stringify({ error: 'no-file' })); process.exit(0); }

/**
 * [start, end) 를 읽어 줄 단위로 돌려준다.
 * dropPartial 이면 앞이 잘린 첫 줄을 버린다(뒤에서부터 훑을 때). 이어 읽기(follow)는
 * 줄 경계에서 시작하므로 버리면 안 된다 — 버리면 새로 붙은 메시지를 통째로 놓친다.
 */
function slice(start, end, dropPartial) {
  const len = Math.max(0, Math.min(end, st.size) - start);
  if (!len) return { lines: [], offsets: [], from: start };
  const buf = Buffer.alloc(Math.min(len, MAX));
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  let text = buf.toString('utf8');
  let from = start;
  if (start > 0 && dropPartial) {
    const i = text.indexOf('\\n');
    if (i >= 0) { from = start + Buffer.byteLength(text.slice(0, i + 1), 'utf8'); text = text.slice(i + 1); }
    else return { lines: [], offsets: [], from: end };
  }
  const lines = text.split('\\n');
  // 줄마다 그 줄이 시작하는 자리(바이트)를 같이 들고 다닌다 — "여기 앞을 더 보여 줘" 에 쓴다
  const offsets = [];
  let at = from;
  for (const line of lines) { offsets.push(at); at += Buffer.byteLength(line, 'utf8') + 1; }
  return { lines, offsets, from };
}

const cut = (s) => {
  s = typeof s === 'string' ? s : JSON.stringify(s);
  if (s == null) return '';
  return s.length > CUT ? s.slice(0, CUT) + '\\n… (' + (s.length - CUT) + '자 더)' : s;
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
  const one = (v) => String(v == null ? '' : v).split('\\n')[0].slice(0, 140);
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
    return {
      uuid: d.uuid,
      role: 'meta',
      meta: 'end',
      ts: d.timestamp || '',
      blocks: err ? [{ t: 'note', text: '이 턴이 오류로 끝났습니다' + (why ? ' — ' + why : '') }] : []
    };
  }
  /*
   * 권한 승인 요청. 지금 armux 세션은 --permission-mode auto 로 돌아서 보통은 오지
   * 않지만, 오면 아무도 답하지 않아 세션이 말없이 멈춘다. 그 사실만이라도 알린다.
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
    t = t.replace(/<system-reminder>[\\s\\S]*?<\\/system-reminder>/g, '');
    /*
     * 사람이 보낸 글이 아니라 Claude Code 가 끼워 넣는 소식들.
     *   <task-notification>…</task-notification>  백그라운드 작업이 끝났다는 알림
     *   <…-hook> · <…-notification>               훅이 끼워 넣은 알림
     * 그냥 두면 "내가 보낸 말" 인 양 말풍선으로 떠서, 사용자가 쓴 적 없는 글이
     * 대화에 잔뜩 쌓였다. 작은 소식 줄로 따로 뺀다.
     */
    const notes = [];
    t = t.replace(/<task-notification>([\\s\\S]*?)<\\/task-notification>/g, (m, body) => {
      const sum = /<summary>([\\s\\S]*?)<\\/summary>/.exec(body);
      const st = /<status>([\\s\\S]*?)<\\/status>/.exec(body);
      const head = sum ? sum[1].trim() : (body.trim().split('\\n')[0] || '').trim();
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
    t = t.replace(/<agent-message([^>]*)>([\\s\\S]*?)<\\/agent-message>/g, (m, attrs, body) => {
      const who = /from="([^"]*)"/.exec(attrs || '');
      const first = (body || '').trim().split('\\n').find((x) => x.trim()) || '';
      notes.push({
        text: '다른 세션에서 온 글' + (who ? ' (' + who[1].slice(0, 20) + ')' : '') +
          (first ? ' — ' + first.replace(/^\\[[^\\]]*\\]\\s*/, '').slice(0, 60) : ''),
        body: (body || '').trim()
      });
      return '';
    });
    t = t.replace(/^\\s*Another Claude session sent a message:\\s*$/gm, '');
    t = t.replace(/<([a-z][a-z-]*(?:notification|hook))>([\\s\\S]*?)<\\/\\1>/g, (m, tag, body) => {
      notes.push({ text: tag.replace(/-/g, ' '), body: body.trim() });
      return '';
    });
    // 대화가 길어져 요약으로 이어 붙은 자리 — 이것도 사람이 쓴 글이 아니다
    if (/^This session is being continued from a previous conversation/.test(t.trim())) {
      return { notes: [{ text: '이전 대화에서 이어집니다 (요약)', body: t.trim() }] };
    }
    const cmdName = /<command-name>([^<]*)<\\/command-name>/.exec(t);
    const cmdOut = /<local-command-stdout>([\\s\\S]*?)<\\/local-command-stdout>/.exec(t);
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
            .join('\\n');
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

/*
 * 최근 N 개만 뒤에서부터 모은다.
 *
 * 채팅을 열 때 수백 개를 한꺼번에 보내면, 받아 오는 것도 그리는 것도 오래 걸려
 * "불러오는 중" 이 한참 떠 있는다. 그래서 최근 몇 개만 먼저 주고, 위로 올리면
 * 그 앞을 더 준다. 돌려줄 때 "첫 메시지가 시작하는 자리" 를 같이 알려 줘야
 * 다음에 그 앞부터 이어서 읽을 수 있다.
 */
function collectBack(endPos, want) {
  const items = [];
  let startOffset = endPos;
  let cur = endPos;
  let more = false; // 더 앞에 읽을 것이 남아 있는가
  while (items.length < want && cur > 0) {
    const windowStart = Math.max(0, cur - WINDOW);
    const { lines, offsets } = slice(windowStart, cur, windowStart > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (items.length >= want) { more = true; break; }
      const it = compact(lines[i]);
      if (!it) continue;
      items.unshift(it);
      startOffset = offsets[i];
    }
    if (more) break;
    cur = windowStart;
  }
  return { items, startOffset, atStart: !more && cur <= 0 };
}

if (mode === 'tail' || mode === 'older') {
  const endPos = mode === 'older' ? Math.max(0, pos) : st.size;
  const got = collectBack(endPos, tailN);
  console.log(JSON.stringify({
    items: got.items,
    size: st.size,
    nextOffset: mode === 'tail' ? st.size : undefined,
    startOffset: got.startOffset,
    atStart: got.atStart
  }));
  process.exit(0);
}

// follow: 지난번에 읽은 자리 다음부터 끝까지 (새로 붙은 것만)
const start = pos >= 0 && pos <= st.size ? pos : st.size;
const { lines } = slice(start, Math.min(st.size, start + MAX), false);
let consumed = Math.min(st.size, start + MAX);
// 마지막 줄이 아직 다 쓰이지 않았으면 다음 번으로 미룬다
const last = lines.length ? lines[lines.length - 1] : '';
if (last) { consumed -= Buffer.byteLength(last, 'utf8'); lines.pop(); }
const items = [];
for (const line of lines) { const it = compact(line); if (it) items.push(it); }
console.log(JSON.stringify({ items, nextOffset: consumed, size: st.size }));
`.trim();
}

/**
 * 기록 파일에서 필요한 만큼만 읽어 간추린다.
 *
 * @param {string} sessionId 살아 있는 터미널 세션 (그 연결로 명령을 하나 돌린다)
 * @param {string} file      기록 파일 경로
 * @param {object} opt
 *   mode   'tail'  — 최근 n 개 (채팅을 열 때)
 *          'older' — pos 앞의 n 개 (위로 올려 더 볼 때)
 *          'follow'— pos 다음에 새로 붙은 것 전부 (1.2초마다)
 *   pos    자리(바이트)
 *   n      가져올 메시지 수
 */
async function read(sessionId, file, opt) {
  const o = opt || {};
  const args = {
    file,
    mode: o.mode || 'follow',
    pos: o.pos == null ? -1 : o.pos,
    n: o.n || 20,
    max: MAX_CHUNK,
    cut: CUT
  };
  return runScript(sessionId, readerScript(), args);
}

/*
 * 서버에서 node 스크립트를 돌리고 결과(JSON 한 줄)를 받아온다.
 *
 * SSH 의 명령 채널은 로그인 셸이 아니라서, nvm 등으로 깐 node 가 PATH 에 없을 수 있다.
 * 그러면 아무 말 없이 실패해 채팅이 "대화를 불러오는 중…" 에서 멈춘다. 그래서 훅 설치와
 * 같은 길(로그인 셸 + 잘 알려진 자리 뒤지기)을 쓰고, 못 찾으면 그 사실을 돌려준다.
 */
async function runScript(sessionId, script, args) {
  // 인자는 스크립트 맨 앞에 상수로 끼워 넣는다 (따옴표 충돌이 없다)
  const head = `const ARMUX_ARGS = JSON.parse(Buffer.from(${JSON.stringify(
    Buffer.from(JSON.stringify(args || {}), 'utf8').toString('base64')
  )}, 'base64').toString('utf8'));`;
  let out;
  try {
    const res = await runRemoteNode(sessionId, `${head}\n${script}`, 25000);
    out = String((res && res.stdout) || '');
  } catch (e) {
    return { error: 'exec', message: String((e && e.message) || e), items: [] };
  }
  const i = out.indexOf('{');
  const j = out.lastIndexOf('}');
  /*
   * "node 를 못 찾았다" 표시는 결과(JSON) 앞에만 올 수 있다.
   * 출력 전체에서 찾으면, 대화 내용 안에 그 글자가 들어 있을 때 멀쩡한 결과를
   * 오류로 잘못 읽는다 — 실제로 그 일이 있었다.
   */
  const before = i < 0 ? out : out.slice(0, i);
  if (before.includes('ARMUX_HOOKS:no-node')) return { error: 'no-node', items: [] };
  if (i < 0 || j <= i) return { error: 'no-output', items: [], raw: out.slice(0, 200) };
  try {
    return JSON.parse(out.slice(i, j + 1));
  } catch (e) {
    return { error: 'parse', items: [] };
  }
}

/**
 * 이 판에서 도는 Claude 의 기록 파일 찾기.
 *
 * 예전에는 "훅이 알려 준 경로" 아니면 "그 폴더에서 가장 최근에 쓰인 파일" 이었다.
 * 둘 다 틀릴 수 있다.
 *   - 훅 경로는 한 번 기억하면 낡지 않는다. 그 창에서 claude 를 다시 켜도(혹은 훅이
 *     아예 안 올라온 세션이면) 옛 대화가 계속 열렸다.
 *   - "가장 최근" 은 한 서버에서 여러 claude 가 동시에 돌면 남의 대화를 가리킨다.
 *     (오래전에 시작해 지금도 쓰는 세션이 흔하다 — 파일 시각으로는 못 가린다)
 *
 * 그래서 프로세스에서 곧장 알아낸다. 판(창)의 tty 를 알면 그 위에서 도는 claude 의
 * pid 를 알 수 있고, Claude Code 는 pid 마다 ~/.claude/sessions/<pid>.json 에
 * 자기 sessionId 와 작업 폴더를 적어 둔다. 기록 파일 이름이 곧 sessionId 다.
 * 그 파일이 없는 판(옛 버전)에서는 명령줄의 --session-id / --resume 을 본다.
 * 그것도 없으면 예전 방식(훅 경로 → 가장 최근 파일)으로 내려온다.
 */
async function find(sessionId, cwd, tty, hint, screen) {
  const script = `
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const home = os.homedir();
const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
const root = path.join(cfg, 'projects');
const slugOf = (p) => String(p || '').replace(/[^A-Za-z0-9]/g, '-');
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } };
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };

/* 이 tty 위에서 도는 프로세스들 (pid 와 명령줄) */
function procsOn(tty) {
  const t = String(tty || '').replace(/^\\/dev\\//, '');
  if (!t || t === '?' || t === '??') return [];
  let out = '';
  try { out = cp.execFileSync('ps', ['-t', t, '-o', 'pid=,args='], { encoding: 'utf8' }); } catch (e) { return []; }
  return out.split('\\n').map((l) => {
    const m = /^\\s*(\\d+)\\s+(.*)$/.exec(l);
    return m ? { pid: Number(m[1]), args: m[2] } : null;
  }).filter(Boolean);
}

/* pid → 그 claude 세션의 기록 파일 (Claude Code 가 남기는 sessions/<pid>.json) */
function viaSessionFile(pid) {
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(cfg, 'sessions', pid + '.json'), 'utf8')); } catch (e) { return null; }
  if (!j || !j.sessionId) return null;
  const dir = path.join(root, slugOf(j.cwd || ARMUX_ARGS.cwd || ''));
  const f = path.join(dir, j.sessionId + '.jsonl');
  return exists(f) ? { file: f, at: Number(j.updatedAt || j.startedAt || 0) } : null;
}

/* pid → 명령줄에서 (--resume <경로> 또는 --session-id <아이디>) */
function viaArgs(args) {
  const r = /--resume[= ]([^\\s]+\\.jsonl)/.exec(args || '');
  if (r && exists(r[1])) return { file: r[1], at: mtimeOf(r[1]) };
  const s = /--session-id[= ]([0-9a-fA-F-]{36})/.exec(args || '');
  if (s) {
    const dir = path.join(root, slugOf(ARMUX_ARGS.cwd || ''));
    const f = path.join(dir, s[1] + '.jsonl');
    if (exists(f)) return { file: f, at: mtimeOf(f) };
    // 작업 폴더를 모르면 모든 프로젝트 폴더에서 같은 이름을 찾는다
    let dirs = [];
    try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { dirs = []; }
    for (const d of dirs) {
      const g = path.join(d, s[1] + '.jsonl');
      if (exists(g)) return { file: g, at: mtimeOf(g) };
    }
  }
  return null;
}

/*
 * 이 기록이 다른 세션으로 이어졌는지 본다.
 *
 * Claude Code 는 대화를 다른 세션으로 넘길 때(백그라운드 작업으로 보내거나 이어서
 * 켤 때) 원래 파일 끝에 continued-in 표시를 남기고, 그 뒤 이야기는 새 파일에 쌓는다.
 * 그래서 프로세스가 말하는 sessionId 의 파일이 "껍데기" 이고 대화는 다른 파일에
 * 있는 일이 생긴다 — 채팅이 "아직 주고받은 말이 없습니다" 만 띄우던 까닭이다.
 */
function continuedIn(f) {
  const tail = readTail(f, 128 * 1024);
  let m, last = '';
  const re = /"continuedInSessionId"\s*:\s*"([0-9a-fA-F-]{36})"/g;
  while ((m = re.exec(tail))) last = m[1];
  return last;
}

/* 파일 끝 n 바이트를 글자로 (작은 파일이면 통째로) */
function readTail(f, n) {
  let fd = null;
  try {
    const st = fs.statSync(f);
    const len = Math.min(n, st.size);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(f, 'r');
    fs.readSync(fd, buf, 0, len, st.size - len);
    return buf.toString('utf8');
  } catch (e) {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* noop */ } }
  }
}

/* 주고받은 말이 하나라도 들어 있는 기록인가 (껍데기 파일 걸러내기) */
function hasTalk(f) {
  const t = readTail(f, 256 * 1024);
  return /"type"\s*:\s*"(assistant|user)"/.test(t);
}

/* sessionId → 기록 파일. 같은 폴더를 먼저 보고, 없으면 작업(job) 기록에서 찾는다 */
function fileOfSession(id, nearFile) {
  const near = path.join(path.dirname(nearFile || ''), id + '.jsonl');
  if (exists(near)) return near;
  let dirs = [];
  try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { dirs = []; }
  for (const d of dirs) {
    const g = path.join(d, id + '.jsonl');
    if (exists(g)) return g;
  }
  // 백그라운드 작업이면 작업 폴더가 지금 쓰고 있는 기록 경로를 들고 있다
  try {
    const st = JSON.parse(fs.readFileSync(path.join(cfg, 'jobs', id.slice(0, 8), 'state.json'), 'utf8'));
    if (st && st.linkScanPath && exists(st.linkScanPath)) return st.linkScanPath;
  } catch (e) { /* 없으면 그만 */ }
  return '';
}

/*
 * continued-in 을 따라가며 이 대화의 기록 후보를 모은다.
 * 되돌아가 옛 쪽에서 다시 이야기할 수도 있으므로, 사슬 중에서
 * "말이 들어 있고 가장 최근에 쓰인" 것을 고른다.
 */
function resolveChain(f) {
  const chain = [f];
  let gone = false;
  let cur = f;
  for (let i = 0; i < 8; i++) {
    const nextId = continuedIn(cur);
    if (!nextId) break;
    const nf = fileOfSession(nextId, cur);
    if (!nf) { gone = true; break; }
    if (chain.indexOf(nf) >= 0) break;
    chain.push(nf);
    cur = nf;
  }
  if (chain.length === 1) return { file: f, gone: gone && !hasTalk(f), hops: 0 };
  const talking = chain.filter(hasTalk);
  const pool = talking.length ? talking : chain;
  let best = pool[0];
  for (const c of pool) if (mtimeOf(c) > mtimeOf(best)) best = c;
  return { file: best, gone: false, hops: chain.length - 1 };
}

/*
 * 가장 최근에 쓰인 기록 (마지막 수단).
 *
 * 단, "주고받은 말이 들어 있는" 것만 고른다. 대화를 다른 세션으로 넘긴 껍데기
 * 파일도 비용 같은 것을 가끔 적어서 시각만 보면 가장 최신이 되곤 한다 —
 * 그걸 고르면 채팅이 텅 빈 채로 열린다.
 */
function newest() {
  const want = ARMUX_ARGS.cwd || '';
  let dirs = [];
  try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { return null; }
  const mine = want ? dirs.filter((d) => path.basename(d) === slugOf(want)) : [];
  const all = [];
  for (const d of (mine.length ? mine : dirs)) {
    let files = [];
    try { files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')); } catch (e) { continue; }
    for (const f of files) {
      const full = path.join(d, f);
      let st; try { st = fs.statSync(full); } catch (e) { continue; }
      all.push({ file: full, at: st.mtimeMs });
    }
  }
  all.sort((a, b) => b.at - a.at);
  for (const c of all.slice(0, 15)) if (hasTalk(c.file)) return c;
  return all[0] || null;
}

/* 화면에 보이던 글이 이 기록 안에 있는가 (몇 조각이나 맞는지) */
function screenHits(f, snips) {
  if (!snips.length) return 0;
  const t = readTail(f, 4 * 1024 * 1024);
  let n = 0;
  for (const s of snips) {
    if (!s) continue;
    // 기록은 JSON 이라 따옴표·역슬래시가 escape 되어 있다 — 같은 꼴로도 찾아본다
    const esc = JSON.stringify(s).slice(1, -1);
    if (t.indexOf(s) >= 0 || (esc !== s && t.indexOf(esc) >= 0)) n += 1;
  }
  return n;
}

/* 최근에 쓰인 기록부터 n 개 */
function recentFiles(n) {
  const want = ARMUX_ARGS.cwd || '';
  let dirs = [];
  try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { return []; }
  const mine = want ? dirs.filter((d) => path.basename(d) === slugOf(want)) : [];
  const all = [];
  for (const d of (mine.length ? mine : dirs)) {
    let files = [];
    try { files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')); } catch (e) { continue; }
    for (const f of files) {
      const full = path.join(d, f);
      let st; try { st = fs.statSync(full); } catch (e) { continue; }
      all.push({ file: full, at: st.mtimeMs });
    }
  }
  all.sort((a, b) => b.at - a.at);
  return all.slice(0, n);
}

let pick = null, via = '';
const list = procsOn(ARMUX_ARGS.tty);
const hits = [];
for (const p of list) {
  if (!/claude/i.test(p.args)) continue;
  const a = viaSessionFile(p.pid);
  if (a) { hits.push({ ...a, via: 'pid' }); continue; }
  const b = viaArgs(p.args);
  if (b) hits.push({ ...b, via: 'argv' });
}
if (hits.length) {
  // 한 창에 여러 개가 걸리면(자식 프로세스 등) 가장 최근 것
  hits.sort((x, y) => y.at - x.at);
  pick = hits[0]; via = hits[0].via;
}
/*
 * 화면 대조 — 프로세스가 말하는 세션과 "판에 실제로 떠 있는 대화" 가 다를 수 있다.
 *
 * 한 판의 claude 안에서 다른 대화(백그라운드 작업 등)를 열어 보고 있으면, 프로세스가
 * 적어 둔 sessionId 는 그대로인데 화면에는 다른 대화가 떠 있다. 그래서 고른 기록에
 * 화면의 글이 하나도 없으면, 최근 기록들을 뒤져 화면에 보이는 글이 들어 있는 것을 쓴다.
 */
const snips = (ARMUX_ARGS.screen || []).filter((x) => x && x.length >= 12);
if (snips.length && (!pick || !screenHits(pick.file, snips))) {
  let best = null;
  for (const c of recentFiles(20)) {
    const h = screenHits(c.file, snips);
    if (h && (!best || h > best.h)) best = { file: c.file, h, at: c.at };
  }
  if (best) { pick = { file: best.file }; via = via ? via + '→화면' : '화면'; }
}
if (!pick && ARMUX_ARGS.hint && exists(ARMUX_ARGS.hint)) { pick = { file: ARMUX_ARGS.hint }; via = 'hook'; }
if (!pick) { const n = newest(); if (n) { pick = n; via = 'mtime'; } }
let gone = false, hops = 0;
if (pick) {
  const r = resolveChain(pick.file);
  if (r.file !== pick.file) via = via + '+이어짐';
  pick = { file: r.file };
  gone = r.gone;
  hops = r.hops;
}
console.log(JSON.stringify(pick ? { file: pick.file, size: sizeOf(pick.file), via, gone, hops } : {}));
`.trim();
  return runScript(sessionId, script, {
    cwd: cwd || '',
    tty: tty || '',
    hint: hint || '',
    screen: Array.isArray(screen) ? screen.slice(0, 6) : []
  });
}

module.exports = { read, find };
