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
const transcript = require('./transcript');

const MAX_CHUNK = 2 * 1024 * 1024; // 한 번에 읽을 최대 바이트

/**
 * 서버에서 돌릴 node 스크립트.
 * node 는 Claude Code 가 도는 서버라면 반드시 있다(Claude Code 가 node 로 돈다).
 */
/**
 * 기록 파일에서 필요한 만큼만 읽어 간추린다.
 *
 *   mode   'tail'  — 최근 n 개 (채팅을 열 때)
 *          'older' — pos 앞의 n 개 (위로 올려 더 볼 때)
 *          'follow'— pos 다음에 새로 붙은 것 전부 (1.2초마다)
 *
 * 서버에서는 "바이트만" 잘라 온다(wc·tail·head 면 충분하다). 뜻풀이는 앱에서 한다 —
 * Claude Code 는 혼자 도는 실행 파일이라 node 가 없는 서버가 흔하고, 예전에는 그런
 * 곳에서 채팅이 "node 를 찾지 못했습니다" 로 멈췄다.
 */
const WINDOW_START = 512 * 1024; // 처음 잡는 창 (모자라면 넓힌다)

const shq = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";

/** 파일의 한 조각을 가져온다 → { size, from, text } (파일이 없으면 size < 0) */
async function slice(sessionId, file, from, bytes) {
  const skip = Math.max(0, Math.floor(from));
  const want = Math.max(1, Math.floor(bytes));
  /*
   * head -c / tail -c 는 어느 유닉스에나 있다. tail -c +N 은 "N 번째 바이트부터".
   * 크기를 먼저 한 줄로 알려 주고, 그 뒤가 내용이다.
   */
  const cmd = [
    'F=' + shq(file) + ';',
    'if [ ! -f "$F" ]; then echo "ARMUXSZ -1"; exit 0; fi;',
    'SZ=$(wc -c < "$F" 2>/dev/null | tr -d " ");',
    'echo "ARMUXSZ $SZ";',
    'tail -c +' + (skip + 1) + ' "$F" 2>/dev/null | head -c ' + want
  ].join(' ');
  let out = '';
  try {
    const res = await ssh.exec(sessionId, cmd, 30000);
    out = String((res && res.stdout) || '');
  } catch (e) {
    return { error: 'exec', message: String((e && e.message) || e) };
  }
  const nl = out.indexOf('\n');
  const head = nl < 0 ? out : out.slice(0, nl);
  const m = /ARMUXSZ\s+(-?\d+)/.exec(head);
  if (!m) return { error: 'no-output', raw: out.slice(0, 200) };
  return { size: Number(m[1]), from: skip, text: nl < 0 ? '' : out.slice(nl + 1) };
}

async function read(sessionId, file, opt) {
  const o = opt || {};
  const mode = o.mode || 'follow';
  const want = o.n || 20;
  const pos = o.pos == null ? -1 : Number(o.pos);

  /* 새로 붙은 것만 — 그 자리는 늘 줄의 시작이라 잘린 줄 걱정이 없다 */
  if (mode === 'follow' && pos >= 0) {
    const got = await slice(sessionId, file, pos, MAX_CHUNK);
    if (got.error) return { ...got, items: [] };
    if (got.size < 0 || got.size < pos) return { error: 'no-file', items: [] };
    const r = transcript.parseChunk(got.text, pos, false);
    return { items: r.items, nextOffset: r.end, startOffset: pos, atStart: pos === 0 };
  }

  /*
   * 뒤에서부터 n 개. 한 메시지가 아주 길 수도 있어서 "몇 바이트면 n 개" 라고 못 박을
   * 수 없다 — 창을 잡아 읽고 모자라면 넓혀 다시 읽는다.
   */
  const endAt = mode === 'older' && pos > 0 ? pos : null; // 여기 "앞" 을 본다
  let win = WINDOW_START;
  let size = null;
  for (let tries = 0; tries < 4; tries += 1) {
    if (size === null) {
      const probe = await slice(sessionId, file, 0, 1); // 크기부터 알아 온다
      if (probe.error) return { ...probe, items: [] };
      if (probe.size < 0) return { error: 'no-file', items: [] };
      size = probe.size;
    }
    const end = endAt === null ? size : Math.min(endAt, size);
    const from = Math.max(0, end - win);
    const got = await slice(sessionId, file, from, end - from || 1);
    if (got.error) return { ...got, items: [] };
    if (got.size < 0) return { error: 'no-file', items: [] };
    const r = transcript.parseChunk(got.text, from, from > 0);
    const enough = r.items.length >= want || from === 0 || win >= MAX_CHUNK;
    if (enough) {
      const extra = Math.max(0, r.items.length - want);
      const items = r.items.slice(extra);
      const offsets = r.offsets.slice(extra);
      return {
        items,
        nextOffset: endAt === null ? r.end : end,
        startOffset: offsets.length ? offsets[0] : from,
        atStart: from === 0 && extra === 0
      };
    }
    win = Math.min(MAX_CHUNK, win * 4);
  }
  return { items: [], nextOffset: 0, startOffset: 0, atStart: true };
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
 * 순서대로 본다.
 *   1. 그 창(tty)에서 도는 claude 의 pid → ~/.claude/sessions/<pid>.json 의 sessionId
 *   2. 그 프로세스의 명령줄(--session-id · --resume)
 *   3. 화면에 보이는 글로 대조 (한 claude 안에서 다른 대화를 열어 둔 경우)
 *   4. 훅이 알려 준 경로 → 5. 그 폴더에서 "말이 든" 가장 최근 기록
 * 마지막으로 "여기서 이어진다"(continued-in) 를 따라간다.
 *
 * 전부 POSIX sh 로 한다 — Claude Code 는 혼자 도는 실행 파일이라 node 가 없는
 * 서버가 흔하고, 예전에는 그런 곳에서 "node 를 찾지 못했습니다" 로 끝났다.
 */
const FIND_SH = "# armux — 이 판에서 보고 있는 Claude 대화 기록 찾기 (POSIX sh 만 쓴다)\n# 입력: TTY CWD HINT  그리고 화면 조각은 SNIP1..SNIP6\nCFG=\"${CLAUDE_CONFIG_DIR:-$HOME/.claude}\"\nROOT=\"$CFG/projects\"\nslug() { printf %s \"$1\" | sed 's/[^A-Za-z0-9]/-/g'; }\nhas_talk() { tail -c 262144 \"$1\" 2>/dev/null | grep -qE '\"type\":[[:space:]]*\"(assistant|user)\"'; }\nsay() { printf '{\"file\":\"%s\",\"via\":\"%s\",\"gone\":%s,\"hops\":%s}\\n' \"$1\" \"$2\" \"${3:-false}\" \"${4:-0}\"; exit 0; }\n\n# sessions/<pid>.json 에서 sessionId 와 cwd 를 꺼낸다\nsess_file() {\n  f=\"$CFG/sessions/$1.json\"\n  [ -f \"$f\" ] || return 1\n  id=$(sed -n 's/.*\"sessionId\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$f\" | head -1)\n  [ -n \"$id\" ] || return 1\n  cw=$(sed -n 's/.*\"cwd\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$f\" | head -1)\n  [ -n \"$cw\" ] || cw=\"$CWD\"\n  p=\"$ROOT/$(slug \"$cw\")/$id.jsonl\"\n  [ -f \"$p\" ] && printf %s \"$p\" && return 0\n  return 1\n}\n\n# 명령줄에서 --resume <경로> 또는 --session-id <아이디>\nargs_file() {\n  a=\"$1\"\n  r=$(printf %s \"$a\" | sed -n 's/.*--resume[= ]\\([^ ]*\\.jsonl\\).*/\\1/p' | head -1)\n  [ -n \"$r\" ] && [ -f \"$r\" ] && printf %s \"$r\" && return 0\n  i=$(printf %s \"$a\" | sed -n 's/.*--session-id[= ]\\([0-9a-fA-F-]\\{36\\}\\).*/\\1/p' | head -1)\n  if [ -n \"$i\" ]; then\n    p=\"$ROOT/$(slug \"$CWD\")/$i.jsonl\"\n    [ -f \"$p\" ] && printf %s \"$p\" && return 0\n    for d in \"$ROOT\"/*; do\n      [ -f \"$d/$i.jsonl\" ] && printf %s \"$d/$i.jsonl\" && return 0\n    done\n  fi\n  return 1\n}\n\n# \"여기서 이어진다\" 를 따라간다 (사라졌으면 작업 기록에서 한 번 더 찾는다)\nfollow() {\n  cur=\"$1\"; hops=0; GONE=0\n  while [ \"$hops\" -lt 6 ]; do\n    nx=$(tail -c 131072 \"$cur\" 2>/dev/null \\\n      | sed -n 's/.*\"continuedInSessionId\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' | tail -1)\n    [ -n \"$nx\" ] || break\n    nf=\"$(dirname \"$cur\")/$nx.jsonl\"\n    if [ ! -f \"$nf\" ]; then\n      # 작업 폴더가 바뀐 채로 이어졌을 수도 있다 — 다른 폴더도 뒤진다\n      for d in \"$ROOT\"/*; do\n        if [ -f \"$d/$nx.jsonl\" ]; then nf=\"$d/$nx.jsonl\"; break; fi\n      done\n    fi\n    if [ ! -f \"$nf\" ]; then\n      st=\"$CFG/jobs/$(printf %s \"$nx\" | cut -c1-8)/state.json\"\n      nf=$(sed -n 's/.*\"linkScanPath\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$st\" 2>/dev/null | head -1)\n    fi\n    if [ -z \"$nf\" ] || [ ! -f \"$nf\" ]; then GONE=1; break; fi\n    cur=\"$nf\"; hops=$((hops + 1))\n  done\n  # 부름받은 쪽이 명령 치환($(...))이라 변수를 못 돌려준다 — 한 줄로 적어 보낸다\n  printf '%s\\t%s\\t%s' \"$cur\" \"$hops\" \"${GONE:-0}\"\n}\n\n# 1) 이 tty 에서 도는 claude\nPICK=\"\"; VIA=\"\"; GONE=0; HOPS=0\nT=$(printf %s \"$TTY\" | sed 's|^/dev/||')\nif [ -n \"$T\" ] && [ \"$T\" != \"?\" ] && [ \"$T\" != \"??\" ]; then\n  ps -t \"$T\" -o pid=,args= 2>/dev/null | while read -r pid rest; do\n    case \"$rest\" in *claude*|*Claude*) printf '%s\\t%s\\n' \"$pid\" \"$rest\";; esac\n  done > /tmp/armux-find-$$ 2>/dev/null\n  while IFS=\"$(printf '\\t')\" read -r pid rest; do\n    [ -n \"$pid\" ] || continue\n    f=$(sess_file \"$pid\") && { PICK=\"$f\"; VIA=\"pid\"; break; }\n    f=$(args_file \"$rest\") && { PICK=\"$f\"; VIA=\"argv\"; break; }\n  done < /tmp/armux-find-$$\n  rm -f /tmp/armux-find-$$\nfi\n\n# 2) 화면에 보이는 글로 대조 (고른 것이 없거나, 그 기록에 그 글이 없을 때)\nmatch_screen() {\n  n=0\n  for s in \"$SNIP1\" \"$SNIP2\" \"$SNIP3\" \"$SNIP4\" \"$SNIP5\" \"$SNIP6\"; do\n    [ -n \"$s\" ] || continue\n    body=$(tail -c 4194304 \"$1\" 2>/dev/null)\n    if printf %s \"$body\" | grep -qF \"$s\"; then n=$((n + 1)); continue; fi\n    # 기록은 JSON 이라 따옴표가 \\\" 로 적힌다 — 그 꼴로도 맞춰 본다\n    case \"$s\" in\n      *'\"'*)\n        e=$(printf %s \"$s\" | sed 's/\"/\\\\\"/g')\n        printf %s \"$body\" | grep -qF \"$e\" && n=$((n + 1));;\n    esac\n  done\n  printf %s \"$n\"\n}\nSNIPS=\"$SNIP1$SNIP2$SNIP3$SNIP4$SNIP5$SNIP6\"\nif [ -n \"$SNIPS\" ]; then\n  cur_hits=0\n  [ -n \"$PICK\" ] && cur_hits=$(match_screen \"$PICK\")\n  if [ \"$cur_hits\" -eq 0 ]; then\n    best=\"\"; bestn=0\n    for f in $(ls -t \"$ROOT\"/*/*.jsonl 2>/dev/null | head -20); do\n      h=$(match_screen \"$f\")\n      if [ \"$h\" -gt \"$bestn\" ]; then bestn=$h; best=\"$f\"; fi\n    done\n    if [ -n \"$best\" ]; then PICK=\"$best\"; VIA=\"${VIA:+$VIA→}화면\"; fi\n  fi\nfi\n\n# 3) 훅이 알려 준 것 → 4) 가장 최근(말이 든) 기록\nif [ -z \"$PICK\" ] && [ -n \"$HINT\" ] && [ -f \"$HINT\" ]; then PICK=\"$HINT\"; VIA=\"hook\"; fi\nif [ -z \"$PICK\" ]; then\n  for f in $(ls -t \"$ROOT/$(slug \"$CWD\")\"/*.jsonl 2>/dev/null | head -15); do\n    if has_talk \"$f\"; then PICK=\"$f\"; VIA=\"mtime\"; break; fi\n  done\nfi\nif [ -z \"$PICK\" ]; then\n  for f in $(ls -t \"$ROOT\"/*/*.jsonl 2>/dev/null | head -15); do\n    if has_talk \"$f\"; then PICK=\"$f\"; VIA=\"mtime\"; break; fi\n  done\nfi\n[ -n \"$PICK\" ] || say \"\" \"none\"\n\n# 5) 이어진 기록 따라가기\nOUT=$(follow \"$PICK\")\nNEW=$(printf %s \"$OUT\" | cut -f1)\nHOPS=$(printf %s \"$OUT\" | cut -f2)\nGONE=$(printf %s \"$OUT\" | cut -f3)\n[ \"$NEW\" != \"$PICK\" ] && VIA=\"$VIA→이어짐\"\n\n# 6) 막다른 길이면 다른 실마리로 다시 찾는다\n#\n# sessions/<pid>.json 은 프로세스가 **시작할 때의** 세션만 적는다. 오래 켜 둔\n# claude 는 compact·/clear 로 세션을 갈아타므로 그 짝이 낡는다. 보통은 기록 끝의\n# continued-in 을 따라가면 되지만, 중간 기록이 지워졌거나 새 대화에 아직 아무 말도\n# 없으면 사슬이 끊긴다. 그때 \"기록이 없습니다\" 로 끝내면, 멀쩡히 돌고 있는 대화를\n# 두고 빈 화면만 보게 된다. 그래서 판에 매인 다른 실마리로 다시 찾는다.\nif [ \"$GONE\" = \"1\" ] && ! has_talk \"$NEW\"; then\n  # (1) 이 판의 훅이 알려 준 기록 — 말을 보낼 때마다 새로 적히므로 늘 최신이다\n  if [ -n \"$HINT\" ] && [ -f \"$HINT\" ] && has_talk \"$HINT\"; then say \"$HINT\" \"$VIA→훅\" false \"$HOPS\"; fi\n  # (2) 지금 화면에 보이는 글과 맞는 기록 (이 판의 것이라는 가장 확실한 증거)\n  if [ -n \"$SNIPS\" ]; then\n    best=\"\"; bestn=0\n    for f in $(ls -t \"$ROOT\"/*/*.jsonl 2>/dev/null | head -20); do\n      h=$(match_screen \"$f\")\n      if [ \"$h\" -gt \"$bestn\" ]; then bestn=$h; best=\"$f\"; fi\n    done\n    [ -n \"$best\" ] && say \"$best\" \"$VIA→화면\" false \"$HOPS\"\n  fi\n  # 아무 실마리도 없을 때만 \"이어진 기록이 아직 없다\" 고 알린다\n  say \"$NEW\" \"$VIA\" true \"$HOPS\"\nfi\nsay \"$NEW\" \"$VIA\" false \"$HOPS\"\n";

async function find(sessionId, cwd, tty, hint, screen) {
  const snips = (Array.isArray(screen) ? screen : []).slice(0, 6);
  const vars = [
    'TTY=' + shq(tty || ''),
    'CWD=' + shq(cwd || ''),
    'HINT=' + shq(hint || '')
  ];
  for (let i = 0; i < 6; i += 1) vars.push('SNIP' + (i + 1) + '=' + shq(snips[i] || ''));
  const payload = vars.join('\n') + '\n' + FIND_SH;
  const b64 = Buffer.from(payload, 'utf8').toString('base64');
  // base64 는 따옴표 충돌이 없다. 디코드는 GNU(-d)·BSD(--decode) 어느 쪽이든 되는 쪽으로.
  const remote =
    'S=' + b64 + '; { printf %s "$S" | base64 -d 2>/dev/null || printf %s "$S" | base64 --decode 2>/dev/null; } | sh';
  let out = '';
  try {
    const res = await ssh.exec(sessionId, remote, 25000);
    out = String((res && res.stdout) || '');
  } catch (e) {
    return { error: 'exec', message: String((e && e.message) || e) };
  }
  const i = out.lastIndexOf('{');
  const j = out.lastIndexOf('}');
  if (i < 0 || j <= i) return { error: 'no-output', raw: out.slice(0, 200) };
  try {
    const r = JSON.parse(out.slice(i, j + 1));
    return r && r.file ? r : {};
  } catch (e) {
    return { error: 'parse', raw: out.slice(0, 200) };
  }
}

module.exports = { read, find };
