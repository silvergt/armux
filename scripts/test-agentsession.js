/*
 * armux 세션 검사 — npm run test:agentsession
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-agentsession.js
 *
 * 서버에서 Claude 를 헤드리스로 띄우고(중계기 ~/.armux/agent.js), 오가는 줄을
 * out.ndjson 으로 주고받는 길을 확인한다. 진짜 Claude 대신 같은 말투로 답하는
 * 가짜 실행 파일을 쓰므로 토큰을 쓰지 않는다.
 *
 * 가장 중요한 성질: tmux 안에서 돌기 때문에 armux 가 끊겨도 계속 돈다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { app, BrowserWindow, dialog } = require('electron');

process.env.ARMUX_NO_PROBE = '1';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-agent-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};

// Claude 흉내 — stream-json 한 줄을 받으면 답 한 줄과 끝맺음 한 줄을 돌려준다
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'armux-fake-'));
const FAKE = path.join(WORK, 'fake-claude.js');
fs.writeFileSync(FAKE, `#!/usr/bin/env node
let buf = '';
process.stdin.setEncoding('utf8');
process.on('SIGINT', () => {
  process.stdout.write(JSON.stringify({ type: 'armux-test', event: 'interrupted' }) + '\\n');
});
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake', tools: [] }) + '\\n');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let d = {};
    try { d = JSON.parse(line); } catch (e) { continue; }
    const text = typeof (d.message || {}).content === 'string' ? d.message.content : '?';
    // 생각하는 시간을 조금 흉내 낸다 (작업 중 표시를 볼 수 있게)
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', model: 'fake-1', content: [{ type: 'text', text: '받았다: ' + text }] }
      }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', stop_reason: 'end_turn' }) + '\\n');
    }, 1500);
  }
});
process.stdin.resume();
`);
fs.chmodSync(FAKE, 0o755);

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => {
    console.log('ERR', String((e && e.message) || e).slice(0, 160));
    return null;
  });
  await js('createLocalGroup(); true');
  await sleep(1800);
  const sid = () => `activeLeaf().sessionId`;
  let started = null;

  try {
    const inst = await js(`api.claudechat.agentInstall(${sid()})`);
    ok('중계기를 서버에 설치한다', Boolean(inst && inst.ok), JSON.stringify(inst));

    started = await js(`api.claudechat.agentStart({ sessionId: ${sid()},
      cwd: ${JSON.stringify(WORK)}, claudePath: ${JSON.stringify(FAKE)} })`);
    ok('세션을 띄운다', Boolean(started && started.ok && started.session), JSON.stringify(started));

    // tmux 안에서 돈다 = 연결이 끊겨도 계속 돈다
    const alive = () => {
      try {
        cp.execFileSync('tmux', ['has-session', '-t', '=' + started.tmux], { stdio: 'ignore' });
        return true;
      } catch (e) {
        return false;
      }
    };
    await sleep(1200);
    ok('tmux 안에서 돈다 (끊겨도 살아남는 자리)', alive(), started && started.tmux);

    // 글을 보내면 답이 out.ndjson 에 쌓인다
    const sent = await js(`api.claudechat.agentSend(${sid()}, ${JSON.stringify(started.session)}, '안녕')`);
    ok('글을 보낸다', Boolean(sent && sent.ok), JSON.stringify(sent));
    await sleep(2600);
    const read = await js(`api.claudechat.read({ sessionId: ${sid()}, file: ${JSON.stringify(started.out)},
      mode: 'tail', n: 10 })`);
    const items = (read && read.items) || [];
    const texts = items.flatMap((it) => (it.blocks || []).map((b) => b.text || ''));
    ok('답이 기록에 쌓이고 채팅 모양으로 읽힌다',
      texts.some((t) => String(t).includes('받았다: 안녕')), JSON.stringify(texts).slice(0, 160));

    // 이어 읽기 — 마지막 바이트부터만 읽으면 새 글만 온다 (다시 붙었을 때의 길)
    const pos = read && read.nextOffset;
    await js(`api.claudechat.agentSend(${sid()}, ${JSON.stringify(started.session)}, '둘째 질문')`);
    await sleep(2600);
    const more = await js(`api.claudechat.read({ sessionId: ${sid()}, file: ${JSON.stringify(started.out)},
      mode: 'follow', pos: ${pos} })`);
    const moreTexts = ((more && more.items) || []).flatMap((it) => (it.blocks || []).map((b) => b.text || ''));
    ok('끊겼다 붙어도 놓친 글만 이어 읽는다',
      moreTexts.some((t) => String(t).includes('둘째 질문')) &&
        !moreTexts.some((t) => String(t).includes('안녕')),
      JSON.stringify(moreTexts).slice(0, 160));

    // 목록에 보인다
    const listed = await js(`api.claudechat.agentList(${sid()})`);
    const mine = ((listed && listed.items) || []).find((x) => x.session === started.session);
    ok('세션 목록에 보인다 (살아 있음 표시까지)', Boolean(mine && mine.alive), JSON.stringify(mine));

    /* ------------------------ 채팅 화면에 띄워 보기 ------------------------ */
    await js(`(() => { openAgentChat(activeLeaf(), ${JSON.stringify(started)}); return true })()`);
    await sleep(2500);
    const view = await js(`(() => { const l = activeLeaf(); const r = l.chat && l.chat.el;
      if (!r) return { none: true };
      return { 보임: !r.classList.contains('hidden'),
        터미널숨김: l.el.querySelector('.pane-term').classList.contains('hidden'),
        글: r.textContent.includes('받았다: 안녕'),
        제목: r.querySelector('.ccv-title').title.split('/').pop() } })()`);
    ok('그 세션의 대화가 채팅 화면에 뜬다', view.보임 && view.터미널숨김 && view.글, JSON.stringify(view));
    ok('어느 대화인지 찾을 필요가 없다 (우리가 띄운 파일)', view.제목 === 'out.ndjson', String(view.제목));

    // 채팅에서 보내면 그 세션으로 간다 (키를 흉내 내지 않는다)
    await js(`(() => { const r = activeLeaf().chat.el;
      r.querySelector('.ccv-input').value = '채팅에서 보낸 글';
      r.querySelector('.ccv-send').click(); return true })()`);
    await sleep(600);
    const busy = await js(`(() => { const r = activeLeaf().chat.el;
      return { 멈춤단추: !r.querySelector('.ccv-stopbtn').classList.contains('hidden'),
        작업중: !r.querySelector('.ccv-work').classList.contains('hidden') } })()`);
    ok('보내면 작업 중으로 바뀐다', busy.멈춤단추 && busy.작업중, JSON.stringify(busy));
    await sleep(3000);
    const answered = await js(`(() => { const r = activeLeaf().chat.el;
      return { 글: r.textContent.includes('받았다: 채팅에서 보낸 글'),
        작업끝: r.querySelector('.ccv-work').classList.contains('ccv-done'),
        멈춤단추: !r.querySelector('.ccv-stopbtn').classList.contains('hidden') } })()`);
    ok('답이 채팅에 그려진다', answered.글, JSON.stringify(answered));
    ok('턴이 끝나면 스스로 "완료" 로 내려간다', answered.작업끝 && !answered.멈춤단추, JSON.stringify(answered));

    // "터미널" 로 돌아가도 세션은 서버에서 계속 돈다
    await js(`(() => { const r = activeLeaf().chat.el;
      [...r.querySelectorAll('.ccv-hbtn')].find((b) => b.textContent === '터미널').click(); return true })()`);
    await sleep(500);
    ok('터미널로 돌아가도 세션은 살아 있다',
      (await js(`!activeLeaf().chatOpen && !activeLeaf().el.querySelector('.pane-term').classList.contains('hidden')`)) === true
        && alive());

    // 멈춤 신호
    await js(`api.claudechat.agentInterrupt(${sid()}, ${JSON.stringify(started.session)})`);
    await sleep(1000);
    const raw = fs.existsSync(started.out) ? fs.readFileSync(started.out, 'utf8') : '';
    ok('멈춤 신호가 그 프로세스로 간다', raw.includes('interrupted'), String(raw.includes('interrupted')));

    // 끝내기 — 그 tmux 세션만 이름으로 정확히 끈다
    const stopped = await js(`api.claudechat.agentStop(${sid()}, ${JSON.stringify(started.session)})`);
    await sleep(800);
    ok('끝내면 그 세션만 사라진다', Boolean(stopped && stopped.ok) && !alive(), JSON.stringify(stopped));
  } finally {
    if (started && started.tmux) {
      try { cp.execFileSync('tmux', ['kill-session', '-t', '=' + started.tmux], { stdio: 'ignore' }); } catch (e) { /* 이미 없음 */ }
    }
  }
  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  app.exit(bad ? 1 : 0);
});
