'use strict';

/**
 * 판 상태 관찰기 — "이 판에서 지금 무엇이 돌고 있는가" 를 서버에 직접 물어본다.
 *
 * 왜 이렇게 하는가
 * ----------------
 * 예전에는 화면을 읽어 추측하거나(스크래핑), 훅이 쏘는 신호 하나에만 의존했다.
 * 둘 다 "바뀌는 순간" 을 잡는 방식(엣지 트리거)이라, 한 번 놓치면 다음 신호가
 * 올 때까지 계속 틀린 상태로 남았다. 특히 tmux 는 창을 전환할 때 자기 버퍼에서
 * 글자만 다시 그리고 지나간 시퀀스를 다시 쏘지 않기 때문에, 창을 옮기는 순간
 * 앱이 들고 있는 상태와 화면이 어긋났다.
 *
 * 그래서 방향을 뒤집었다. 상태를 "언제든 읽을 수 있는 값" 으로 두고(레벨 트리거)
 * 주기적으로 물어본다. 무엇을 놓치든 한 틱 뒤에는 맞춰지므로, 틀린 상태의
 * 수명에 상한이 생긴다. 훅(OSC 6789)은 없애지 않고 체감 속도를 위해 그대로 둔다.
 *
 * 어떻게 이 판의 원격 tty 를 아는가
 * ---------------------------------
 * exec 채널과 셸 채널은 같은 SSH 연결(= 같은 sshd) 위에 있다. 그래서 조상 쪽으로
 * 거슬러 올라가 sshd 를 찾고, 그 sshd 의 자식 중 pts 를 가진 것을 고르면 그것이
 * 이 판의 터미널이다. 세션 1개 = Client 1개 = 셸 1개라 pts 도 하나뿐이다.
 *
 * tty 를 알면 나머지는 그냥 조회다.
 *   - 이 셸 아래에 tmux 클라이언트가 있는가? → `list-clients` 의 client_pid 조상에 이 셸이 있는지
 *     (tty 로 대조하면 세션 녹화기가 연 안쪽 pty 에 있는 tmux 를 놓친다)
 *   - tmux 안이면 그 세션의 모든 창 상태 → `tmux list-panes -s`
 *   - tmux 밖이면 그 tty 의 포그라운드 → `ps -t <tty>` 에서 STAT 에 '+' 가 붙은 것
 * 창 전환도, tmux 에서 나가는 것도 다음 틱에 저절로 반영된다.
 */

const ssh = require('./ssh');

const INTERVAL_SEC = 2; // 폴링 주기(초). 사람 눈에는 충분하고 서버에는 거의 공짜다.
/*
 * 원격 반복 횟수. 다 돌면 스크립트가 스스로 끝나고 채널이 정상적으로 닫힌다.
 *
 * 예전에는 채널을 우리 쪽에서 시간 맞춰 강제로 닫았는데, SSH 연결 하나가 열 수
 * 있는 채널 수는 서버의 MaxSessions(기본 10)로 묶여 있고 한도에 걸린 연결은
 * 그 뒤로 exec 이 계속 실패한다. 우리가 닫는 것에 기대는 대신 원격이 스스로
 * 끝나게 두면, 채널이 어중간하게 남을 여지가 줄어든다.
 */
const LOOP_ITERS = 600; // 2초 × 600 = 20분마다 스스로 끝나고 다시 연다
const SILENT_MS = 15000; // 이만큼 아무 소식이 없으면 채널이 살아 있어도 다시 연다
const WATCH_MS = 5000; // 감시견이 도는 주기
const RESTART_MIN_MS = 2000; // 다시 열기까지 (실패가 이어지면 늘린다)
const RESTART_MAX_MS = 20000;

const probes = new Map(); // sessionId -> { stopped, timer, onState, cancel, lastAt, backoff }

/**
 * 서버에서 돌 관찰 스크립트(POSIX sh).
 * 한 틱마다 아래 형식의 블록 하나를 뱉는다. 줄 앞 글자 하나가 종류다.
 *   B                                          블록 시작
 *   M tmux <세션이름>  |  M direct              이 판이 지금 무엇을 보고 있는지
 *   P <pane> <창번호> <보임0/1> <tty> <명령>     창 하나 (tmux 밖이면 #direct 하나)
 *   A <tty> <명령줄 전체>                        그 tty 포그라운드(그룹 대표)의 argv
 *   K <tty> <이름1> <이름2> …                   대표부터 내려간 자식 사슬
 *   Z <tty>                                    그 터미널은 프롬프트만 떠 있다(대기)
 *   W <pane> <1|0>                             에이전트 창의 화면에 작업 상태줄이 있는지
 *   E                                          블록 끝
 */
function script(shellPid) {
  return `
ARMUX_SHPID=${shellPid || ''}

sshd_pid() {
  p=$PPID
  i=0
  while [ -n "$p" ] && [ "$p" != 1 ] && [ "$i" -lt 8 ]; do
    n=$(ps -o comm= -p "$p" 2>/dev/null | tr -d ' ')
    case "$n" in
      sshd|sshd-session) echo "$p"; return 0 ;;
    esac
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    i=$((i + 1))
  done
  return 1
}

# 이 SSH 연결의 sshd 아래에서 pts 를 가진 자식 = 이 판의 셸. "<pid> <tty>" 를 준다.
# 로컬 터미널에는 sshd 가 없다 — 앱이 띄운 셸의 pid 를 받아 그 tty 를 바로 쓴다.
find_shell() {
  if [ -n "$ARMUX_SHPID" ]; then
    ps -o pid=,tty= -p "$ARMUX_SHPID" 2>/dev/null |
      awk '$2 ~ /^(pts|ttys)/ { print $1, $2; exit }'
    return 0
  fi
  s=$(sshd_pid) || return 1
  ps -A -o pid=,ppid=,tty= 2>/dev/null |
    awk -v p="$s" '$2 == p && $3 ~ /^(pts|ttys)/ { print $1, $3; exit }'
}

# 셸 pid 목록("<tty> <pid>" 줄들)을 받아, 각 tty 의 포그라운드 상태를 뱉는다.
#
# ps 로 전체 프로세스를 훑으면 이 서버 기준 17ms 가 걸린다(2초마다면 CPU 1.3%).
# /proc 을 직접 읽으면 0.5ms 다. 셸의 /proc/<pid>/stat 6번째 값(괄호 뒤 기준)이
# 그 터미널의 포그라운드 프로세스 그룹(tpgid)이고, 그룹 대표의 pid 와 같으므로
# /proc/<tpgid>/cmdline 을 그대로 읽으면 된다.
#
# 대표만으로는 부족한 경우가 있어 자식 사슬도 함께 보낸다.
#   git log   → 대표는 git 인데 화면을 잡고 있는 것은 자식 pager 다
#   sudo -i   → 대표는 sudo 인데 실제로는 그 아래 bash 가 프롬프트를 띄우고 있다
# /proc/<pid>/task/<pid>/children 을 따라 다섯 단계까지 이름을 모은다. 이 파일이
# 없는 커널이면 대표 하나만 담기고, 예전과 같은 판정으로 돌아간다.
args_via_proc() {
  awk '
    # /proc/<pid>/stat 을 읽어 배열에 담는다. 괄호 뒤 기준으로
    #   a[3]=pgrp  a[5]=tty_nr  a[6]=tpgid
    # comm 에 공백이나 괄호가 있을 수 있어 마지막 ") " 뒤부터 자른다.
    function rdstat(pid, a,   line, f, n) {
      f = "/proc/" pid "/stat"
      if ((getline line < f) <= 0) { close(f); return 0 }
      close(f)
      n = index(line, ") ")
      split(substr(line, n + 2), a, " ")
      return 1
    }
    function rdcomm(pid,   c, f) {
      f = "/proc/" pid "/comm"
      if ((getline c < f) <= 0) { close(f); return "" }
      close(f)
      return c
    }
    function firstchild(pid,   kids, k, f) {
      f = "/proc/" pid "/task/" pid "/children"
      if ((getline kids < f) <= 0) { close(f); return 0 }
      close(f)
      split(kids, k, " ")
      return (k[1] == "") ? 0 : k[1] + 0
    }
    {
      tty = $1
      cur = $2
      idle = 0; leader = 0; chain = ""
      # 최대 세 겹까지 안쪽으로 따라 들어간다 (녹화 래퍼가 새 pty 를 여는 경우)
      for (lvl = 0; lvl < 3; lvl++) {
        if (!rdstat(cur, a)) break
        mytty = a[5]; mypgrp = a[3]; tp = a[6] + 0
        # 그 터미널의 포그라운드가 셸 자신이면 프롬프트가 떠 있는 것이다.
        # 이름을 전혀 보지 않으므로 셸이 무엇이든(녹화 래퍼 포함) 통한다.
        # tpgid 가 0 이하(포그라운드 그룹 없음)인 것은 "대기" 의 증거가 아니다 —
        # 모르는 것이므로 그냥 둔다.
        if (tp > 0 && tp == mypgrp) { idle = 1; break }
        if (tp <= 0) break
        chain = ""; cross = 0; p = tp
        for (i = 0; i < 5 && p > 0; i++) {
          if (!rdstat(p, b)) break
          c = rdcomm(p)
          if (c == "") break
          chain = chain " " c
          # 터미널이 "다른 터미널" 로 바뀌었다 = 여기서부터는 래퍼가 연 안쪽 pty 다.
          # 단 0 은 제어 터미널이 없다는 뜻이다. Claude 가 도구를 돌리려고 띄우는
          # 자식이 그렇다(따로 떼어 실행). 그리로 내려가면 tpgid 가 -1 이라 "대기" 로
          # 오판하고, 도구가 돌 때마다 스피너가 꺼졌다 켜졌다 하며 느낌표까지 떴다.
          if (cross == 0 && b[5] != mytty && b[5] + 0 != 0) cross = p
          p = firstchild(p)
        }
        if (cross > 0) { cur = cross; continue }  # 안쪽으로 내려가 다시 본다
        leader = tp
        break
      }
      if (idle) print "Z", tty
      else if (leader > 0) print "Y", tty, leader, chain
    }
  ' | while read -r K T G REST; do
    if [ "$K" = "Z" ]; then
      echo "Z $T"
    else
      printf 'A %s ' "$T"
      tr '\\0' ' ' < "/proc/$G/cmdline" 2>/dev/null
      echo
      [ -n "$REST" ] && echo "K $T $REST"
    fi
  done
}

# /proc 이 없는 서버(맥 등)용 폴백. 느리지만 결과는 같다.
args_via_ps() {
  L=$(cut -d' ' -f1 | sed 's|/dev/||' | tr '\\n' ',' | sed 's/,$//')
  [ -n "$L" ] || return 0
  ps -t "$L" -o tty=,stat=,args= 2>/dev/null |
    awk '$2 ~ /\\+/ { t = $1; $1 = ""; $2 = ""; sub(/^  */, ""); print "A /dev/" t " " $0 }'
}

if [ -r /proc/self/stat ]; then USE_PROC=1; else USE_PROC=0; fi

ppid_of() {
  if [ "$USE_PROC" = 1 ]; then
    awk '{ n = index($0, ") "); split(substr($0, n + 2), a, " "); print a[2] }' "/proc/$1/stat" 2>/dev/null
  else
    ps -o ppid= -p "$1" 2>/dev/null | tr -d ' '
  fi
}

# 이 판의 셸 아래에 붙어 있는 tmux 클라이언트를 "프로세스 계통" 으로 찾는다.
#
# 예전에는 tmux 클라이언트의 tty 가 이 판의 tty 와 같은지로 찾았다. 그런데 세션 녹화가
# 걸린 서버는 sshd → 녹화기 → 셸 → tmux 순이라, tmux 클라이언트는 녹화기가 만든
# "안쪽" pty 에 있다. tty 가 달라 못 찾고, 판은 "녹화기 하나 떠 있음" 으로만 보여
# 스피너가 아예 켜지지 않았다. 클라이언트 pid 의 조상을 거슬러 올라가 이 셸이 나오면
# 그 세션이다 — pty 가 몇 겹이든 상관없다.
tmux_session_of() {
  tmux $TARGS list-clients -F '#{client_pid} #{session_name}' 2>/dev/null | while read -r CP SN; do
    p="$CP"; i=0
    while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null && [ "$i" -lt 12 ]; do
      if [ "$p" = "$1" ]; then echo "$SN"; break; fi
      p=$(ppid_of "$p"); i=$((i + 1))
    done
  done | head -n 1
}

# 이 판이 보고 있는 tmux 가 기본 소켓이 아닐 수 있다 (tmux -L 이름 / tmux -S 경로).
# 그 경우 그냥 'tmux list-clients' 로는 다른 서버를 물어보게 되어 아무것도 못 찾는다.
# 셸의 포그라운드가 tmux 클라이언트이면 그 명령줄에서 소켓 옵션을 그대로 가져온다.
tmux_args_of_shell() {
  [ -n "$SHPID" ] || return 0
  if [ "$USE_PROC" = 1 ]; then
    G=$(awk '{ n = index($0, ") "); split(substr($0, n + 2), a, " "); print a[6] }' \
      "/proc/$SHPID/stat" 2>/dev/null)
    [ -n "$G" ] && [ "$G" -gt 0 ] 2>/dev/null || return 0
    CMD=$(tr '\\0' ' ' < "/proc/$G/cmdline" 2>/dev/null)
  else
    CMD=$(ps -t "$TTY" -o stat=,args= 2>/dev/null | awk '$1 ~ /\\+/ { $1 = ""; print; exit }')
  fi
  case "$CMD" in
    'tmux '*|*'/tmux '*) ;;
    *) return 0 ;;
  esac
  set -- $CMD
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -L) shift; [ -n "$1" ] && echo "-L $1"; return 0 ;;
      -S) shift; [ -n "$1" ] && echo "-S $1"; return 0 ;;
    esac
    shift
  done
}

SH=$(find_shell 2>/dev/null)
SHPID=\${SH%% *}
TTY=\${SH##* }

n=0
while [ "$n" -lt ${LOOP_ITERS} ]; do
  if [ -z "$TTY" ] || [ -z "$SHPID" ]; then
    SH=$(find_shell 2>/dev/null); SHPID=\${SH%% *}; TTY=\${SH##* }
  fi
  SESS=""
  TARGS=$(tmux_args_of_shell 2>/dev/null)
  [ -n "$SHPID" ] && SESS=$(tmux_session_of "$SHPID")
  if [ -z "$SESS" ] && [ -n "$TTY" ]; then
    # client_pid 를 모르는 옛 tmux 를 위한 예비: tty 로 대조
    SESS=$(tmux $TARGS list-clients -F '#{client_tty} #{session_name}' 2>/dev/null |
      awk -v t="/dev/$TTY" '$1 == t { print $2; exit }')
  fi
  echo B
  if [ -n "$SESS" ]; then
    echo "M tmux $SESS"
    # 창 목록과 "tty pid" 짝을 한 번의 조회로 같이 얻는다
    PANES=$(tmux $TARGS list-panes -s -t "$SESS" \
      -F '#{pane_id} #{window_index} #{window_active} #{pane_tty} #{pane_pid} #{pane_in_mode} #{pane_current_command}' 2>/dev/null)
    # P <창> <창번호> <보임> <tty> <보기모드인가> <명령…>
    #   보기모드(pane_in_mode) = 복사 모드·창 고르기(Ctrl+B s) 처럼 tmux 가 화면을
    #   덮고 있는 상태. 그때 화면에 떠 있는 것은 그 프로그램이 아니다.
    echo "$PANES" | awk 'NF >= 7 { c = $7; for (i = 8; i <= NF; i++) c = c " " $i; print "P", $1, $2, $3, $4, $6, c }'
    if [ "$USE_PROC" = 1 ]; then
      echo "$PANES" | awk 'NF >= 5 { print $4, $5 }' | args_via_proc
    else
      echo "$PANES" | awk 'NF >= 4 { print $4 }' | args_via_ps
    fi
    # 에이전트(claude·codex)가 떠 있는 창은 화면 밑부분을 직접 읽어 "작업 중" 인지 본다.
    # 훅은 "바뀌는 순간" 만 알려 주는데 Stop 훅은 사용자가 ESC 로 끊으면 오지 않는다.
    # 그래서 훅에만 기대면 스피너가 영영 남는다. 화면은 지금 상태 그 자체라 놓칠 게 없고,
    # 안 보이는 창까지 볼 수 있다. 창 하나에 3ms 쯤 든다.
    for PID_ in $(echo "$PANES" | awk '$7 ~ /^(claude|codex)$/ { print $1 }'); do
      # 상태줄: "✶ Working… (2s · …)" / "✻ …(esc to interrupt)" / Codex "• Working (3s • esc…)"
      SCR=$(tmux $TARGS capture-pane -p -t "$PID_" 2>/dev/null)
      # 경과 시간은 "(2s" → "(3m 22s" → "(1h 2m 3s" 로 길어진다. 초만 보면 1분 뒤에 놓친다.
      if printf '%s\\n' "$SCR" | tail -15 | grep -qE '(…|\\.\\.\\.) ?\\(([0-9]+h ?)?([0-9]+m ?)?[0-9]+s\\b|Working(…|\\.\\.\\.)? ?\\(([0-9]+h ?)?([0-9]+m ?)?[0-9]+s\\b|\\(esc to interrupt'; then
        echo "W $PID_ 1"
      else
        echo "W $PID_ 0"
      fi

    done
  else
    echo "M direct"
    if [ -n "$TTY" ]; then
      if [ "$USE_PROC" = 1 ]; then
        G=$(awk '{ n = index($0, ") "); split(substr($0, n + 2), a, " "); print a[6] }' \
          "/proc/$SHPID/stat" 2>/dev/null)
        C=$(cat "/proc/$G/comm" 2>/dev/null)
        echo "P #direct - 1 /dev/$TTY 0 $C"
        echo "/dev/$TTY $SHPID" | args_via_proc
      else
        C=$(ps -t "$TTY" -o stat=,comm= 2>/dev/null | awk '$1 ~ /\\+/ { print $2 }' | tail -1)
        echo "P #direct - 1 /dev/$TTY 0 $C"
        echo "/dev/$TTY" | args_via_ps
      fi
    fi
  fi
  echo E
  sleep ${INTERVAL_SEC}
  n=$((n + 1))
done
`;
}

/** 한 블록(B…E)을 상태 객체로 바꾼다. */
function parseBlock(lines) {
  const out = { mode: 'unknown', session: '', panes: [], args: {}, chains: {}, idle: {}, working: {} };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const kind = line[0];
    const rest = line.slice(2);
    if (kind === 'M') {
      const [mode, ...name] = rest.split(' ');
      out.mode = mode === 'tmux' ? 'tmux' : 'direct';
      out.session = name.join(' ');
    } else if (kind === 'P') {
      // "%3 1 0 /dev/pts/26 0 python3"
      //  pane 이름표 / 창번호 / 보이는지 / tty / 보기모드인가 / 돌고 있는 명령
      const p = rest.split(' ');
      if (p.length >= 6) {
        out.panes.push({
          id: p[0],
          win: p[1],
          visible: p[2] === '1',
          tty: p[3],
          inMode: p[4] === '1', // 복사 모드·창 고르기 — 화면을 tmux 가 덮고 있다
          cmd: p.slice(5).join(' ')
        });
      }
    } else if (kind === 'A') {
      // "/dev/pts/26 python3 -c import time;..." — 그 tty 포그라운드의 명령줄 전체
      const sp = rest.indexOf(' ');
      if (sp > 0) out.args[rest.slice(0, sp)] = rest.slice(sp + 1);
    } else if (kind === 'Z') {
      // "그 터미널은 프롬프트만 떠 있다" — 이름을 보지 않고 얻은 확실한 신호
      out.idle[line.slice(2).trim()] = true;
    } else if (kind === 'W') {
      // "%3 1" — 에이전트 창의 화면에 "esc to interrupt" 작업 상태줄이 보이는지
      const p = rest.split(/\s+/);
      if (p.length >= 2) out.working[p[0]] = p[1] === '1';
    } else if (kind === 'K') {
      // "/dev/pts/26 git pager" — 대표부터 내려간 자식 사슬
      const k = rest.split(/\s+/).filter(Boolean);
      if (k.length >= 2) out.chains[k[0]] = k.slice(1);
    }
  }
  // 창마다 명령줄과 자식 사슬을 붙여 준다 (없으면 빈 값)
  for (const pane of out.panes) {
    pane.argv = out.args[pane.tty] || '';
    pane.chain = out.chains[pane.tty] || [];
    pane.idle = Boolean(out.idle[pane.tty]);
    // 에이전트 창이 아니면 undefined 로 둔다 ("모른다" 와 "아니다" 는 다르다)
    pane.working = pane.id in out.working ? out.working[pane.id] : undefined;
  }
  delete out.args;
  delete out.chains;
  delete out.idle;
  delete out.working;
  return out;
}

/**
 * 세션 하나에 관찰기를 붙인다.
 * @param {string} sessionId
 * @param {(id: string, state: object) => void} onState 한 틱마다 호출
 */
function start(sessionId, onState) {
  if (probes.has(sessionId)) return;
  const p = {
    stopped: false,
    timer: null,
    onState,
    cancel: null,
    lastAt: Date.now(), // 마지막으로 소식을 들은 시각
    backoff: RESTART_MIN_MS
  };
  probes.set(sessionId, p);
  ensureWatchdog();
  run(sessionId);
}

/**
 * 감시견 — 채널이 "열려 있는데 조용한" 상태를 되살린다.
 *
 * close 이벤트만 보고 다시 열면, 채널이 살아 있는데 원격 쪽이 멎은 경우(서버가
 * 절전에서 깨어난 직후, 파이프가 어딘가에서 막힌 경우)에 영영 못 깨어난다.
 * 그러면 앱은 마지막으로 받은 상태를 그대로 들고 있어서, 아무것도 안 하는
 * 탭에 스피너가 계속 돌아 있게 된다. 소식이 끊기면 무조건 다시 연다.
 */
let watchdog = null;
function ensureWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    if (!probes.size) {
      clearInterval(watchdog);
      watchdog = null;
      return;
    }
    const now = Date.now();
    for (const [id, p] of probes) {
      if (p.stopped || p.timer) continue; // 이미 다시 열기를 기다리는 중
      if (now - p.lastAt > SILENT_MS) run(id, true); // 조용하다 → 끊고 다시
    }
  }, WATCH_MS);
}

function run(sessionId, force) {
  const p = probes.get(sessionId);
  if (!p || p.stopped) return;
  if (p.timer) {
    clearTimeout(p.timer);
    p.timer = null;
  }
  if (p.cancel) {
    // 이전 채널이 남아 있으면 확실히 놓아 주고 시작한다 (채널 한도가 있다)
    try {
      p.cancel();
    } catch (e) {
      /* 이미 닫혔으면 그만 */
    }
    p.cancel = null;
  }
  p.lastAt = Date.now();
  if (force) p.backoff = RESTART_MIN_MS;

  let buf = '';
  let cur = null;

  const onData = (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const t = line.trim();
      if (t === 'B') {
        cur = [];
      } else if (t === 'E') {
        if (cur) {
          const state = parseBlock(cur);
          cur = null;
          p.lastAt = Date.now(); // 살아 있다는 증거
          p.backoff = RESTART_MIN_MS; // 한 번이라도 받았으면 재시도 간격을 되돌린다
          if (!p.stopped) {
            try {
              p.onState(sessionId, state);
            } catch (e) {
              /* 렌더러가 없어졌을 수 있다 */
            }
          }
        }
      } else if (cur) {
        cur.push(line);
      }
      if (buf.length > 64 * 1024) buf = ''; // 이상한 출력이 쌓이지 않게
    }
  };

  const onClose = () => {
    if (p.stopped) return;
    p.cancel = null;
    /*
     * 채널이 끝났다(원격이 제 수명을 다했거나, 네트워크가 끊겼거나, 서버의
     * 채널 한도에 걸렸거나). 어느 쪽이든 포기하지 않고 다시 연다. 다만 계속
     * 실패하는 상황(채널 한도 등)에서 초당 몇 번씩 두드리지 않도록 간격을 늘린다.
     */
    const wait = p.backoff;
    p.backoff = Math.min(p.backoff * 2, RESTART_MAX_MS);
    p.timer = setTimeout(() => {
      p.timer = null;
      run(sessionId);
    }, wait);
  };

  try {
    // 원격이 스스로 끝나므로 여기 시간제한은 그보다 넉넉하게 둔 안전망일 뿐이다
    p.cancel = ssh.execStream(
      sessionId,
      script(ssh.shellPid ? ssh.shellPid(sessionId) : 0),
      (LOOP_ITERS * INTERVAL_SEC + 60) * 1000,
      onData,
      onClose
    );
  } catch (e) {
    onClose();
  }
}

/** 세션이 닫히면 관찰기도 멈춘다. */
function stop(sessionId) {
  const p = probes.get(sessionId);
  if (!p) return;
  p.stopped = true;
  if (p.timer) clearTimeout(p.timer);
  if (p.cancel) {
    try {
      p.cancel(); // 채널을 놓아 준다 (원격 반복문도 같이 끝난다)
    } catch (e) {
      /* 이미 닫혔으면 그만 */
    }
  }
  probes.delete(sessionId);
}

function stopAll() {
  for (const id of [...probes.keys()]) stop(id);
}

module.exports = { start, stop, stopAll, INTERVAL_SEC };
