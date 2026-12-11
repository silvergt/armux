/*
 * 탭 표시(스피너 ↔ 점)가 흔들리지 않는가 — npm run test:spinner
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-spinner.js
 *
 * 사용자가 겪은 버그를 그대로 재현한다.
 *   한 판의 claude 안에서 다른 대화(백그라운드 작업)를 보고 있으면, 그 판의 훅은
 *   예전 'idle' 에 멈춰 있다. 화면에서는 "✽ Scurrying… (6m 22s …)" 가 계속 도는데
 *   관찰기 틱마다 점과 스피너가 번갈아 떴다.
 *
 * 그래서 여기서는 진짜 화면(xterm)에 상태줄을 그려 가며 0.25초마다 표시를 들여다본다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');

process.env.ARMUX_NO_PROBE = '1'; // 관찰기는 우리가 흉내 낸다
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-spin-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) =>
    win.webContents.executeJavaScript(c, true).catch((e) => {
      console.log('[스크립트 오류]', String((e && e.message) || e).slice(0, 140));
      return null;
    });
  await js('createLocalGroup(); true');
  await sleep(1700);

  // 이 판에서 claude 가 돌고 있고, 훅은 한참 전 'idle' 에 멈춰 있다
  await js(`(() => { const l = activeLeaf();
    l.hooksActive = true;
    l.hookByPane = { '#direct': 'idle' };
    l.hookAtByPane = { '#direct': Date.now() - 60000 };
    l.probe = { mode: 'direct', panes: [{ id: '#direct', win: '-', visible: true,
      cmd: 'claude', argv: 'claude', chain: ['claude'] }] };
    l.probeAt = Date.now();
    return true })()`);

  /** 진짜 TUI 처럼 화면 아래에 상태줄을 그린다 (경과 초가 올라간다) */
  const drawWorking = (sec) =>
    js(`(() => { const l = activeLeaf(); const CR = String.fromCharCode(13, 10);
      l.term.write(String.fromCharCode(27) + '[2J' + String.fromCharCode(27) + '[H'
        + '\u25cf 파일을 읽는 중' + CR + '  \u23bf src/renderer/renderer.js' + CR + CR
        + '\u273d Scurrying\u2026 (' + ${sec} + 's \u00b7 \u2193 25.6k tokens \u00b7 thinking)' + CR);
      return true })()`);
  const drawQuiet = () =>
    js(`(() => { const l = activeLeaf(); const CR = String.fromCharCode(13, 10);
      l.term.write(String.fromCharCode(27) + '[2J' + String.fromCharCode(27) + '[H'
        + '● 다 했습니다' + CR + CR + '────────────────────────────────' + CR
        + '❯ ' + CR + '────────────────────────────────' + CR);
      return true })()`);
  // 관찰기 틱 흉내 (2초마다 같은 창 목록을 다시 알려 준다)
  const probeTick = () =>
    js(`(() => { const l = activeLeaf(); l.probeAt = Date.now(); evaluatePanes(l); return true })()`);

  /** ms 동안 0.25초마다 표시를 본다 ("돌고 있다" 가 몇 번이나 꺼졌는지) */
  const watch = async (ms, onTick) => {
    const seen = [];
    const t0 = Date.now();
    let sec = 1;
    while (Date.now() - t0 < ms) {
      if (onTick) await onTick(sec);
      if (Math.round((Date.now() - t0) / 250) % 8 === 0) await probeTick();
      seen.push(await js(`Boolean(activeLeaf().busy)`));
      await sleep(250);
      sec += 1;
    }
    return seen;
  };

  // 1) 돌고 있는 동안에는 내내 스피너
  await drawWorking(1); // 첫 화면이 그려지고 한 번 훑을 틈 (0.25초 주기)
  await sleep(700);
  const working = await watch(6000, (sec) => drawWorking(sec + 1));
  const offs = working.filter((v) => v === false).length;
  ok('도는 동안 스피너가 꺼지지 않는다 (낡은 idle 훅이 있어도)', offs === 0,
    `${working.length}번 중 꺼짐 ${offs}번 · ${working.map((v) => (v ? '●' : '○')).join('')}`);

  // 2) 도구를 돌리느라 상태줄이 3초쯤 사라져도 버틴다
  await js(`(() => { const l = activeLeaf(); const CR = String.fromCharCode(13, 10);
    l.term.write(String.fromCharCode(27) + '[2J' + String.fromCharCode(27) + '[H'
      + '● 셸 명령을 돌리는 중' + CR + '  ⎿ npm test' + CR + '  ⎿ 72 passing' + CR);
    return true })()`);
  const gap = await watch(3000, null);
  ok('상태줄이 잠깐 사라져도 버틴다', gap.every((v) => v === true), JSON.stringify(gap));

  // 3) 상태줄이 돌아오면 그대로 유지
  const back = await watch(2000, (sec) => drawWorking(100 + sec));
  ok('상태줄이 돌아오면 그대로', back.every((v) => v === true), JSON.stringify(back));

  // 4) 진짜로 끝나면(프롬프트만 남으면) 내려간다
  await drawQuiet();
  const after = await watch(9000, null);
  ok('일이 끝나면 점으로 내려간다', after[after.length - 1] === false,
    `마지막 ${after.slice(-6).join(',')}`);
  // 한 번 내려간 뒤에는 다시 켜지지 않는다 (흔들림 금지)
  const tail = after.slice(after.indexOf(false));
  ok('내려간 뒤 다시 켜지지 않는다', tail.every((v) => v === false), JSON.stringify(tail));

  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  app.exit(bad ? 1 : 0);
});
