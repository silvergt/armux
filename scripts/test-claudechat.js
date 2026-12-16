/*
 * "Claude 를 채팅 화면으로 보기" 검사.
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-claudechat.js
 *
 * 터미널에서 도는 Claude Code 는 그대로 두고, 보는 방식만 채팅으로 바꾸는 기능이다.
 *   읽기 — Claude 가 남기는 대화 기록(jsonl)을 읽어 말풍선·도구 호출로 그린다
 *   쓰기 — 입력창에 쓴 글을 그 판의 터미널로 넣는다(사람이 친 것과 똑같이)
 * 그래서 "그려지는가" 와 "터미널로 제대로 들어가는가" 를 함께 본다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');

// 이 검사는 화면 동작을 보는 것이라, 서버 관찰기가 끼어들어 상태를 덮어쓰지 않게 끈다
process.env.ARMUX_NO_PROBE = '1';

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-ccv-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};
const FIXTURE = path.join(os.tmpdir(), `armux-cc-${process.pid}`, 'session.jsonl');

/** 실제 기록 파일과 같은 모양의 검사용 대화 */
function writeFixture() {
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  const row = (type, role, content, uuid) =>
    JSON.stringify({ type, uuid, sessionId: 's1', timestamp: new Date().toISOString(), message: { role, content } });
  fs.writeFileSync(
    FIXTURE,
    [
      row('user', 'user', '리팩터링 해줘', 'u1'),
      row('assistant', 'assistant', [{ type: 'thinking', thinking: '먼저 파일을 봐야겠다', signature: 'x' }], 'a1'),
      row('assistant', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la /etc | head -3', description: '목록' } }], 'a2'),
      row('user', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'total 608', is_error: false }], 'u2'),
      row('assistant', 'assistant', [{ type: 'text', text: '정리했습니다.\n\n```python\nprint("안녕")\n```\n\n- 첫째\n- 둘째' }], 'a3'),
      row('assistant', 'assistant', [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/root/app.py', old_string: 'a', new_string: 'b' } }], 'a4'),
      row('user', 'user', [{ type: 'tool_result', tool_use_id: 't2', content: '권한이 없습니다', is_error: true }], 'u3')
    ].join('\n') + '\n'
  );
}
writeFixture();

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  win.setSize(1200, 760);
  const js = (c) =>
    win.webContents.executeJavaScript(c, true).catch((e) => {
      console.log('[스크립트 오류]', String((e && e.message) || e).slice(0, 120), '||', c.replace(/\s+/g, ' ').slice(0, 120));
      return null;
    });
  await js('createLocalGroup(); true');
  await sleep(1700);

  // 이 판에서 Claude 가 도는 것처럼 보이게 하고(훅 신호와 같은 효과), 기록 파일을 지정한다
  await js(`(() => { const l = activeLeaf();
    l.hooksActive = true;
    l.transcriptByPane = { '%1': ${JSON.stringify(FIXTURE)} };  // 훅이 창별로 알려 준 기록
    l.probe = { panes: [{ id: '%1', visible: true, cmd: 'claude' }] };
    l.hookByPane = { '%1': 'idle' }; render(); return true })()`);
  await sleep(400);

  ok('Claude 가 도는 판으로 인식한다', await js('paneHasClaude(activeLeaf())'));
  ok('머리줄에 "채팅" 버튼이 보인다',
    await js(`(() => { const b = activeLeaf()._chatBtn; return !!b && !b.classList.contains('hidden') && b.textContent.includes('채팅') })()`));

  // 채팅 화면 열기
  /*
   * 이 검사는 가짜 화면(bash)에 대고 돈다. 실제 앱은 "화면에서 Claude 가 사라지면"
   * 채팅을 닫는데, 여기서는 화면을 수시로 지우므로 그 판단만 켜 둔다.
   * (그 동작 자체는 아래 "터미널이 Claude 를 벗어나면 채팅도 닫힌다" 에서 따로 본다)
   */
  await js('window.__realShowsAgent = paneShowsAgent; paneShowsAgent = () => true; true');
  await js('toggleClaudeChat(activeLeaf()); true');
  await sleep(2200);

  const view = await js(`(() => { const l = activeLeaf(); const r = l.chat && l.chat.el; if (!r) return { none: true };
    return {
      보임: !r.classList.contains('hidden'),
      터미널숨김: l.el.querySelector('.pane-term').classList.contains('hidden'),
      말풍선: r.querySelectorAll('.ccv-msg').length,
      도구: r.querySelectorAll('.ccv-tool').length,
      결과: r.querySelectorAll('.ccv-result').length,
      오류결과: r.querySelectorAll('.ccv-result.ccv-err').length,
      생각: r.querySelectorAll('.ccv-think').length,
      코드블록: r.querySelectorAll('.ccv-md pre, .ccv-md code').length,
      글: r.textContent.includes('리팩터링 해줘') && r.textContent.includes('정리했습니다')
    } })()`);
  ok('채팅 화면이 열리고 터미널은 가려진다', view.보임 && view.터미널숨김, JSON.stringify(view));
  ok('대화가 말풍선으로 그려진다', view.말풍선 >= 3 && view.글, `말풍선 ${view.말풍선}개`);
  ok('도구 호출과 결과가 따로 그려진다', view.도구 === 2 && view.결과 === 2, `도구 ${view.도구} · 결과 ${view.결과}`);
  ok('오류 결과는 따로 표시된다', view.오류결과 === 1, `오류 ${view.오류결과}개`);
  ok('마크다운(코드블록)이 렌더링된다', view.코드블록 >= 1, `코드 요소 ${view.코드블록}개`);

  // 생각은 기본으로 감추고, 버튼으로 켠다
  const thinkShown = await js(`(() => { const t = activeLeaf().chat.el.querySelector('.ccv-think');
    return t ? getComputedStyle(t).display !== 'none' : false })()`);
  ok('생각은 기본으로 보이지 않는다', thinkShown === false, thinkShown ? '보임' : '안 보임');
  await js(`(() => { const r = activeLeaf().chat.el; [...r.querySelectorAll('.ccv-hbtn')].find(b => b.textContent === '생각 보기').click(); return true })()`);
  await sleep(200);
  ok('"생각 보기" 를 누르면 보인다',
    (await js(`(() => { const t = activeLeaf().chat.el.querySelector('.ccv-think'); return getComputedStyle(t).display !== 'none' })()`)) === true);

  // 도구 호출 펼치기
  await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-tool-line').click(); return true })()`);
  await sleep(200);
  ok('도구 호출을 눌러 펼칠 수 있다',
    (await js(`!activeLeaf().chat.el.querySelector('.ccv-tool-body').classList.contains('hidden')`)) === true);

  /*
   * 붙어 보기 모드는 **읽기 전용**이다.
   * 입력창이 없으니 터미널에 글을 쳐 넣는 길 자체가 없다 — 잘린 글이 가거나
   * 같은 말이 두 번 올라가는 버그가 구조적으로 불가능하다. 글은 터미널에서 쓴다.
   */
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, 'cat > ${path.dirname(FIXTURE)}/typed.txt\\r'); return true })()`);
  await sleep(600);
  const ro = await js(`(() => { const r = activeLeaf().chat.el; return {
    입력창: Boolean(r.querySelector('.ccv-input')),
    전송: Boolean(r.querySelector('.ccv-send')),
    안내: (r.querySelector('.ccv-readnote') || {}).textContent || '',
    단추: (r.querySelector('.ccv-readbtn') || {}).textContent || ''
  } })()`);
  ok('붙어 보기 모드에는 입력창·전송 단추가 없다', ro.입력창 === false && ro.전송 === false, JSON.stringify(ro));
  ok('대신 "읽기 전용 · 터미널에서 쓰기" 안내가 뜬다',
    ro.안내.includes('읽기 전용') && ro.단추.includes('터미널'), JSON.stringify(ro));

  // 채팅을 열어 두고 만지작거려도 터미널로 들어간 글은 한 글자도 없어야 한다
  await js(`(() => { const r = activeLeaf().chat.el; r.querySelector('.ccv-log').click(); return true })()`);
  await sleep(300);
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, '\\r\\x04'); return true })()`); // 줄 끝 + EOF
  await sleep(600);
  const typedFile = path.join(path.dirname(FIXTURE), 'typed.txt');
  const typed = fs.existsSync(typedFile) ? fs.readFileSync(typedFile, 'utf8') : '';
  ok('채팅이 터미널에 글을 쳐 넣지 않는다', typed.trim() === '', JSON.stringify(typed));

  // 승인 버튼: 기다리는 중일 때만 보이고, 누르면 그 키가 터미널로 간다
  ok('평소에는 승인 줄이 숨어 있다', await js(`activeLeaf().chat.el.querySelector('.ccv-ask').classList.contains('hidden')`));
  await js(`(() => { const l = activeLeaf(); l.hookByPane['%1'] = 'alert'; l.chat.sync(); return true })()`);
  await sleep(200);
  ok('응답을 기다리면 승인 버튼이 나온다', !(await js(`activeLeaf().chat.el.querySelector('.ccv-ask').classList.contains('hidden')`)));
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, 'cat > ${path.dirname(FIXTURE)}/key.txt\\r'); return true })()`);
  await sleep(500);
  await js(`(() => { const r = activeLeaf().chat.el; [...r.querySelectorAll('.ccv-askbtn')].find(b => b.textContent.includes('1 예')).click(); return true })()`);
  await sleep(400);
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, '\\r\\x04'); return true })()`);
  await sleep(600);
  const keyFile = path.join(path.dirname(FIXTURE), 'key.txt');
  const key = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : '(없음)';
  ok('승인 버튼이 그 키를 터미널로 보낸다', key === '1', JSON.stringify(key));

  // 새 메시지가 기록에 붙으면 화면에도 붙는다
  const before = await js(`activeLeaf().chat.el.querySelectorAll('.ccv-msg').length`);
  fs.appendFileSync(FIXTURE, JSON.stringify({ type: 'assistant', uuid: `new-${Date.now()}`, message: { role: 'assistant', content: [{ type: 'text', text: '새로 붙은 답변입니다' }] } }) + '\n');
  await sleep(4000);
  const after = await js(`activeLeaf().chat.el.querySelectorAll('.ccv-msg').length`);
  ok('기록에 새 메시지가 붙으면 화면에도 나타난다', after === before + 1 &&
    (await js(`activeLeaf().chat.el.textContent.includes('새로 붙은 답변입니다')`)), `${before} → ${after}`);

  // tmux 단축키(Ctrl+B 등)는 채팅 화면에서도 터미널로 흘러가야 한다
  const keyFile2 = path.join(path.dirname(FIXTURE), 'tmuxkey.txt');
  const catCmd = 'cat -v > ' + keyFile2 + String.fromCharCode(13);
  await js('(() => { api.ssh.write(activeLeaf().sessionId, ' + JSON.stringify(catCmd) + '); return true })()');
  await sleep(500);
  await js(`(() => { const r = activeLeaf().chat.el; r.focus();
    r.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(250);
  await js(`(() => { const r = activeLeaf().chat.el;
    r.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(400);
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, '\\r\\x04'); return true })()`);
  await sleep(700);
  const tk = fs.existsSync(keyFile2) ? fs.readFileSync(keyFile2, 'utf8').trim() : '(없음)';
  // 한글 입력기가 켜져 있어도 (key 가 'Process' 로 와도) 앞키 다음 글자가 간다
  await js(`(() => { window.__sent = []; return true })()`);
  const imeTmux = await js(`(() => { const sent = [];
    const c = window.ClaudeChat.create({ sessionId: () => activeLeaf().sessionId,
      write: (t) => sent.push(t), isReady: () => true, isWaiting: () => false,
      draft: () => null, isAgentScreen: () => true, transcript: () => '', paneKey: () => '%ime',
      onBackToTerminal: () => {} });
    document.body.appendChild(c.el);
    c.el.focus();
    c.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
    c.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'KeyS', bubbles: true, cancelable: true }));
    c.dispose(); c.el.remove();
    return JSON.stringify(sent) })()`);
  ok('한글 입력기가 켜져 있어도 tmux 앞키 다음 글자가 간다',
    JSON.parse(imeTmux || '[]').join('') === String.fromCharCode(2) + 's', String(imeTmux));

  ok('Ctrl+B 와 그다음 키가 터미널(tmux)로 간다', tk.includes('^B') && tk.includes('s'), JSON.stringify(tk));
  ok('읽기 전용이라 그 키가 글로 적힐 곳이 없다',
    (await js(`activeLeaf().chat.el.querySelector('.ccv-input') === null`)) === true);

  // 표와 색(마크다운)이 제대로 그려지는가
  fs.appendFileSync(FIXTURE, JSON.stringify({ type: 'assistant', uuid: `tbl-${Date.now()}`,
    message: { role: 'assistant', content: [{ type: 'text', text: '| 항목 | 값 |\n|---|---|\n| 수익률 | 12% |\n\n`인라인코드` 와 **굵게**' }] } }) + '\n');
  await sleep(4000);
  const md = await js(`(() => { const r = activeLeaf().chat.el;
    return { 표: r.querySelectorAll('table.md-table').length, 셀: r.querySelectorAll('table.md-table td').length,
             인라인: r.querySelectorAll('.ccv-md code').length, 굵게: r.querySelectorAll('.ccv-md strong').length,
             색있는코드: r.querySelectorAll('.ccv-md .hljs span').length } })()`);
  ok('표가 표로 그려진다', md.표 >= 1 && md.셀 >= 2, JSON.stringify(md));
  ok('굵게·인라인코드가 살아 있다', md.굵게 >= 1 && md.인라인 >= 1, JSON.stringify(md));
  ok('코드블록에 색이 들어간다', md.색있는코드 >= 1, `색 조각 ${md.색있는코드}개`);

  // tmux 창을 바꾸면 그 창의 claude 로 따라간다
  const OTHER = path.join(path.dirname(FIXTURE), 'other.jsonl');
  fs.writeFileSync(OTHER, JSON.stringify({ type: 'user', uuid: 'o1', message: { role: 'user', content: '다른 창의 대화입니다' } }) + '\n');
  await js(`(() => { const l = activeLeaf();
    l.transcriptByPane['%2'] = ${JSON.stringify(OTHER)};
    l.probe = { panes: [{ id: '%1', visible: false, cmd: 'claude' }, { id: '%2', visible: true, cmd: 'claude' }] };
    return true })()`);
  await sleep(3000);
  ok('tmux 창을 바꾸면 그 창의 대화로 바뀐다',
    (await js(`activeLeaf().chat.el.textContent.includes('다른 창의 대화입니다')`)) === true &&
    (await js(`!activeLeaf().chat.el.textContent.includes('리팩터링 해줘')`)) === true,
    await js(`activeLeaf().chat.el.querySelector('.ccv-title').title.split('/').pop()`));

  // 작업 중이면 터미널의 상태줄이 채팅 아래에도 그대로 보여야 한다
  ok('평소에는 작업 중 줄이 숨어 있다',
    await js(`activeLeaf().chat.el.querySelector('.ccv-work').classList.contains('hidden')`));
  await js(`(() => { activeLeaf().term.write('\\r\\n\\u273b Envisioning\\u2026 (30s \\u00b7 \\u2193 2.6k tokens \\u00b7 thinking more)\\r\\n'); return true })()`);
  await sleep(900);
  const w = await js(`(() => { const r = activeLeaf().chat.el; const e = r.querySelector('.ccv-work');
    return { 보임: !e.classList.contains('hidden'), 글: r.querySelector('.ccv-work-text').textContent } })()`);
  ok('작업 중이면 그 줄이 채팅에도 뜬다', w.보임 && w.글.includes('Envisioning') && w.글.includes('30s'), JSON.stringify(w));
  ok('남은 정보(토큰 수)도 그대로 보인다', w.글.includes('2.6k tokens'), JSON.stringify(w.글));

  // 웹 Claude 와 같은 자리 — 따로 띠를 만들지 않고 대화의 맨 끝에 붙는다
  // (앞 검사에서 올라간 "응답 대기" 를 내려, 순수한 작업 중 상태로 본다)
  await js(`(() => { const l = activeLeaf();
    l.alert = false; l.hookByPane = { '%1': 'busy', '%2': 'busy' };
    l.term.write('\\r\\n\\u273b Envisioning\\u2026 (31s \\u00b7 \\u2193 2.6k tokens)\\r\\n');
    return true })()`);
  await sleep(900);
  const place = await js(`(() => { const r = activeLeaf().chat.el;
    const e = r.querySelector('.ccv-work'), log = r.querySelector('.ccv-log');
    const a = e.getBoundingClientRect(), b = log.getBoundingClientRect();
    return { 대화안: log.contains(e), 맨끝: log.lastElementChild === e,
      입력창밖: !r.querySelector('.ccv-foot').contains(e),
      안쪽: a.top >= b.top - 1 && a.bottom <= b.bottom + 1,
      머리줄: r.querySelector('.ccv-state').textContent } })()`);
  ok('상태 줄이 대화의 맨 끝에 붙는다 (띠가 아니라)',
    place.대화안 && place.맨끝 && place.입력창밖 && place.안쪽, JSON.stringify(place));
  ok('같은 말이 머리줄에 겹쳐 뜨지 않는다', place.머리줄 === '', JSON.stringify(place.머리줄));
  // 위로 올려 상태 줄이 화면 밖으로 나가면, 그때는 머리줄이 알려 준다
  // (대화가 짧아 스크롤이 생기지 않으므로, 잠시 창을 좁혀 밀려나게 만든다)
  const away = await js(`(async () => { const r = activeLeaf().chat.el, log = r.querySelector('.ccv-log');
    const keep = log.style.cssText;
    // 바닥 판정(80px) 보다 확실히 멀어지도록 창을 아주 작게 줄인다
    log.style.flex = 'none'; log.style.height = '24px'; log.scrollTop = 0;
    activeLeaf().chat.sync(); await new Promise(f => setTimeout(f, 60));
    const t = r.querySelector('.ccv-state').textContent;
    log.style.cssText = keep; log.scrollTop = log.scrollHeight; activeLeaf().chat.sync();
    return t })()`);
  ok('위를 보고 있을 때만 머리줄이 상태를 알려 준다', away.includes('작업 중'),
    JSON.stringify(away));

  // 멈춤 단추 — 아래줄 오른쪽 단추 바로 왼쪽에 붙어 있고, 돌고 있을 때만 보인다
  // (붙어 보기 모드는 "터미널에서 쓰기", armux 세션은 "전송" 이 그 오른쪽 단추다)
  ok('돌고 있으면 아래줄에 멈춤 단추가 보인다',
    (await js(`(() => { const r = activeLeaf().chat.el; const b = r.querySelector('.ccv-stopbtn');
      const foot = r.querySelector('.ccv-foot');
      const right = r.querySelector('.ccv-send') || r.querySelector('.ccv-readbtn');
      return Boolean(b) && !b.classList.contains('hidden') && foot.contains(b)
        && b.nextElementSibling === right })()`)) === true);
  const stopFile = path.join(path.dirname(FIXTURE), 'stop.txt');
  await js('(() => { api.ssh.write(activeLeaf().sessionId, ' + JSON.stringify('cat -v > ' + stopFile + String.fromCharCode(13)) + '); return true })()');
  await sleep(500);
  await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-stopbtn').click(); return true })()`);
  await sleep(400);
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, String.fromCharCode(13, 4)); return true })()`);
  await sleep(700);
  const stopped = fs.existsSync(stopFile) ? fs.readFileSync(stopFile, 'utf8').trim() : '(없음)';
  ok('멈춤 단추가 Esc 를 보낸다', stopped.includes('^['), JSON.stringify(stopped));

  // 끝나면 "완료", 끊으면 "중단됨" 이 같은 자리에 남아야 한다
  await js(`(() => { const l = activeLeaf(); l.busy = true; l.chat.sync(); return true })()`);
  await sleep(600);
  await js(`(() => { const l = activeLeaf(); l.term.write('\\u001b[2J'); l.busy = false; l.chat.sync(); return true })()`);
  await sleep(900);
  const done = await js(`(() => { const r = activeLeaf().chat.el; const e = r.querySelector('.ccv-work');
    return { 보임: !e.classList.contains('hidden'), 완료표시: e.classList.contains('ccv-done'),
             글: r.querySelector('.ccv-work-text').textContent,
             멈춤단추: !r.querySelector('.ccv-stopbtn').classList.contains('hidden') } })()`);
  ok('끝나면 "완료" 로 남는다', done.보임 && done.완료표시 && done.글.includes('완료'), JSON.stringify(done));
  ok('끝난 뒤에는 멈춤 단추를 감춘다', done.멈춤단추 === false);
  ok('걸린 시간이 함께 나온다', /\d+초|\d+분/.test(done.글), done.글);

  // ESC 로 끊었을 때
  await js(`(() => { const l = activeLeaf(); l.busy = true; l.chat.sync(); return true })()`);
  await sleep(600);
  await js(`(() => { const l = activeLeaf(); l.cancelAt = Date.now(); l.busy = false; l.chat.sync(); return true })()`);
  await sleep(700);
  const cancelled = await js(`(() => { const r = activeLeaf().chat.el; const e = r.querySelector('.ccv-work');
    return { 중단표시: e.classList.contains('ccv-cancel'), 글: r.querySelector('.ccv-work-text').textContent } })()`);
  ok('끊으면 "중단됨" 으로 남는다', cancelled.중단표시 && cancelled.글.includes('중단'), JSON.stringify(cancelled));

  // 다시 일이 시작되면 그 표시는 작업 중으로 바뀐다
  await js(`(() => { const l = activeLeaf(); l.busy = true; l.chat.sync(); return true })()`);
  await sleep(700);
  const again = await js(`(() => { const r = activeLeaf().chat.el; const e = r.querySelector('.ccv-work');
    return { 작업중: !e.classList.contains('ccv-done') && !e.classList.contains('ccv-cancel'),
             글: r.querySelector('.ccv-work-text').textContent,
             멈춤단추: !r.querySelector('.ccv-stopbtn').classList.contains('hidden') } })()`);
  ok('다시 시작하면 작업 중으로 돌아온다', again.작업중 && again.멈춤단추, JSON.stringify(again));
  await js(`(() => { const l = activeLeaf(); l.busy = false; l.cancelAt = 0; l.chat.sync(); return true })()`);
  await sleep(300);

  // 많은 대화에서도 처음에는 최근 것만 그리고, 위로 올리면 그때 더 불러온다
  {
    const BIG = path.join(path.dirname(FIXTURE), 'big.jsonl');
    const rows = [];
    for (let i = 1; i <= 120; i++) {
      rows.push(JSON.stringify({ type: 'user', uuid: `b-u${i}`, message: { role: 'user', content: `질문 ${i}` } }));
      rows.push(JSON.stringify({ type: 'assistant', uuid: `b-a${i}`, message: { role: 'assistant', content: [{ type: 'text', text: `답변 ${i}` }] } }));
    }
    fs.writeFileSync(BIG, rows.join('\n') + '\n');
    await js(`(() => { const l = activeLeaf();
      l.transcriptByPane = { '%9': ${JSON.stringify(BIG)} };
      l.probe = { panes: [{ id: '%9', visible: true, cmd: 'claude' }] }; return true })()`);
    await sleep(4000);
    const firstLoad = await js(`(() => { const r = activeLeaf().chat.el; return {
      수: r.querySelectorAll('.ccv-msg').length,
      최신: r.textContent.includes('답변 120'),
      옛것: r.textContent.includes('질문 5'),
      더보기: !r.querySelector('.ccv-more').classList.contains('hidden') } })()`);
    // 한 번에 60개쯤 그린다 (전부가 아니라 최근 것만)
    ok('처음에는 최근 대화만 그린다 (240개 중 일부)',
      firstLoad.수 > 0 && firstLoad.수 <= 70 && firstLoad.최신 && !firstLoad.옛것, JSON.stringify(firstLoad));
    ok('"이전 대화 더 보기" 가 나온다', firstLoad.더보기 === true);

    const before = firstLoad.수;
    await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-more').click(); return true })()`);
    await sleep(3000);
    const after = await js(`activeLeaf().chat.el.querySelectorAll('.ccv-msg').length`);
    ok('눌러서 이전 대화를 더 불러온다', after > before, `${before} → ${after}`);
    ok('더 불러와도 최신 대화는 그대로 있다', await js(`activeLeaf().chat.el.textContent.includes('답변 120')`));
  }

  // 위를 읽는 중에 새 글이 오면 끌어내리지 않고 알려만 준다
  await js(`(() => { const log = activeLeaf().chat.el.querySelector('.ccv-log');
    log.scrollTop = Math.max(60, Math.floor(log.scrollHeight * 0.3)); log.dispatchEvent(new Event('scroll')); return true })()`);
  await sleep(400);
  const topBefore = await js(`activeLeaf().chat.el.querySelector('.ccv-log').scrollTop`);
  // 지금 보고 있는 기록에 붙여야 화면에 나타난다 (앞 단계에서 다른 기록으로 바뀌어 있다)
  const nowFile = await js(`activeLeaf().chat.el.querySelector('.ccv-title').title`);
  fs.appendFileSync(nowFile, JSON.stringify({ type: 'assistant', uuid: `up-${Date.now()}`, message: { role: 'assistant', content: [{ type: 'text', text: '위를 볼 때 온 글' }] } }) + '\n');
  await sleep(4500);
  const upState = await js(`(() => { const r = activeLeaf().chat.el; const log = r.querySelector('.ccv-log');
    return { 자리: log.scrollTop, 알림: !r.querySelector('.ccv-new').classList.contains('hidden') } })()`);
  ok('위를 읽는 중에는 끌어내리지 않는다', upState.자리 <= topBefore + 40, `${topBefore} → ${upState.자리}`);
  ok('대신 "새 글" 로 알려 준다', upState.알림 === true);
  await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-new').click(); return true })()`);
  await sleep(500);
  const afterJump = await js(`(() => { const r = activeLeaf().chat.el; const log = r.querySelector('.ccv-log');
    return { 바닥: log.scrollHeight - log.scrollTop - log.clientHeight < 80, 알림: !r.querySelector('.ccv-new').classList.contains('hidden') } })()`);
  ok('"새 글" 을 누르면 바닥으로 내려간다', afterJump.바닥 && !afterJump.알림, JSON.stringify(afterJump));

  /* ------------------------- 꼼꼼히 보기(케이스 점검) ------------------------- */

  // 메시지마다 시각이 붙고, 머리줄에 모델 이름이 나온다
  const BIG2 = path.join(path.dirname(FIXTURE), 'rich.jsonl');
  const row2 = (type, role, content, uuid, extra) =>
    JSON.stringify(Object.assign({ type, uuid, timestamp: new Date().toISOString(), message: Object.assign({ role, content }, extra || {}) }));
  fs.writeFileSync(BIG2, [
    row2('user', 'user', '<command-name>/model</command-name>\n<command-message>model</command-message>', 'r1'),
    row2('user', 'user', '<local-command-stdout>Set model to Fable 5.1</local-command-stdout>', 'r2'),
    row2('user', 'user', '<system-reminder>숨겨야 할 귀띔</system-reminder>진짜 질문입니다', 'r3'),
    row2('assistant', 'assistant', [{ type: 'text', text: '답변입니다' }], 'r4', { model: 'claude-opus-5' }),
    JSON.stringify({ type: 'user', uuid: 'r5', isSidechain: true, message: { role: 'user', content: '하위 에이전트 속 대화' } })
  ].join('\n') + '\n');
  await js(`(() => { const l = activeLeaf();
    l.transcriptByPane = { '%5': ${JSON.stringify(BIG2)} };
    l.probe = { panes: [{ id: '%5', visible: true, cmd: 'claude' }] }; return true })()`);
  await sleep(4500);
  const rich = await js(`(() => { const r = activeLeaf().chat.el; return {
    제목: r.querySelector('.ccv-title').textContent,
    시각: [...r.querySelectorAll('.ccv-when')].length,
    명령: [...r.querySelectorAll('.ccv-cmd')].map(e => e.textContent),
    글: r.textContent,
  } })()`);
  ok('머리줄에 모델 이름이 나온다', rich.제목.includes('Opus'), rich.제목);
  ok('메시지에 시각이 붙는다', rich.시각 >= 1, `${rich.시각}개`);
  ok('슬래시 명령은 명령처럼 보인다', rich.명령.includes('/model'), JSON.stringify(rich.명령));
  ok('꺾쇠 태그가 그대로 보이지 않는다', !rich.글.includes('<system-reminder>') && !rich.글.includes('<command-name>'),
    rich.글.includes('<') ? '태그 남음' : '깨끗');
  ok('숨겨야 할 귀띔은 빠지고 진짜 질문만 남는다', rich.글.includes('진짜 질문입니다') && !rich.글.includes('숨겨야 할 귀띔'));
  ok('하위 에이전트 대화는 섞이지 않는다', !rich.글.includes('하위 에이전트 속 대화'));

  // 승인 버튼이 화면의 선택지를 그대로 쓴다
  await js(`(() => { const l = activeLeaf();
    l.term.write('\\r\\n\\u276f 1. Yes\\r\\n  2. Yes, and don\\u2019t ask again\\r\\n  3. No, and tell Claude what to do\\r\\n');
    l.hookByPane = { '%5': 'alert' }; l.chat.sync(); return true })()`);
  await sleep(700);
  const choices = await js(`(() => { const r = activeLeaf().chat.el;
    return [...r.querySelectorAll('.ccv-askbtn')].map(b => b.textContent) })()`);
  ok('승인 버튼이 화면의 선택지를 따라간다', choices.length === 4 && choices[2].includes('3'), JSON.stringify(choices));

  // 연결이 끊긴 판에서는 보낼 수 없다고 알려 준다
  await js(`(() => { const l = activeLeaf(); l.status = 'closed'; l.chat.sync(); return true })()`);
  await sleep(300);
  const off = await js(`(() => { const r = activeLeaf().chat.el;
    return { 흐림: r.querySelector('.ccv-foot').classList.contains('ccv-off'),
      안내: (r.querySelector('.ccv-readnote') || {}).textContent || '' } })()`);
  ok('끊긴 판에서는 아래줄에 이유를 적는다', off.흐림 && off.안내.includes('연결'), JSON.stringify(off));
  await js(`(() => { const l = activeLeaf(); l.status = 'ready'; l.hookByPane = {}; l.chat.sync(); return true })()`);
  await sleep(300);

  /* ----------------------- 화면이 밀리지 않는가(넘침) ---------------------- */
  /*
   * 긴 URL·긴 한 단어·넓은 표·넓은 코드·긴 도구 결과를 한꺼번에 넣고,
   * 글이 말풍선 밖으로 나가거나 화면이 가로로 밀리지 않는지 본다.
   * (예전에는 긴 한 줄 때문에 채팅 전체에 가로 스크롤이 생겼다)
   */
  const LONG_URL = 'https://github.com/silvergt/armux/actions/runs/48459728008/jobs/very-long-job-name?check=true&utm_source=armux';
  const WIDE = 'x'.repeat(400);
  // 지금 화면에 떠 있는 기록 파일에 붙여야 한다 (앞 검사에서 다른 파일로 갈아탔다)
  const liveFile = await js(`activeLeaf().chat.el.querySelector('.ccv-title').title`);
  fs.appendFileSync(
    liveFile,
    [
      JSON.stringify({ type: 'user', uuid: 'w1', timestamp: new Date().toISOString(),
        message: { role: 'user', content: '봐줘 ' + LONG_URL + ' ' + 'ABCDEFGHIJ'.repeat(20) } }),
      JSON.stringify({ type: 'assistant', uuid: 'w2', timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text',
          text: '- 첫째\n- 둘째\n  - 중첩 하나\n  - 중첩 둘\n\n> 인용 첫 줄\n> 인용 둘째 줄\n\n```python\nprint("' + WIDE + '")\n```\n\n' + LONG_URL }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'w3', timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tw', name: 'Bash', input: { command: 'echo ' + WIDE } }] } }),
      JSON.stringify({ type: 'user', uuid: 'w4', timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tw',
          content: Array.from({ length: 12 }, (_, i) => i + ' ' + 'y'.repeat(200)).join('\n') }] } })
    ].join('\n') + '\n'
  );
  await sleep(2600);

  /** 글상자가 글칸 밖으로 나갔는지 — 스스로 스크롤되는 상자(코드·표) 안쪽은 뺀다 */
  const overflowProbe = `(() => {
    const r = activeLeaf().chat.el, log = r.querySelector('.ccv-log');
    const lb = log.getBoundingClientRect();
    const scrolls = (e) => {
      for (let p = e.parentElement; p && p !== log; p = p.parentElement) {
        const st = getComputedStyle(p);
        if (/(auto|scroll)/.test(st.overflowX) || /(auto|scroll)/.test(st.overflow)) return true;
      }
      return false;
    };
    const bad = [];
    for (const e of log.querySelectorAll('*')) {
      if (scrolls(e)) continue;
      const b = e.getBoundingClientRect();
      if (b.width && (b.right > lb.right + 1 || b.left < lb.left - 1)) bad.push(e.className || e.tagName);
    }
    return { 가로스크롤: log.scrollWidth > log.clientWidth + 1, 넘친것: bad.slice(0, 5) };
  })()`;
  const ov = await js(overflowProbe);
  ok('화면이 가로로 밀리지 않는다', ov.가로스크롤 === false, JSON.stringify(ov));
  ok('글이 글칸 밖으로 삐져나가지 않는다', ov.넘친것.length === 0, JSON.stringify(ov.넘친것));

  // 좁은 창에서도 마찬가지
  win.setSize(700, 760);
  await sleep(800);
  const ovN = await js(overflowProbe);
  ok('좁은 창에서도 밀리지 않는다', ovN.가로스크롤 === false && ovN.넘친것.length === 0, JSON.stringify(ovN));
  win.setSize(1200, 760);
  await sleep(600);

  const shapes = await js(`(() => { const r = activeLeaf().chat.el;
    const bub = [...r.querySelectorAll('.ccv-user .ccv-blocks')].pop();
    const log = r.querySelector('.ccv-log');
    const code = [...r.querySelectorAll('.ccv-md pre.md-pre')].pop();
    const res = [...r.querySelectorAll('.ccv-result')].pop();
    return {
      말풍선안쪽: bub ? bub.getBoundingClientRect().right <= log.getBoundingClientRect().right + 1 : false,
      말풍선줄수: bub ? bub.getBoundingClientRect().height > 40 : false,
      // 넓은 코드는 코드블록(또는 그 안의 code) 안에서 가로로 민다
      코드스스로스크롤: (() => {
        if (!code) return false;
        const inner = code.querySelector('code') || code;
        return code.scrollWidth > code.clientWidth || inner.scrollWidth > inner.clientWidth;
      })(),
      중첩목록: r.querySelectorAll('.ccv-md ul ul').length,
      인용덩이: r.querySelectorAll('.ccv-md blockquote').length,
      결과줄수: res ? res.querySelector('.ccv-res-label').textContent : ''
    } })()`);
  ok('긴 URL 이 말풍선 안에서 접힌다', shapes.말풍선안쪽 && shapes.말풍선줄수, JSON.stringify(shapes));
  ok('넓은 코드는 코드블록 안에서만 민다', shapes.코드스스로스크롤 === true, JSON.stringify(shapes.코드스스로스크롤));
  ok('중첩 목록이 단계로 그려진다', shapes.중첩목록 >= 1, `ul ul ${shapes.중첩목록}개`);
  ok('이어지는 인용은 한 덩이로 묶인다', shapes.인용덩이 === 1, `blockquote ${shapes.인용덩이}개`);
  ok('도구 결과에 줄 수가 보인다', /\d+줄/.test(shapes.결과줄수), shapes.결과줄수);

  // 답을 통째로 복사하는 단추
  const copied = await js(`(() => { const r = activeLeaf().chat.el;
    const b = [...r.querySelectorAll('.ccv-act')].pop(); if (!b) return null;
    b.click(); return b.textContent })()`);
  ok('답마다 "복사" 단추가 있다', copied === '복사됨', String(copied));

  /* ------------------ 내가 보내지 않은 말은 내 말이 아니다 ------------------ */
  /*
   * Claude Code 는 백그라운드 작업 알림 같은 것을 "사용자 메시지" 자리에 끼워 넣는다.
   * 그대로 그리면 사용자가 쓴 적 없는 글이 내 말풍선으로 잔뜩 쌓인다.
   */
  {
    const SYS = path.join(path.dirname(FIXTURE), 'sys.jsonl');
    const NOTE = '<task-notification>\n<task-id>b2cozh8jp</task-id>\n<status>completed</status>\n' +
      '<summary>Background command "Wait for data node" completed (exit code 0)</summary>\n</task-notification>';
    fs.writeFileSync(SYS, [
      JSON.stringify({ type: 'user', uuid: 's1', timestamp: new Date().toISOString(),
        message: { role: 'user', content: '내가 진짜 쓴 말' } }),
      JSON.stringify({ type: 'user', uuid: 's2', timestamp: new Date().toISOString(),
        message: { role: 'user', content: NOTE } }),
      JSON.stringify({ type: 'user', uuid: 's3', timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'This session is being continued from a previous conversation...\n긴 요약 본문' } }),
      JSON.stringify({ type: 'assistant', uuid: 's4', timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: '알겠습니다' }] } })
    ].join('\n') + '\n');
    await js(`(() => { const l = activeLeaf();
      l.transcriptByPane = { '%s': ${JSON.stringify(SYS)} };
      l.probe = { panes: [{ id: '%s', visible: true, cmd: 'claude' }] };
      l.chat.refresh(); return true })()`);
    await sleep(4000);
    const sys = await js(`(() => { const r = activeLeaf().chat.el;
      const bubbles = [...r.querySelectorAll('.ccv-user .ccv-blocks')].map((e) => e.textContent.trim());
      const notes = [...r.querySelectorAll('.ccv-note')].map((e) => e.textContent.trim().slice(0, 40));
      return { 내말풍선: bubbles, 소식: notes,
        알림이말풍선에: bubbles.some((t) => t.includes('task-notification') || t.includes('b2cozh8jp')),
        꺾쇠: r.textContent.includes('<task-notification>') } })()`);
    ok('작업 알림은 내 말풍선이 아니다',
      sys.알림이말풍선에 === false && sys.내말풍선.length === 1 && sys.내말풍선[0] === '내가 진짜 쓴 말',
      JSON.stringify(sys));
    ok('대신 작은 소식 줄로 보인다',
      sys.소식.length === 2 && sys.소식.some((t) => t.includes('작업 알림')), JSON.stringify(sys.소식));
    ok('꺾쇠 태그가 그대로 보이지 않는다 (소식)', sys.꺾쇠 === false);
    // 이어쓰기 안내는 눌러서 본문을 펼쳐 볼 수 있다
    const sum = await js(`(() => { const d = [...activeLeaf().chat.el.querySelectorAll('details.ccv-note')].pop();
      if (!d) return null; d.open = true; return d.querySelector('pre').textContent.includes('긴 요약 본문') })()`);
    ok('이어쓰기 안내는 눌러서 본문을 볼 수 있다', sum === true, String(sum));
  }

  /* --------------- 도구 호출 묶음 · 위로 올려 더 불러오기 ----------------- */
  /*
   * 이어지는 도구 호출은 한 덩이로 접고, 위로 올려 더 불러온 글도 글칸 안에 들어와야 한다.
   * (예전에는 더 불러온 묶음의 첫 줄이 도구 결과면 판 맨 왼쪽에 그대로 붙었다)
   */
  {
    const GROUP = path.join(path.dirname(FIXTURE), 'group.jsonl');
    const rows = [];
    for (let i = 1; i <= 40; i++) {
      rows.push(JSON.stringify({ type: 'assistant', uuid: `g-a${i}`, timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: `gt${i}`, name: 'Bash',
          input: { command: `echo ${i}` } }] } }));
      rows.push(JSON.stringify({ type: 'user', uuid: `g-u${i}`, timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `gt${i}`, content: `${i}` }] } }));
    }
    rows.push(JSON.stringify({ type: 'assistant', uuid: 'g-end', timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: '다 돌렸습니다' }] } }));
    fs.writeFileSync(GROUP, rows.join('\n') + '\n');
    await js(`(() => { const l = activeLeaf();
      l.transcriptByPane = { '%g': ${JSON.stringify(GROUP)} };
      l.probe = { panes: [{ id: '%g', visible: true, cmd: 'claude' }] };
      l.chat.refresh(); return true })()`);
    await sleep(4000);

    const grp = await js(`(() => { const r = activeLeaf().chat.el;
      const g = r.querySelector('.ccv-tools'); if (!g) return { none: true };
      const head = g.querySelector('.ccv-tools-head'), body = g.querySelector('.ccv-tools-body');
      return { 머리: !head.classList.contains('hidden'), 접힘: body.classList.contains('hidden'),
        글: head.textContent, 안쪽도구: body.querySelectorAll('.ccv-tool').length } })()`);
    ok('이어지는 도구 호출은 한 덩이로 접힌다',
      grp.머리 === true && grp.접힘 === true && /도구 \d+개/.test(grp.글), JSON.stringify(grp));
    await js(`(() => { activeLeaf().chat.el.querySelector('.ccv-tools-head').click(); return true })()`);
    await sleep(300);
    const opened = await js(`(() => { const r = activeLeaf().chat.el;
      const body = r.querySelector('.ccv-tools-body');
      return { 펼침: !body.classList.contains('hidden'), 도구: body.querySelectorAll('.ccv-tool').length,
        결과: body.querySelectorAll('.ccv-result').length } })()`);
    ok('눌러서 펼치면 그 안의 도구들이 보인다',
      opened.펼침 && opened.도구 >= 2 && opened.결과 >= 2, JSON.stringify(opened));

    // 위로 올려 더 불러왔을 때 글칸 밖으로 새지 않는가
    await js(`(() => { const r = activeLeaf().chat.el; const m = r.querySelector('.ccv-more');
      if (m && !m.classList.contains('hidden')) m.click(); return true })()`);
    await sleep(2500);
    const stray = await js(`(() => { const log = activeLeaf().chat.el.querySelector('.ccv-log');
      const bad = [];
      for (const c of log.children) {
        if (c.classList.contains('ccv-msg') || c.classList.contains('ccv-more') ||
            c.classList.contains('ccv-empty')) continue;
        bad.push(c.className || c.tagName);
      }
      const lb = log.getBoundingClientRect();
      const out = [...log.querySelectorAll('.ccv-result, .ccv-tool')]
        .filter((e) => e.getBoundingClientRect().left < lb.left - 1).length;
      return { 떠돌이: bad, 왼쪽으로샘: out } })()`);
    ok('더 불러온 글이 글칸 밖으로 새지 않는다',
      stray.떠돌이.length === 0 && stray.왼쪽으로샘 === 0, JSON.stringify(stray));
  }

  /* ------------------ 터미널 입력칸을 제대로 읽어 내는가 ------------------- */
  /*
   * 터미널에서 도는 Claude 의 입력칸은 들여다볼 API 가 없다 — 화면을 읽는 수밖에 없다.
   * 실제로 그려지는 모양(가로줄 · "❯ 글" · 가로줄)을 화면에 찍어 놓고 읽어 본다.
   */
  const RULE = '─'.repeat(60);
  const CRLF = 'String.fromCharCode(13, 10)';
  const ESC = 'String.fromCharCode(27)';
  const drawLines = (lines) =>
    `(() => { const l = activeLeaf();
      const CR = String.fromCharCode(13, 10);
      l.term.write(String.fromCharCode(27) + '[2J' + String.fromCharCode(27) + '[H'
        + ${JSON.stringify(lines)}.join(CR) + CR);
      return true })()`;

  await js(drawLines([RULE, '❯ 터미널에서 친 글', RULE, '  ⏵⏵ auto mode on']));
  await sleep(300);
  const box1 = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('입력칸의 글을 읽어 낸다', JSON.parse(box1 || 'null') && JSON.parse(box1).text === '터미널에서 친 글', box1);

  await js(drawLines([RULE, '❯ ', RULE]));
  await sleep(300);
  const box2 = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('빈 입력칸은 빈 글로 읽는다', JSON.parse(box2 || 'null') && JSON.parse(box2).text === '', box2);

  await js(drawLines(['┌' + '─'.repeat(40) + '┐', '│ > 옛 모양 상자 │', '└' + '─'.repeat(40) + '┘']));
  await sleep(300);
  const box3 = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('옛 모양(│ > 글 │) 상자도 읽는다', JSON.parse(box3 || 'null') && JSON.parse(box3).text === '옛 모양 상자', box3);

  /*
   * "지금 화면이 Claude 인가" — 채팅을 닫을지 정하는 판단.
   * tmux 가 화면을 덮으면(Ctrl+B s 로 창 고르기) 미리보기에 Claude 글자가 섞여 보이므로,
   * 화면 글자만으로는 알 수 없다. tmux 가 알려 주는 "보기 모드" 를 함께 본다.
   */
  await js(drawLines([RULE, '\u276f ', RULE, '  \u23f5\u23f5 auto mode on · \u2190 for agents']));
  await sleep(300);
  const shows = JSON.parse(await js(`(() => { const l = activeLeaf();
    const keep = l.probe;
    l.probe = { panes: [{ id: '%1', visible: true, cmd: 'claude', inMode: false }] };
    const 보통 = window.__realShowsAgent(l);
    l.probe = { panes: [{ id: '%1', visible: true, cmd: 'claude', inMode: true }] };
    const 덮임 = window.__realShowsAgent(l);
    l.probe = keep;
    return JSON.stringify({ 보통, 덮임 }) })()`) || '{}');
  ok('Claude 화면이면 화면으로 본다', shows.보통 === true, JSON.stringify(shows));
  ok('tmux 가 화면을 덮으면(창 고르기) Claude 화면이 아니다', shows.덮임 === false, JSON.stringify(shows));

  await js(drawLines(['$ ls -la', 'total 0', 'drwxr-xr-x  2 root root']));
  await sleep(300);
  const shellShows = await js(`(() => { const l = activeLeaf();
    const keep = l.probe;
    l.probe = { panes: [{ id: '%1', visible: true, cmd: 'bash', inMode: false }] };
    const v = window.__realShowsAgent(l); l.probe = keep; return v })()`);
  ok('셸 화면은 Claude 화면이 아니다', shellShows === false, String(shellShows));

  // Claude 가 띄워 둔 추천 문구는 흐린 글씨(\x1b[2m)다 — 사람이 친 글과 구별한다
  await js(`(() => { const l = activeLeaf(); const CR = String.fromCharCode(13, 10); const E = String.fromCharCode(27);
    l.term.write(E + '[2J' + E + '[H' + ${JSON.stringify(RULE)} + CR
      + '\u276f ' + E + '[2m' + '업데이트해서 확인해볼게' + E + '[0m' + CR
      + ${JSON.stringify(RULE)} + CR);
    return true })()`);
  await sleep(300);
  const boxGhost = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('흐린 추천 문구는 글이 아니라 안내로 읽는다',
    JSON.parse(boxGhost || 'null') && JSON.parse(boxGhost).text === '' &&
      JSON.parse(boxGhost).hint === '업데이트해서 확인해볼게', boxGhost);

  // 사람이 친 글(보통 밝기)은 그대로 글이다
  await js(drawLines([RULE, '\u276f 사람이 친 글', RULE]));
  await sleep(300);
  const boxReal = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('보통 밝기의 글은 그대로 읽는다',
    JSON.parse(boxReal || 'null') && JSON.parse(boxReal).text === '사람이 친 글' && !JSON.parse(boxReal).hint, boxReal);

  await js(drawLines(['그냥 셸 출력입니다', '$ ls -la', 'total 0']));
  await sleep(300);
  const box4 = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('입력칸이 없으면 건드리지 않는다 (null)', box4 === 'null' || JSON.parse(box4) === null, box4);

  await js(drawLines([RULE, '❯ 두 줄짜리', '  이어지는 줄', RULE]));
  await sleep(300);
  const box5 = await js(`JSON.stringify(agentInputBox(activeLeaf()))`);
  ok('여러 줄이면 몇 줄인지 함께 알려 준다',
    JSON.parse(box5 || 'null') && JSON.parse(box5).rows === 2 && JSON.parse(box5).text === '두 줄짜리\n이어지는 줄', box5);

  /* ------------------- 붙어 보기 모드는 읽기 전용이다 ---------------------- */
  /*
   * 터미널 화면을 읽어 옮겨 주는 쪽(붙어 보기)에는 입력창이 없다. 거기서 글을
   * 보내려면 결국 터미널 입력칸에 키를 쳐 넣어야 하는데, 화면은 접히고 잘리는
   * 그림이라 지금 무엇이 들어 있는지 정확히 알 수 없었다 (앞부분만 전송되거나
   * 같은 말이 두 번 올라갔다). 그래서 이 모드는 읽기만 한다 — 터미널로 나가는 것은
   * 키 하나짜리(승인 · 멈춤 · tmux 단축키)뿐이다.
   */
  await js(`(() => {
    window.__sent = [];
    window.__chat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      write: (t) => { window.__sent.push(t); },
      isBusy: () => false,
      workingLine: () => '',
      cancelAt: () => 0,
      options: () => [],
      isReady: () => true,
      isWaiting: () => window.__waiting === true,
      cwd: () => '',
      transcript: () => ${JSON.stringify(FIXTURE)},
      tty: () => '',
      screen: () => [],
      isAgentScreen: () => window.__agentScreen !== false,
      paneKey: () => '%sync',
      onBackToTerminal: () => { window.__left = true; }
    });
    document.body.appendChild(window.__chat.el);
    return true })()`);
  await sleep(900);

  const roFoot = await js(`(() => { const r = window.__chat.el; return JSON.stringify({
    입력창: Boolean(r.querySelector('.ccv-input')),
    전송: Boolean(r.querySelector('.ccv-send')),
    안내: (r.querySelector('.ccv-readnote') || {}).textContent || '',
    단추: (r.querySelector('.ccv-readbtn') || {}).textContent || ''
  }) })()`);
  const rf = JSON.parse(roFoot || '{}');
  ok('읽기 전용 모드에는 입력창·전송 단추가 없다', rf.입력창 === false && rf.전송 === false, roFoot);
  ok('"터미널에서 쓰기" 단추로 안내한다',
    String(rf.단추).includes('터미널') && String(rf.안내).includes('읽기 전용'), roFoot);

  // 그 단추를 누르면 터미널 화면으로 돌아간다 — 쓰던 글을 밀어 넣는 일은 없다
  await js(`(() => { window.__sent = []; window.__left = false;
    window.__chat.el.querySelector('.ccv-readbtn').click(); return true })()`);
  await sleep(300);
  const back = JSON.parse((await js(`JSON.stringify({ 나감: window.__left, 보낸것: window.__sent })`)) || '{}');
  ok('터미널로 돌아갈 때 아무 글도 보내지 않는다',
    back.나감 === true && back.보낸것.length === 0, JSON.stringify(back));

  // tmux 단축키는 입력창이 없어도 그대로 통한다 (앞키 Ctrl+B 와 그다음 키 하나)
  await js(`(() => { window.__sent = []; const r = window.__chat.el; r.focus();
    r.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true }));
    r.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true }));
    return true })()`);
  await sleep(300);
  const tmuxKeys = JSON.parse((await js(`JSON.stringify(window.__sent)`)) || '[]');
  ok('Ctrl+B s 가 그대로 tmux 로 간다',
    tmuxKeys.join('') === String.fromCharCode(2) + 's',
    JSON.stringify(tmuxKeys.map((x) => x.replace(/\x02/g, '<C-b>'))));

  /* --------------------- armux 세션(✳) 의 입력창 --------------------------- */
  /*
   * 채팅에서 글을 보낼 수 있는 것은 이쪽뿐이다. 터미널에 키를 흉내 내 넣는 대신
   * 세션에 글 한 줄을 그대로 건넨다 — 잘릴 데가 없으니 중복될 데도 없다.
   */
  await js(`(() => {
    window.__msgs = [];
    window.__stopped = 0;
    window.__keys = [];
    window.__agentChat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      fixedFile: () => ${JSON.stringify(FIXTURE)},
      send: (t) => { window.__msgs.push(t); },
      interrupt: () => { window.__stopped++; },
      write: (t) => { window.__keys.push(t); },
      isReady: () => true,
      pathForFile: (f) => '/내PC/' + f.name,
      attachFiles: (paths) => { window.__uploaded = paths;
        return Promise.resolve(paths.map((x) => '/root/.armux/dropped/' + x.split('/').pop())); },
      attachClipboardImage: () => Promise.resolve({ hasImage: true, paths: ['/root/.armux/dropped/armux-paste-1.png'] }),
      onBackToTerminal: () => { window.__leftAgent = true; }
    });
    document.body.appendChild(window.__agentChat.el);
    return true })()`);
  await sleep(900);
  const agTa = `window.__agentChat.el.querySelector('.ccv-input')`;
  ok('armux 세션에는 입력창이 있다', (await js(`Boolean(${agTa})`)) === true);

  await js(`(() => { window.__msgs = []; window.__keys = []; const ta = ${agTa};
    ta.value = '안녕 클로드'; window.__agentChat.el.querySelector('.ccv-send').click(); return true })()`);
  await sleep(400);
  const one = JSON.parse((await js(`JSON.stringify({ 보낸글: window.__msgs, 키: window.__keys })`)) || '{}');
  ok('보낸 글이 한 번만, 쓴 그대로 간다',
    one.보낸글.length === 1 && one.보낸글[0] === '안녕 클로드' && one.키.length === 0, JSON.stringify(one));
  ok('보내면 입력창이 비워진다', (await js(`${agTa}.value`)) === '');

  // Enter 로도 보낸다 · 여러 줄이어도 한 덩어리 한 번
  await js(`(() => { window.__msgs = []; const ta = ${agTa};
    ta.value = '첫 줄' + String.fromCharCode(10) + '둘째 줄';
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })()`);
  await sleep(400);
  const multi = JSON.parse((await js(`JSON.stringify(window.__msgs)`)) || '[]');
  ok('여러 줄도 한 번에 한 덩어리로 간다',
    multi.length === 1 && multi[0] === '첫 줄\n둘째 줄', JSON.stringify(multi));

  // 빈 글(공백만)은 보내지 않는다
  await js(`(() => { window.__msgs = []; const ta = ${agTa}; ta.value = '   ';
    window.__agentChat.el.querySelector('.ccv-send').click(); return true })()`);
  await sleep(300);
  ok('빈 글은 보내지 않는다', (await js(`window.__msgs.length`)) === 0);
  await js(`(() => { ${agTa}.value = ''; return true })()`);

  // 멈춤은 키(Esc)가 아니라 세션에 직접 알린다
  await js(`(() => { window.__stopped = 0; window.__keys = [];
    const s = window.__agentChat.el.querySelector('.ccv-stopbtn'); s.classList.remove('hidden'); s.click();
    return true })()`);
  await sleep(200);
  const stopCall = JSON.parse((await js(`JSON.stringify({ 멈춤: window.__stopped, 키: window.__keys })`)) || '{}');
  ok('멈춤은 세션에 직접 알린다', stopCall.멈춤 === 1 && stopCall.키.length === 0, JSON.stringify(stopCall));

  /* --------------------- 파일·그림 붙여넣기 ----------------------------- */
  // 파일을 붙여넣으면 서버로 올리고 그 "서버 경로" 가 입력창에 들어간다
  await js(`(() => { const ta = ${agTa}; ta.value = ''; ta.focus();
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'shot.png', { type: 'image/png' }));
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(600);
  const pasted = await js(`JSON.stringify({ 값: ${agTa}.value, 올린것: window.__uploaded })`);
  ok('파일을 붙여넣으면 올리고 경로를 적어 준다',
    JSON.parse(pasted).값.includes('/root/.armux/dropped/shot.png') &&
      JSON.parse(pasted).올린것.join('') === '/내PC/shot.png', pasted);

  // 스크린샷(경로가 없는 그림)은 본체가 클립보드에서 읽어 올린다
  await js(`(() => { const ta = ${agTa}; ta.value = ''; ta.focus();
    const dt = new DataTransfer();
    // 파일 목록은 비어 있고 "Files" 종류만 있는 경우 (스크린샷 붙여넣기)
    Object.defineProperty(dt, 'types', { value: ['Files'] });
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(600);
  const shot = await js(`${agTa}.value`);
  ok('스크린샷을 붙여넣으면 올린 그림 경로가 들어간다',
    String(shot).includes('armux-paste-1.png'), JSON.stringify(shot));

  // 끌어다 놓아도 같다
  await js(`(() => { const r = window.__agentChat.el; const ta = ${agTa}; ta.value = '';
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'doc.pdf', { type: 'application/pdf' }));
    r.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(600);
  const dropped = await js(`${agTa}.value`);
  ok('끌어다 놓은 파일도 올리고 경로를 적어 준다', String(dropped).includes('doc.pdf'), JSON.stringify(dropped));

  // 읽기 전용 모드에 끌어다 놓으면 적을 곳이 없으니 올리지도 않는다
  await js(`(() => { window.__uploaded = null; const r = window.__chat.el;
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'nope.pdf', { type: 'application/pdf' }));
    r.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(400);
  ok('읽기 전용에는 파일을 올리지 않는다', (await js(`window.__uploaded === null`)) === true);
  await js(`(() => { window.__agentChat.dispose(); window.__agentChat.el.remove(); return true })()`);
  await sleep(200);

  // 터미널이 Claude 화면을 벗어나면 채팅도 따라 나간다 (Ctrl+B s 로 tmux 메뉴 등)
  await js(`(() => { window.__left = false; window.__agentScreen = true; return true })()`);
  await sleep(700);
  await js(`(() => { window.__agentScreen = false; return true })()`);
  await sleep(2200);
  ok('터미널이 Claude 를 벗어나면 채팅도 닫힌다', (await js(`window.__left === true`)) === true);
  // 한 번도 Claude 화면을 못 본 채팅은 함부로 닫지 않는다
  const neverSaw = await js(`(() => { window.__left2 = false;
    const c = window.ClaudeChat.create({ sessionId: () => activeLeaf().sessionId, write: () => {},
      isReady: () => true, isWaiting: () => false,
      isAgentScreen: () => false, transcript: () => '', paneKey: () => '%never',
      onBackToTerminal: () => { window.__left2 = true; } });
    document.body.appendChild(c.el); window.__never = c; return true })()`);
  await sleep(2200);
  ok('Claude 화면을 본 적 없으면 닫지 않는다', (await js(`window.__left2 === false`)) === true, String(neverSaw));
  await js(`(() => { window.__never.dispose(); window.__never.el.remove(); return true })()`);

  await js(`(() => { window.__chat.dispose(); window.__chat.el.remove(); return true })()`);
  await sleep(200);

  // 밝은 모드에서도 채팅이 밝아진다
  await js(`(() => { window.armuxLight.apply(true); return true })()`);
  await sleep(500);
  const lightBg = await js(`getComputedStyle(activeLeaf().chat.el).backgroundColor`);
  const lum = (s2) => { const m = /(\d+), (\d+), (\d+)/.exec(s2 || ''); return m ? (+m[1] + +m[2] + +m[3]) / 3 : -1; };
  ok('밝은 모드에서 채팅도 밝아진다', lum(lightBg) > 200, String(lightBg));
  await js(`(() => { window.armuxLight.apply(false); return true })()`);
  await sleep(400);

  /* ------------- 내 메시지로 건너뛰기 (↑ ↓) · 화면을 벗어나면 닫기 ------------- */
  {
    // 내 말이 여러 번 섞인 대화를 만들어 놓고 위/아래로 건너뛴다
    const JUMP = path.join(path.dirname(FIXTURE), 'jump.jsonl');
    const rows = [];
    for (let i = 1; i <= 12; i++) {
      rows.push(JSON.stringify({ type: 'user', uuid: `j-u${i}`, timestamp: new Date().toISOString(),
        message: { role: 'user', content: `내 질문 ${i}` } }));
      rows.push(JSON.stringify({ type: 'assistant', uuid: `j-a${i}`, timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: ('답 ' + i + ' ').repeat(60) }] } }));
    }
    fs.writeFileSync(JUMP, rows.join('\n') + '\n');
    await js(`(() => { const l = activeLeaf();
      l.transcriptByPane = { '%j': ${JSON.stringify(JUMP)} };
      l.probe = { panes: [{ id: '%j', visible: true, cmd: 'claude' }] };
      l.chat.refresh(); return true })()`);
    await sleep(4000);

    const jumpState = await js(`(() => { const r = activeLeaf().chat.el;
      const j = r.querySelector('.ccv-jump');
      return JSON.stringify({ 있음: Boolean(j) && !j.classList.contains('hidden'),
        내메시지: r.querySelectorAll('.ccv-msg.ccv-user').length }) })()`);
    const js0 = JSON.parse(jumpState || '{}');
    ok('내 메시지로 건너뛰는 단추가 보인다', js0.있음 === true && js0.내메시지 >= 5, jumpState);

    // 맨 아래에서 ↑ 를 누르면 바로 위의 내 메시지로
    const up = await js(`(async () => { const r = activeLeaf().chat.el, log = r.querySelector('.ccv-log');
      log.scrollTop = log.scrollHeight;
      const before = log.scrollTop;
      r.querySelectorAll('.ccv-jump-btn')[0].click();
      await new Promise(f => setTimeout(f, 80));
      const after = log.scrollTop;
      r.querySelectorAll('.ccv-jump-btn')[0].click();
      await new Promise(f => setTimeout(f, 80));
      const again = log.scrollTop;
      return JSON.stringify({ before, after, again }) })()`);
    const u = JSON.parse(up || '{}');
    ok('↑ 를 누르면 위쪽 내 메시지로 간다', u.after < u.before && u.again < u.after, up);

    // 거기서 ↓ 를 누르면 다시 아래쪽 내 메시지로
    const down = await js(`(async () => { const r = activeLeaf().chat.el, log = r.querySelector('.ccv-log');
      const before = log.scrollTop;
      r.querySelectorAll('.ccv-jump-btn')[1].click();
      await new Promise(f => setTimeout(f, 80));
      return JSON.stringify({ before, after: log.scrollTop }) })()`);
    const dn = JSON.parse(down || '{}');
    ok('↓ 를 누르면 아래쪽 내 메시지로 간다', dn.after > dn.before, down);

    // 그 자리가 정말 "내 메시지" 인가
    const landed = await js(`(() => { const r = activeLeaf().chat.el, log = r.querySelector('.ccv-log');
      const base = log.getBoundingClientRect().top - log.scrollTop;
      return [...r.querySelectorAll('.ccv-msg.ccv-user')]
        .some((e) => Math.abs((e.getBoundingClientRect().top - base) - (log.scrollTop + 12)) < 4) })()`);
    ok('멈춘 자리가 내 메시지다', landed === true, String(landed));
  }

  /* -------- 터미널이 Claude 를 벗어나면 (진짜 판정으로) 채팅이 닫힌다 -------- */
  {
    // 여기서는 흉내가 아니라 실제 paneShowsAgent 를 쓴다
    await js('paneShowsAgent = window.__realShowsAgent; true');
    await js(drawLines([RULE, '❯ ', RULE, '  ⏵⏵ auto mode on · ← for agents']));
    await sleep(700);
    await js(`(() => { if (!activeLeaf().chatOpen) toggleClaudeChat(activeLeaf()); return true })()`);
    await sleep(1500);
    ok('Claude 화면에서는 채팅이 열려 있다', (await js('activeLeaf().chatOpen')) === true);

    // 터미널이 다른 화면(셸)으로 바뀌면 따라 나가야 한다
    await js(drawLines(['$ ls -la', 'total 0', 'drwxr-xr-x  2 root root  4096 Dec 15 10:00 .']));
    await sleep(2600);
    const left = await js(`JSON.stringify({ chatOpen: activeLeaf().chatOpen,
      터미널보임: !activeLeaf().el.querySelector('.pane-term').classList.contains('hidden') })`);
    const lf = JSON.parse(left || '{}');
    ok('Claude 를 벗어나면 채팅이 저절로 닫히고 터미널로 돌아온다',
      lf.chatOpen === false && lf.터미널보임 === true, left);
    // 뒷정리 — 다음 검사를 위해 다시 흉내로
    await js('paneShowsAgent = () => true; true');
    await js(`(() => { if (!activeLeaf().chatOpen) toggleClaudeChat(activeLeaf()); return true })()`);
    await sleep(800);
  }

  // 터미널로 돌아가기
  await js(`(() => { const r = activeLeaf().chat.el; [...r.querySelectorAll('.ccv-hbtn')].find(b => b.textContent === '터미널').click(); return true })()`);
  await sleep(400);
  ok('"터미널" 버튼으로 돌아간다',
    (await js(`(() => { const l = activeLeaf(); return l.chat.el.classList.contains('hidden') && !l.el.querySelector('.pane-term').classList.contains('hidden') })()`)) === true);
  ok('돌아가면 버튼 글자가 "채팅" 으로 바뀐다', (await js(`activeLeaf()._chatBtn.textContent.includes('채팅')`)) === true);

  console.log(`\n${bad === 0 ? '모두 통과' : bad + ' 건 실패'}`);
  setTimeout(() => app.exit(bad ? 1 : 0), 200);
});
