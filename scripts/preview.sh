#!/bin/sh
# armux 미리보기 — 지금 소스 그대로의 앱을 서버에서 띄우고 브라우저로 쓴다.
#
#   scripts/preview.sh start | stop | restart | status
#
# 왜 있는가
# ---------
# 이 앱은 데스크톱 프로그램이라, 고친 것을 보려면 설치본을 만들어 깔아야 했다. 그래서
# "릴리스 → 써 보고 버그 발견 → 다시 릴리스" 가 되풀이됐다. 이제 릴리스 전에 **진짜 앱을
# 그대로** 띄워 놓고 브라우저로 눌러 본 뒤 올린다.
#
# 어떻게 도는가
#   Xvfb(:98) 에 앱을 띄우고 → x11vnc 가 그 화면을 127.0.0.1:5998 로 내보내고
#   → websockify(noVNC) 가 127.0.0.1:8896 에서 웹으로 바꿔 준다.
#
# 바깥에는 열지 않는다. 볼 때는 ssh 터널을 쓴다:
#   ssh -L 8896:127.0.0.1:8896 <이 서버>
#   그다음 브라우저에서  http://localhost:8896/vnc.html?autoconnect=1&resize=scale
#
# 주의: 이 미리보기는 **이 서버의 진짜 터미널**이다. 여기서 tmux 를 만지면 서버에서 돌고
# 있는 것들(라이브 트레이딩 등)에 그대로 닿는다. 보기만 할 것.
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN=/root/.armux-preview
DISP=:98
GEOM=${ARMUX_PREVIEW_GEOM:-1920x1080x24}   # FHD. 창 관리자가 없으므로 앱 창은 아래에서 직접 늘린다
VNC_PORT=5998
WEB_PORT=8896
NOVNC=/usr/share/novnc

mkdir -p "$RUN"

pidfile() { echo "$RUN/$1.pid"; }
alive() { [ -f "$(pidfile "$1")" ] && kill -0 "$(cat "$(pidfile "$1")")" 2>/dev/null; }
stop_one() {
  if alive "$1"; then kill "$(cat "$(pidfile "$1")")" 2>/dev/null; sleep 0.3; fi
  rm -f "$(pidfile "$1")"
}

start() {
  stop   # 겹쳐 뜨지 않게 먼저 정리한다

  Xvfb "$DISP" -screen 0 "$GEOM" -nolisten tcp >"$RUN/xvfb.log" 2>&1 &
  echo $! > "$(pidfile xvfb)"
  sleep 1

  # 앱 — 지금 작업 중인 소스 그대로 (빌드하지 않는다)
  #
  # --password-store=basic 은 **미리보기에서만** 준다. 이 서버에는 OS 키체인이 없어
  # safeStorage 가 꺼지는데, 그러면 "비밀번호 저장·보기" 길을 눌러 볼 수가 없다.
  # (설치본에는 이 깃발이 없다 — 윈도우·맥에서는 진짜 키체인을 쓴다)
  DISPLAY="$DISP" \
  FONTCONFIG_FILE="$RUN/fonts.conf" \
  ARMUX_PREVIEW=1 \
    "$ROOT/node_modules/.bin/electron" --no-sandbox --disable-gpu \
    --password-store=basic "$ROOT" \
    >"$RUN/app.log" 2>&1 &
  echo $! > "$(pidfile app)"
  sleep 3

  # 창 관리자가 없어 앱 창이 기본 크기(1180x760)로 화면 한구석에 뜬다.
  # 화면 전체를 쓰도록 직접 늘린다 (xdotool 이 없으면 그냥 작은 창으로 둔다).
  WPX=${GEOM%x*}                       # 1920x1080x24 → 1920x1080
  if command -v xdotool >/dev/null 2>&1; then
    for _ in 1 2 3 4 5; do
      WID=$(DISPLAY="$DISP" xdotool search --name 'Armux Terminal' 2>/dev/null | tail -1)
      [ -n "$WID" ] && break
      sleep 1
    done
    if [ -n "${WID:-}" ]; then
      DISPLAY="$DISP" xdotool windowmove "$WID" 0 0 windowsize "$WID" "${WPX%x*}" "${WPX#*x}" 2>/dev/null
    fi
  fi

  # 화면을 VNC 로 (바깥에는 열지 않는다 — -localhost)
  x11vnc -display "$DISP" -rfbport "$VNC_PORT" -localhost -forever -shared \
    -nopw -noxdamage -quiet >"$RUN/x11vnc.log" 2>&1 &
  echo $! > "$(pidfile x11vnc)"
  sleep 1

  # VNC 를 웹으로 (역시 127.0.0.1 에만)
  websockify --web="$NOVNC" "127.0.0.1:$WEB_PORT" "127.0.0.1:$VNC_PORT" \
    >"$RUN/web.log" 2>&1 &
  echo $! > "$(pidfile web)"
  sleep 1

  status
  echo
  echo "보는 법:  ssh -L $WEB_PORT:127.0.0.1:$WEB_PORT <이 서버>"
  echo "          http://localhost:$WEB_PORT/vnc.html?autoconnect=1&resize=scale"
}

stop() {
  for p in web x11vnc app xvfb; do stop_one "$p"; done
  # 혹시 남은 것들 (이 화면에 매인 것만 고른다)
  pkill -f "Xvfb $DISP" 2>/dev/null
  pkill -f "x11vnc -display $DISP" 2>/dev/null
  pkill -f "websockify --web=$NOVNC 127.0.0.1:$WEB_PORT" 2>/dev/null
}

status() {
  for p in xvfb app x11vnc web; do
    if alive "$p"; then printf '%-8s 돌고 있음 (pid %s)\n' "$p" "$(cat "$(pidfile "$p")")";
    else printf '%-8s 꺼짐\n' "$p"; fi
  done
}

case "${1:-status}" in
  start) start;;
  stop) stop; echo "미리보기를 내렸습니다.";;
  restart) start;;
  status) status;;
  *) echo "쓰는 법: $0 start|stop|restart|status"; exit 2;;
esac
