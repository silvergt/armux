'use strict';
/*
 * 할 일 판 — 서버 쪽 공유보드(board.js)와 앱을 잇는 다리.
 *
 * 왜 서버에 두는가
 * ----------------
 * 프로젝트와 할 일과 칠판 글은 **그 서버의 것**이다. 일할 코드가 거기 있고,
 * 일할 Claude 도 거기서 돈다. 앱(내 노트북)에 두면 서버마다 다른 목록을 들고
 * 다니게 되고, 노트북을 덮는 순간 작업자가 볼 칠판이 사라진다.
 * 그래서 armux 는 접속한 서버마다 그 서버의 할 일 목록을 불러와 보여 준다.
 *
 * 저장 위치는 OS 마다 한 곳으로 정해 두었다 (board.js 의 dataRoot 참고).
 *   리눅스 ~/.local/share/armux · 맥 ~/Library/Application Support/armux
 *   윈도우 %APPDATA%\armux
 *
 * 앱은 board.js 를 서버에 깔아 두고(install), 필요할 때마다 그것을 require 해서
 * call(명령, 인자) 하나로 부른다 — 명령마다 따로 스크립트를 보내지 않는다.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runRemoteNode } = require('./claudehooks');

const BOARD_SRC = fs.readFileSync(path.join(__dirname, 'remote', 'board.js'), 'utf8');
/*
 * 서버에 깔린 공유보드가 지금 앱의 것과 같은 판인지 가리는 표.
 *
 * 예전에는 파일이 **있기만 하면** 그대로 썼다. 그래서 앱을 새 판으로 올려도 서버에는
 * 옛 board.js 가 남아, 새로 생긴 명령이 "답이 비어 있습니다" 같은 엉뚱한 말로 되돌아왔다.
 * 이제 설치할 때 이 표를 함께 적어 두고, 명령마다 맞는지 보고 다르면 다시 깐다.
 */
const BOARD_SHA = crypto.createHash('sha1').update(BOARD_SRC).digest('hex');

/** 원격에서 돌릴 스크립트 앞에 붙일 상수들 */
function head(args) {
  return `const A = JSON.parse(Buffer.from(${JSON.stringify(
    Buffer.from(JSON.stringify(args || {}), 'utf8').toString('base64')
  )}, 'base64').toString('utf8'));`;
}

const PATHS = `
const fs = require('fs'), os = require('os'), path = require('path');
const HOME = os.homedir();
const ADIR = path.join(HOME, '.armux');
const BOARD = path.join(ADIR, 'board.js');
const SHAF = BOARD + '.sha';
`;

async function runScript(sessionId, body, args, timeoutMs) {
  let out = '';
  try {
    const res = await runRemoteNode(sessionId, `${head(args)}\n${body}`, timeoutMs || 20000);
    out = String((res && res.stdout) || '');
  } catch (e) {
    return { ok: false, error: 'exec', message: '서버에 명령을 보내지 못했습니다 (연결을 확인해 주세요)' };
  }
  if (out.includes('ARMUX_HOOKS:no-node')) {
    return { ok: false, error: 'no-node', message: '이 서버에서 node 를 찾지 못했습니다' };
  }
  /*
   * 결과는 마지막 줄에 한 덩어리로 찍는다. 로그인 셸이 앞에 무엇을 찍든(.bashrc 의
   * 인사말 따위) 영향을 받지 않도록 우리 표시를 앞에 붙여 그 줄만 골라낸다.
   */
  const i = out.lastIndexOf('ARMUX_BOARD:');
  if (i < 0) return { ok: false, error: 'no-output', message: '서버가 답을 주지 않았습니다', raw: out.slice(0, 300) };
  const line = out.slice(i + 'ARMUX_BOARD:'.length).split('\n')[0];
  try {
    return JSON.parse(line);
  } catch (e) {
    return { ok: false, error: 'parse', message: '서버가 알 수 없는 답을 돌려줬습니다', raw: line.slice(0, 300) };
  }
}

/*
 * 공유보드를 서버에 설치(또는 갱신)한다.
 *
 * 왜 조각내서 보내는가
 * -------------------
 * 리눅스는 **인자 하나**의 길이를 128KB(MAX_ARG_STRLEN)까지만 받는다. board.js 를
 * 통째로 base64 로 실어 보내면 두 겹으로 감싸이며 1.8배로 부풀어, 파일이 조금만 커져도
 * 그 선을 넘어 `spawn E2BIG` 로 조용히 실패했다(로컬 터미널에서 특히). 그래서 본문을
 * 40,000자씩 끊어 여러 번에 나눠 붙이고, 마지막에 제자리로 옮긴다.
 * 설치는 서버마다 한 번뿐이라 왕복이 몇 번 늘어도 괜찮다.
 *
 * 40,000 은 4의 배수여야 한다 — base64 는 4글자가 3바이트라, 경계가 어긋나면 조각마다
 * 따로 풀 수 없다.
 */
const CHUNK = 40000;

async function install(sessionId) {
  const b64 = Buffer.from(BOARD_SRC, 'utf8').toString('base64');
  const parts = [];
  for (let i = 0; i < b64.length; i += CHUNK) parts.push(b64.slice(i, i + CHUNK));

  const chunkBody = `
${PATHS}
const TMP = BOARD + '.part';
fs.mkdirSync(ADIR, { recursive: true });
const buf = Buffer.from(A.part, 'base64');
if (A.first) fs.writeFileSync(TMP, buf);
else fs.appendFileSync(TMP, buf);
console.log('ARMUX_BOARD:' + JSON.stringify({ ok: true, at: fs.statSync(TMP).size }));
`;
  for (let i = 0; i < parts.length; i++) {
    const res = await runScript(sessionId, chunkBody, { part: parts[i], first: i === 0 }, 30000);
    if (!res || res.ok !== true) return res || { ok: false, error: 'install', message: '공유보드를 보내지 못했습니다' };
  }

  const finishBody = `
${PATHS}
const TMP = BOARD + '.part';
let same = false;
try { same = fs.readFileSync(BOARD, 'utf8') === fs.readFileSync(TMP, 'utf8'); } catch (e) { same = false; }
fs.renameSync(TMP, BOARD);
try { fs.chmodSync(BOARD, 0o755); } catch (e) {}
fs.writeFileSync(SHAF, A.sha);
const b = require(BOARD);
console.log('ARMUX_BOARD:' + JSON.stringify({ ok: true, board: BOARD, updated: !same, root: b.dataRoot() }));
`;
  return runScript(sessionId, finishBody, { sha: BOARD_SHA }, 30000);
}

/**
 * 보드 명령 하나를 서버에서 돌린다.
 * 보드가 없거나 **판이 다르면** 그 자리에서 깔고 다시 해 본다.
 */
async function call(sessionId, cmd, args, timeoutMs) {
  const body = `
${PATHS}
let sha = '';
try { sha = String(fs.readFileSync(SHAF, 'utf8')).trim(); } catch (e) { sha = ''; }
if (!fs.existsSync(BOARD) || sha !== A.sha) {
  console.log('ARMUX_BOARD:' + JSON.stringify({ ok: false, error: 'not-installed' }));
} else {
  const b = require(BOARD);
  console.log('ARMUX_BOARD:' + JSON.stringify(b.call(A.cmd, A.args)));
}
`;
  const payload = { cmd, args: args || {}, sha: BOARD_SHA };
  const res = await runScript(sessionId, body, payload, timeoutMs);
  if (res && res.error === 'not-installed') {
    const put = await install(sessionId);
    if (!put || put.ok !== true) return put || { ok: false, error: 'install' };
    return runScript(sessionId, body, payload, timeoutMs);
  }
  return res;
}

module.exports = { install, call };
