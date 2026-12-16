'use strict';
/*
 * armux 세션 — 서버에서 Claude 를 헤드리스로 돌리고 그 줄을 읽어 온다.
 *
 * 예전(붙어 보기) 방식과 무엇이 다른가
 * ------------------------------------
 *   붙어 보기 — tmux 안의 Claude "화면" 을 읽는다. 어느 대화인지 추측해야 하고,
 *               입력칸을 맞추다 글이 망가지고, 키를 흉내 내 넣어야 했다.
 *   armux 세션 — 우리가 세션 번호를 정해 Claude 를 띄운다. 오가는 것은 줄(JSON)이라
 *               추측할 것이 없다. 화면을 읽지 않으니 글이 망가질 일도 없다.
 *
 * 끊겨도 계속 도는가? — 돈다. 중계기를 tmux 안에서 띄우기 때문이다(지금 쓰시던
 * 방식 그대로). 다시 붙을 때는 out.ndjson 을 마지막 바이트부터 이어 읽는다.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runRemoteNode } = require('./claudehooks');

const AGENT_SRC = fs.readFileSync(path.join(__dirname, 'remote', 'agent.js'), 'utf8');
const TMUX_PREFIX = 'armux-'; // tmux 세션 이름 (정확히 이 이름으로만 끈다)

/** 원격에서 돌릴 스크립트 앞에 붙일 상수들 */
function head(args) {
  return `const A = JSON.parse(Buffer.from(${JSON.stringify(
    Buffer.from(JSON.stringify(args || {}), 'utf8').toString('base64')
  )}, 'base64').toString('utf8'));`;
}

async function runScript(sessionId, body, args, timeoutMs) {
  let out = '';
  try {
    const res = await runRemoteNode(sessionId, `${head(args)}\n${body}`, timeoutMs || 20000);
    out = String((res && res.stdout) || '');
  } catch (e) {
    return { error: 'exec', message: String((e && e.message) || e) };
  }
  const i = out.indexOf('{');
  const j = out.lastIndexOf('}');
  if (out.slice(0, i < 0 ? out.length : i).includes('ARMUX_HOOKS:no-node')) return { error: 'no-node' };
  if (i < 0 || j <= i) return { error: 'no-output', raw: out.slice(0, 200) };
  try {
    return JSON.parse(out.slice(i, j + 1));
  } catch (e) {
    return { error: 'parse', raw: out.slice(0, 200) };
  }
}

/** 공통 머리말: 경로 몇 개 */
const PATHS = `
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const HOME = os.homedir();
const ADIR = path.join(HOME, '.armux');
const ROOT = path.join(ADIR, 'agents');
const AGENT = path.join(ADIR, 'agent.js');
const tmuxName = (s) => ${JSON.stringify(TMUX_PREFIX)} + String(s).slice(0, 8);
`;

/** 중계기를 서버에 설치(또는 갱신)한다 */
async function install(sessionId) {
  const body = `
${PATHS}
fs.mkdirSync(ROOT, { recursive: true });
const src = Buffer.from(${JSON.stringify(Buffer.from(AGENT_SRC, 'utf8').toString('base64'))}, 'base64').toString('utf8');
let same = false;
try { same = fs.readFileSync(AGENT, 'utf8') === src; } catch (e) { same = false; }
if (!same) fs.writeFileSync(AGENT, src);
try { fs.chmodSync(AGENT, 0o755); } catch (e) {}

/*
 * 끝난 지 오래된 세션 폴더는 치운다 (기록은 Claude 가 ~/.claude 에 따로 남긴다).
 * 살아 있는 세션은 건드리지 않는다.
 */
let live = '';
try { live = cp.execFileSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' }); }
catch (e) { live = ''; }
const names = new Set(live.split('\\n').map((x) => x.trim()).filter(Boolean));
const WEEK = 7 * 24 * 60 * 60 * 1000;
let gone = 0;
try {
  for (const id of fs.readdirSync(ROOT)) {
    if (names.has(tmuxName(id))) continue;
    const dir = path.join(ROOT, id);
    let at = 0;
    try { at = fs.statSync(dir).mtimeMs; } catch (e) { continue; }
    if (Date.now() - at < WEEK) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); gone += 1; } catch (e) {}
  }
} catch (e) {}
console.log(JSON.stringify({ ok: true, agent: AGENT, updated: !same, pruned: gone }));
`;
  return runScript(sessionId, body, {});
}

/**
 * 새 세션을 띄운다. tmux 안에서 돌리므로 연결이 끊겨도 계속 돈다.
 * 이미 있는 대화를 이어서 열려면 resume 에 그 세션 번호를 준다.
 */
async function start(sessionId, opts) {
  const o = opts || {};
  const id = o.resume || crypto.randomUUID();
  const body = `
${PATHS}
const id = A.id, cwd = A.cwd || HOME;
const name = tmuxName(id);
fs.mkdirSync(path.join(ROOT, id), { recursive: true });
const args = [AGENT, 'run', '--session', id, '--cwd', cwd];
if (A.resume) args.push('--resume', A.resume);
if (A.model) args.push('--model', A.model);
if (A.permissionMode) args.push('--permission-mode', A.permissionMode);
if (A.claudePath) args.push('--claude', A.claudePath); // 검사용으로 다른 실행 파일을 쓸 때
const quote = (s) => "'" + String(s).replace(/'/g, "'\\\\''") + "'";
const cmdline = [process.execPath].concat(args).map(quote).join(' ');
let already = false;
try {
  cp.execFileSync('tmux', ['has-session', '-t', '=' + name], { stdio: 'ignore' });
  already = true;
} catch (e) { already = false; }
if (!already) {
  cp.execFileSync('tmux', ['new-session', '-d', '-s', name, '-c', cwd, cmdline], { stdio: 'ignore' });
}
console.log(JSON.stringify({
  ok: true, session: id, tmux: name, already,
  dir: path.join(ROOT, id), out: path.join(ROOT, id, 'out.ndjson')
}));
`;
  return runScript(sessionId, body, {
    id,
    cwd: o.cwd || '',
    resume: o.resume || '',
    model: o.model || '',
    permissionMode: o.permissionMode || '',
    claudePath: o.claudePath || ''
  });
}

/** 이 서버에 떠 있는 armux 세션들 */
async function list(sessionId) {
  const body = `
${PATHS}
let dirs = [];
try { dirs = fs.readdirSync(ROOT); } catch (e) { dirs = []; }
let live = '';
try { live = cp.execFileSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' }); }
catch (e) { live = ''; }
const names = new Set(live.split('\\n').map((s) => s.trim()).filter(Boolean));
const items = [];
for (const id of dirs) {
  const dir = path.join(ROOT, id);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (e) { continue; }
  let size = 0, at = 0;
  try { const st = fs.statSync(path.join(dir, 'out.ndjson')); size = st.size; at = st.mtimeMs; } catch (e) {}
  items.push({
    session: id, cwd: meta.cwd || '', startedAt: meta.startedAt || 0,
    alive: names.has(tmuxName(id)), tmux: tmuxName(id),
    out: path.join(dir, 'out.ndjson'), size, at
  });
}
items.sort((a, b) => (b.at || b.startedAt) - (a.at || a.startedAt));
console.log(JSON.stringify({ ok: true, items }));
`;
  return runScript(sessionId, body, {});
}

/** 글을 보낸다 (사람이 친 한 마디). 중계기의 소켓으로 한 줄 넣는다 */
async function send(sessionId, id, text) {
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: String(text) } });
  return write(sessionId, id, line);
}

/**
 * 권한 질문에 답한다 (채팅의 승인 단추).
 *   ok     — 예 / 아니오
 *   always — "다음부터 묻지 않기" (claude 가 함께 준 규칙 제안을 그대로 돌려보낸다)
 */
async function answer(sessionId, id, ask) {
  const a = ask || {};
  const line =
    '__armux_answer__ ' +
    JSON.stringify({
      request_id: String(a.requestId || ''),
      behavior: a.ok ? 'allow' : 'deny',
      message: a.ok ? undefined : String(a.message || '사용자가 거절했습니다'),
      updatedPermissions: a.ok && a.always && Array.isArray(a.suggestions) ? a.suggestions : undefined
    });
  return write(sessionId, id, line);
}

/** 지금 돌고 있는 작업을 멈춘다 */
async function interrupt(sessionId, id) {
  return write(sessionId, id, '__armux_stop__');
}

/*
 * 소켓 쪽에서 돌아오는 까닭은 errno 그대로다(ENOENT · ECONNREFUSED …).
 * 그대로 화면에 적으면 무슨 말인지 알 수 없으므로 사람 말로 바꿔 준다.
 */
function why(res) {
  const code = String((res && (res.error || res.code)) || '');
  if (/ENOENT|ECONNREFUSED|EACCES|EPIPE/.test(code)) {
    return '세션이 돌고 있지 않습니다 (끝났거나 서버가 다시 켜졌습니다)';
  }
  if (code === 'no-node') return '이 서버에서 node 를 찾지 못했습니다';
  if (code === 'exec') return '서버에 명령을 보내지 못했습니다 (연결을 확인해 주세요)';
  if (code === 'no-output' || code === 'parse') return '서버가 알 수 없는 답을 돌려줬습니다';
  return code || '알 수 없는 이유';
}

async function write(sessionId, id, line) {
  const body = `
${PATHS}
const net = require('net');
const sock = path.join(ROOT, A.id, 'in.sock');
const conn = net.connect(sock);
conn.on('connect', () => {
  conn.write(Buffer.from(A.b64, 'base64').toString('utf8') + '\\n', () => {
    conn.end();
    console.log(JSON.stringify({ ok: true }));
  });
});
conn.on('error', (e) => {
  console.log(JSON.stringify({ ok: false, error: String((e && e.code) || e) }));
  process.exit(0);
});
`;
  const res = await runScript(sessionId, body, { id, b64: Buffer.from(line, 'utf8').toString('base64') }, 12000);
  if (res && res.ok === true) return res;
  return { ok: false, error: why(res) };
}

/** 세션을 끝낸다 (그 tmux 세션만 이름으로 정확히 끈다) */
async function stop(sessionId, id) {
  const body = `
${PATHS}
const name = tmuxName(A.id);
let killed = false;
try { cp.execFileSync('tmux', ['kill-session', '-t', '=' + name], { stdio: 'ignore' }); killed = true; }
catch (e) { killed = false; }
try { fs.unlinkSync(path.join(ROOT, A.id, 'in.sock')); } catch (e) {}
console.log(JSON.stringify({ ok: true, killed, tmux: name }));
`;
  return runScript(sessionId, body, { id });
}

module.exports = { install, start, list, send, interrupt, answer, stop };
