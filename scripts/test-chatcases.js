/*
 * 채팅 화면 사례 점검 — npm run test:chatcases
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-chatcases.js
 *
 * 실제 대화에서 나올 수 있는 줄들을 한 파일에 모아 놓고, 하나하나 제대로 그려지는지
 * 본다. 사람 말·슬래시 명령·생각·도구 호출(셸·파일·검색·웹·하위 에이전트·할 일·MCP)·
 * 도구 결과(성공·오류·그림·긴 출력)·시스템 소식·사용량 한도·턴 끝남·세션 오류까지.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');

process.env.ARMUX_NO_PROBE = '1';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-cases-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};

const FIX = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'armux-case-')), 'out.ndjson');
const ts = () => new Date().toISOString();
const line = (o) => JSON.stringify({ timestamp: ts(), ...o });
const user = (content, uuid) => line({ type: 'user', uuid, message: { role: 'user', content } });
const asst = (content, uuid, extra) =>
  line({ type: 'assistant', uuid, message: { role: 'assistant', model: 'claude-opus-5', content, ...(extra || {}) } });
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, isErr) => ({ type: 'tool_result', tool_use_id: id, content, is_error: !!isErr });

fs.writeFileSync(
  FIX,
  [
    // 1) 사람이 쓴 글
    user('이 저장소를 살펴보고 고쳐 줘', 'c1'),
    // 2) 슬래시 명령과 그 결과
    user('<command-name>/login</command-name>\n<command-message>login</command-message>\n<command-args></command-args>', 'c2'),
    user('<local-command-stdout>Login successful</local-command-stdout>', 'c3'),
    // 2-1) 다른 세션(하위 에이전트)에서 넘어온 글 — 내가 쓴 말이 아니다
    user('Another Claude session sent a message:\n<agent-message from="ac07670f43302ef80">\n' +
      '[Subagent hand-back] 보고서입니다\n## 결과 요약\n여러 줄이 이어집니다\n</agent-message>', 'c3b'),
    // 3) 숨겨야 할 귀띔
    user('<system-reminder>이건 사람 말이 아니다</system-reminder>진짜 질문', 'c4'),
    // 4) 생각
    asst([{ type: 'thinking', thinking: '먼저 구조를 보자', signature: 'x' }], 'c5'),
    // 5) 도구들
    asst([tool('t1', 'Bash', { command: 'rg -n "classifyPane" src | head -20', description: '찾기' })], 'c6'),
    user([result('t1', 'src/renderer/renderer.js:2040: function classifyPane')], 'c7'),
    asst([tool('t2', 'Read', { file_path: '/root/armux/src/main/claudechat.js', offset: 1, limit: 40 })], 'c8'),
    user([result('t2', '   1  const fs = require("fs");')], 'c9'),
    asst([tool('t3', 'Grep', { pattern: 'agentState', path: 'src' })], 'c10'),
    user([result('t3', 'src/renderer/renderer.js:2101')], 'c11'),
    asst([tool('t4', 'WebFetch', { url: 'https://docs.anthropic.com/en/docs/claude-code/hooks', prompt: '훅 목록' })], 'c12'),
    user([result('t4', 'Hooks: UserPromptSubmit, Stop, …')], 'c13'),
    asst([tool('t5', 'WebSearch', { query: 'claude code stream-json input format' })], 'c14'),
    user([result('t5', '결과 10건')], 'c15'),
    asst([tool('t6', 'Task', { description: '테스트 전부 돌리기', subagent_type: 'general-purpose', prompt: '검사 스위트를 전부 실행하고 결과를 요약해 줘' })], 'c16'),
    // 하위 에이전트 속 대화 (본 대화에 섞이면 안 된다)
    line({ type: 'assistant', uuid: 'c17', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: '하위 에이전트 속 혼잣말' }] } }),
    user([result('t6', '12개 검사 모두 통과')], 'c18'),
    asst([tool('t7', 'TodoWrite', { todos: [
      { content: '사례 점검 검사 쓰기', status: 'completed' },
      { content: '빠진 사례 고치기', status: 'in_progress' },
      { content: '릴리스', status: 'pending' }
    ] })], 'c19'),
    user([result('t7', 'Todos updated')], 'c20'),
    asst([tool('t8', 'mcp__linear__create_issue', { title: '버그: 채팅 스크롤', team: 'armux' })], 'c21'),
    user([result('t8', 'ARM-12 생성됨')], 'c22'),
    // 6) 그림을 돌려주는 도구 결과
    asst([tool('t9', 'Read', { file_path: '/root/shot.png' })], 'c23'),
    user([result('t9', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }])], 'c24'),
    // 7) 오류로 끝난 도구
    asst([tool('t10', 'Edit', { file_path: '/etc/hosts', old_string: 'a', new_string: 'b' })], 'c25'),
    user([result('t10', '권한이 없습니다: /etc/hosts', true)], 'c26'),
    // 8) 어시스턴트 글 (마크다운)
    asst([{ type: 'text', text: '## 정리\n\n- 고쳤습니다\n- `claudechat.js` 를 손봤습니다\n\n| 항목 | 값 |\n|---|---|\n| 검사 | 통과 |' }], 'c27'),
    // 8-1) 권한 질문 — 답한 것과 아직 기다리는 것
    line({ type: 'armux', event: 'ready', uuid: 'c27a', commands: ['model', 'clear', 'resume'] }),
    asst([tool('t11', 'Bash', { command: 'rm -rf node_modules && npm ci', description: '의존성 다시 깔기' })], 'c27b'),
    line({ type: 'armux', event: 'ask', uuid: 'c27c', request_id: 'rq-a', tool: 'Bash', display: 'Bash',
      description: '의존성 다시 깔기',
      input: { command: 'rm -rf node_modules && npm ci', description: '의존성 다시 깔기' },
      tool_use_id: 't11',
      suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'rm -rf node_modules' }] }] }),
    line({ type: 'armux', event: 'answered', uuid: 'c27d', request_id: 'rq-a', behavior: 'allow', always: true }),
    user([result('t11', 'added 420 packages')], 'c27e'),
    line({ type: 'armux', event: 'ask', uuid: 'c27f', request_id: 'rq-b', tool: 'Write', display: 'Write',
      input: { file_path: '/root/armux/src/renderer/claudechat.js', content: '// 아주 긴 내용이 이어집니다\n'.repeat(6) },
      tool_use_id: 't12', suggestions: [] }),
    // 9) 스트림에만 있는 줄들
    line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796989800, rateLimitType: 'five_hour' } }),
    line({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash' } }),
    line({ type: 'result', subtype: 'success', stop_reason: 'end_turn' }),
    line({ type: 'armux', event: 'error', message: 'Invalid API key · /login 으로 다시 로그인하세요' }),
    line({ type: 'armux', event: 'exited', code: 1 })
  ].join('\n') + '\n'
);

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => {
    console.log('ERR', String((e && e.message) || e).slice(0, 160));
    return null;
  });
  await js('createLocalGroup(); true');
  await sleep(1700);
  win.setSize(1280, 900);

  await js(`(() => {
    window.__chat = window.ClaudeChat.create({
      sessionId: () => activeLeaf().sessionId,
      fixedFile: () => ${JSON.stringify(FIX)},
      send: () => ({ ok: true }), write: () => {}, isReady: () => true,
      answer: () => ({ ok: true }),
      onBackToTerminal: () => {}
    });
    const body = activeLeaf().el.querySelector('.pane-body');
    body.appendChild(window.__chat.el);
    activeLeaf().el.querySelector('.pane-term').classList.add('hidden');
    return true })()`);
  await sleep(3500);
  const R = `window.__chat.el`;
  // 사례가 많아 첫 화면에는 최근 것만 그려진다 — 끝까지 더 불러온다
  for (let i = 0; i < 6; i++) {
    const more = await js(`(() => { const b = ${R}.querySelector('.ccv-more');
      if (!b || b.classList.contains('hidden')) return false; b.click(); return true })()`);
    if (!more) break;
    await sleep(1200);
  }

  const dump = await js(`(() => { const r = ${R};
    const tools = [...r.querySelectorAll('.ccv-tool-line')].map((e) => ({
      name: (e.querySelector('.ccv-tool-name') || {}).textContent || '',
      sum: (e.querySelector('.ccv-tool-sum') || {}).textContent || '',
      icon: (e.querySelector('.ccv-tool-ico svg path, .ccv-tool-ico svg circle') || {}).tagName || ''
    }));
    return JSON.stringify({
      말풍선: [...r.querySelectorAll('.ccv-user .ccv-blocks')].map((e) => e.textContent.trim().slice(0, 30)),
      도구: tools,
      결과수: r.querySelectorAll('.ccv-result').length,
      오류결과: r.querySelectorAll('.ccv-result.ccv-err').length,
      소식: [...r.querySelectorAll('.ccv-note')].map((e) => e.textContent.trim().slice(0, 50)),
      명령칩: [...r.querySelectorAll('.ccv-cmd')].map((e) => e.textContent.trim()),
      생각보임: [...r.querySelectorAll('.ccv-think')].some((e) => getComputedStyle(e).display !== 'none'),
      본문: r.textContent
    }) })()`);
  const d = JSON.parse(dump || '{}');
  const t = (name) => (d.도구 || []).find((x) => x.name === name) || {};

  ok('사람 글은 오른쪽 말풍선으로', (d.말풍선 || []).some((x) => x.includes('이 저장소를 살펴보고')), JSON.stringify(d.말풍선));
  ok('슬래시 명령은 명령 칩으로', (d.명령칩 || []).includes('/login'), JSON.stringify(d.명령칩));
  ok('슬래시 명령은 말풍선이 아니다',
    !(d.말풍선 || []).some((x) => x.includes('/login')), JSON.stringify(d.말풍선));
  ok('그 명령의 결과도 보인다', String(d.본문).includes('Login successful'));
  ok('다른 세션에서 온 글은 내 말풍선이 아니다',
    !(d.말풍선 || []).some((x) => /Subagent|agent-message|보고서/.test(x)) &&
      (d.소식 || []).some((x) => /다른 세션에서 온 글/.test(x)),
    JSON.stringify({ 말풍선: d.말풍선, 소식: d.소식 }).slice(0, 220));
  ok('그 글도 눌러서 펼쳐 볼 수 있다',
    (await js(`[...${R}.querySelectorAll('details.ccv-note')].some((d2) => { d2.open = true;
      return (d2.querySelector('pre') || {}).textContent.includes('결과 요약'); })`)) === true);
  ok('숨겨야 할 귀띔은 빠진다', !String(d.본문).includes('이건 사람 말이 아니다') && String(d.본문).includes('진짜 질문'));
  ok('생각은 기본으로 감춘다', d.생각보임 === false);
  ok('하위 에이전트 속 대화는 섞이지 않는다', !String(d.본문).includes('하위 에이전트 속 혼잣말'));

  ok('Bash — 명령을 요약으로', (t('Bash').sum || '').includes('rg -n'), JSON.stringify(t('Bash')));
  ok('Read — 파일 경로를 요약으로', (t('Read').sum || '').includes('claudechat.js'), JSON.stringify(t('Read')));
  ok('Grep — 찾는 말을 요약으로', (t('Grep').sum || '').includes('agentState'), JSON.stringify(t('Grep')));
  ok('WebFetch — 주소를 요약으로', (t('WebFetch').sum || '').includes('docs.anthropic.com'), JSON.stringify(t('WebFetch')));
  ok('WebSearch — 검색어를 요약으로', (t('WebSearch').sum || '').includes('stream-json'), JSON.stringify(t('WebSearch')));
  ok('Task — 무엇을 시켰는지 요약으로', (t('Task').sum || '').includes('테스트 전부'), JSON.stringify(t('Task')));
  ok('TodoWrite — 할 일을 요약으로', /빠진 사례|3개|할 일/.test(t('TodoWrite').sum || ''), JSON.stringify(t('TodoWrite')));
  const mcp = (d.도구 || []).find((x) => /linear/.test(x.name));
  ok('MCP 도구는 서버·도구 이름으로', Boolean(mcp) && !/^mcp__/.test(mcp.name), JSON.stringify(mcp));

  ok('도구 결과가 줄마다 붙는다', (d.결과수 || 0) >= 8, String(d.결과수));
  ok('오류 결과는 따로 표시된다', (d.오류결과 || 0) === 1, String(d.오류결과));
  ok('그림 결과는 그림이라고 적는다', /그림|이미지/.test(String(d.본문)), '');
  ok('사용량 한도 소식이 보인다', (d.소식 || []).some((x) => /한도|사용량/.test(x)), JSON.stringify(d.소식));
  ok('세션 오류(로그인 필요)를 알려 준다',
    (d.소식 || []).some((x) => /Invalid API key|로그인/.test(x)), JSON.stringify(d.소식));
  ok('권한 승인이 필요하면 알려 준다',
    (d.소식 || []).some((x) => /권한 승인/.test(x)), JSON.stringify(d.소식));
  ok('세션이 끝난 것도 알려 준다', (d.소식 || []).some((x) => /끝났/.test(x)), JSON.stringify(d.소식));
  ok('마크다운(표·목록)이 그려진다',
    (await js(`${R}.querySelectorAll('.ccv-md table.md-table').length`)) >= 1 &&
      (await js(`${R}.querySelectorAll('.ccv-md ul li').length`)) >= 2);

  /* ------------------------- 권한 승인 카드 사례 ------------------------- */
  const cards = await js(`(() => { const r = ${R};
    const list = [...r.querySelectorAll('.ccv-askwrap')].map((w) => ({
      제목: (w.querySelector('.ccv-askcard-t') || {}).textContent || '',
      요약: (w.querySelector('.ccv-askcard-sum') || {}).textContent || '',
      단추: [...w.querySelectorAll('.ccv-askcard-btn')].map((b) => b.textContent),
      끝남: (w.querySelector('.ccv-askcard-done') || {}).textContent || '',
      단추숨김: (w.querySelector('.ccv-askcard-btns') || { classList: { contains: () => true } })
        .classList.contains('hidden')
    }));
    return JSON.stringify(list) })()`);
  const cs = JSON.parse(cards || '[]');
  ok('권한 질문이 승인 카드로 그려진다', cs.length === 2, cards);
  ok('이미 답한 질문은 결과만 남는다',
    Boolean(cs[0]) && cs[0].단추숨김 === true && /허락함/.test(cs[0].끝남), cards);
  ok('아직 기다리는 질문은 단추가 살아 있다',
    Boolean(cs[1]) && cs[1].단추숨김 === false && cs[1].단추.length >= 2, cards);
  ok('규칙 제안이 없으면 "다음부터" 단추도 없다',
    Boolean(cs[1]) && !cs[1].단추.some((b) => /다음부터/.test(b)), JSON.stringify(cs[1] && cs[1].단추));

  // 작업 중 · 완료 · 중단 — 스트림 쪽 상태
  const states = await js(`(() => { const r = ${R};
    return JSON.stringify({ 끝남: r.querySelector('.ccv-work').classList.contains('hidden') ||
      r.querySelector('.ccv-work').classList.contains('ccv-done') }) })()`);
  ok('턴이 끝난 뒤에는 작업 중이 아니다', JSON.parse(states || '{}').끝남 === true, states);

  // 화면 밖으로 새는 것이 없어야 한다
  const over = await js(`(() => { const log = ${R}.querySelector('.ccv-log');
    const lb = log.getBoundingClientRect(); const bad = [];
    for (const e of log.querySelectorAll('*')) {
      let scrolls = false;
      for (let p = e.parentElement; p && p !== log; p = p.parentElement) {
        const st = getComputedStyle(p);
        if (/(auto|scroll)/.test(st.overflowX) || /(auto|scroll)/.test(st.overflow)) { scrolls = true; break; }
      }
      if (scrolls) continue;
      const b = e.getBoundingClientRect();
      if (b.width && (b.right > lb.right + 1 || b.left < lb.left - 1)) bad.push(e.className || e.tagName);
    }
    return JSON.stringify({ 가로스크롤: log.scrollWidth > log.clientWidth + 1, 넘친것: bad.slice(0, 4) }) })()`);
  ok('어느 사례에서도 글이 칸 밖으로 새지 않는다',
    JSON.parse(over).가로스크롤 === false && JSON.parse(over).넘친것.length === 0, over);

  if (process.env.ARMUX_SHOT) {
    const shot = async (name, scroll) => {
      await js(`(() => { const l = ${R}.querySelector('.ccv-log'); l.scrollTop = ${scroll}; return true })()`);
      await sleep(400);
      fs.writeFileSync(path.join(process.env.ARMUX_SHOT, name), (await win.webContents.capturePage()).toPNG());
    };
    await shot('cases-top.png', 0);
    await shot('cases-mid.png', 700);
    await shot('cases-bottom.png', 99999);
    // 밝은 모드도 한 장 (색을 토큰으로만 쓰는지 눈으로 확인하려고)
    await js(`(() => { window.armuxLight.apply(true); return true })()`);
    await sleep(600);
    await shot('cases-light.png', 99999);
    await js(`(() => { window.armuxLight.apply(false); return true })()`);
  }

  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  app.exit(bad ? 1 : 0);
});
