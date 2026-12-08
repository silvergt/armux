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

const ssh = require('./ssh');

const FIRST_TAIL = 400 * 1024; // 처음 읽을 때 뒤에서부터 이만큼
const MAX_CHUNK = 2 * 1024 * 1024; // 한 번에 읽을 최대 바이트
const CUT = 4000; // 도구 입력·결과 한 덩어리 최대 글자

/**
 * 서버에서 돌릴 node 스크립트.
 * node 는 Claude Code 가 도는 서버라면 반드시 있다(Claude Code 가 node 로 돈다).
 */
function readerScript() {
  return `
const fs = require('fs');
// node -e 로 돌리므로 인자는 argv[1] 부터다 (스크립트 경로가 없다)
const [file, offStr, maxStr, firstStr, cutStr] = process.argv.slice(1);
const off = Number(offStr), max = Number(maxStr), first = Number(firstStr), CUT = Number(cutStr);
let st;
try { st = fs.statSync(file); } catch (e) { console.log(JSON.stringify({ error: 'no-file' })); process.exit(0); }

// 처음이면 끝부분만, 이어 읽기면 그 자리부터. 파일이 줄었으면(새 세션) 처음부터 다시.
let start = off >= 0 && off <= st.size ? off : Math.max(0, st.size - first);
const len = Math.min(st.size - start, max);
const buf = Buffer.alloc(len);
const fd = fs.openSync(file, 'r');
fs.readSync(fd, buf, 0, len, start);
fs.closeSync(fd);

let text = buf.toString('utf8');
let consumed = start + len;
// 중간에서 시작했으면 잘린 첫 줄은 버린다
if (start > 0 && off < 0) { const i = text.indexOf('\\n'); if (i >= 0) text = text.slice(i + 1); }
// 마지막 줄이 아직 덜 쓰였으면 남겨 둔다 (다음에 처음부터 다시 읽도록 자리를 되돌린다)
const lastNl = text.lastIndexOf('\\n');
if (lastNl < 0) { console.log(JSON.stringify({ items: [], nextOffset: start, size: st.size })); process.exit(0); }
const tailLen = Buffer.byteLength(text.slice(lastNl + 1), 'utf8');
consumed -= tailLen;
text = text.slice(0, lastNl);

const cut = (s) => {
  s = typeof s === 'string' ? s : JSON.stringify(s);
  if (s == null) return '';
  return s.length > CUT ? s.slice(0, CUT) + '\\n… (' + (s.length - CUT) + '자 더)' : s;
};

const items = [];
for (const line of text.split('\\n')) {
  if (!line.trim()) continue;
  let d;
  try { d = JSON.parse(line); } catch (e) { continue; }
  if (d.type !== 'user' && d.type !== 'assistant') continue;
  const m = d.message || {};
  const content = m.content;
  const blocks = [];
  if (typeof content === 'string') {
    if (content.trim()) blocks.push({ t: 'text', text: cut(content) });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'text') { if (String(b.text || '').trim()) blocks.push({ t: 'text', text: cut(b.text) }); }
      else if (b.type === 'thinking') blocks.push({ t: 'thinking', text: cut(b.thinking) });
      else if (b.type === 'tool_use') {
        // 요약은 "자르기 전" 에 만든다 — 자른 뒤에는 JSON 이 깨져서 요약을 못 만든다
        const inp = b.input || {};
        const sum = String(
          inp.command || inp.file_path || inp.path || inp.pattern || inp.prompt || inp.description || ''
        ).split('\\n')[0].slice(0, 140);
        blocks.push({ t: 'tool', id: b.id, name: b.name, sum, input: cut(JSON.stringify(inp, null, 1)) });
      }
      else if (b.type === 'tool_result') {
        let out = b.content;
        if (Array.isArray(out)) out = out.map((x) => (x && x.type === 'text' ? x.text : '[' + ((x && x.type) || '?') + ']')).join('\\n');
        blocks.push({ t: 'result', id: b.tool_use_id, error: !!b.is_error, text: cut(out) });
      }
    }
  }
  if (!blocks.length) continue;
  items.push({ uuid: d.uuid, role: d.type, ts: d.timestamp || '', blocks });
}
console.log(JSON.stringify({ items, nextOffset: consumed, size: st.size, sessionId: items.length ? undefined : undefined }));
`.trim();
}

/** 셸에 넣어도 안전하게 따옴표로 감싼다 */
const q = (s) => `'${String(s).split("'").join(`'\\''`)}'`;

/**
 * 기록 파일에서 새로 붙은 부분을 읽어 간추린다.
 * @param {string} sessionId 살아 있는 터미널 세션 (그 연결로 명령을 하나 돌린다)
 * @param {string} file      기록 파일 경로
 * @param {number} offset    지난번에 읽은 자리 (처음이면 -1)
 */
async function read(sessionId, file, offset) {
  const script = readerScript();
  const cmd =
    `node -e ${q(script)} ${q(file)} ${q(String(offset == null ? -1 : offset))} ` +
    `${q(String(MAX_CHUNK))} ${q(String(FIRST_TAIL))} ${q(String(CUT))}`;
  const { stdout } = await ssh.exec(sessionId, cmd, 20000);
  const text = String(stdout || '');
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i < 0 || j <= i) return { error: 'no-output', items: [] };
  try {
    return JSON.parse(text.slice(i, j + 1));
  } catch (e) {
    return { error: 'parse', items: [] };
  }
}

/**
 * 이 판에서 도는 Claude 의 기록 파일 찾기.
 *
 * 훅이 알려 준 경로가 있으면 그것을 쓴다(가장 정확하다). 없으면 그 폴더(cwd)에
 * 해당하는 프로젝트 폴더에서 가장 최근에 쓰인 파일을 고른다 — Claude Code 는
 * 작업 폴더 경로의 / 를 - 로 바꾼 이름으로 폴더를 만든다.
 */
async function find(sessionId, cwd) {
  const script = `
const fs = require('fs'), os = require('os'), path = require('path');
const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const want = process.argv[1] || ''; // node -e: 인자는 argv[1] 부터
const slug = want ? want.replace(/[^A-Za-z0-9]/g, '-') : '';
let dirs = [];
try { dirs = fs.readdirSync(root).map((d) => path.join(root, d)); } catch (e) { console.log('{}'); process.exit(0); }
const mine = slug ? dirs.filter((d) => path.basename(d) === slug) : [];
const pick = (list) => {
  let best = null;
  for (const d of list) {
    let files = [];
    try { files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')); } catch (e) { continue; }
    for (const f of files) {
      const full = path.join(d, f);
      let st; try { st = fs.statSync(full); } catch (e) { continue; }
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: full, mtimeMs: st.mtimeMs, size: st.size };
    }
  }
  return best;
};
const best = pick(mine.length ? mine : dirs);
console.log(JSON.stringify(best ? { file: best.file, size: best.size, exact: mine.length > 0 } : {}));
`.trim();
  const { stdout } = await ssh.exec(sessionId, `node -e ${q(script)} ${q(cwd || '')}`, 15000);
  const text = String(stdout || '');
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i < 0 || j <= i) return {};
  try {
    return JSON.parse(text.slice(i, j + 1));
  } catch (e) {
    return {};
  }
}

module.exports = { read, find };
