/*
 * 저장해 둔 비밀번호 보기 검사 — npm run test:hostpw
 *
 *   xvfb-run -a ./node_modules/.bin/electron --no-sandbox --disable-gpu scripts/test-hostpw.js
 *
 * 오래전에 등록한 서버는 비밀번호가 기억나지 않는다. 접속 창의 "보기" 를 누르면
 * 저장해 둔 값을 보여 줘야 한다. 진짜 저장소(hosts.json · safeStorage)에 넣고
 * 창에서 눌러 본다.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, safeStorage } = require('electron');

process.env.ARMUX_NO_PROBE = '1';
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-pw-')));
dialog.showMessageBox = async () => ({ response: 1 });

/*
 * 검사 기계(리눅스 CI 등)에는 OS 키체인이 없어 safeStorage 가 꺼져 있다. 그러면
 * "저장된 값이 없다" 는 길만 밟게 되어, 정작 **꺼내 보여 주는 길**을 못 본다.
 * 그래서 키체인이 없을 때만 되돌릴 수 있는 흉내로 바꿔 둔다 — 암호화 알고리즘을
 * 검사하는 것이 아니라, 저장 → 복호화 → 화면까지 이어지는 길을 보는 검사다.
 */
let realKeychain = false;
try { realKeychain = safeStorage.isEncryptionAvailable(); } catch (e) { realKeychain = false; }
if (!realKeychain) {
  const def = (name, value) => Object.defineProperty(safeStorage, name, { value, configurable: true });
  def('isEncryptionAvailable', () => true);
  def('encryptString', (plain) => Buffer.from(`흉내:${plain}`, 'utf8'));
  def('decryptString', (buf) => {
    const t = Buffer.from(buf).toString('utf8');
    if (!t.startsWith('흉내:')) throw new Error('못 품');
    return t.slice('흉내:'.length);
  });
}

require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};

const PW = '아주-예전에-정한-비밀번호-42';

app.whenReady().then(async () => {
  await sleep(1700);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c, true).catch((e) => {
    console.log('ERR', String((e && e.message) || e).slice(0, 160));
    return null;
  });

  /*
   * 이 검사 기계에 키체인이 없으면 암호화 저장 자체가 안 된다. 그때는 "저장된 값이
   * 없다" 고 알려 주는 길만 확인한다 (그게 올바른 동작이다).
   */
  const canSave = safeStorage.isEncryptionAvailable();
  console.log(`(암호화 저장: ${canSave ? '가능' : '불가'}${realKeychain ? ' · 진짜 키체인' : ' · 흉내 키체인'})`);

  // 저장소에 하나 넣어 둔다 (사람이 접속 창에서 저장한 것과 같은 길)
  const saved = await js(`api.hosts.save(${JSON.stringify({
    name: '옛 서버', host: '10.0.0.9', port: 22, username: 'root',
    authType: 'password', savePassword: true, password: PW
  })})`);
  ok('접속 정보를 저장한다', Boolean(saved && saved.id), JSON.stringify(saved && saved.name));
  ok('비밀번호를 저장했다고 표시한다', Boolean(saved && saved.hasSavedPassword) === canSave,
    JSON.stringify(saved && saved.hasSavedPassword));
  ok('목록에는 비밀번호가 실려 나가지 않는다',
    saved && !('password' in saved) && !('passphrase' in saved), JSON.stringify(Object.keys(saved || {})));

  // 접속 창을 열고 그 항목을 고른다
  await js(`(() => { openConnectDialog({}); return true })()`);
  await sleep(700);
  await js(`(() => { selectHost(${JSON.stringify(saved.id)}); return true })()`);
  await sleep(300);

  const before = JSON.parse((await js(`(() => { const i = document.getElementById('f-password');
    const b = document.getElementById('f-password-show');
    return JSON.stringify({ 단추: Boolean(b), 글자: b ? b.textContent : '', 종류: i.type, 값: i.value,
      안내: i.placeholder }) })()`)) || '{}');
  ok('비밀번호 칸 옆에 "보기" 단추가 있다', before.단추 === true && before.글자 === '보기', JSON.stringify(before));
  ok('처음에는 가려져 있고 비어 있다', before.종류 === 'password' && before.값 === '', JSON.stringify(before));
  if (canSave) {
    ok('저장된 비밀번호가 있다고 안내한다', String(before.안내).includes('저장된'), JSON.stringify(before.안내));
  }

  // 눌러서 꺼내 본다
  await js(`(() => { document.getElementById('f-password-show').click(); return true })()`);
  await sleep(600);
  const shown = JSON.parse((await js(`(() => { const i = document.getElementById('f-password');
    const b = document.getElementById('f-password-show'); const e = document.getElementById('modal-error');
    return JSON.stringify({ 종류: i.type, 값: i.value, 글자: b.textContent,
      오류: e.classList.contains('hidden') ? '' : e.textContent }) })()`)) || '{}');

  if (canSave) {
    ok('"보기" 를 누르면 저장해 둔 비밀번호가 보인다',
      shown.값 === PW && shown.종류 === 'text', JSON.stringify(shown));
    ok('단추 글자가 "숨기기" 로 바뀐다', shown.글자 === '숨기기', JSON.stringify(shown.글자));

    // 다시 누르면 가려진다 (값은 그대로)
    await js(`(() => { document.getElementById('f-password-show').click(); return true })()`);
    await sleep(300);
    const hid = JSON.parse((await js(`(() => { const i = document.getElementById('f-password');
      const b = document.getElementById('f-password-show');
      return JSON.stringify({ 종류: i.type, 값: i.value, 글자: b.textContent }) })()`)) || '{}');
    ok('다시 누르면 가려진다', hid.종류 === 'password' && hid.글자 === '보기', JSON.stringify(hid));
    ok('가려도 값은 그대로다 (그대로 접속할 수 있게)', hid.값 === PW);

    // 다른 항목을 고르거나 창을 닫으면 가린다
    await js(`(() => { document.getElementById('f-password-show').click(); return true })()`);
    await sleep(400);
    await js(`(() => { closeDialog(); return true })()`);
    await sleep(300);
    const afterClose = JSON.parse((await js(`(() => { const i = document.getElementById('f-password');
      return JSON.stringify({ 종류: i.type, 값: i.value }) })()`)) || '{}');
    ok('창을 닫으면 다시 가리고 값도 지운다',
      afterClose.종류 === 'password' && afterClose.값 === '', JSON.stringify(afterClose));
  } else {
    ok('암호화 저장이 안 되는 기계에서는 까닭을 알려 준다',
      String(shown.오류).length > 0 && shown.값 === '', JSON.stringify(shown));
  }

  /* ---------------- 저장된 값이 없는 접속에서는 ---------------- */
  const plain = await js(`api.hosts.save(${JSON.stringify({
    name: '비번 안 쓴 서버', host: '10.0.0.10', port: 22, username: 'root',
    authType: 'password', savePassword: false, password: ''
  })})`);
  await js(`(() => { openConnectDialog({}); return true })()`);
  await sleep(600);
  await js(`(() => { selectHost(${JSON.stringify(plain.id)}); return true })()`);
  await sleep(300);
  await js(`(() => { document.getElementById('f-password-show').click(); return true })()`);
  await sleep(500);
  const none = JSON.parse((await js(`(() => { const e = document.getElementById('modal-error');
    const i = document.getElementById('f-password');
    return JSON.stringify({ 오류: e.classList.contains('hidden') ? '' : e.textContent, 값: i.value }) })()`)) || '{}');
  ok('저장된 값이 없으면 그렇다고 알려 준다',
    String(none.오류).includes('저장해 둔 비밀번호가 없습니다') && none.값 === '', JSON.stringify(none));

  // 내가 친 글자는 저장 여부와 상관없이 확인할 수 있다
  await js(`(() => { const i = document.getElementById('f-password'); i.value = '지금 치는 중';
    document.getElementById('f-password-show').click(); return true })()`);
  await sleep(300);
  ok('지금 친 글자는 저장된 값이 없어도 볼 수 있다',
    (await js(`document.getElementById('f-password').type`)) === 'text');
  await js(`(() => { closeDialog(); return true })()`);

  console.log(bad ? `${bad} 건 실패` : '모두 통과');
  setTimeout(() => app.exit(bad ? 1 : 0), 200);
});
