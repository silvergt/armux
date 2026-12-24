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
   * 붙어 보기 모드에서도 채팅으로 글을 보낼 수 있다.
   *
   * 다만 **화면에서 읽은 글은 보낼 글로 쓰지 않는다** — 입력칸을 비우고(Ctrl+U)
   * 쓴 글을 통째로 넣고 Enter 다. 그래서 잘린 글이 섞이거나 같은 말이 두 번
   * 올라갈 수 없다. 여기서는 진짜 셸에 받아 적어 그대로 들어가는지 본다.
   */
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, 'cat > ${path.dirname(FIXTURE)}/typed.txt\\r'); return true })()`);
  await sleep(600);
  ok('붙어 보기 모드에도 입력창과 전송 단추가 있다',
    (await js(`(() => { const r = activeLeaf().chat.el;
      return Boolean(r.querySelector('.ccv-input')) && Boolean(r.querySelector('.ccv-send')) })()`)) === true);
  await js(`(() => { const r = activeLeaf().chat.el; const ta = r.querySelector('.ccv-input');
    ta.value = '안녕 클로드'; r.querySelector('.ccv-send').click(); return true })()`);
  await sleep(800);
  await js(`(() => { api.ssh.write(activeLeaf().sessionId, '\\r\\x04'); return true })()`); // 줄 끝 + EOF
  await sleep(600);
  const typedFile = path.join(path.dirname(FIXTURE), 'typed.txt');
  const typed = fs.existsSync(typedFile) ? fs.readFileSync(typedFile, 'utf8').trim() : '(없음)';
  ok('입력창에 쓴 글이 터미널로 그대로 들어간다', typed === '안녕 클로드', JSON.stringify(typed));
  ok('보낸 뒤 입력창은 비워진다',
    (await js(`activeLeaf().chat.el.querySelector('.ccv-input').value`)) === '');
  ok('안내 글귀가 어디로 가는 글인지 알려 준다',
    String(await js(`activeLeaf().chat.el.querySelector('.ccv-input').placeholder`)).includes('이 창의 Claude'),
    JSON.stringify(await js(`activeLeaf().chat.el.querySelector('.ccv-input').placeholder`)));

  // 승인 버튼: 기다리는 중일 때만 보이고, 누르면 그 키가 터미널로 간다
  ok('평소에는 승인 줄이 숨어 있다', await js(`activeLeaf().chat.el.querySelector('.ccv-ask').classList.contains('hidden')`));
  await js(`(() => { const l = activeLeaf(); l.hookByPane['%1'] = 'alert'; l.chat.sync(); return true })()`);
  await sleep(200);
  ok('응답을 기다리면 승인 버튼이 나온다', !(await js(`activeLeaf().chat.el.querySelector('.ccv-ask').classList.contains('hidden')`)));

  /*
   * 다만 "물어본 것이 없는데" 뜨면 안 된다.
   * Claude 는 한참 놀고 있을 때도 훅으로 "네 차례다" 라고 알려 준다 — 그때 화면에는
   * 평범한 입력칸만 있다. 예전에는 그걸 보고 "1 예 / 2 아니오" 단추를 띄웠다.
   */
  await js(`(() => { const l = activeLeaf();
    l.term.write('\\r\\n' + '\\u2500'.repeat(40) + '\\r\\n\\u276f \\r\\n' + '\\u2500'.repeat(40) + '\\r\\n');
    return true })()`);
  await sleep(700);
  await js(`(() => { activeLeaf().chat.sync(); return true })()`);
  await sleep(300);
  ok('물어본 것이 없으면 승인 버튼을 띄우지 않는다',
    (await js(`activeLeaf().chat.el.querySelector('.ccv-ask').classList.contains('hidden')`)) === true,
    String(await js(`JSON.stringify({ box: agentInputBox(activeLeaf()),
      tail: bottomNonEmptyLines(activeLeaf(), 6), 묻는중: agentAsking(activeLeaf()) })`)).slice(0, 300));
  // 화면에 진짜 선택지가 뜨면 다시 보인다
  await js(`(() => { const l = activeLeaf();
    l.term.write('\\r\\n' + '\\u2500'.repeat(40) + '\\r\\n  1. Yes\\r\\n  2. No\\r\\n' + '\\u2500'.repeat(40) + '\\r\\n');
    return true })()`);
  await sleep(700);
  await js(`(() => { activeLeaf().chat.sync(); return true })()`);
  await sleep(300);
  ok('화면에 선택지가 뜨면 그 선택지로 단추를 만든다',
    (await js(`[...activeLeaf().chat.el.querySelectorAll('.ccv-askbtn')].map(b => b.textContent).join('|')`)) ===
      '1 Yes|2 No|Esc 중단',
    String(await js(`[...activeLeaf().chat.el.querySelectorAll('.ccv-askbtn')].map(b => b.textContent).join('|')`)));
  // 다시 평범한 화면으로 (아래 검사들이 이어진다)
  await js(`(() => { activeLeaf().term.write('\\u001b[2J\\u001b[H'); return true })()`);
  await sleep(700);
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
  await js(`(() => { const ta = activeLeaf().chat.el.querySelector('.ccv-input'); ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(250);
  await js(`(() => { const ta = activeLeaf().chat.el.querySelector('.ccv-input');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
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
      send: () => ({ ok: true }), tmuxKeys: true,
      isAgentScreen: () => true, transcript: () => '', paneKey: () => '%ime',
      onBackToTerminal: () => {} });
    document.body.appendChild(c.el);
    const ta = c.el.querySelector('.ccv-input'); ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'KeyS', bubbles: true, cancelable: true }));
    c.dispose(); c.el.remove();
    return JSON.stringify(sent) })()`);
  ok('한글 입력기가 켜져 있어도 tmux 앞키 다음 글자가 간다',
    JSON.parse(imeTmux || '[]').join('') === String.fromCharCode(2) + 's', String(imeTmux));

  ok('Ctrl+B 와 그다음 키가 터미널(tmux)로 간다', tk.includes('^B') && tk.includes('s'), JSON.stringify(tk));
  ok('그 키들은 입력창에 글로 적히지 않는다',
    (await js(`activeLeaf().chat.el.querySelector('.ccv-input').value`)) === '');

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

    /* --------- 손으로 누르지 않아도 위로 올리면 불러와야 한다 --------- */
    /*
     * 신고: 대화가 짧으면 위로 아무리 올려도 앞엣것이 안 불러와진다.
     * 까닭 둘.
     *   1. 바닥으로 내리는 것은 프로그램인데 "마지막 스크롤 자리" 를 안 맞춰 놔서,
     *      사람이 **처음** 위로 올린 한 번이 "내려간 것" 으로 잘못 읽혔다. 짧은 대화는
     *      그 한 번에 맨 위까지 닿아 버려 두 번째 기회가 없다.
     *   2. 내용이 화면을 못 채우면 scroll 이벤트 자체가 오지 않는다 (휠만 돈다).
     */
    const LONG = path.join(path.dirname(FIXTURE), 'long.jsonl');
    {
      const many = [];
      for (let i = 1; i <= 400; i++) {
        many.push(JSON.stringify({ type: 'user', uuid: `g-u${i}`, message: { role: 'user', content: `물음 ${i}` } }));
        many.push(JSON.stringify({ type: 'assistant', uuid: `g-a${i}`,
          message: { role: 'assistant', content: [{ type: 'text', text: `대답 ${i}` }] } }));
      }
      fs.writeFileSync(LONG, many.join('\n') + '\n');
    }

    /*
     * 따로 띄운 채팅 하나 (앞 사례의 상태를 물려받지 않게).
     * position:fixed 로 두면 offsetParent 가 null 이라 채팅이 "가려졌다" 고 보고
     * 폴링을 쉰다 — 그냥 크기만 준다.
     */
    const openChat = async (name, style) => {
      await js(`(() => { const c = window.ClaudeChat.create({
          sessionId: () => activeLeaf().sessionId,
          fixedFile: () => ${JSON.stringify(LONG)},
          send: () => ({ ok: true }), write: () => {}, isReady: () => true,
          onBackToTerminal: () => {} });
        c.el.style.cssText = ${JSON.stringify(style)};
        document.body.appendChild(c.el);
        window[${JSON.stringify(name)}] = c; return true })()`);
      await sleep(4500);
    };

    // (1) 맨 위에 한 번에 닿아도 불러온다 (방향 판정에 걸려 놓치지 않는다)
    await openChat('__topChat', 'width:900px;height:500px');
    const t1 = await js(`window.__topChat.el.querySelectorAll('.ccv-msg').length`);
    await js(`(() => { const log = window.__topChat.el.querySelector('.ccv-log');
      log.scrollTop = 0; log.dispatchEvent(new Event('scroll')); return true })()`);
    await sleep(3000);
    const t2 = await js(`window.__topChat.el.querySelectorAll('.ccv-msg').length`);
    ok('맨 위로 올리면 (한 번에 닿아도) 더 불러온다', t2 > t1, `${t1} → ${t2}`);

    /*
     * (휠로도 받는 길이 코드에 있지만 여기서는 재지 않는다 — 한 번 불러오고 나면
     *  화면이 더 이상 맨 위가 아니라 그 조건에 닿지 않는다. 그 길이 실제로 필요한
     *  상황인 "스크롤이 아예 없는 화면" 은 아래 (2) 에서 본다)
     */
    await js(`(() => { window.__topChat.dispose(); window.__topChat.el.remove(); return true })()`);

    // (2) 스크롤이 아예 생기지 않는 화면이면 스스로 채운다 (사람이 올릴 길이 없다)
    await openChat('__tallChat', 'width:900px;height:30000px');
    await sleep(3000); // 채우는 데 몇 번 더 걸린다
    const tall = JSON.parse((await js(`(() => { const r = window.__tallChat.el, log = r.querySelector('.ccv-log');
      return JSON.stringify({ 수: r.querySelectorAll('.ccv-msg').length,
        스크롤있나: log.scrollHeight > log.clientHeight + 8 }) })()`)) || '{}');
    ok('스크롤이 안 생기는 화면에서는 스스로 더 불러와 채운다',
      tall.수 > 70, JSON.stringify(tall));
    await js(`(() => { window.__tallChat.dispose(); window.__tallChat.el.remove(); return true })()`);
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
    row2('assistant', 'assistant', [{ type: 'text', text: '답변입니다' }], 'r4', { model: 'claude-opus-5-5' }),
    row2('user', 'user', '[Request interrupted by user]', 'r6'),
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
  // 판 번호는 점으로 잇는다 ("Opus 5 5" 가 아니라 "Opus 5.5")
  ok('모델 판 번호가 점으로 이어진다', rich.제목.includes('Opus 5.5'), rich.제목);
  ok('메시지에 시각이 붙는다', rich.시각 >= 1, `${rich.시각}개`);
  ok('슬래시 명령은 명령처럼 보인다', rich.명령.includes('/model'), JSON.stringify(rich.명령));
  // 멈췄을 때 claude 가 끼워 넣는 줄은 내 말풍선이 아니라 작은 소식 줄이다
  const intr = await js(`(() => { const r = activeLeaf().chat.el; return JSON.stringify({
    말풍선: [...r.querySelectorAll('.ccv-msg.ccv-user')].map(e => e.textContent).join('|'),
    소식: r.textContent.includes('여기서 멈췄습니다') }) })()`);
  const ij = JSON.parse(intr || '{}');
  ok('멈춤 표시는 내가 쓴 말로 보이지 않는다',
    ij.소식 === true && !String(ij.말풍선).includes('Request interrupted'), intr);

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

  /*
   * 선택지가 떠 있을 때 채팅으로 글을 보내면 선택이 꼬인다 — 보내지 않고 까닭을 돌려준다.
   * (판정은 지금 화면으로 한다. 훅의 "응답 대기" 는 다른 데서 답했으면 낡은 채 남는다)
   */
  const blocked = await js(`JSON.stringify(typeToPaneClaude(activeLeaf(), '보내면 안 되는 글'))`);
  ok('선택지가 떠 있으면 글을 보내지 않는다',
    JSON.parse(blocked || '{}').ok === false && String(JSON.parse(blocked).error).includes('승인'), blocked);

  // 연결이 끊긴 판에서는 보낼 수 없다고 알려 준다
  await js(`(() => { const l = activeLeaf(); l.status = 'closed'; l.chat.sync(); return true })()`);
  await sleep(300);
  const off = await js(`(() => { const r = activeLeaf().chat.el; const ta = r.querySelector('.ccv-input');
    return { 흐림: r.querySelector('.ccv-foot').classList.contains('ccv-off'),
      막힘: ta.disabled, 안내: ta.placeholder } })()`);
  ok('끊긴 판에서는 입력을 막고 이유를 적는다',
    off.흐림 && off.막힘 && off.안내.includes('연결'), JSON.stringify(off));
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

  /* -------------- 화면 조각 (어느 대화인지 맞출 때 쓰는 증거) -------------- */
  /*
   * 화면 글로 대화를 맞추려면, 보내는 조각이 기록 속 글의 한 토막이어야 한다.
   * Claude 화면의 앞머리 기호(● ⎿ ❯ │ …)는 기록에 없으므로 떼고 보낸다 —
   * 그대로 두면 거의 맞지 않아, 엉뚱한 대화가 열리거나 "기록이 없다" 고 끝났다.
   */
  await js(drawLines([
    '● 리팩터링을 끝내고 검사를 모두 돌렸습니다 (123건 통과)',
    '  ⎿  src/renderer/claudechat.js 를 고쳤습니다 · 줄 바꿈까지 확인',
    '❯ 다음은 무엇을 할까요 라고 물어봅니다 여기까지'
  ]));
  await sleep(300);
  const snips = JSON.parse((await js(`JSON.stringify(agentScreenSnippets(activeLeaf()))`)) || '[]');
  ok('화면 조각에서 앞머리 기호를 뗀다',
    snips.length >= 2 && snips.every((x) => !/^[●⎿❯│>·•\-\s]/.test(x)), JSON.stringify(snips));
  ok('뗀 뒤에도 글은 그대로 남는다',
    snips.some((x) => x.startsWith('리팩터링을 끝내고')) &&
      snips.some((x) => x.startsWith('src/renderer/claudechat.js')), JSON.stringify(snips));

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

  /* ---------------- 붙어 보기 모드의 입력창 (터미널로 보낸다) ---------------- */
  /*
   * 이 모드에서 보낸 글은 그 판의 터미널로 들어간다. 지켜야 할 것이 둘이다.
   *   1. 화면에서 읽은 글은 보낼 글로 쓰지 않는다 (잘린 글이 섞이던 길을 막았다)
   *   2. tmux 단축키는 입력창에 적히지 않고 그대로 터미널로 간다
   */
  await js(`(() => {
    window.__sent = [];
    window.__msgsT = [];
    window.__sendFailT = false;
    window.__chat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      write: (t) => { window.__sent.push(t); },
      send: (t) => { window.__msgsT.push(t);
        return window.__sendFailT ? { ok: false, error: '승인 질문이 떠 있습니다' } : { ok: true }; },
      tmuxKeys: true,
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
  const tTa = `window.__chat.el.querySelector('.ccv-input')`;

  ok('붙어 보기 모드에도 입력창이 있다', (await js(`Boolean(${tTa})`)) === true);

  // 보낸 글은 그대로 한 번만 간다 (키를 흉내 내 넣는 일은 보내는 쪽에서 한다)
  await js(`(() => { window.__msgsT = []; const ta = ${tTa};
    ta.value = '터미널로 보낼 글'; window.__chat.el.querySelector('.ccv-send').click(); return true })()`);
  await sleep(500);
  const tOne = JSON.parse((await js(`JSON.stringify(window.__msgsT)`)) || '[]');
  ok('쓴 글이 그대로 한 번만 간다',
    tOne.length === 1 && tOne[0] === '터미널로 보낼 글', JSON.stringify(tOne));
  ok('보낸 뒤 입력창이 비워진다', (await js(`${tTa}.value`)) === '');

  // 보낼 수 없는 때(승인 질문 등)에는 글을 돌려주고 까닭을 적는다
  await js(`(() => { window.__sendFailT = true; const ta = ${tTa};
    ta.value = '지금은 못 보낼 글'; window.__chat.el.querySelector('.ccv-send').click(); return true })()`);
  await sleep(500);
  const tFail = JSON.parse((await js(`(() => { const r = window.__chat.el;
    return JSON.stringify({ 값: r.querySelector('.ccv-input').value,
      알림: r.querySelector('.ccv-notice').textContent }) })()`)) || '{}');
  ok('못 보내면 글을 돌려주고 까닭을 적는다',
    tFail.값 === '지금은 못 보낼 글' && String(tFail.알림).includes('승인 질문'), JSON.stringify(tFail));
  await js(`(() => { window.__sendFailT = false; ${tTa}.value = ''; return true })()`);

  // tmux 단축키는 입력창에 적히지 않고 그대로 터미널로 간다 (앞키 + 다음 키 하나)
  await js(`(() => { window.__sent = []; const ta = ${tTa}; ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(300);
  const tmuxKeys = JSON.parse((await js(`JSON.stringify(window.__sent)`)) || '[]');
  ok('Ctrl+B s 가 그대로 tmux 로 간다',
    tmuxKeys.join('') === String.fromCharCode(2) + 's',
    JSON.stringify(tmuxKeys.map((x) => x.replace(/\x02/g, '<C-b>'))));
  ok('그 키는 입력창에 글로 남지 않는다', (await js(`${tTa}.value`)) === '');

  // "터미널" 단추로 나가도 쓰던 글을 터미널에 밀어 넣지 않는다 (채팅에 그대로 둔다)
  await js(`(() => { window.__sent = []; window.__left = false; ${tTa}.value = '쓰다 만 글';
    [...window.__chat.el.querySelectorAll('.ccv-hbtn')].find((b) => b.textContent === '터미널').click();
    return true })()`);
  await sleep(300);
  const back = JSON.parse((await js(`JSON.stringify({ 나감: window.__left, 보낸것: window.__sent,
    남은글: ${tTa}.value })`)) || '{}');
  ok('터미널로 돌아갈 때 쓰던 글을 밀어 넣지 않는다',
    back.나감 === true && back.보낸것.length === 0, JSON.stringify(back));
  ok('쓰던 글은 채팅에 그대로 남는다', back.남은글 === '쓰다 만 글', JSON.stringify(back.남은글));
  await js(`(() => { ${tTa}.value = ''; return true })()`);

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
      send: (t) => { window.__msgs.push(t);
        return window.__sendFail ? { ok: false, error: '연결 끊김' } : { ok: true }; },
      interrupt: () => { window.__stopped++; },
      write: (t) => { window.__keys.push(t); },
      isReady: () => true,
      pathForFile: (f) => '/내PC/' + f.name,
      attachFiles: (paths) => { window.__uploaded = paths;
        return Promise.resolve(paths.map((x) => '/root/.armux/dropped/' + x.split('/').pop())); },
      attachClipboardImage: () => Promise.resolve({ hasImage: true, paths: ['/root/.armux/dropped/armux-paste-1.png'] }),
      endSession: () => { window.__ended = (window.__ended || 0) + 1; return { ok: true }; },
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

  // 파일을 받을 길이 없는 채팅(attachFiles 를 안 받은 쪽)에는 올리지 않는다
  await js(`(() => { window.__uploaded = null; const r = window.__chat.el;
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'nope.pdf', { type: 'application/pdf' }));
    r.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(400);
  ok('파일 받을 길이 없으면 올리지 않는다', (await js(`window.__uploaded === null`)) === true);
  // 보내다 실패하면 쓰던 글을 돌려주고 까닭을 적는다 (조용히 사라지지 않게)
  await js(`(() => { window.__sendFail = true; window.__msgs = []; const ta = ${agTa};
    ta.value = '못 갈 글'; window.__agentChat.el.querySelector('.ccv-send').click(); return true })()`);
  await sleep(600);
  const failSend = await js(`(() => { const r = window.__agentChat.el; const n = r.querySelector('.ccv-notice');
    return JSON.stringify({
      값: r.querySelector('.ccv-input').value,
      알림: n.textContent, 알림보임: !n.classList.contains('hidden') }) })()`);
  const fs2 = JSON.parse(failSend || '{}');
  ok('못 보낸 글은 입력창에 돌아온다', fs2.값 === '못 갈 글', failSend);
  ok('왜 못 보냈는지 입력칸 위에 남긴다',
    fs2.알림보임 === true && String(fs2.알림).includes('연결 끊김'), failSend);
  // 다시 치기 시작하면 지난 알림은 치운다 (머리줄 상태와 달리 저절로 사라지지 않는다)
  await js(`(() => { const ta = ${agTa}; ta.value = '다시 쓰는 중'; ta.dispatchEvent(new Event('input')); return true })()`);
  await sleep(200);
  ok('다시 쓰기 시작하면 알림이 사라진다',
    (await js(`window.__agentChat.el.querySelector('.ccv-notice').classList.contains('hidden')`)) === true);
  await js(`(() => { window.__sendFail = false; ${agTa}.value = ''; return true })()`);

  // 입력창의 Ctrl+A(전체 선택)는 터미널로 새지 않는다 (세션 화면에는 넘길 터미널이 없다)
  await js(`(() => { window.__keys = []; const ta = ${agTa}; ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
    return true })()`);
  await sleep(200);
  ok('세션 화면에서는 Ctrl+<글자> 를 가로채지 않는다', (await js(`window.__keys.length`)) === 0);

  // 머리줄의 "세션 끝내기" — 실수로 끊지 않도록 두 번 눌러야 한다
  await js(`(() => { window.__ended = 0; const b = [...window.__agentChat.el.querySelectorAll('.ccv-hbtn')]
    .find((x) => x.textContent.includes('세션 끝내기')); b.click(); return true })()`);
  await sleep(200);
  const arm = await js(`(() => { const b = [...window.__agentChat.el.querySelectorAll('.ccv-hbtn')]
    .find((x) => x.textContent.includes('끝')); return JSON.stringify({ 글: b.textContent, 끝남: window.__ended }) })()`);
  const ar = JSON.parse(arm || '{}');
  ok('한 번 누르면 "정말 끝낼까요?" 로 물어본다', String(ar.글).includes('정말') && ar.끝남 === 0, arm);
  await js(`(() => { const b = [...window.__agentChat.el.querySelectorAll('.ccv-hbtn')]
    .find((x) => x.textContent.includes('정말')); b.click(); return true })()`);
  await sleep(300);
  ok('두 번째 누름에 세션이 끝난다', (await js(`window.__ended`)) === 1);

  await js(`(() => { window.__agentChat.dispose(); window.__agentChat.el.remove(); return true })()`);
  await sleep(200);

  /* ------------------- 승인 카드 (기록 → 카드 → 답 → 닫힘) ------------------- */
  /*
   * armux 세션이 claude 의 권한 질문을 기록에 남기면(armux/ask), 채팅은 그 자리에
   * 카드를 띄우고 단추로 답한다. 답이 서버까지 못 가면(세션이 죽었거나 끊겼으면)
   * 단추를 되살려야 한다 — claude 는 아직 기다리고 있기 때문이다.
   */
  const ASK = path.join(path.dirname(FIXTURE), 'ask.ndjson');
  const now = () => new Date().toISOString();
  const askRows = [
    { type: 'armux', event: 'started', uuid: 'k-1', timestamp: now(), session: 'sess', cwd: '/tmp' },
    { type: 'armux', event: 'ready', uuid: 'k-2', timestamp: now(), commands: ['model', 'clear'] },
    { type: 'user', uuid: 'k-3', timestamp: now(), message: { role: 'user', content: '임시 파일 좀 치워 줘' } },
    { type: 'assistant', uuid: 'k-4', timestamp: now(), message: { role: 'assistant', model: 'claude-opus-5',
      content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm -rf /tmp/armux-x', description: '임시 파일 치우기' } }] } },
    { type: 'armux', event: 'ask', uuid: 'k-5', timestamp: now(), request_id: 'rq-1', tool: 'Bash', display: 'Bash',
      description: '임시 파일 치우기', input: { command: 'rm -rf /tmp/armux-x', description: '임시 파일 치우기' },
      tool_use_id: 't1',
      suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'rm -rf /tmp/armux-x' }] }] }
  ];
  fs.writeFileSync(ASK, askRows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  await js(`(() => {
    window.__answers = [];
    window.__answerFail = true;
    window.__askChat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      fixedFile: () => ${JSON.stringify(ASK)},
      send: () => ({ ok: true }),
      interrupt: () => {},
      answer: (a) => { window.__answers.push(a);
        return window.__answerFail ? { ok: false, error: '세션이 없습니다' } : { ok: true }; },
      write: () => {},
      isReady: () => true,
      onBackToTerminal: () => {}
    });
    document.body.appendChild(window.__askChat.el);
    return true })()`);
  // 카드가 뜰 때까지 기다린다 (기록 읽기는 한두 틱 걸린다)
  for (let i = 0; i < 20; i++) {
    if (await js(`Boolean(window.__askChat.el.querySelector('.ccv-askwrap'))`)) break;
    await sleep(400);
  }
  await sleep(300);

  const cardView = await js(`(() => { const r = window.__askChat.el;
    const wrap = r.querySelector('.ccv-askwrap'); if (!wrap) return JSON.stringify({ none: true });
    const box = wrap.querySelector('.ccv-askcard');
    const log = r.querySelector('.ccv-log');
    return JSON.stringify({
      말풍선칸: wrap.classList.contains('ccv-msg'),
      제목: wrap.querySelector('.ccv-askcard-t').textContent,
      요약: wrap.querySelector('.ccv-askcard-sum').textContent,
      단추: [...wrap.querySelectorAll('.ccv-askcard-btn')].map((b) => b.textContent),
      자세히: Boolean(wrap.querySelector('.ccv-askcard-more')),
      넘침: box.getBoundingClientRect().width > log.clientWidth - 8,
      가로밀림: log.scrollWidth > log.clientWidth + 1,
      상태: r.querySelector('.ccv-state').textContent }) })()`);
  const cv = JSON.parse(cardView || '{}');
  ok('기록의 권한 질문이 승인 카드로 그려진다',
    cv.제목 && String(cv.제목).includes('Bash') && String(cv.요약).includes('rm -rf'), cardView);
  ok('카드도 다른 말풍선과 같은 칸 안에 들어간다 (테두리가 판 밖으로 나가지 않는다)',
    cv.말풍선칸 === true && cv.넘침 === false && cv.가로밀림 === false, cardView);
  // 요약에 이미 다 보인 것(Bash 의 명령 한 줄)은 같은 말을 또 접어 두지 않는다
  ok('요약에 다 보인 질문에는 "자세히" 를 붙이지 않는다', cv.자세히 === false, cardView);
  ok('답하기 전에는 "승인을 기다립니다"', String(cv.상태).includes('승인'), cardView);

  // 답이 서버까지 못 가면 단추가 되살아나야 한다 (claude 는 아직 기다리는 중)
  await js(`(() => { const w = window.__askChat.el.querySelector('.ccv-askwrap');
    [...w.querySelectorAll('.ccv-askcard-btn')][0].click(); return true })()`);
  await sleep(600);
  const failAns = await js(`(() => { const w = window.__askChat.el.querySelector('.ccv-askwrap');
    return JSON.stringify({ 단추보임: !w.querySelector('.ccv-askcard-btns').classList.contains('hidden'),
      알림: w.querySelector('.ccv-askcard-done').textContent,
      상태: window.__askChat.el.querySelector('.ccv-state').textContent }) })()`);
  const fa = JSON.parse(failAns || '{}');
  ok('답을 못 보내면 단추가 되살아난다', fa.단추보임 === true, failAns);
  ok('왜 못 보냈는지 카드에 적는다', String(fa.알림).includes('보내지 못했'), failAns);
  ok('아직 답하지 않았으므로 "승인을 기다립니다" 가 그대로다', String(fa.상태).includes('승인'), failAns);

  // 다시 누르면(이번엔 길이 열렸다) 허락이 가고 카드가 닫힌다
  await js(`(() => { window.__answerFail = false; const w = window.__askChat.el.querySelector('.ccv-askwrap');
    [...w.querySelectorAll('.ccv-askcard-btn')][1].click(); return true })()`); // "예, 다음부터 묻지 않기"
  await sleep(700);
  const okAns = await js(`(() => { const w = window.__askChat.el.querySelector('.ccv-askwrap');
    return JSON.stringify({ 단추숨김: w.querySelector('.ccv-askcard-btns').classList.contains('hidden'),
      알림: w.querySelector('.ccv-askcard-done').textContent,
      상태: window.__askChat.el.querySelector('.ccv-state').textContent,
      보낸답: window.__answers }) })()`);
  const oa = JSON.parse(okAns || '{}');
  ok('허락하면 카드가 닫히고 결과만 남는다',
    oa.단추숨김 === true && String(oa.알림).includes('허락함'), okAns);
  ok('"다음부터" 는 claude 가 준 규칙 제안을 그대로 돌려보낸다',
    (oa.보낸답 || []).length === 2 && oa.보낸답[1].always === true &&
      (oa.보낸답[1].suggestions || []).length === 1, JSON.stringify(oa.보낸답));
  ok('답하고 나면 "승인 대기" 가 사라진다', !String(oa.상태).includes('승인'), okAns);

  // 다른 창에서 답한 경우 — 기록에 answered 가 붙으면 그 카드도 스스로 닫힌다
  fs.appendFileSync(ASK, JSON.stringify({ type: 'armux', event: 'ask', uuid: 'k-6', timestamp: now(),
    request_id: 'rq-2', tool: 'Write', display: 'Write',
    input: { file_path: '/tmp/armux-y', content: '첫 줄입니다\n둘째 줄도 있습니다\n'.repeat(3) },
    suggestions: [] }) + '\n');
  for (let i = 0; i < 20; i++) {
    if ((await js(`window.__askChat.el.querySelectorAll('.ccv-askwrap').length`)) === 2) break;
    await sleep(400);
  }
  const two = await js(`window.__askChat.el.querySelectorAll('.ccv-askwrap').length`);
  ok('질문이 또 오면 카드도 또 뜬다', two === 2, String(two));
  // 글 내용처럼 요약에 안 보이는 것이 있으면 접어서 보여 준다
  const deep = await js(`(() => { const w = [...window.__askChat.el.querySelectorAll('.ccv-askwrap')].pop();
    const m = w.querySelector('.ccv-askcard-more');
    return JSON.stringify({ 자세히: Boolean(m), 안쪽: m ? m.querySelector('pre').textContent.slice(0, 40) : '' }) })()`);
  const dp = JSON.parse(deep || '{}');
  ok('요약에 없는 값(글 내용 등)은 접어서 보여 준다',
    dp.자세히 === true && String(dp.안쪽).includes('file_path'), deep);
  fs.appendFileSync(ASK, JSON.stringify({ type: 'armux', event: 'answered', uuid: 'k-7', timestamp: now(),
    request_id: 'rq-2', behavior: 'deny' }) + '\n');
  for (let i = 0; i < 20; i++) {
    const t = await js(`(() => { const w = [...window.__askChat.el.querySelectorAll('.ccv-askwrap')].pop();
      return w ? w.querySelector('.ccv-askcard-done').textContent : '' })()`);
    if (String(t).includes('거절')) break;
    await sleep(400);
  }
  const closed = await js(`(() => { const w = [...window.__askChat.el.querySelectorAll('.ccv-askwrap')].pop();
    return JSON.stringify({ 알림: w.querySelector('.ccv-askcard-done').textContent,
      단추숨김: w.querySelector('.ccv-askcard-btns').classList.contains('hidden'),
      상태: window.__askChat.el.querySelector('.ccv-state').textContent }) })()`);
  const cl = JSON.parse(closed || '{}');
  ok('다른 곳에서 답하면 이쪽 카드도 저절로 닫힌다',
    cl.단추숨김 === true && String(cl.알림).includes('거절'), closed);
  ok('남은 질문이 없으면 "승인 대기" 도 사라진다', !String(cl.상태).includes('승인'), closed);

  // 턴이 끝나면 토큰과 누적 비용을 적는다 (캐시에서 읽어 온 양은 세지 않는다)
  fs.appendFileSync(ASK, JSON.stringify({ type: 'result', uuid: 'k-8', timestamp: now(), subtype: 'success',
    stop_reason: 'end_turn', total_cost_usd: 0.0283,
    usage: { input_tokens: 120, output_tokens: 900, cache_creation_input_tokens: 1000, cache_read_input_tokens: 90000 } }) + '\n');
  for (let i = 0; i < 20; i++) {
    const t = await js(`window.__askChat.el.querySelector('.ccv-work-text').textContent`);
    if (String(t).includes('완료')) break;
    await sleep(400);
  }
  const fin = await js(`window.__askChat.el.querySelector('.ccv-work-text').textContent`);
  ok('끝난 턴에 토큰과 누적 비용을 적는다 (캐시에서 읽어 온 양은 빼고)',
    String(fin).includes('2k 토큰') && String(fin).includes('누적 $0.028'), JSON.stringify(fin));

  await js(`(() => { window.__askChat.dispose(); window.__askChat.el.remove(); return true })()`);

  /* ------------------ 갓 띄운 세션은 빈 화면이 아니라 안내를 --------------- */
  /*
   * 새 세션의 기록에는 "시작했다 · 준비됐다" 같은 소식 줄만 있다. 그릴 것이 없다고
   * 안내까지 지워 버리면 아무것도 없는 판이 뜬다 (무엇을 해야 할지 알 수 없다).
   */
  const FRESH = path.join(path.dirname(FIXTURE), 'fresh.ndjson');
  fs.writeFileSync(FRESH, [
    JSON.stringify({ type: 'armux', event: 'started', uuid: 'f-1', timestamp: now(), session: 's', cwd: '/tmp' }),
    JSON.stringify({ type: 'armux', event: 'ready', uuid: 'f-2', timestamp: now(), commands: ['model'] })
  ].join('\n') + '\n');
  await js(`(() => { window.__freshChat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      fixedFile: () => ${JSON.stringify(FRESH)},
      send: () => ({ ok: true }), write: () => {}, isReady: () => true,
      onBackToTerminal: () => {} });
    document.body.appendChild(window.__freshChat.el); return true })()`);
  for (let i = 0; i < 20; i++) {
    const t = await js(`(() => { const e = window.__freshChat.el.querySelector('.ccv-empty');
      return e ? e.textContent : '' })()`);
    if (String(t).includes('새 Claude 세션')) break;
    await sleep(400);
  }
  const fresh = await js(`(() => { const r = window.__freshChat.el;
    const e = r.querySelector('.ccv-empty');
    return JSON.stringify({ 안내: e ? e.textContent : '(없음)', 보임: Boolean(e && e.offsetParent !== null) }) })()`);
  const fr = JSON.parse(fresh || '{}');
  ok('갓 띄운 세션에는 무엇부터 할지 안내가 뜬다',
    String(fr.안내).includes('새 Claude 세션') && fr.보임 === true, fresh);
  await js(`(() => { window.__freshChat.dispose(); window.__freshChat.el.remove(); return true })()`);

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

  /* ------------------ ✳ 세션 목록의 차례 ------------------ */
  /*
   * "터미널" 로 나갔다 다시 들어오는 일이 잦다. 그때 남의 세션들 틈에서 제 것을
   * 골라내야 하면 흐름이 끊기므로, 방금 보던 세션을 맨 위에 따로 둔다.
   */
  const rows = await js(`JSON.stringify(agentMenuRows('B', [
    { session: 'A', cwd: '/root/a', at: 2 },
    { session: 'B', cwd: '/root/b', at: 1 },
    { session: 'C', cwd: '/root/c', at: 0 }
  ]).map((r) => r.kind + (r.item ? ':' + r.item.session : '')))`);
  ok('방금 보던 세션이 맨 위, 그다음이 새 세션, 나머지는 아래',
    JSON.parse(rows || '[]').join(' ') === 'last:B gap new gap open:A open:C', rows);
  const rows2 = await js(`JSON.stringify(agentMenuRows('', [{ session: 'A', cwd: '/a', at: 1 }])
    .map((r) => r.kind + (r.item ? ':' + r.item.session : '')))`);
  ok('방금 보던 것이 없으면 새 세션이 맨 위',
    JSON.parse(rows2 || '[]').join(' ') === 'new gap open:A', rows2);

  /* ------------- 머리줄 Claude 단추 — 판의 형편에 따라 세 모습 ------------- */
  /*
   * claude 가 도는 판이면 "채팅", 보는 중이면 "터미널",
   * 아무것도 없으면 "Claude" 로 armux 세션을 새로 띄운다 — 이쪽이 기본 길이다.
   */
  await js(`(() => { const l = activeLeaf();
    if (l.chatOpen) toggleClaudeChat(l);
    l.hooksActive = false; l.hookByPane = {}; l.transcriptByPane = {};
    l.probe = { panes: [{ id: '%1', visible: true, cmd: 'bash' }] };
    paneShowsAgent = () => false;
    render(); return true })()`);
  await sleep(600);
  const btn3 = await js(`(() => { const b = activeLeaf()._chatBtn;
    return JSON.stringify({ 보임: !b.classList.contains('hidden'), 글: b.textContent, 설명: b.title }) })()`);
  const b3 = JSON.parse(btn3 || '{}');
  ok('claude 가 없는 판에서는 단추가 "Claude" 가 된다',
    b3.보임 === true && String(b3.글).includes('Claude') && String(b3.설명).includes('세션'), btn3);
  await js(`(() => { window.__openedSession = 0; window.__realOpenAgent = openAgentSession;
    openAgentSession = () => { window.__openedSession += 1; };
    activeLeaf()._chatBtn.click(); return true })()`);
  await sleep(300);
  ok('그 단추는 터미널을 읽는 쪽이 아니라 armux 세션을 띄운다',
    (await js(`window.__openedSession`)) === 1 && (await js(`activeLeaf().chatOpen !== true`)) === true);
  await js(`(() => { openAgentSession = window.__realOpenAgent; return true })()`);

  console.log(`\n${bad === 0 ? '모두 통과' : bad + ' 건 실패'}`);
  setTimeout(() => app.exit(bad ? 1 : 0), 200);
});
