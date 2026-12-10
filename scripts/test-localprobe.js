/*
 * 로컬 터미널에서도 판 관찰기가 도는지 본다.
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-localprobe.js
 *
 * 원격은 sshd 를 거슬러 올라가 이 판의 tty 를 찾지만, 로컬에는 sshd 가 없다.
 * 관찰기가 안 돌면 끝남 훅을 놓쳤을 때 "작업 중" 이 영영 남아 스피너가 계속 돈다. (스피너가 영영 도는 버그의 뿌리).
 * 전용 소켓(tmux -L armuxtest)에만 세션을 만들고, 끝나면 그 서버만 끈다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-lp-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, p, note) => { if (!p) bad++; console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${note !== undefined ? '   [' + note + ']' : ''}`); };

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => { console.log('ERR', String(e).slice(0, 140)); return null; });
  await js('createLocalGroup(); true');
  await sleep(1800);
  // 직접(tmux 밖) 상태부터
  await sleep(5000);
  const direct = await js(`JSON.stringify(activeLeaf().probe)`);
  ok('로컬 판에도 관찰 결과가 온다', !!direct && direct !== 'null', String(direct).slice(0, 200));
  ok('tmux 밖은 direct 로 본다', String(direct).includes('"mode":"direct"'), String(direct).slice(0, 120));
  // tmux 안으로 들어가면 창 목록이 보여야 한다
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, 'tmux -L armuxtest new -A -s probecheck' + String.fromCharCode(13)); return true })()`);
  await sleep(7000);
  const inTmux = await js(`JSON.stringify(activeLeaf().probe)`);
  ok('로컬 tmux 세션을 알아본다 (전용 소켓 -L 까지)', String(inTmux).includes('"mode":"tmux"'), String(inTmux).slice(0, 220));
  ok('창 목록이 온다', /"panes":\[\{/.test(String(inTmux)), String(inTmux).slice(0, 220));
  // 뒷정리: 전용 소켓 서버만 끈다
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, String.fromCharCode(2) + 'd'); return true })()`);
  await sleep(600);
  require('child_process').execSync('tmux -L armuxtest kill-server 2>/dev/null || true');
  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  app.exit(bad ? 1 : 0);
});
