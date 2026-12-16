/*
 * "어느 대화를 보여 줄 것인가" 검사 — npm run test:chatpick
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-chatpick.js
 *
 * 채팅 화면이 엉뚱한(옛) 대화를 여는 일이 있었다. 훅이 한 번 알려 준 기록 경로를
 * 계속 들고 있었기 때문이다 — 그 창에서 claude 를 다시 켜거나, 훅이 안 붙은 세션이면
 * 몇 주 전 대화가 열렸다. "가장 최근에 쓰인 파일" 도 답이 아니다. 한 서버에서 여러
 * claude 가 동시에 돌면 남의 대화를 가리킨다.
 *
 * 그래서 판(창)의 tty 위에서 도는 claude 의 pid 를 찾고, Claude Code 가 pid 마다
 * 남기는 sessions/<pid>.json 에서 sessionId 를 읽어 그 세션의 기록을 연다.
 * 이 검사는 가짜 claude 프로세스와 가짜 기록을 만들어 그 길을 확인한다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, dialog } = require('electron');

const CFG = fs.mkdtempSync(path.join(os.tmpdir(), 'armux-cfg-'));
process.env.CLAUDE_CONFIG_DIR = CFG; // 가짜 ~/.claude
process.env.ARMUX_NO_PROBE = '1';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-pick-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'armux-cwd-'));
const SLUG = WORK.replace(/[^A-Za-z0-9]/g, '-');
const PROJ = path.join(CFG, 'projects', SLUG);
const OLD_ID = crypto.randomUUID(); // 훅이 예전에 알려 준 대화 (지금은 남의 것)
const NEW_ID = crypto.randomUUID(); // 이 창에서 지금 도는 대화
fs.mkdirSync(PROJ, { recursive: true });
fs.mkdirSync(path.join(CFG, 'sessions'), { recursive: true });
const PROJ_STUB = (id) => path.join(PROJ, id + '.jsonl');
const line = (text) =>
  JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
const OLD_FILE = path.join(PROJ, OLD_ID + '.jsonl');
const NEW_FILE = path.join(PROJ, NEW_ID + '.jsonl');
fs.writeFileSync(OLD_FILE, line('옛 대화입니다'));
fs.writeFileSync(NEW_FILE, line('지금 이 창의 대화입니다'));
// 옛 대화가 "가장 최근에 쓰인 파일" 이 되도록 시각을 더 늦춰 둔다 (고르면 안 된다)
const later = new Date(Date.now() + 60000);
fs.utimesSync(OLD_FILE, later, later);

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => {
    console.log('ERR', String((e && e.message) || e).slice(0, 140));
    return null;
  });
  await js('createLocalGroup(); true');
  await sleep(1800);

  // 이 판의 tty 와, 그 tty 에서 도는 가짜 claude 의 pid 를 알아낸다
  const ttyFile = path.join(WORK, 'tty.txt');
  const pidFile = path.join(WORK, 'pid.txt');
  await js(`(() => { api.ssh.write(activeLeaf().sessionId,
    'tty > ${ttyFile}; (exec -a claude sleep 120) & echo $! > ${pidFile}' + String.fromCharCode(13)); return true })()`);
  await sleep(1500);
  const tty = fs.existsSync(ttyFile) ? fs.readFileSync(ttyFile, 'utf8').trim() : '';
  const pid = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim() : '';
  ok('판의 tty 와 claude pid 를 잡았다', Boolean(tty && pid), `${tty} · ${pid}`);
  // Claude Code 가 남기는 세션 기록 (pid → sessionId)
  fs.writeFileSync(
    path.join(CFG, 'sessions', pid + '.json'),
    JSON.stringify({ pid: Number(pid), sessionId: NEW_ID, cwd: WORK, startedAt: Date.now(), updatedAt: Date.now() })
  );

  const find = async (args) => js(`api.claudechat.find(${JSON.stringify({ sessionId: null, ...args })}
    .sessionId ? ${JSON.stringify(args)} : Object.assign(${JSON.stringify(args)}, { sessionId: activeLeaf().sessionId }))`);

  // 1) 낡은 훅 경로가 있어도, 그 창에서 도는 세션을 연다 (사용자가 겪은 버그)
  const r1 = await find({ cwd: WORK, tty, hint: OLD_FILE });
  ok('그 창에서 도는 claude 의 대화를 고른다', r1 && r1.file === NEW_FILE && r1.via === 'pid', JSON.stringify(r1));
  ok('낡은 훅 경로에 끌려가지 않는다', !r1 || r1.file !== OLD_FILE, JSON.stringify(r1 && r1.file));

  // 2) tty 를 모르면 예전처럼 훅 경로를 쓴다
  const r2 = await find({ cwd: WORK, tty: '', hint: OLD_FILE });
  ok('tty 를 모르면 훅이 알려 준 것을 쓴다', r2 && r2.file === OLD_FILE && r2.via === 'hook', JSON.stringify(r2));

  // 3) 아무 단서가 없으면 그 폴더에서 가장 최근 것
  const r3 = await find({ cwd: WORK, tty: '', hint: '' });
  ok('단서가 없으면 가장 최근 대화', r3 && r3.file === OLD_FILE && r3.via === 'mtime', JSON.stringify(r3));

  // 4) 세션 기록이 없는 옛 버전: 명령줄의 --session-id 로도 찾는다
  fs.unlinkSync(path.join(CFG, 'sessions', pid + '.json'));
  const pid2File = path.join(WORK, 'pid2.txt');
  await js(`(() => { api.ssh.write(activeLeaf().sessionId,
    '(exec -a "claude --session-id ${NEW_ID}" sleep 120) & echo $! > ${pid2File}' + String.fromCharCode(13)); return true })()`);
  await sleep(1200);
  const r4 = await find({ cwd: WORK, tty, hint: OLD_FILE });
  ok('명령줄의 --session-id 로도 찾는다', r4 && r4.file === NEW_FILE && r4.via === 'argv', JSON.stringify(r4));

  /* ------------------- 대화를 다른 세션으로 넘긴 경우 ------------------- */
  /*
   * Claude Code 는 대화를 백그라운드 작업 등 다른 세션으로 넘길 때 원래 파일 끝에
   * continued-in 을 적고, 그 뒤 이야기는 새 파일에 쌓는다. 프로세스는 여전히 원래
   * sessionId 를 말하므로, 그대로 열면 "아직 주고받은 말이 없습니다" 만 뜬다.
   */
  const GONE_ID = crypto.randomUUID(); // 이어진 곳 (파일이 남아 있지 않은 경우)
  const NEXT_ID = crypto.randomUUID(); // 이어진 곳 (살아 있는 경우)
  const NEXT_FILE = path.join(PROJ, NEXT_ID + '.jsonl');
  fs.writeFileSync(NEXT_FILE, line('이어진 대화입니다'));
  // NEW_FILE 을 껍데기로 만든다: 말은 없고 "여기서 이어진다" 표시만
  fs.writeFileSync(
    PROJ_STUB(NEW_ID),
    JSON.stringify({ type: 'mode', sessionId: NEW_ID }) + '\n' +
      JSON.stringify({ type: 'continued-in', sessionId: NEW_ID, continuedInSessionId: NEXT_ID }) + '\n'
  );
  // 다시 pid → sessionId 를 연결해 둔다 (앞 검사에서 지웠다)
  const pid3 = fs.readFileSync(path.join(WORK, 'pid.txt'), 'utf8').trim();
  fs.writeFileSync(
    path.join(CFG, 'sessions', pid3 + '.json'),
    JSON.stringify({ pid: Number(pid3), sessionId: NEW_ID, cwd: WORK, updatedAt: Date.now() })
  );
  const r5 = await find({ cwd: WORK, tty, hint: '' });
  ok('대화가 넘어갔으면 이어진 기록을 연다', r5 && r5.file === NEXT_FILE, JSON.stringify(r5 && r5.file));
  ok('몇 번 이어졌는지 알려 준다', r5 && r5.hops === 1, JSON.stringify(r5 && r5.hops));

  // 이어진 기록이 사라졌으면 그 사실을 알려 준다 (텅 빈 화면 대신 설명)
  fs.writeFileSync(
    PROJ_STUB(NEW_ID),
    JSON.stringify({ type: 'continued-in', sessionId: NEW_ID, continuedInSessionId: GONE_ID }) + '\n'
  );
  const r6 = await find({ cwd: WORK, tty, hint: '' });
  ok('이어진 기록이 없으면 그렇다고 표시한다', r6 && r6.gone === true, JSON.stringify(r6));

  /*
   * 사슬이 끊겨도 포기하지 않는다.
   *
   * sessions/<pid>.json 은 프로세스가 **시작할 때의** 세션만 적는다. 오래 켜 둔
   * claude 는 compact·/clear 로 세션을 갈아타므로 그 짝이 낡고, 중간 기록이 지워져
   * 있으면 사슬이 끊긴다. 그때 "기록이 없습니다" 로 끝내면 멀쩡히 돌고 있는 대화를
   * 두고 빈 화면만 보게 된다 — 판에 매인 다른 실마리(훅 · 화면 글)로 다시 찾는다.
   */
  const r6b = await find({ cwd: WORK, tty, hint: NEXT_FILE });
  ok('사슬이 끊겨도 훅이 알려 준 기록으로 이어 간다',
    r6b && r6b.file === NEXT_FILE && r6b.gone !== true, JSON.stringify(r6b));

  const r6c = await find({ cwd: WORK, tty, hint: '', screen: ['이어진 대화입니다'] });
  ok('훅이 없으면 화면에 보이는 글로 찾는다',
    r6c && r6c.file === NEXT_FILE && r6c.gone !== true, JSON.stringify(r6c));

  // 기록은 JSON 이라 따옴표가 \" 로 적힌다 — 따옴표가 든 줄도 맞아야 한다
  fs.appendFileSync(NEXT_FILE, line('그래서 "따옴표가 든 줄" 도 맞춰야 합니다'));
  const r6d = await find({ cwd: WORK, tty, hint: '', screen: ['그래서 "따옴표가 든 줄" 도 맞춰야 합니다'] });
  ok('따옴표가 든 화면 글도 맞춘다',
    r6d && r6d.file === NEXT_FILE && r6d.gone !== true, JSON.stringify(r6d));

  // 껍데기(말 없는) 기록은 "가장 최근" 으로도 고르지 않는다
  const fresh = new Date(Date.now() + 120000);
  fs.utimesSync(PROJ_STUB(NEW_ID), fresh, fresh); // 껍데기가 가장 최신이 되게
  const r7 = await find({ cwd: WORK, tty: '', hint: '' });
  ok('말이 없는 껍데기는 "가장 최근" 에서 뺀다', r7 && r7.file !== PROJ_STUB(NEW_ID), JSON.stringify(r7 && r7.file));

  /* ------------------- node 가 없는 서버에서도 되는가 ------------------- */
  /*
   * Claude Code 는 혼자 도는 실행 파일이라, node 가 아예 없는 서버가 흔하다.
   * 그런 곳에서도 채팅이 열려야 한다 — PATH 에 꼭 필요한 도구만 남기고 확인한다.
   */
  {
    const BIN = path.join(WORK, 'bin');
    fs.mkdirSync(BIN, { recursive: true });
    for (const t of ['sh', 'bash', 'tail', 'head', 'wc', 'sed', 'grep', 'ls', 'ps', 'cut',
      'base64', 'printf', 'tr', 'dirname', 'cat', 'rm', 'awk']) {
      try {
        const real = cp.execFileSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).trim();
        if (real) fs.symlinkSync(real, path.join(BIN, t));
      } catch (e) { /* 없는 도구는 건너뛴다 */ }
    }
    // 이 PATH 로 새 터미널을 띄우면 그 안에서는 node 를 찾을 수 없다
    const savedPath = process.env.PATH;
    const savedShell = process.env.SHELL;
    process.env.PATH = BIN;
    process.env.SHELL = '/bin/sh';
    await js('createLocalGroup(); true');
    await sleep(1800);
    const noNode = await js(`(() => new Promise((res) => {
      api.ssh.write(activeLeaf().sessionId, 'command -v node || echo NONODE' + String.fromCharCode(13));
      setTimeout(() => res(true), 800);
    }))()`);
    process.env.PATH = savedPath;
    process.env.SHELL = savedShell;

    let nodeInPath = true;
    try {
      nodeInPath = Boolean(cp.execFileSync('sh', ['-c', 'command -v node'],
        { encoding: 'utf8', env: { PATH: BIN } }).trim());
    } catch (e) {
      nodeInPath = false;
    }
    ok('이 PATH 에는 node 가 없다', nodeInPath === false, String(nodeInPath));

    const found = await js(`api.claudechat.find({ sessionId: activeLeaf().sessionId,
      cwd: ${JSON.stringify(WORK)}, tty: '', hint: ${JSON.stringify(NEXT_FILE)}, screen: [] })`);
    ok('node 가 없어도 어느 대화인지 찾는다', Boolean(found && found.file), JSON.stringify(found));
    const read = await js(`api.claudechat.read({ sessionId: activeLeaf().sessionId,
      file: ${JSON.stringify(NEXT_FILE)}, mode: 'tail', n: 10 })`);
    ok('node 가 없어도 기록을 읽는다',
      Boolean(read && (read.items || []).length) && !read.error,
      JSON.stringify({ error: read && read.error, 수: read && (read.items || []).length }));
    void noNode;
  }

  // 뒷정리: 우리가 띄운 가짜 프로세스만 끈다
  for (const f of [pidFile, pid2File]) {
    try {
      const p = Number(fs.readFileSync(f, 'utf8').trim());
      if (p > 1) process.kill(p);
    } catch (e) {
      /* 이미 끝났으면 그만 */
    }
  }
  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  app.exit(bad ? 1 : 0);
});
