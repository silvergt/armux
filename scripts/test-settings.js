/*
 * 메뉴 ▸ 설정 검사 — npm run test:settings
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-settings.js
 *
 * "정보 ▸ 설정" 을 눌렀는데 아무 일도 안 일어난다는 신고가 있었다(윈도우).
 * 앱이 직접 그리는 메뉴 줄(맥을 뺀 모든 OS)에서 메뉴를 열고 항목을 실제로 눌러,
 * 설정 창이 뜨는지 · 콘솔에 오류가 나는지 본다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');

process.env.ARMUX_NO_PROBE = '1';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-set-')));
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
  const errors = [];
  win.webContents.on('console-message', (e, level, message) => {
    if (level >= 2) errors.push(String(message).slice(0, 200)); // warning·error 만
  });
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => {
    console.log('ERR', String((e && e.message) || e).slice(0, 160));
    return null;
  });

  // 메뉴 줄이 그려졌는가 (맥은 시스템 메뉴라 건너뛴다)
  const menus = JSON.parse((await js(
    `JSON.stringify([...document.querySelectorAll('#menu-buttons .menu-btn')].map((b) => b.textContent))`
  )) || '[]');
  ok('앱이 그리는 메뉴 줄이 있다', menus.length >= 4, JSON.stringify(menus));
  ok('"정보" 메뉴가 맨 앞에 있다', menus[0] === '정보', JSON.stringify(menus));

  /* ------------------------- 정보 ▸ 설정 ------------------------- */
  // 사람이 누르는 것과 같은 순서로 (mousedown → mouseup → click)
  const press = (sel, idx) => js(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(sel)})][${idx === undefined ? 0 : idx}];
    if (!el) return false;
    for (const t of ['mousedown', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
    }
    return true })()`);

  ok('"정보" 를 눌러 메뉴가 열린다',
    (await press('#menu-buttons .menu-btn', 0)) === true &&
      (await (async () => { await sleep(200);
        return js(`!document.getElementById('menu-dropdown').classList.contains('hidden')`); })()) === true);

  const items = JSON.parse((await js(
    `JSON.stringify([...document.querySelectorAll('#menu-dropdown button')].map((b) => b.textContent))`
  )) || '[]');
  ok('"설정 · 버전 · 업데이트" 가 들어 있다',
    items.some((x) => x.includes('설정')) && items.some((x) => x.includes('버전')), JSON.stringify(items));

  const setIdx = items.findIndex((x) => x.includes('설정'));
  await press('#menu-dropdown button', setIdx);
  await sleep(400);
  const shown = await js(`(() => { const s = document.getElementById('settings');
    if (!s) return JSON.stringify({ none: true });
    const r = s.getBoundingClientRect();
    const cs = getComputedStyle(s);
    return JSON.stringify({ 숨김: s.classList.contains('hidden'), display: cs.display,
      보임: r.width > 0 && r.height > 0, 메뉴닫힘: document.getElementById('menu-dropdown').classList.contains('hidden') }) })()`);
  const sh = JSON.parse(shown || '{}');
  ok('설정 창이 열린다', sh.숨김 === false && sh.보임 === true, shown);
  ok('설정을 누르면 메뉴는 닫힌다', sh.메뉴닫힘 === true, shown);
  ok('설정을 그리다 콘솔 오류가 나지 않는다', errors.length === 0, JSON.stringify(errors.slice(0, 2)));

  // 창 안의 값들이 실제로 채워졌는가 (그리다 중간에 멈추면 빈 칸으로 남는다)
  const filled = await js(`(() => { const g = (id) => document.getElementById(id);
    return JSON.stringify({ 글자크기: g('set-font-size').textContent,
      글꼴칸: Boolean(g('set-font-family')),
      스크롤백: g('set-scrollback').value,
      단축키수: document.querySelectorAll('#set-keylist .set-key-btn').length }) })()`);
  const fl = JSON.parse(filled || '{}');
  ok('설정 값이 채워져 있다',
    Number(fl.글자크기) > 0 && fl.글꼴칸 === true && Number(fl.스크롤백) > 0 && fl.단축키수 > 0, filled);

  // 닫기
  await press('#set-close');
  await sleep(300);
  ok('닫기 단추로 닫힌다',
    (await js(`document.getElementById('settings').classList.contains('hidden')`)) === true);

  /* -------- 떠 있는 것들이 "창 끌기" 영역에 먹히지 않는가 (윈도우) -------- */
  /*
   * 맨 위 두 줄(#menubar · #topbar)은 창을 잡아 옮기는 영역이다. 윈도우에서는 그 영역이
   * 마우스 입력을 통째로 가져가므로, 그 위에 덮여 뜨는 메뉴·창은 보이는데 눌리지 않는다.
   * 실제로 "정보 ▸ 설정" 이 그래서 먹지 않았다 — 첫 항목이 #topbar 띠 안에 들어간다.
   * 자식이라고 저절로 빠지지 않으므로, 덮는 쪽이 no-drag 라고 직접 말해야 한다.
   */
  const bars = JSON.parse((await js(`(() => { const m = document.getElementById('menubar').getBoundingClientRect();
    const t = document.getElementById('topbar').getBoundingClientRect();
    return JSON.stringify({ 끌기끝: Math.max(m.bottom, t.bottom) }) })()`)) || '{}');
  ok('맨 위에 창 끌기 띠가 있다', bars.끌기끝 > 30, JSON.stringify(bars));

  await press('#menu-buttons .menu-btn', 0);
  await sleep(200);
  const over = JSON.parse((await js(`(() => { const d = document.getElementById('menu-dropdown');
    const r = d.getBoundingClientRect();
    const first = d.querySelector('button').getBoundingClientRect();
    const reg = getComputedStyle(d).getPropertyValue('-webkit-app-region').trim();
    return JSON.stringify({ 띠와겹침: r.top < ${bars.끌기끝}, 첫항목: [first.top, first.bottom], 끌기: reg }) })()`)) || '{}');
  ok('메뉴는 끌기 띠 위에 겹쳐 뜬다 (그래서 no-drag 가 필요하다)', over.띠와겹침 === true, JSON.stringify(over));
  ok('메뉴가 끌기 영역에서 빠져 있다', over.끌기 === 'no-drag', JSON.stringify(over));
  await press('#menu-buttons .menu-btn', 0); // 닫기
  await sleep(150);

  // 떠 있는 창·메뉴는 모두 같은 처지다 — 하나라도 빠지면 윈도우에서 안 눌린다
  const floats = JSON.parse((await js(`(() => {
    const sels = ['#settings', '#about-backdrop', '#update-backdrop', '#help-backdrop', '#modal-backdrop', '#findbar'];
    const out = {};
    for (const s of sels) {
      const el = document.querySelector(s);
      out[s] = el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : '(없음)';
    }
    // 그때그때 만들어 띄우는 것들 (문맥 메뉴 · 팝업)
    for (const cls of ['ex-menu', 'ai-pop', 'qm-pop', 'pomo-pop']) {
      const t = document.createElement('div');
      t.className = cls;
      document.body.appendChild(t);
      out['.' + cls] = getComputedStyle(t).getPropertyValue('-webkit-app-region').trim();
      t.remove();
    }
    return JSON.stringify(out) })()`)) || '{}');
  const notFree = Object.entries(floats).filter(([, v]) => v !== 'no-drag');
  ok('떠 있는 창·메뉴가 모두 끌기 영역에서 빠져 있다', notFree.length === 0, JSON.stringify(notFree));

  /* ---------- 떠 있는 동안에는 창 끌기 자체를 끈다 (윈도우 대비) ---------- */
  /*
   * no-drag 로 빼는 것만으로는 모자랐다 — 윈도우에서는 띄운 뒤에 끌기 영역이 다시
   * 계산되지 않는 경우가 있어 메뉴가 그대로 안 눌렸다. 그래서 떠 있는 동안에는
   * 맨 위 두 줄의 끌기를 아예 끈다.
   */
  const dragState = async () => JSON.parse((await js(`(() => {
    const g = (id) => getComputedStyle(document.getElementById(id)).getPropertyValue('-webkit-app-region').trim();
    return JSON.stringify({ 표시: document.body.classList.contains('drag-off'),
      메뉴줄: g('menubar'), 탭줄: g('topbar') }) })()`)) || '{}');

  const closed = await dragState();
  ok('평소에는 맨 위 두 줄로 창을 끌 수 있다',
    closed.표시 === false && closed.메뉴줄 === 'drag' && closed.탭줄 === 'drag', JSON.stringify(closed));

  await press('#menu-buttons .menu-btn', 0);
  await sleep(300);
  const opened = await dragState();
  ok('메뉴가 떠 있으면 끌기를 끈다',
    opened.표시 === true && opened.메뉴줄 === 'no-drag' && opened.탭줄 === 'no-drag', JSON.stringify(opened));
  await press('#menu-buttons .menu-btn', 0);
  await sleep(600);
  const again = await dragState();
  ok('메뉴를 닫으면 다시 끌 수 있다', again.표시 === false && again.탭줄 === 'drag', JSON.stringify(again));

  // 설정 창이 떠 있을 때도 마찬가지다
  await js(`(() => { openSettings(); return true })()`);
  await sleep(300);
  const setOpen = await dragState();
  ok('설정 창이 떠 있어도 끌기를 끈다', setOpen.표시 === true, JSON.stringify(setOpen));
  await press('#set-close');
  await sleep(600);
  ok('설정을 닫으면 다시 끌 수 있다', (await dragState()).표시 === false);

  /* ------------- 메뉴를 거치지 않는 길: Ctrl+, (맥은 ⌘,) ------------- */
  /*
   * 떠 있는 것이 눌리지 않는 일이 또 생겨도 설정에는 닿을 수 있어야 한다.
   */
  const comma = (down) => js(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {
      key: ',', code: 'Comma', ctrlKey: ${down}, metaKey: ${down}, bubbles: true, cancelable: true })); return true })()`);
  await comma(true);
  await sleep(300);
  ok('Ctrl+, 로 설정이 열린다',
    (await js(`!document.getElementById('settings').classList.contains('hidden')`)) === true);
  await comma(true);
  await sleep(300);
  ok('한 번 더 누르면 닫힌다',
    (await js(`document.getElementById('settings').classList.contains('hidden')`)) === true);

  /* --------- 설정이 떠 있는 동안 다른 창이 그 위로 끼어들지 않는다 --------- */
  /*
   * 예전에는 설정을 열어 둔 채 Ctrl+N 을 누르면 접속 창이 설정 위에 겹쳐 떴고,
   * Esc 를 눌러도 설정은 닫히지 않았다.
   */
  const keydown = (opts) => js(`(() => { window.dispatchEvent(new KeyboardEvent('keydown',
      Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(opts)}))); return true })()`);
  await comma(true);
  await sleep(300);
  await keydown({ key: 'n', code: 'KeyN', ctrlKey: true, metaKey: true });
  await sleep(400);
  ok('설정이 떠 있으면 Ctrl+N 이 접속 창을 열지 않는다',
    (await js(`document.getElementById('modal-backdrop').classList.contains('hidden')`)) === true);
  await keydown({ key: 'Escape', code: 'Escape' });
  await sleep(300);
  ok('Esc 로 설정이 닫힌다',
    (await js(`document.getElementById('settings').classList.contains('hidden')`)) === true);

  /* ---------------- 바꿀 수 없는 키도 목록에 적혀 있다 ---------------- */
  await comma(true);
  await sleep(300);
  const fixed = JSON.parse((await js(`JSON.stringify([...document.querySelectorAll('.set-key-fixed')]
    .map((r) => [r.querySelector('.set-key-name').textContent, r.querySelector('.set-key-chip').textContent]))`)) || '[]');
  ok('단축키 목록에 "설정 열기" 가 있다', fixed.some((r) => r[0] === '설정 열기'), JSON.stringify(fixed));
  ok('표기가 Ctrl+, (맥은 ⌘,) 로 보인다',
    fixed.some((r) => r[1] === 'Ctrl+,' || r[1] === '⌘,'), JSON.stringify(fixed));
  await comma(true);
  await sleep(250);

  /* ------- 항목을 처리하다 걸리면 조용히 죽지 않고 알려 준다 ------- */
  await js(`(() => { window.__realOpenSettings = openSettings;
    openSettings = () => { throw new Error('일부러 낸 오류'); }; return true })()`);
  await press('#menu-buttons .menu-btn', 0);
  await sleep(200);
  const items3 = JSON.parse((await js(
    `JSON.stringify([...document.querySelectorAll('#menu-dropdown button')].map((b) => b.textContent))`
  )) || '[]');
  await press('#menu-dropdown button', items3.findIndex((x) => x.includes('설정')));
  await sleep(300);
  ok('처리하다 걸리면 아래줄에 까닭이 뜬다',
    String(await js(`document.getElementById('status-left').textContent`)).includes('일부러 낸 오류'),
    JSON.stringify(await js(`document.getElementById('status-left').textContent`)));
  await js(`(() => { openSettings = window.__realOpenSettings; return true })()`);

  /* ------------------- 나머지 메뉴 항목도 눌리는가 ------------------- */
  await press('#menu-buttons .menu-btn', 0);
  await sleep(200);
  const items2 = JSON.parse((await js(
    `JSON.stringify([...document.querySelectorAll('#menu-dropdown button')].map((b) => b.textContent))`
  )) || '[]');
  await press('#menu-dropdown button', items2.findIndex((x) => x.includes('버전')));
  await sleep(400);
  ok('"버전" 도 눌리면 창이 뜬다',
    (await js(`(() => { const a = document.getElementById('about-backdrop');
      return Boolean(a) && !a.classList.contains('hidden') })()`)) === true);
  await js(`(() => { const a = document.getElementById('about-backdrop');
    const x = a && a.querySelector('button'); if (x) x.click(); return true })()`);

  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  setTimeout(() => app.exit(bad ? 1 : 0), 200);
});
