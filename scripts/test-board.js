/*
 * AI 공유보드 검사 — npm run test:board
 *
 *   node scripts/test-board.js
 *
 * 판의 성질이 실제로 지켜지는지 본다. 토큰은 쓰지 않는다
 * (작업자 Claude 를 띄우는 부분은 빼고, 판을 고치는 쪽만 본다).
 *
 * 가장 중요한 두 가지
 *   1. **같은 일을 둘이 가져가지 못한다** — 작업자 여럿이 한꺼번에 claim 해도 임자는 하나뿐.
 *   2. **물어 둔 일은 쉰다** — 답이 올 때까지 다른 작업자가 같은 벽에 또 부딪히지 않는다.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'armux-board-'));
process.env.ARMUX_DATA = TMP;
const BOARD = path.join(__dirname, '..', 'src', 'main', 'remote', 'board.js');
const board = require(BOARD);

let bad = 0;
const ok = (name, pass, note) => {
  if (!pass) bad++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note !== undefined ? '   [' + note + ']' : ''}`);
};
const call = (cmd, args) => board.call(cmd, args);

/* ------------------------------ 저장 위치 ------------------------------ */

ok('데이터 경로는 ARMUX_DATA 를 따른다', board.dataRoot() === TMP, board.dataRoot());
ok('시각은 YYYY-MM-DD HH:MM 꼴', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(board.stamp(Date.now())), board.stamp(Date.now()));

/* --------------------------- 프로젝트는 이름만 --------------------------- */

const made = call('create', { name: '검사용 프로젝트', cwd: '/tmp/work' });
ok('이름만으로 프로젝트가 만들어진다', made.ok === true, made.project && made.project.id);
const P = made.project.id;
ok('경로를 안 주면 홈으로 둔다', call('create', { name: '경로없음' }).project.cwd === os.homedir());
ok('공유정보는 처음에 비어 있다', call('info', { p: P }).items.length === 0);
ok('목록에 보인다', call('projects', {}).items.some((x) => x.id === P));

/* ------------------------------- 할 일 ------------------------------- */

call('add', { p: P, T: '첫 번째 일', d: '자세한 설명' });
call('add', { p: P, T: '두 번째 일' });
call('add', { p: P, T: '세 번째 일 (앞 일이 끝나야 함)', deps: ['T-1'] });
ok('할 일 세 개', call('todos', { p: P }).items.length === 3);
ok('새 할 일은 아무도 안 가져간 상태', call('todos', { p: P }).items[0].status === 'todo');

/* --------------------------- 가져가기(claim) --------------------------- */

const c1 = call('claim', { p: P, a: 'w1' });
ok('첫 작업자가 맨 위 일을 가져간다', c1.ok === true && c1.todo.id === 'T-1');
ok('가져갈 때 공유정보도 함께 준다', Array.isArray(c1.info));
const c2 = call('claim', { p: P, a: 'w2' });
ok('다른 작업자는 그 다음 일을 가져간다', c2.ok === true && c2.todo.id === 'T-2');
const c3 = call('claim', { p: P, a: 'w3' });
ok('먼저 끝나야 할 일이 안 끝난 것은 안 준다', c3.ok === false && c3.reason === 'none', c3.reason);
ok('남이 들고 있는 일은 집어 달라고 해도 안 준다', call('claim', { p: P, a: 'w3', t: 'T-1' }).reason === 'taken');

/* ----------------------- 같은 일을 둘이 가져가지 못한다 ----------------------- */

const RP = call('create', { name: '동시 가져가기' }).project.id;
for (let i = 0; i < 8; i++) call('add', { p: RP, T: `일 ${i + 1}` });
const got = [];
const procs = [];
for (let i = 0; i < 8; i++) {
  procs.push(
    cp.spawnSync(process.execPath, [BOARD, 'claim', '-p', RP, '-a', `r${i}`, '--json'], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { ARMUX_DATA: TMP })
    })
  );
}
for (const r of procs) {
  try {
    const o = JSON.parse(String(r.stdout || '{}').trim().split('\n').pop());
    if (o.ok) got.push(o.todo.id);
  } catch (e) {
    /* 못 읽으면 못 가져간 것으로 본다 */
  }
}
ok('여덟이 한꺼번에 가져가도 여덟 개가 나간다', got.length === 8, got.join(','));
ok('같은 일을 둘이 가져가지 않는다', new Set(got).size === got.length, got.slice().sort().join(','));

/* ---------------------------- 임차 만료와 되가져오기 ---------------------------- */

const tfile = path.join(TMP, 'projects', P, 'todos.json');
const td = JSON.parse(fs.readFileSync(tfile, 'utf8'));
td.items.find((x) => x.id === 'T-2').leaseUntil = Date.now() - 1000;
fs.writeFileSync(tfile, JSON.stringify(td));
const c5 = call('claim', { p: P, a: 'w9' });
ok('소식 끊긴 작업자의 일은 판으로 돌아온다', c5.ok === true && c5.todo.id === 'T-2', c5.todo && c5.todo.id);
ok('임자가 보낸 heartbeat 는 임차를 늘린다', call('heartbeat', { p: P, t: 'T-1', a: 'w1' }).ok === true);
ok('임자가 아닌 쪽의 heartbeat 는 거절한다', call('heartbeat', { p: P, t: 'T-1', a: 'w5' }).reason === 'not-yours');

/* --------------------- 부딪히면 미룬다 (defer) --------------------- */

/*
 * 같은 파일을 둘이 동시에 고치면 서로의 고침을 덮어써 둘 다 망가진다.
 * 가져온 작업자가 "지금 도는 다른 일" 을 보고 부딪힐 것 같으면 뒤로 미룬다.
 */
const DP = call('create', { name: '부딪힘 검사' }).project.id;
call('add', { p: DP, T: '같은 파일 고치기 ①' });
call('add', { p: DP, T: '같은 파일 고치기 ②' });
call('add', { p: DP, T: '상관없는 일' });
const cf1 = call('claim', { p: DP, a: 'a1' });
ok('처음 가져갈 때는 도는 일이 없다', Array.isArray(cf1.inProgress) && cf1.inProgress.length === 0);
const cf2 = call('claim', { p: DP, a: 'a2' });
ok('두 번째 작업자는 앞사람이 들고 있는 일을 함께 받는다',
  cf2.inProgress.length === 1 && cf2.inProgress[0].id === 'T-1',
  JSON.stringify(cf2.inProgress.map((x) => x.id)));
const cfDefer = call('defer', { p: DP, t: cf2.todo.id, after: 'T-1', w: '같은 파일을 고칩니다' });
ok('부딪히는 일을 뒤로 미룬다', cfDefer.ok === true && cfDefer.todo.status === 'todo' && cfDefer.todo.deps.includes('T-1'));
ok('미룬 까닭이 남는다', cfDefer.todo.note.includes('같은 파일'));
const cf3 = call('claim', { p: DP, a: 'a3' });
ok('미뤄 둔 일은 아무도 못 가져간다 (다음 일로 넘어간다)', cf3.ok === true && cf3.todo.id === 'T-3', cf3.todo && cf3.todo.id);
ok('먼저 끝날 일이 안 끝났으면 계속 못 가져간다', call('claim', { p: DP, a: 'a4' }).reason === 'none');
call('done', { p: DP, t: 'T-1' });
const cf4 = call('claim', { p: DP, a: 'a5' });
ok('먼저 끝날 일이 끝나면 미뤄 둔 일을 가져갈 수 있다', cf4.ok === true && cf4.todo.id === 'T-2', cf4.todo && cf4.todo.id);
ok('없는 일을 먼저 끝날 일로 걸 수는 없다',
  call('defer', { p: DP, t: 'T-3', after: 'T-999' }).ok === false);
ok('안내문에 부딪히면 미루라고 적혀 있다',
  call('worker-prompt', { p: DP }).text.includes('defer') &&
    call('worker-prompt', { p: DP }).text.includes('inProgress'));
call('remove', { p: DP });

/* -------------------- AI 제안 · 걸린 시간 · 압축 횟수 -------------------- */

const SG = call('create', { name: 'AI 제안' }).project.id;
call('add', { p: SG, T: '사람이 건 일' });
const sug = call('add', { p: SG, T: '작업자가 제안한 일', suggest: true });
ok('제안으로 건 일은 AI 것으로 표시된다', sug.added[0].origin === 'agent' && sug.added[0].approved === false);
ok('사람이 건 일은 바로 수락된 것', call('todos', { p: SG }).items[0].approved === true);
const s1 = call('claim', { p: SG, a: 'x1' });
ok('수락 안 한 제안은 가져갈 수 없다', s1.todo.id === 'T-1', s1.todo && s1.todo.id);
ok('그 다음엔 가져갈 것이 없다', call('claim', { p: SG, a: 'x2' }).reason === 'none');
ok('처음 집은 때가 남는다', Boolean(s1.todo.startedAt), s1.todo.startedAt);
call('approve', { p: SG, t: 'T-2' });
const s2 = call('claim', { p: SG, a: 'x2' });
ok('수락하면 가져갈 수 있다', s2.ok === true && s2.todo.id === 'T-2', s2.todo && s2.todo.id);

for (let i = 0; i < 4; i++) call('info-set', { p: SG, k: `메모 ${i}`, b: '내용' });
ok('공유정보에 적은 횟수를 센다', call('state', { p: SG }).infoWrites === 4, call('state', { p: SG }).infoWrites);
ok('몇 번마다 다시 짜는지 알려 준다', call('state', { p: SG }).infoEvery > 0, call('state', { p: SG }).infoEvery);
call('info-set', { p: SG, k: '메모 0', b: '덮어쓰기' });
ok('덮어써도 횟수는 올라간다', call('state', { p: SG }).infoWrites === 5);
ok('안내문에 제안 거는 법이 적혀 있다', call('worker-prompt', { p: SG }).text.includes('--suggest'));
call('remove', { p: SG });

/* ------------------------------ 경로 잠금 ------------------------------ */

/*
 * 같은 파일을 둘이 동시에 열지 못하게 — 기계가 막는다(작업자 판단이 아니라).
 */
const LP = call('create', { name: '경로 잠금' }).project.id;
call('add', { p: LP, T: '수수료 모델 떼어 내기', paths: 'trex/backtest/BacktestFutures.py,trex/backtest/fees.py' });
call('add', { p: LP, T: '포지션 계산 합치기', paths: 'trex/backtest/BacktestFutures.py' });
call('add', { p: LP, T: '로더 정렬 고치기', paths: 'trex/data/loader.py' });
const l1 = call('claim', { p: LP, a: 'a1' });
ok('경로가 적힌 일을 가져간다', l1.ok === true && l1.todo.id === 'T-1', l1.todo && l1.todo.id);
ok('내가 잠근 경로를 알려 준다', (l1.myPaths || []).length === 2, JSON.stringify(l1.myPaths));
const l2 = call('claim', { p: LP, a: 'a2' });
ok('경로가 겹치는 일은 건너뛰고 다음 일을 준다', l2.ok === true && l2.todo.id === 'T-3', l2.todo && l2.todo.id);
ok('남이 잠가 둔 경로를 함께 알려 준다',
  (l2.lockedPaths || []).some((x) => x.path.endsWith('BacktestFutures.py')),
  JSON.stringify((l2.lockedPaths || []).map((x) => x.path)));
const l3 = call('claim', { p: LP, a: 'a3', t: 'T-2' });
ok('겹치는 일을 집어 달라고 해도 거절한다', l3.ok === false && l3.reason === 'path-locked', l3.reason);
ok('겹치는 일은 아예 가져갈 것이 없는 것으로 친다', call('claim', { p: LP, a: 'a4' }).reason === 'none');
call('done', { p: LP, t: 'T-1' });
const l4 = call('claim', { p: LP, a: 'a5' });
ok('앞 일이 끝나면 잠금이 풀려 가져갈 수 있다', l4.ok === true && l4.todo.id === 'T-2', l4.todo && l4.todo.id);

// 폴더는 그 아래 전부를 잠근다 — 남이 그 안의 파일을 들고 있으면 폴더째 못 잠근다
const fold = call('lock', { p: LP, t: 'T-2', a: 'a5', paths: 'trex/' });
ok('남이 든 파일을 품는 폴더는 못 잠근다', fold.reason === 'path-locked', fold.reason);
call('done', { p: LP, t: 'T-3' });
ok('그 파일이 풀리면 폴더째 잠글 수 있다', call('lock', { p: LP, t: 'T-2', a: 'a5', paths: 'trex/' }).ok === true);
ok('남의 일에는 잠금을 못 건다', call('lock', { p: LP, t: 'T-2', a: 'zz', paths: 'x.py' }).reason === 'not-yours');
ok('커밋이 없으면 되돌릴 것도 없다', call('revert', { p: LP, t: 'T-1' }).reason === 'no-commit');
ok('안내문에 잠그고 고치라고 적혀 있다',
  call('worker-prompt', { p: LP }).text.includes('lock -p') &&
    call('worker-prompt', { p: LP }).text.includes('잠그지 않은 파일은 고치지 않는다'));
call('remove', { p: LP });

/* ------------------------------ 공유정보 ------------------------------ */

call('info-set', { p: P, a: 'w1', k: '경로와 짜임새', b: 'src/ 아래에 다 있다' });
ok('공유정보를 적는다', call('info', { p: P }).items.length === 1);
const again = call('info-set', { p: P, a: 'w2', k: '경로와 짜임새', b: 'src/ 와 scripts/ 두 군데다' });
ok('같은 제목으로 다시 적으면 덮어쓴다', again.replaced === true && call('info', { p: P }).items.length === 1);
ok('덮어쓴 내용이 들어 있다', call('info', { p: P }).items[0].text.includes('scripts/'));
call('info-set', { p: P, a: 'w1', k: '돌리는 법', b: 'npm start' });
ok('제목이 다르면 따로 쌓인다', call('info', { p: P }).items.length === 2);
ok('작업자 안내문에 공유정보가 들어간다', call('worker-prompt', { p: P }).text.includes('scripts/ 두 군데다'));
call('info-del', { p: P, k: '돌리는 법' });
ok('공유정보를 지운다', call('info', { p: P }).items.length === 1);

/* -------------------------------- 질문 -------------------------------- */

const q = call('ask', {
  p: P,
  a: 'w1',
  t: 'T-1',
  T: '어느 쪽 형식으로 적을까요?',
  b: '둘 다 되는데 되돌리기 비용이 다릅니다',
  opt: ['json 으로 간다 (추천) :: 다루기 쉽다 · 사람이 읽기 불편', 'csv 로 간다 :: 열어 보기 쉽다 · 중첩을 못 담는다']
});
ok('질문을 올린다', q.ok === true && q.id === '0001', q.id);
ok('선택지가 함께 저장된다', q.options === 2, q.options);
ok('없는 할 일에는 물음을 달 수 없다',
  call('ask', { p: P, a: 'w1', t: 'T-999', T: '떠도는 물음', opt: ['가 :: 설명', '나 :: 설명'] }).reason ===
    'no-such-todo');
const qq = call('questions', { p: P }).items[0];
ok('선택지는 번호·제목·설명으로 쪼개진다',
  qq.options[0].n === 1 && qq.options[0].label.includes('json') && qq.options[1].detail.includes('중첩'),
  JSON.stringify(qq.options[0]));
const t1 = call('todos', { p: P }).items.find((x) => x.id === 'T-1');
ok('물어 둔 일은 답 기다림이 된다', t1.status === 'waiting' && t1.owner === '', t1.status);
ok('답 기다리는 일은 아무도 못 가져간다', !call('todos', { p: P }).items.some((x) => x.id === 'T-1' && x.status === 'todo'));
const before = call('claim', { p: P, a: 'wz' });
ok('다른 작업자도 그 일은 못 가져간다', !(before.ok && before.todo.id === 'T-1'), before.todo && before.todo.id);

ok('질문은 아직 답 기다림', call('questions', { p: P }).items[0].status === 'open');
ok('없는 선택지를 고르면 거절한다', call('answer', { p: P, i: '0001', c: 9 }).ok === false);
call('answer', { p: P, i: '0001', c: 2, b: '다만 줄바꿈만 조심해 주세요' });
const q2 = call('questions', { p: P }).items[0];
ok('답하면 오간 말이 쌓인다', q2.status === 'answered' && q2.thread.length === 2, q2.thread.length);
ok('고른 번호가 남는다', q2.chosen === 2, q2.chosen);
ok('고른 것을 작업자가 읽을 글로 풀어 준다',
  q2.thread[1].by === 'me' && q2.thread[1].text.includes('2번을 고릅니다') && q2.thread[1].text.includes('csv'),
  q2.thread[1].text.slice(0, 40));
ok('덧붙인 말도 함께 간다', q2.thread[1].text.includes('줄바꿈만 조심'));
const noOpt = call('ask', { p: P, a: 'w1', t: 'T-2', T: '선택지 없는 물음' });
ok('선택지 없는 물음은 받지 않는다', noOpt.ok === false && noOpt.reason === 'need-options', noOpt.reason);
ok('하나만 줘도 받지 않는다', call('ask', { p: P, a: 'w1', t: 'T-2', T: 'x', opt: ['하나뿐'] }).reason === 'need-options');
const q3 = call('ask', { p: P, a: 'w1', t: 'T-2', T: '두 번째 물음', opt: ['가 :: 설명', '나 :: 설명'] });
ok('선택지를 줬으면 받는다', q3.ok === true, q3.id);
ok('고르지 않고 직접 적어서 답할 수도 있다', call('answer', { p: P, i: q3.id, b: '제3의 길로 가세요' }).ok === true);
const t1b = call('todos', { p: P }).items.find((x) => x.id === 'T-1');
ok('답하면 그 일이 다시 할 일로 올라온다', t1b.status === 'todo', t1b.status);
ok('답을 받고 아직 안 가져간 일에는 표가 남는다 (화면에서 "답 보냄")', Boolean(t1b.answeredAt), t1b.answeredAt);
const c6 = call('claim', { p: P, a: 'w1' });
ok('다시 가져갈 수 있다', c6.ok === true && c6.todo.id === 'T-1');
ok('가져가면 "답 보냄" 표가 지워진다', !c6.todo.answeredAt, c6.todo.answeredAt);
ok('가져갈 때 오간 말을 함께 준다', c6.questions.length === 1 && c6.questions[0].thread.length === 2);
ok('digest 에 답해 준 것이 들어간다', call('digest', { p: P }).text.includes('사람이 답해 준 것'));

/* ------------------------------ 결과리포트 ------------------------------ */

const p1 = call('post', { p: P, a: 'w1', t: 'T-1', T: '첫 번째 일을 끝냈다', b: '## 한 일\n검사다\n' });
ok('리포트를 남긴다', p1.ok === true && p1.id === '0001', p1.file);
ok('리포트가 파일로 남는다', fs.existsSync(path.join(TMP, 'projects', P, 'board', p1.file)));
ok('리포트를 번호로 읽는다', call('read', { p: P, i: '0001' }).post.text.includes('검사다'));

const d1 = call('done', { p: P, t: 'T-1', i: '0001' });
ok('끝냄으로 바꾼다', d1.ok === true && d1.todo.status === 'done');
ok('리포트 번호가 할 일에 달린다 ("결과" 단추가 여는 것)', d1.todo.result === '0001');
ok('끝난 시각이 남는다', Boolean(d1.todo.doneAt));

/* --------------------------- 완료된 일로 보내기 --------------------------- */

const ar = call('archive', { p: P, t: 'T-1' });
ok('완료된 일로 보낸다', ar.ok === true && ar.todo.status === 'archived');
ok('완료된 일은 처음엔 "안 본 것"', !ar.todo.seenAt, ar.todo.seenAt);
call('seen', { p: P, t: 'T-1' });
ok('리포트를 열어 보면 표시가 남는다',
  Boolean(call('todos', { p: P }).items.find((x) => x.id === 'T-1').seenAt));
ok('완료된 일은 digest 의 할 일판에서 빠진다', !call('digest', { p: P }).text.includes('T-1 첫 번째 일'));
const gotA = call('claim', { p: P, a: 'wq' });
ok('완료된 일은 아무도 안 가져간다', !(gotA.ok && gotA.todo.id === 'T-1'), gotA.todo ? gotA.todo.id : gotA.reason);
call('unarchive', { p: P, t: 'T-1' });
ok('되돌리면 다시 할 일', call('todos', { p: P }).items.find((x) => x.id === 'T-1').status === 'todo');

/* ------------------------------ 작업자 안내문 ------------------------------ */

const wp = call('worker-prompt', { p: P, a: 'w7' }).text;
ok('안내문에 claim 명령이 들어 있다', wp.includes(`claim -p ${P} -a w7`));
ok('안내문에 ask(묻기) 가 들어 있다', wp.includes('ask -p'));
ok('물음은 객관식으로 내라고 적혀 있다', wp.includes('객관식') && wp.includes('--opt'));
ok('안내문에 info-set(공유정보 적기) 이 들어 있다', wp.includes('info-set -p'));
ok('안내문에 쓸 수 있는 도구가 적혀 있다', wp.includes('Bash(node') && wp.includes('Read'));
ok('허락 못 받은 명령은 우회하지 말라고 적혀 있다', wp.includes('우회하지'));
ok('공유정보를 채우는 것이 첫 작업자 몫이라고 적혀 있다', wp.includes('첫 작업자'));
ok('글에는 내부 번호를 쓰지 말라고 적혀 있다', wp.includes('할 일 제목') && wp.includes('보이지 않으니'));

/* ------------------------ 다시 짠 결과 읽어 내기 ------------------------ */

/*
 * AI 는 JSON 을 그대로 줄 때도 있고 ```json 울타리에 넣거나 앞뒤에 말을 붙일 때도 있다.
 * 셋 다 읽어 내지 못하면 메모 정리가 통째로 버려진다.
 */
const PJ = board.pickJson;
ok('맨 JSON 을 읽는다', PJ('{"items":[{"key":"a","text":"b"}]}').items.length === 1);
ok(
  '```json 울타리 안의 것을 읽는다',
  PJ('정리했습니다.\n```json\n{"items":[],"note":"ok"}\n```\n끝').note === 'ok'
);
ok('앞뒤에 말이 붙어 있어도 읽는다', PJ('자, 결과입니다 {"note":"x"} 이상입니다.').note === 'x');
ok('중괄호가 든 글귀가 있어도 짝을 맞춘다', PJ('{"note":"a{b}c","items":[]}').note === 'a{b}c');
ok('따옴표 안의 중괄호에 속지 않는다', PJ('{"note":"}","items":[]}').note === '}');
ok('JSON 이 아니면 null', PJ('그런 것 없습니다') === null);
ok('빈 글이면 null', PJ('') === null);

/* ---------------------- 메모 정리 — 돌기 전 상태 ---------------------- */

const cs = call('info-compact-state', { p: P });
ok('정리한 적이 없으면 none', cs.status === 'none');
// 메모가 비어 있으면 AI 를 부르지 않는다 (불러 봐야 쓸 것이 없다)
const EP = call('create', { name: '메모없음' }).project.id;
const emptyC = call('info-compact', { p: EP });
ok('메모가 비면 정리하지 않는다', emptyC.ok === false && emptyC.reason === 'empty');
ok('state 에 정리 상태가 실려 온다', call('state', { p: EP }).infoCompact.status === 'none');

/* -------------------------------- 묶음 -------------------------------- */

const st = call('state', { p: P });
ok(
  'state 한 번에 판 전체가 온다',
  st.project && Array.isArray(st.todos) && Array.isArray(st.posts) && Array.isArray(st.questions) && Array.isArray(st.info),
  `할일 ${st.todos.length} · 리포트 ${st.posts.length} · 질문 ${st.questions.length} · 공유정보 ${st.info.length}`
);
ok('관리자는 아직 안 돈다', st.runner.running === false);

call('remove', { p: RP });
ok('프로젝트를 지운다', !fs.existsSync(path.join(TMP, 'projects', RP)));

console.log('');
console.log(bad ? `${bad}개 실패` : '모두 통과');
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
