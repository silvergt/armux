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
    '--verbose',
    /*
     * 사람이 보낸 글을 claude 가 그대로 되울려 주게 한다.
     *
     * 이 깃발이 없으면 stdout 에는 claude 의 답만 흐른다 — 기록(out.ndjson)에 내 말이
     * 없으니, 채팅에는 **내가 보낸 말이 아예 안 보이고** 답만 불쑥 나타났다.
     * 되울려 받은 줄에는 uuid·시각이 함께 오므로 순서도 그대로 맞는다.
     */
    '--replay-user-messages',
    /*
     * 권한 질문을 우리가 받는다.
     *
     * 이 깃발이 없으면 claude 는 "물어볼 사람이 없다" 고 보고, 승인이 필요한 도구
     * 호출을 말없이 거절해 버린다 (system/permission_denied → 도구 결과가 오류).
     * 이 깃발을 주면 대신
     *   control_request { subtype: 'can_use_tool', tool_name, input, ... }
     * 가 내려오고, 우리가 control_response 로 예·아니오를 답한다. 그 답을 채팅의
     * 승인 단추에 그대로 잇는다.
     */
    '--permission-prompt-tool=stdio'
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

  /** claude 의 stdin 으로 한 줄 */
  const toClaude = (obj) => {
    try { child.stdin.write(JSON.stringify(obj) + '\n'); }
    catch (e) { log.write(`[stdin] ${String(e)}\n`); }
  };

  /* --------------------------- 첫 인사(initialize) -------------------------- */
  /*
   * SDK 가 하는 것과 같은 첫 인사. 답으로 이 서버에서 쓸 수 있는 슬래시 명령 목록
   * 같은 것이 내려온다 — 통째로는 길어서 init.json 에 적어 두고, 기록에는 이름만
   * 짧게 남긴다.
   */
  const INIT_ID = 'armux-init';
  toClaude({ type: 'control_request', request_id: INIT_ID, request: { subtype: 'initialize' } });

  let stopSeq = 0; // 작업 멈추기 요청 번호 (control_request 마다 다른 id 가 있어야 한다)

  /* --------------------------- 권한 질문 ---------------------------- */
  const asked = new Map(); // 아직 답하지 않은 질문 (request_id → 무엇을 물었나)

  /** 권한 질문에 답한다 (예: { behavior: 'allow' } · { behavior: 'deny', message }) */
  const reply = (id, res) => {
    toClaude({ type: 'control_response', response: { subtype: 'success', request_id: id, response: res } });
  };

  /** claude 가 보낸 control_request 한 줄 */
  function onControl(o) {
    const req = o.request || {};
    const sub = String(req.subtype || '');
    const id = o.request_id;
    if (sub === 'can_use_tool') {
      asked.set(id, { tool: req.tool_name || '', at: Date.now() });
      append({
        type: 'armux',
        event: 'ask',
        request_id: id,
        tool: req.tool_name || '',
        display: req.display_name || req.tool_name || '',
        description: req.description || '',
        input: req.input || {},
        // "다음부터 묻지 않기" 를 누르면 이걸 그대로 돌려보낸다 (claude 가 준 규칙 제안)
        suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
        tool_use_id: req.tool_use_id || ''
      });
      return;
    }
    /*
     * 우리가 못 답하는 물음(사용자 대화상자 따위)은 바로 "못 답한다" 고 알린다.
     * 그냥 두면 claude 가 답을 기다리느라 세션이 말없이 멎는다.
     */
    reply0(id, sub);
  }
  const reply0 = (id, sub) => {
    toClaude({
      type: 'control_response',
      response: { subtype: 'error', request_id: id, error: `armux: ${sub || '알 수 없는 물음'} 은 아직 답할 수 없습니다` }
    });
    log.write(`[control] 못 답한 물음: ${sub}\n`);
  };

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
      let o = null;
      try { o = JSON.parse(line); }
      catch (e) { log.write(`[parse] ${line.slice(0, 500)}\n`); continue; }
      if (o && o.type === 'control_request') { onControl(o); continue; }
      if (o && o.type === 'control_response') {
        // 첫 인사의 답 — 길어서 기록에는 넣지 않고 따로 적어 둔다
        const res = (o.response && o.response.response) || {};
        if (o.response && o.response.request_id === INIT_ID) {
          try { fs.writeFileSync(path.join(dir, 'init.json'), JSON.stringify(res, null, 1)); }
          catch (e) { log.write(`[init] ${String(e)}\n`); }
          const names = Array.isArray(res.commands) ? res.commands.map((c) => c && c.name).filter(Boolean) : [];
          append({ type: 'armux', event: 'ready', commands: names.slice(0, 200) });
          continue;
        }
        log.write(`[control] ${line.slice(0, 300)}\n`);
        continue;
      }
      append(o);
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
        /*
         * 지금 돌고 있는 작업만 멈춘다 — 세션은 그대로 둔다.
         * 예전에는 SIGINT 를 보냈는데, 헤드리스 claude 는 그걸 받으면 아예 끝나 버려서
         * "Esc 한 번에 세션이 사라지는" 꼴이 됐다. 흐름 위의 interrupt 로 보낸다.
         */
        if (line === '__armux_stop__') {
          stopSeq += 1;
          toClaude({
            type: 'control_request',
            request_id: `armux-stop-${stopSeq}`,
            request: { subtype: 'interrupt' }
          });
          continue;
        }
        /*
         * 권한 질문에 대한 답 — 채팅의 승인 단추가 보낸다.
         *   __armux_answer__ {"request_id":"…","behavior":"allow","updatedPermissions":[…]}
         * "다음부터 묻지 않기" 는 claude 가 함께 준 규칙 제안(suggestions)을 그대로
         * 돌려보내는 것이다. 우리가 규칙을 지어내지 않는다.
         */
        if (line.startsWith('__armux_answer__ ')) {
          let a = null;
          try { a = JSON.parse(line.slice('__armux_answer__ '.length)); }
          catch (e) { a = null; }
          if (!a || !a.request_id) { log.write(`[answer] 알 수 없는 답: ${line.slice(0, 200)}\n`); continue; }
          const res = a.behavior === 'allow'
            ? Object.assign(
              { behavior: 'allow' },
              Array.isArray(a.updatedPermissions) && a.updatedPermissions.length
                ? { updatedPermissions: a.updatedPermissions }
                : null
            )
            : { behavior: 'deny', message: String(a.message || '사용자가 거절했습니다') };
          /*
           * 이미 지나간 질문에는 답을 보내지 않는다.
           * (두 곳에서 같은 카드를 눌렀거나, 화면이 뒤처진 경우. 모르는 번호로
           *  control_response 를 보내면 claude 쪽에서 쓸데없는 오류가 된다)
           */
          const known = asked.has(a.request_id);
          asked.delete(a.request_id);
          if (known) reply(a.request_id, res);
          else log.write(`[answer] 지나간 질문입니다: ${a.request_id}\n`);
          append({
            type: 'armux',
            event: 'answered',
            request_id: a.request_id,
            behavior: res.behavior,
            always: Boolean(res.updatedPermissions),
            stale: !known // 이미 지나간 질문에 답한 경우 (화면이 뒤처졌을 때)
          });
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
