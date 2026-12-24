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
let asked = 0; // 권한을 몇 번 물었나
let stopped = 0; // 멈추기를 몇 번 받았나 (받으면 돌던 턴은 접는다)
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
    // 첫 인사 — 진짜 claude 처럼 쓸 수 있는 슬래시 명령 목록을 돌려준다
    if (d.type === 'control_request' && (d.request || {}).subtype === 'initialize') {
      process.stdout.write(JSON.stringify({ type: 'control_response', response: {
        subtype: 'success', request_id: d.request_id,
        response: { commands: [{ name: 'model' }, { name: 'clear' }] } } }) + '\\n');
      continue;
    }
    // 작업 멈추기 — 진짜 claude 처럼 흐름 위의 control_request 로 받는다
    if (d.type === 'control_request' && (d.request || {}).subtype === 'interrupt') {
      stopped += 1;
      process.stdout.write(JSON.stringify({ type: 'control_response', response: {
        subtype: 'success', request_id: d.request_id, response: { still_queued: [] } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution',
        is_error: true, result: null }) + '\\n');
      continue;
    }
    // 권한 질문에 대한 답이 왔다 — 무엇으로 답했는지 그대로 말해 준다
    if (d.type === 'control_response') {
      const r = ((d.response || {}).response) || {};
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant',
        content: [{ type: 'text', text: '승인결과: ' + r.behavior + (r.updatedPermissions ? ' 늘' : '') }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', stop_reason: 'end_turn' }) + '\\n');
      continue;
    }
    const text = typeof (d.message || {}).content === 'string' ? d.message.content : '?';
    // 진짜 claude 처럼(--replay-user-messages) 받은 말을 그대로 되울려 준다
    if (typeof (d.message || {}).content === 'string') {
      process.stdout.write(JSON.stringify({ type: 'user', isReplay: true,
        message: { role: 'user', content: text } }) + '\\n');
    }
    // "위험" 이 섞인 부탁에는 진짜 claude 처럼 권한을 묻는다
    if (text.includes('위험')) {
      asked += 1;
      process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'ask-' + asked, request: {
        subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash',
        input: { command: 'rm -rf /tmp/armux-fake-target', description: '치우기' },
        description: '치우기',
        permission_suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings',
          rules: [{ toolName: 'Bash', ruleContent: 'rm -rf /tmp/armux-fake-target' }] }],
        tool_use_id: 'tu-' + asked } }) + '\\n');
      continue;
    }
    // 생각하는 시간을 조금 흉내 낸다 (작업 중 표시를 볼 수 있게)
    const was = stopped;
    setTimeout(() => {
      if (stopped !== was) return; // 그새 멈췄다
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
        내말: [...r.querySelectorAll('.ccv-msg.ccv-user')].map((e) => e.textContent).join(' | '),
        작업끝: r.querySelector('.ccv-work').classList.contains('ccv-done'),
        멈춤단추: !r.querySelector('.ccv-stopbtn').classList.contains('hidden') } })()`);
    ok('답이 채팅에 그려진다', answered.글, JSON.stringify(answered));
    /*
     * 내가 보낸 말도 내 말풍선으로 남아야 한다.
     * claude 는 기본으로는 받은 글을 되울려 주지 않아, 예전에는 기록에 내 말이 없어서
     * 채팅에 답만 불쑥 나타났다 (--replay-user-messages 로 고쳤다).
     */
    ok('내가 보낸 말도 내 말풍선으로 남는다',
      String(answered.내말).includes('채팅에서 보낸 글'), JSON.stringify(answered.내말));
    ok('턴이 끝나면 스스로 "완료" 로 내려간다', answered.작업끝 && !answered.멈춤단추, JSON.stringify(answered));

    /* --------------------- 권한 승인 — 카드의 단추로 답한다 -------------------- */
    /*
     * claude 가 "이 도구를 써도 되느냐" 고 물으면(control_request/can_use_tool)
     * 채팅에 카드가 뜨고, 그 단추가 control_response 로 그대로 이어져야 한다.
     * 답할 길이 없으면 claude 는 그 호출을 말없이 거절해 버린다 — 예전에는 왜
     * 거절됐는지도 알 수 없었다.
     */
    await js(`(() => { const r = activeLeaf().chat.el;
      r.querySelector('.ccv-input').value = '위험한 일 해줘';
      r.querySelector('.ccv-send').click(); return true })()`);
    await sleep(2500);
    const card = await js(`(() => { const r = activeLeaf().chat.el;
      const c = [...r.querySelectorAll('.ccv-askcard')].pop();
      if (!c) return JSON.stringify({ none: true });
      return JSON.stringify({ 뜸: true,
        제목: c.querySelector('.ccv-askcard-t').textContent,
        요약: c.querySelector('.ccv-askcard-sum').textContent,
        단추: [...c.querySelectorAll('.ccv-askcard-btn')].map((b) => b.textContent),
        상태: r.querySelector('.ccv-state').textContent }) })()`);
    const ca = JSON.parse(card || "{}");
    ok('권한을 물으면 채팅에 승인 카드가 뜬다',
      ca.뜸 === true && String(ca.제목).includes('Bash') && String(ca.요약).includes('rm -rf'), card);
    ok('"이번만 · 다음부터 · 아니요" 로 답할 수 있다',
      (ca.단추 || []).length === 3 && String(ca.단추[1]).includes('다음부터'), JSON.stringify(ca.단추));
    ok('답하기 전에는 "승인을 기다립니다" 로 알려 준다', String(ca.상태).includes('승인'), JSON.stringify(ca.상태));

    // "예, 다음부터 묻지 않기" → claude 쪽에 규칙 제안(updatedPermissions)까지 간다
    await js(`(() => { const c = [...activeLeaf().chat.el.querySelectorAll('.ccv-askcard')].pop();
      [...c.querySelectorAll('.ccv-askcard-btn')][1].click(); return true })()`);
    await sleep(2500);
    const after = await js(`(() => { const r = activeLeaf().chat.el;
      const c = [...r.querySelectorAll('.ccv-askcard')].pop();
      return JSON.stringify({ 끝남: c.querySelector('.ccv-askcard-done').textContent,
        단추숨김: c.querySelector('.ccv-askcard-btns').classList.contains('hidden'),
        답: r.textContent.includes('승인결과: allow 늘'),
        상태: r.querySelector('.ccv-state').textContent }) })()`);
    const af = JSON.parse(after || '{}');
    ok('허락이 claude 에 그대로 전해진다 (규칙 제안까지)', af.답 === true, after);
    ok('답한 카드는 단추를 치우고 결과만 남긴다',
      af.단추숨김 === true && String(af.끝남).includes('허락'), after);
    ok('답하고 나면 "승인 대기" 표시가 사라진다', !String(af.상태).includes('승인'), JSON.stringify(af.상태));

    // 거절도 같은 길로 간다
    await js(`(() => { const r = activeLeaf().chat.el;
      r.querySelector('.ccv-input').value = '위험한 일 또 해줘';
      r.querySelector('.ccv-send').click(); return true })()`);
    await sleep(2500);
    await js(`(() => { const c = [...activeLeaf().chat.el.querySelectorAll('.ccv-askcard')].pop();
      const bs = [...c.querySelectorAll('.ccv-askcard-btn')]; bs[bs.length - 1].click(); return true })()`);
    await sleep(2500);
    const deny = await js(`(() => { const r = activeLeaf().chat.el;
      const c = [...r.querySelectorAll('.ccv-askcard')].pop();
      return JSON.stringify({ 답: r.textContent.includes('승인결과: deny'),
        표시: c.querySelector('.ccv-askcard-done').textContent }) })()`);
    const dn = JSON.parse(deny || '{}');
    ok('거절도 그대로 전해진다', dn.답 === true && String(dn.표시).includes('거절'), deny);

    /* -------------------------- 슬래시 명령 거들기 -------------------------- */
    /*
     * /model · /clear 같은 명령은 claude 가 알아서 처리한다(헤드리스에서도 된다).
     * 어떤 명령이 있는지는 첫 인사 때 받아 두므로, "/" 를 치면 골라 넣을 수 있어야 한다.
     */
    await js(`(() => { const ta = activeLeaf().chat.el.querySelector('.ccv-input');
      ta.value = '/mo'; ta.dispatchEvent(new Event('input')); return true })()`);
    await sleep(300);
    const sl = await js(`(() => { const r = activeLeaf().chat.el; const s = r.querySelector('.ccv-slash');
      return JSON.stringify({ 보임: !s.classList.contains('hidden'),
        줄: [...s.querySelectorAll('.ccv-slash-row')].map((b) => b.textContent) }) })()`);
    const sj = JSON.parse(sl || '{}');
    ok('"/" 를 치면 쓸 수 있는 명령이 뜬다',
      sj.보임 === true && (sj.줄 || []).join(' ') === '/model', sl);

    // Enter 로 고르면 입력창에 들어가고(보내지지 않는다) 목록은 닫힌다
    await js(`(() => { const ta = activeLeaf().chat.el.querySelector('.ccv-input');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })()`);
    await sleep(300);
    const picked = await js(`(() => { const r = activeLeaf().chat.el;
      return JSON.stringify({ 값: r.querySelector('.ccv-input').value,
        닫힘: r.querySelector('.ccv-slash').classList.contains('hidden') }) })()`);
    const pj = JSON.parse(picked || '{}');
    ok('골라 넣으면 입력창에 들어가고 목록은 닫힌다',
      pj.값 === '/model ' && pj.닫힘 === true, picked);
    await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-input').value = ''; return true })()`);

    // Tab 으로도 채워진다 (claude 터미널과 같게)
    await js(`(() => { const ta = activeLeaf().chat.el.querySelector('.ccv-input');
      ta.value = '/mo'; ta.dispatchEvent(new Event('input'));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); return true })()`);
    await sleep(300);
    const tabbed = await js(`(() => { const r = activeLeaf().chat.el;
      return JSON.stringify({ 값: r.querySelector('.ccv-input').value,
        닫힘: r.querySelector('.ccv-slash').classList.contains('hidden') }) })()`);
    const tj = JSON.parse(tabbed || '{}');
    ok('Tab 으로도 골라 넣어진다', tj.값 === '/model ' && tj.닫힘 === true, tabbed);
    await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-input').value = ''; return true })()`);

    /* ------------------------ 작업만 멈추기 (Esc) ------------------------- */
    /*
     * Esc 는 "지금 돌고 있는 일" 만 멈춘다. 세션은 살아 있어야 한다.
     * 예전에는 멈추기가 SIGINT 라 헤드리스 claude 가 통째로 끝나 버렸다 —
     * Esc 한 번에 세션이 사라졌다.
     */
    await js(`(() => { const r = activeLeaf().chat.el;
      r.querySelector('.ccv-input').value = '오래 걸리는 일';
      r.querySelector('.ccv-send').click(); return true })()`);
    await sleep(500);
    await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-stopbtn').click(); return true })()`);
    await sleep(2200);
    const stop = await js(`(() => { const r = activeLeaf().chat.el; const w = r.querySelector('.ccv-work');
      return JSON.stringify({ 표시: w.textContent, 중단: w.classList.contains('ccv-cancel'),
        오류말: r.textContent.includes('오류로 끝났습니다') }) })()`);
    const st = JSON.parse(stop || '{}');
    ok('멈추면 "중단됨" 으로 적는다', st.중단 === true && String(st.표시).includes('중단됨'), stop);
    ok('멈춘 것을 오류라고 하지 않는다', st.오류말 === false, stop);
    ok('멈춰도 세션은 그대로 돈다 (tmux 살아 있음)', alive(), started && started.tmux);
    // SIGINT 로 끈 것이 아니다 — 가짜 claude 는 SIGINT 를 받으면 그 사실을 적는다
    const outTxt = String(fs.readFileSync(started.out, 'utf8'));
    ok('세션을 죽이지 않고 흐름 위로 멈춘다', !outTxt.includes('"event":"interrupted"'));

    // 멈춘 뒤에도 계속 이어서 쓸 수 있다
    await js(`(() => { const r = activeLeaf().chat.el;
      r.querySelector('.ccv-input').value = '멈춘 뒤에도';
      r.querySelector('.ccv-send').click(); return true })()`);
    await sleep(3000);
    ok('멈춘 뒤에도 이어서 대화할 수 있다',
      (await js(`activeLeaf().chat.el.textContent.includes('받았다: 멈춘 뒤에도')`)) === true);

    // 아무것도 안 하고 있을 때 Esc 는 세션을 건드리지 않는다 (쓰던 글만 비운다)
    const lenBefore = fs.readFileSync(started.out, 'utf8').length;
    await js(`(() => { const r = activeLeaf().chat.el; const ta = r.querySelector('.ccv-input');
      ta.value = '쓰다 만 글';
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`);
    await sleep(900);
    const idleEsc = await js(`(() => { const r = activeLeaf().chat.el;
      return JSON.stringify({ 값: r.querySelector('.ccv-input').value }) })()`);
    ok('놀고 있을 때 Esc 는 쓰던 글만 비운다', JSON.parse(idleEsc || '{}').값 === '', idleEsc);
    ok('놀고 있을 때 Esc 로는 세션에 아무 일도 없다',
      alive() && fs.readFileSync(started.out, 'utf8').length === lenBefore);

    /*
     * 띄울 때 준 깃발 두 개는 흐름의 뿌리라 따로 못 박아 둔다.
     *   --replay-user-messages  : 내 말이 기록에 남는다 (없으면 채팅에 답만 보인다)
     *   --permission-prompt-tool: 권한 질문을 우리가 받는다 (없으면 말없이 거절된다)
     */
    const started0 = JSON.parse(String(fs.readFileSync(started.out, 'utf8')).split('\n')[0] || '{}');
    const argv = (started0.argv || []).join(' ');
    ok('내 말을 되울려 받게 띄운다', argv.includes('--replay-user-messages'), argv);
    ok('권한 질문을 우리가 받게 띄운다', argv.includes('--permission-prompt-tool=stdio'), argv);

    // 첫 인사(initialize) 로 받은 슬래시 명령 목록이 남아 있다
    const rawOut = fs.existsSync(started.out) ? fs.readFileSync(started.out, 'utf8') : '';
    ok('첫 인사로 쓸 수 있는 명령 목록을 받아 둔다',
      rawOut.includes('"event":"ready"') && rawOut.includes('model'),
      String(rawOut.includes('"event":"ready"')));

    // "터미널" 로 돌아가도 세션은 서버에서 계속 돈다
    await js(`(() => { const r = activeLeaf().chat.el;
      [...r.querySelectorAll('.ccv-hbtn')].find((b) => b.textContent === '터미널').click(); return true })()`);
    await sleep(500);
    ok('터미널로 돌아가도 세션은 살아 있다',
      (await js(`!activeLeaf().chatOpen && !activeLeaf().el.querySelector('.pane-term').classList.contains('hidden')`)) === true
        && alive());

    // 멈춤 신호 — 채팅을 닫고 터미널로 나간 뒤에도 그 세션으로 간다
    const before = fs.existsSync(started.out) ? fs.readFileSync(started.out, 'utf8').length : 0;
    await js(`api.claudechat.agentInterrupt(${sid()}, ${JSON.stringify(started.session)})`);
    await sleep(1000);
    const raw = fs.existsSync(started.out) ? fs.readFileSync(started.out, 'utf8').slice(before) : '';
    ok('멈춤 신호가 그 프로세스로 간다', raw.includes('error_during_execution'), raw.slice(0, 120));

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
