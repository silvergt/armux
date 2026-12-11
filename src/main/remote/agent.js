#!/usr/bin/env node
'use strict';
/*
 * armux 세션 중계기 — 서버의 ~/.armux/agent.js 로 설치된다.
 *
 * 왜 있는가
 * ---------
 * 예전 방식은 tmux 안에서 도는 Claude 의 "화면" 을 읽어 채팅을 그렸다. 화면은 폭에
 * 맞춰 접히고 잘리는 그림일 뿐이라, 어느 대화인지도 추측해야 했고 입력칸을 맞추다
 * 글이 망가졌다.
 *
 * 그래서 Claude 를 헤드리스(stream-json)로 띄우고, 오가는 줄을 그대로 파일에 쌓는다.
 *   들어오는 글  in.sock  →  claude 의 stdin
 *   나오는 글    claude 의 stdout  →  out.ndjson (덧붙이기만 한다)
 *
 * 이 프로그램은 tmux 안에서 돌기 때문에, armux 가 끊겨도(노트북을 닫아도) 계속
 * 돈다. 다시 붙을 때는 out.ndjson 을 "마지막으로 읽은 바이트" 부터 이어 읽으면
 * 되므로, 화면을 다시 그릴 필요도 놓친 글도 없다.
 *
 * 쓰는 법
 *   node agent.js run --session <uuid> --cwd <경로> [--model m] [--permission-mode p]
 *                     [--resume <세션>] [--claude <실행파일>]
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const cp = require('child_process');

const HOME = os.homedir();
const ROOT = path.join(HOME, '.armux', 'agents');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else out._.push(a);
  }
  return out;
}

/** 이 서버에서 claude 실행 파일 찾기 (로그인 셸의 PATH 가 아닐 수 있다) */
function findClaude(given) {
  if (given && typeof given === 'string' && fs.existsSync(given)) return given;
  const cands = [
    process.env.ARMUX_CLAUDE,
    path.join(HOME, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    path.join(HOME, '.claude', 'local', 'claude')
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch (e) { /* 다음 후보 */ }
  }
  try {
    const found = cp.execFileSync('sh', ['-lc', 'command -v claude'], { encoding: 'utf8' }).trim();
    if (found) return found;
  } catch (e) { /* 못 찾으면 아래에서 알린다 */ }
  return '';
}

function run(args) {
  const session = String(args.session || '').trim();
  if (!session) throw new Error('--session 이 필요합니다');
  const dir = path.join(ROOT, session);
  fs.mkdirSync(dir, { recursive: true });
  const outFile = path.join(dir, 'out.ndjson');
  const sockPath = path.join(dir, 'in.sock');
  const logFile = path.join(dir, 'agent.log');
  const cwd = args.cwd && typeof args.cwd === 'string' ? args.cwd : HOME;

  const out = fs.createWriteStream(outFile, { flags: 'a' });
  const log = fs.createWriteStream(logFile, { flags: 'a' });

  /** 한 줄을 기록에 덧붙인다. 시각과 고유번호를 채워 넣어 기록 파일과 같은 모양으로 만든다 */
  let seq = 0;
  const append = (obj) => {
    const o = obj && typeof obj === 'object' ? obj : { type: 'armux', raw: String(obj) };
    if (!o.timestamp) o.timestamp = new Date().toISOString();
    if (!o.uuid) o.uuid = `${session}-${Date.now().toString(36)}-${(seq += 1).toString(36)}`;
    out.write(JSON.stringify(o) + '\n');
  };

  const claude = findClaude(args.claude);
  if (!claude) {
    append({ type: 'armux', event: 'error', message: '이 서버에서 claude 를 찾지 못했습니다' });
    process.exit(1);
  }

  const argv = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose'
  ];
  if (args.resume) argv.push('--resume', String(args.resume));
  else argv.push('--session-id', session);
  if (args.model) argv.push('--model', String(args.model));
  argv.push('--permission-mode', String(args['permission-mode'] || 'auto'));

  append({ type: 'armux', event: 'started', session, cwd, claude, argv });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ session, cwd, startedAt: Date.now(), pid: process.pid, claude, argv }, null, 1)
  );

  const child = cp.spawn(claude, argv, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });

  /* ---------------------------- 나오는 글 ---------------------------- */
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { append(JSON.parse(line)); }
      catch (e) { log.write(`[parse] ${line.slice(0, 500)}\n`); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => log.write(d));

  child.on('exit', (code, signal) => {
    append({ type: 'armux', event: 'exited', code, signal });
    setTimeout(() => process.exit(0), 150);
  });
  child.on('error', (e) => {
    append({ type: 'armux', event: 'error', message: String((e && e.message) || e) });
    setTimeout(() => process.exit(1), 150);
  });

  /* ---------------------------- 들어오는 글 --------------------------- */
  /*
   * 유닉스 소켓으로 받는다. 파이프(FIFO)는 쓰는 쪽이 닫을 때마다 EOF 가 나서
   * 다시 여는 수고가 있고, 여러 곳에서 동시에 쓰면 줄이 섞일 수 있다.
   */
  try { fs.unlinkSync(sockPath); } catch (e) { /* 없으면 그만 */ }
  const server = net.createServer((conn) => {
    let acc = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      acc += chunk;
      let i;
      while ((i = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, i).trim();
        acc = acc.slice(i + 1);
        if (!line) continue;
        if (line === '__armux_stop__') { // 지금 작업을 멈춘다
          try { child.kill('SIGINT'); } catch (e) { /* 이미 끝났으면 그만 */ }
          continue;
        }
        try { child.stdin.write(line + '\n'); }
        catch (e) { log.write(`[stdin] ${String(e)}\n`); }
      }
    });
    conn.on('error', () => {});
  });
  server.on('error', (e) => log.write(`[sock] ${String(e)}\n`));
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch (e) { /* 그냥 둔다 */ }
  });

  const bye = () => {
    try { child.kill(); } catch (e) { /* 이미 끝났으면 그만 */ }
    try { server.close(); } catch (e) { /* 그냥 둔다 */ }
    try { fs.unlinkSync(sockPath); } catch (e) { /* 그냥 둔다 */ }
    process.exit(0);
  };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'run';
if (cmd === 'run') run(args);
else {
  console.log('쓰는 법: node agent.js run --session <uuid> --cwd <경로>');
  process.exit(2);
}
