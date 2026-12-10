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

/** 기록 한 줄 → 화면에 쓸 메시지 (아니면 null) */
function compact(line) {
  let d;
  try { d = JSON.parse(line); } catch (e) { return null; }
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
    const cmdName = /<command-name>([^<]*)<\\/command-name>/.exec(t);
    const cmdOut = /<local-command-stdout>([\\s\\S]*?)<\\/local-command-stdout>/.exec(t);
    if (cmdName || cmdOut) {
      const name = cmdName ? cmdName[1].trim() : '';
      const out = cmdOut ? cmdOut[1].trim() : '';
      return { cmd: name, out };
    }
    return { text: t.trim() };
  };

  if (typeof content === 'string') {
    const r = tidy(content);
    if (r.cmd || r.out) {
      if (r.cmd) blocks.push({ t: 'cmd', text: r.cmd });
      if (r.out) blocks.push({ t: 'result', text: cut(r.out) });
    } else if (r.text) blocks.push({ t: 'text', text: cut(r.text) });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'text') {
        const r = tidy(b.text);
        if (r.cmd) blocks.push({ t: 'cmd', text: r.cmd });
        if (r.out) blocks.push({ t: 'result', text: cut(r.out) });
        if (r.text) blocks.push({ t: 'text', text: cut(r.text) });
      }
      else if (b.type === 'thinking') blocks.push({ t: 'thinking', text: cut(b.thinking) });
      else if (b.type === 'tool_use') {
        const inp = b.input || {};
        const sum = String(inp.command || inp.file_path || inp.path || inp.pattern || inp.prompt || inp.description || '')
          .split('\\n')[0].slice(0, 140);
        blocks.push({ t: 'tool', id: b.id, name: b.name, sum, input: cut(JSON.stringify(inp, null, 1)) });
      } else if (b.type === 'tool_result') {
        let out = b.content;
        if (Array.isArray(out)) out = out.map((x) => (x && x.type === 'text' ? x.text : '[' + ((x && x.type) || '?') + ']')).join('\\n');
        blocks.push({ t: 'result', id: b.tool_use_id, error: !!b.is_error, text: cut(out) });
      }
    }
  }
  if (!blocks.length) return null;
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
async function find(sessionId, cwd, tty, hint) {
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

/* 가장 최근에 쓰인 기록 (마지막 수단) */
function newest() {
  const want = ARMUX_ARGS.cwd || '';
  let dirs = [];
  try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { return null; }
  const mine = want ? dirs.filter((d) => path.basename(d) === slugOf(want)) : [];
  let best = null;
  for (const d of (mine.length ? mine : dirs)) {
    let files = [];
    try { files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')); } catch (e) { continue; }
    for (const f of files) {
      const full = path.join(d, f);
      let st; try { st = fs.statSync(full); } catch (e) { continue; }
      if (!best || st.mtimeMs > best.at) best = { file: full, at: st.mtimeMs };
    }
  }
  return best;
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
if (!pick && ARMUX_ARGS.hint && exists(ARMUX_ARGS.hint)) { pick = { file: ARMUX_ARGS.hint }; via = 'hook'; }
if (!pick) { const n = newest(); if (n) { pick = n; via = 'mtime'; } }
console.log(JSON.stringify(pick ? { file: pick.file, size: sizeOf(pick.file), via } : {}));
`.trim();
  return runScript(sessionId, script, { cwd: cwd || '', tty: tty || '', hint: hint || '' });
}

module.exports = { read, find };
