/*
 * 판 상태 판정 회귀 시험 — `npm run test:panestate`
 *
 * 탭 앞의 스피너/초록 느낌표는 두 층으로 정해진다.
 *   아래층: 서버가 2초마다 알려 주는 관찰 결과(paneprobe) — 어느 창에서 무엇이 도는지
 *   위층 : Claude Code 훅(OSC 6789) — 폴링으로는 "생각 중" 과 "입력 대기" 가
 *          똑같이 `claude` 로만 보이므로 그 구간만 훅이 정한다
 *
 * 아래 표의 (cmd, argv, chain) 조합은 전부 실제 tmux 에서 측정해 얻은 값이다.
 * 규칙을 손볼 때 이 표가 깨지면 무엇이 어떻게 바뀌는지 먼저 확인할 것.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'armux-panestate-')));
dialog.showMessageBox = async () => ({ response: 1 });
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

//  [설명, cmd, argv, chain(자식 사슬), 훅신호, 기대값, 관찰기가 '대기'라고 못박았는지, 화면 작업중?, 훅 방금?, 보이는 창?]
const T = [
  // ── 기본 ──────────────────────────────────────────────────────────────
  ['프롬프트',                'bash',    '-bash',                   ['bash'],                  null, 'idle'],
  ['zsh 프롬프트',            'zsh',     'zsh',                     ['zsh'],                   null, 'idle'],
  ['sleep 실행',              'sleep',   'sleep 40',                ['sleep'],                 null, 'busy'],
  ['이름을 못 읽음',           '',        '',                        [],                        null, 'idle'],

  // ── REPL 과 스크립트 실행 가르기 ───────────────────────────────────────
  ['python3 REPL',           'python3', 'python3 -q',              ['python3'],               null, 'idle'],
  ['python3 -c 작업',         'python3', 'python3 -c import time',  ['python3'],               null, 'busy'],
  ['python3 스크립트',         'python3', 'python3 bt.py',           ['python3'],               null, 'busy'],
  ['python3 파이프라인',       'python3', 'grep --color=auto -a zz', ['python3'],               null, 'busy'],
  ['argv 를 못 받은 python3',  'python3', '',                        ['python3'],               null, 'busy'],
  ['node 맨몸 REPL',          'node',    'node',                    ['node'],                  null, 'idle'],
  ['node 스크립트',            'node',    'node server.js',          ['node'],                  null, 'busy'],

  // ── 전체화면 앱 · 페이저 ───────────────────────────────────────────────
  ['vim',                    'vim',     'vim',                     ['vim'],                   null, 'idle'],
  ['less 페이저',             'less',    'less /etc/services',      ['less'],                  null, 'idle'],
  ['★ git log — 자식이 페이저', 'git',    'git log',                 ['git', 'pager'],          null, 'idle'],
  ['git clone (작업)',         'git',     'git clone https://x',     ['git'],                   null, 'busy'],
  ['중첩 tmux',               'tmux',    'tmux -L inner new',       ['tmux'],                  null, 'idle'],
  ['중첩 ssh',                'ssh',     'ssh other-host',          ['ssh'],                   null, 'idle'],

  // ── 감싸 실행하는 것들(사슬로 가른다) ──────────────────────────────────
  ['★ sudo -i — 자식이 셸',    'sudo',    'sudo -i',                 ['sudo', 'sudo', 'bash'],  null, 'idle'],
  ['★ sudo sleep — 진짜 작업', 'sudo',    'sudo sleep 40',           ['sudo', 'sudo', 'sleep'], null, 'busy'],
  ['★ sudo make — 진짜 작업',  'sudo',    'sudo make -j8',           ['sudo', 'sudo', 'make'],  null, 'busy'],
  ['★ sudo -i 로 연 셸 안에서 작업', 'sudo', 'sudo -i',              ['sudo', 'sudo', 'bash', 'sleep'], null, 'busy'],
  ['★ sudo -i 셸이 다시 프롬프트로', 'sudo', 'sudo -i',              ['sudo', 'sudo', 'bash'],  null, 'idle'],
  ['nohup 작업',              'nohup',   'nohup python3 bt.py',     ['nohup', 'python3'],      null, 'busy'],
  ['su - (셸로 바뀜)',         'bash',    '-bash',                   ['bash'],                  null, 'idle'],

  // ── 자식이 셸이어도 작업인 경우 (사슬 규칙이 과하면 여기서 깨진다) ──────
  ['★ make 가 sh 로 레시피 실행', 'make', 'make -j8',                ['make', 'sh'],            null, 'busy'],
  ['★ 스크립트가 서브셸을 띄움',  'python3', 'python3 bt.py',        ['python3', 'bash'],       null, 'busy'],

  // ── 따라가기(감시) ─────────────────────────────────────────────────────
  ['tail -f 로그 감시',        'tail',    'tail -f /var/log/x',      ['tail'],                  null, 'idle'],
  ['tail 로 앞부분만',         'tail',    'tail -n 100 /var/log/x',  ['tail'],                  null, 'busy'],

  // ── 파이프라인 · 기타 작업 ─────────────────────────────────────────────
  ['파이프라인 cat|grep',      'cat',     'grep --color=auto -a zz', ['cat'],                   null, 'busy'],
  ['make',                   'make',    'make -j8',                ['make'],                  null, 'busy'],
  ['rsync',                  'rsync',   'rsync -a a b',            ['rsync'],                 null, 'busy'],

  // ── 에이전트: 훅이 주인. 화면은 켜는 쪽으로만 ──────────────────────────
  //   idle 칸 다음 두 칸: [화면에 작업 상태줄이 있나(true/false/undefined), (안 씀)], 그다음 보이는 창?
  ['claude 켜짐, 신호 없음, 화면 조용',   'claude', 'claude', ['claude'], null,    'idle',  false, false, false],
  ['★ 훅 없이 화면에 작업중 (Codex 류)',   'claude', 'claude', ['claude'], null,    'busy',  false, true,  false],
  ['훅 busy',                          'claude', 'claude', ['claude'], 'busy',  'busy',  false, false, false],
  ['★ 훅 busy 는 화면이 조용해도 유지 (거짓 완료 금지)', 'claude','claude',['claude'],'busy','busy', false, false, false],
  ['훅 idle',                          'claude', 'claude', ['claude'], 'idle',  'idle',  false, false, false],
  // screenAge: 화면에서 상태줄을 본 것이 '몇 ms 전' 인가. 훅(60초 전)보다 오래됐으면 흔적일 뿐이다
  ['★ 훅 idle 전에 본 화면 흔적은 무시',   'claude', 'claude', ['claude'], 'idle',  'idle',  false, true,  90000],
  ['★ 훅 idle 뒤에 화면이 다시 돌면 작업 중', 'claude', 'claude', ['claude'], 'idle',  'busy',  false, true,  0],
  ['훅 alert (입력·권한 대기)',           'claude', 'claude', ['claude'], 'alert', 'alert', false, false, false],
  ['★ 안 보이는 창, 관찰기가 상태줄 읽음',   'claude', 'claude', ['claude'], null,    'busy',  false, true,  false, false],
  ['★ 안 보이는 창, 훅 busy',            'claude', 'claude', ['claude'], 'busy',  'busy',  false, false, false, false],
  ['★ claude 가 자식 셸을 띄움',          'claude', 'claude', ['claude', 'bash'], 'busy', 'busy', false, false, false],
  ['★ claude 가 자식 vim 을 띄움',        'claude', 'claude', ['claude', 'vim'],  'busy', 'busy', false, false, false],
  ['codex 화면 작업중',                  'codex',  'codex',  ['codex'],  null,    'busy',  false, true,  false],
  ['codex 조용',                        'codex',  'codex',  ['codex'],  null,    'idle',  false, false, false],
  ['이름이 뭐든 훅이 있으면',              'mytool', 'mytool', ['mytool'], 'busy',  'busy',  false, false, false],
  ['★ 죽은 뒤 낡은 훅 busy (셸 프롬프트로 돌아옴)', 'bash', '-bash', ['bash'], 'busy', 'idle', false, false, false],

  // ── 세션 녹화처럼 셸을 감싸는 것 (관찰기가 안쪽 pty 까지 보고 Z 를 준다) ──
  ['★ 녹화 래퍼, 프롬프트 대기',  'script',  '',                        [],                        null,   'idle', true],
  ['★ 녹화 래퍼 + 낡은 훅 busy',  'script',  '',                        [],                        'busy', 'idle', true],
  ['★ 녹화 안에서 작업 중',       'script',  'sleep 120',               ['sleep'],                 null,   'busy'],
  ['★ 이름 모를 셸, 프롬프트 대기', 'myshell', '',                       [],                        null,   'idle', true],

  // ── 사슬을 못 받은 서버(ps 폴백)에서도 예전 규칙으로 동작해야 한다 ─────
  ['[폴백] 프롬프트',          'bash',    '-bash',                   [],                        null, 'idle'],
  ['[폴백] sudo -i',          'sudo',    'sudo -i',                 [],                        null, 'idle'],
  ['[폴백] sudo sleep',       'sudo',    'sudo sleep 40',           [],                        null, 'busy'],
  ['[폴백] git log 페이저',    'git',     '/usr/bin/pager',          [],                        null, 'idle'],
  ['[폴백] python3 REPL',     'python3', 'python3 -q',              [],                        null, 'idle'],
  ['[폴백] 작업',              'sleep',   'sleep 40',                [],                        null, 'busy']
];

app.whenReady().then(async () => {
  let bad = 0;
  try {
  await sleep(1600);
  const win = BrowserWindow.getAllWindows()[0];
  const res = await win.webContents.executeJavaScript(
    `(()=>{
    const cases = ${JSON.stringify(T)};
    const out = [];
    for (const [name, cmd, argv, chain, sig, want, idle, working, screenAge, visible] of cases) {
      const leaf = { hookByPane: Object.create(null), hookAtByPane: Object.create(null),
        paneWas: Object.create(null), screenBusyAt: 0 };
      if (sig) { leaf.hookByPane['%9'] = sig; leaf.hookAtByPane['%9'] = Date.now() - 60000; }
      const vis = visible !== false;
      // 보이는 창의 화면은 우리 xterm 이, 안 보이는 창은 관찰기(working)가 본다.
      // screenAge 는 "그 상태줄을 몇 밀리초 전에 봤나" — 훅보다 전인지 후인지를 가른다.
      if (working === true && vis) leaf.screenBusyAt = Date.now() - (screenAge || 0);
      // 표의 undefined 는 JSON 을 거치며 null 이 된다 — "모른다" 는 뜻이므로 되돌린다
      const got = classifyPane(leaf, { id: '%9', cmd, argv, chain, idle: !!idle, visible: vis,
        working: vis || working == null ? undefined : working });
      out.push([name, cmd, want, got, leaf.hookByPane['%9'] || '-']);
    }
    return out;
  })()`,
    true
  );

  console.log(`${'설명'.padEnd(30)} ${'cmd'.padEnd(9)} ${'기대'.padEnd(6)} ${'결과'.padEnd(6)} 훅잔재`);
  console.log('-'.repeat(78));
  for (const [name, cmd, want, got, left] of res) {
    const pass = want === got;
    if (!pass) bad++;
    console.log(`${pass ? '  ' : '✗ '}${name.padEnd(28)} ${cmd.padEnd(9)} ${want.padEnd(6)} ${got.padEnd(6)} ${left}`);
  }
  // 죽은 에이전트의 낡은 훅이 실제로 지워졌는지
  for (const key of ['낡은 훅']) {
    const row = res.find((r) => r[0].includes(key));
    const cleaned = row && row[4] === '-';
    if (!cleaned) bad++;
    console.log(`${cleaned ? '  ' : '✗ '}낡은 훅 상태가 지워졌다 (${key})`);
  }

  /*
   * 판 단위 판정(evaluatePanes) — 관찰 결과가 어떤 모양이든 스피너가 갇히면 안 된다.
   * "봤는데 아무것도 없다"(빈 배열)와 "아직 못 봤다"(null)를 다르게 다루는지가 핵심이다.
   */
  console.log('');
  const ev = await win.webContents.executeJavaScript(
    `(()=>{
    const mk = () => ({ id:'L', mode:'terminal', alert:false, busy:false, screenBusyAt:0, screenChangeAt:0,
      hookByPane:Object.create(null), hookAtByPane:Object.create(null), agentBusyAt:Object.create(null),
      paneWas:Object.create(null), probe:null });
    const pane = (o) => Object.assign({ win:'0', visible:true, argv:'', chain:[] }, o);
    const out = {};

    // 관찰기가 아직 말이 없다 → 방금 온 훅만으로 본다 (관찰기가 못 도는 서버에서도 살아 있게)
    let l = mk(); l.hookByPane['%1'] = 'busy'; l.hookAtByPane['%1'] = Date.now();
    evaluatePanes(l); out.noProbe = l.busy;

    // 관찰기가 "봤는데 아무것도 없다" → 스피너를 켜지 않는다. 훅 기억은 남긴다.
    l = mk(); l.hookByPane['%1'] = 'busy'; l.hookAtByPane['%1'] = Date.now();
    l.probe = { mode:'tmux', panes: [] };
    evaluatePanes(l); out.emptyBusy = l.busy; out.emptyHooks = Object.keys(l.hookByPane);

    // 창 목록이 돌아오면 없는 창의 기억은 정리된다
    l.probe = { mode:'tmux', panes: [pane({ id:'%2', cmd:'bash', argv:'-bash', chain:['bash'] })] };
    evaluatePanes(l); out.afterReal = l.busy; out.afterHooks = Object.keys(l.hookByPane);

    // Codex — 훅에 "시작" 이벤트가 없어서 생각 중은 화면으로 본다
    const codex = (o) => { const x = mk(); Object.assign(x, o);
      x.probe = { mode:'tmux', panes: [pane({ id:'%c', cmd:'codex', argv:'codex', chain:['codex'], visible: o.vis !== false })] };
      evaluatePanes(x); return x.busy; };
    out.codexQuiet   = codex({});                                   // 켜져만 있음 → 점
    out.codexWorking = codex({ screenBusyAt: Date.now() });         // 생각 중 → 스피너
    out.codexOldScreen = codex({ screenBusyAt: Date.now() - 60000 });// 오래된 화면 → 점
    // 안 보이는 창에는 우리 화면을 근거로 쓰지 않는다 (그 화면은 다른 창의 것이다)
    out.codexHidden = (() => { const x = mk();
      x.screenBusyAt = Date.now(); x.screenBusyPane = '%vis';
      return classifyPane(x, pane({ id:'%c', cmd:'codex', argv:'codex', chain:['codex'], visible:false })); })();
    /*
     * 다만 탭의 스피너는 "이 판 어딘가에서 돌고 있나" 이다. 관찰기가 잠깐 끊겨
     * 창 목록을 못 받아도, 화면에 작업 상태줄이 떠 있으면 켜져 있어야 한다.
     */
    out.probeGoneBusy = (() => { const x = mk();
      x.probe = null; x.screenBusyAt = Date.now(); evaluatePanes(x); return x.busy; })();
    out.probeGoneOld = (() => { const x = mk();
      x.probe = null; x.screenBusyAt = Date.now() - 60000; evaluatePanes(x); return x.busy; })();

    /*
     * 사용자가 겪은 버그: 한 판의 claude 안에서 다른 대화(백그라운드 작업)를 보고
     * 있으면 그 판의 훅은 예전 'idle' 에 멈춰 있다. 화면은 계속 돌고 있는데
     * 관찰기 틱마다 점 ↔ 스피너가 번갈아 뜬다. 여러 번 돌려도 흔들리지 않아야 한다.
     */
    out.flicker = (() => { const x = mk();
      x.probe = { mode:'tmux', panes: [pane({ id:'%a', cmd:'claude', argv:'claude', chain:['claude'] })] };
      x.hookByPane['%a'] = 'idle'; x.hookAtByPane['%a'] = Date.now() - 60000;
      const seen = [];
      for (let i = 0; i < 8; i++) {
        x.screenBusyAt = Date.now(); // 화면은 계속 "작업 중"
        x.screenBusyPane = '%a';
        evaluatePanes(x);
        seen.push(x.busy);
      }
      return seen.every((v) => v === true);
    })();
    // 도구를 돌리는 사이 상태줄이 한두 번 사라져도 버틴다 (3초 공백)
    out.gapHolds = (() => { const x = mk();
      x.probe = { mode:'tmux', panes: [pane({ id:'%a', cmd:'claude', argv:'claude', chain:['claude'] })] };
      x.screenBusyAt = Date.now(); x.screenBusyPane = '%a';
      evaluatePanes(x); const first = x.busy;
      x.screenBusyAt = Date.now() - 3000; // 3초째 조용
      evaluatePanes(x);
      return first === true && x.busy === true;
    })();
    // 그래도 오래 조용하면 내린다 (8초)
    out.gapEnds = (() => { const x = mk();
      x.probe = { mode:'tmux', panes: [pane({ id:'%a', cmd:'claude', argv:'claude', chain:['claude'] })] };
      x.screenBusyAt = Date.now(); x.screenBusyPane = '%a';
      evaluatePanes(x);
      x.screenBusyAt = Date.now() - 8000;
      evaluatePanes(x);
      return x.busy;
    })();
    // tmux 창을 바꾸면 앞 창에서 보던 화면 흔적이 새 창으로 새지 않는다
    out.noLeak = (() => { const x = mk();
      x.screenBusyAt = Date.now(); x.screenBusyPane = '%a'; // %a 를 보던 중이었다
      x.probe = { mode:'tmux', panes: [
        pane({ id:'%a', cmd:'claude', argv:'claude', chain:['claude'], visible:false }),
        pane({ id:'%b', cmd:'claude', argv:'claude', chain:['claude'], visible:true })
      ] };
      evaluatePanes(x);
      return { 판: x.busy, 새창: classifyPane(x, { id:'%b', cmd:'claude', argv:'claude', chain:['claude'], visible:true }) };
    })();
    let cx = mk(); cx.hookByPane['%c'] = 'alert';
    cx.probe = { mode:'tmux', panes: [pane({ id:'%c', cmd:'codex', argv:'codex', chain:['codex'] })] };
    evaluatePanes(cx); out.codexAlert = cx.alert;

    // 여러 창 중 하나만 돌아도 판 전체는 "돌고 있음"
    l = mk();
    l.probe = { mode:'tmux', panes: [
      pane({ id:'%1', cmd:'bash', argv:'-bash', chain:['bash'] }),
      pane({ id:'%2', cmd:'python3', argv:'python3 bt.py', chain:['python3'], visible:false })
    ] };
    evaluatePanes(l); out.anyBusy = l.busy;

    // 그 창이 끝나면 꺼진다
    l.probe = { mode:'tmux', panes: [
      pane({ id:'%1', cmd:'bash', argv:'-bash', chain:['bash'] }),
      pane({ id:'%2', cmd:'bash', argv:'-bash', chain:['bash'], visible:false })
    ] };
    evaluatePanes(l); out.thenIdle = l.busy;
    return out;
  })()`,
    true
  );
  // 에이전트가 작업 중이면 화면 문구 규칙("1. Yes" 등)으로 느낌표를 올리지 않는다
  const fa = await win.webContents.executeJavaScript(
    `(()=>{
    const mk=(busy)=>({ id:'F', alert:false, tail:'', lastInputAt:0, lastOutputAt:0, screenBusyAt: busy?Date.now():0,
      groupId:'x', title:'' });
    const a=mk(true);  feedAlertDetector(a, 'Here are options:\\n  1. Yes, do it\\n  2. No\\n');
    const b=mk(false); feedAlertDetector(b, 'Do you want to proceed?\\n');
    return { whileWorking:a.alert, whenIdle:b.alert };
  })()`, true);
  // 작업 상태줄 판별 — Claude 새/옛 형식, Codex, 그리고 걸리면 안 되는 줄들
  const wl = await win.webContents.executeJavaScript(
    `(()=>({
      newClaude: isAgentWorkingLine('✶ Working… (2s · ↓ 16 tokens)'),
      newClaude2: isAgentWorkingLine('✢ Working… (11s · ↓ 97 tokens)'),
      oldClaude: isAgentWorkingLine('✻ Crunching… (esc to interrupt)'),
      codex: isAgentWorkingLine('• Working (3s • esc to interrupt)'),
      done: isAgentWorkingLine('✻ Crunched for 14s · done 11:41 AM'),
      body: isAgentWorkingLine('  Sleeping for 7 seconds · 3s'),
      body2: isAgentWorkingLine('1. Yes'),
      body3: isAgentWorkingLine('the timeout is (30s) by default'),
      bullet: isAgentWorkingLine('• The default timeout (30s) is fine'),
      bullet2: isAgentWorkingLine('✻ Retry limit (5s) reached'),
      dots: isAgentWorkingLine('✻ Thinking... (12s)'),
      minutes: isAgentWorkingLine('✻ Scurrying… (3m 22s · ↓ 13.8k tokens)'),
      hours: isAgentWorkingLine('✶ Working… (1h 2m 3s · ↓ 90k tokens)'),
      codexMin: isAgentWorkingLine('• Working (2m 5s • esc to interrupt)'),
      bg: isAgentWorkingLine('     (ctrl+b ctrl+b (twice) to run in background)')
    }))()`, true);
  // ESC: 사용자가 보고 있는 창에서 ESC 를 누르면 그 창의 busy 훅만 내린다 (Stop 훅이 안 오므로)
  const esc = await win.webContents.executeJavaScript(
    `(()=>{
      const mk = () => ({ id:'E', mode:'terminal', alert:false, busy:false, screenBusyAt:0, wasThinking:false,
        hookByPane:Object.create(null), hookAtByPane:Object.create(null), paneWas:Object.create(null), probe:null });
      // tmux: 창0 이 보임, 창1 은 숨음. 둘 다 busy 훅
      const l = mk();
      l.probe = { mode:'tmux', panes:[ {id:'%v', win:'0', visible:true, cmd:'claude', argv:'claude', chain:['claude']},
                                       {id:'%h', win:'1', visible:false, cmd:'claude', argv:'claude', chain:['claude']} ] };
      l.hookByPane['%v']='busy'; l.hookByPane['%h']='busy';
      evaluatePanes(l); const before = l.busy;
      agentInterrupted(l);
      const visCleared = !l.hookByPane['%v'], hidKept = l.hookByPane['%h']==='busy', stillBusy = l.busy, alerted = l.alert;
      // 숨은 창의 훅도 idle 이면 판 전체가 대기
      l.hookByPane['%h']='idle'; evaluatePanes(l); const after = l.busy;
      // tmux 밖(direct)
      const d = mk(); d.hookByPane['#direct']='busy'; evaluatePanes(d); agentInterrupted(d);
      return { before, visCleared, hidKept, stillBusy, alerted, after, direct: d.busy, directAlert: d.alert };
    })()`, true);
  // 끝남 훅을 못 받고 남은 'busy' 는 한참 조용하면 스스로 풀려야 한다 (스피너가 영영 도는 버그)
  const stale = await win.webContents.executeJavaScript(
    `(()=>{
      const mk = () => ({ id:'S', mode:'terminal', alert:false, busy:false, screenBusyAt:0, lastOutputAt:0,
        wasThinking:false, hookByPane:Object.create(null), hookAtByPane:Object.create(null),
        paneWas:Object.create(null), probe:null });
      const OLD = Date.now() - 10 * 60 * 1000; // 10분 전
      // 훅도, 화면도, 출력도 한참 조용 → 풀린다
      const a = mk(); a.hookByPane['#direct']='busy'; a.hookAtByPane['#direct']=OLD;
      evaluatePanes(a);
      // 방금 받은 훅은 그대로 작업 중
      const b = mk(); b.hookByPane['#direct']='busy'; b.hookAtByPane['#direct']=Date.now();
      evaluatePanes(b);
      // 훅은 오래됐지만 터미널이 방금까지 뭔가 뱉고 있었다면 건드리지 않는다
      const c = mk(); c.hookByPane['#direct']='busy'; c.hookAtByPane['#direct']=OLD; c.lastOutputAt=Date.now();
      evaluatePanes(c);
      return { old: a.busy, oldHook: !!a.hookByPane['#direct'], fresh: b.busy, noisy: c.busy };
    })()`, true);
  const evChecks = [
    ['★ 오래 조용한 busy 훅은 스스로 풀린다 (스피너 멈춤)', stale.old === false && stale.oldHook === false],
    ['방금 온 busy 훅은 그대로 작업 중', stale.fresh === true],
    ['훅이 오래돼도 출력이 있으면 작업 중을 지킨다', stale.noisy === true],
    ['★ ESC 를 누르면 보이는 창의 busy 훅이 내려간다', esc.before === true && esc.visCleared],
    ['★ 안 보이는 창의 busy 는 건드리지 않는다 (판은 아직 작업 중)', esc.hidKept && esc.stillBusy],
    ['내가 끊은 것이니 느낌표는 안 올린다', esc.alerted === false],
    ['숨은 창까지 끝나면 판이 대기', esc.after === false],
    ['★ tmux 밖에서도 ESC 로 꺼진다', esc.direct === false && esc.directAlert === false],
    ['★ 요즘 Claude 상태줄 "✶ Working… (2s · …)" 을 잡는다', wl.newClaude && wl.newClaude2],
    ['옛 Claude 상태줄 "(esc to interrupt)" 도 잡는다', wl.oldClaude],
    ['Codex 상태줄도 잡는다', wl.codex],
    ['끝난 뒤 줄 "Crunched for 14s · done" 은 안 잡는다', !wl.done],
    ['본문 줄은 안 잡는다', !wl.body && !wl.body2 && !wl.body3 && !wl.bg],
    ['★ 글머리 본문 "• … (30s)" 는 안 잡는다 (Codex 메시지 앞이 •)', !wl.bullet && !wl.bullet2],
    ['"Thinking... (12s)" 처럼 점 세 개도 잡는다', wl.dots],
    ['★ 1분 넘긴 "(3m 22s" · 1시간 넘긴 "(1h 2m 3s" 도 잡는다', wl.minutes && wl.hours && wl.codexMin],
    ['★ 작업 중엔 답변 속 "1. Yes" 로 느낌표를 올리지 않는다', fa.whileWorking === false],
    ['조용할 때의 진짜 질문에는 올린다', fa.whenIdle === true],
    ['관찰기가 아직 말이 없으면 훅만으로 본다', ev.noProbe === true],
    ['★ 관찰 결과가 비면 스피너를 켜지 않는다', ev.emptyBusy === false],
    ['★ 그때 훅 기억은 남겨 둔다', ev.emptyHooks.includes('%1')],
    ['창 목록이 돌아오면 없는 창의 기억을 정리한다', ev.afterHooks.length === 0 && ev.afterReal === false],
    ['여러 창 중 하나만 돌아도 판은 돌고 있음', ev.anyBusy === true],
    ['그 창이 끝나면 꺼진다', ev.thenIdle === false],
    ['★ codex 켜져만 있으면 점', ev.codexQuiet === false],
    ['★ codex 생각 중이면 스피너 (화면으로 판단)', ev.codexWorking === true],
    ['★ 오래된 화면 흔적으로는 안 켜진다', ev.codexOldScreen === false],
    ['★ 안 보이는 창에는 화면 판단을 쓰지 않는다', ev.codexHidden === 'idle'],
    ['★ 관찰기가 끊겨도 화면에 상태줄이 보이면 스피너', ev.probeGoneBusy === true],
    ['그 화면 흔적도 오래되면 꺼진다', ev.probeGoneOld === false],
    ['★ 낡은 idle 훅 + 도는 화면 — 여러 번 봐도 스피너 (깜빡임 없음)', ev.flicker === true],
    ['★ 상태줄이 잠깐(3초) 사라져도 버틴다', ev.gapHolds === true],
    ['오래(8초) 조용하면 내린다', ev.gapEnds === false],
    ['★ 창을 바꾸면 앞 창의 화면 흔적이 안 샌다', ev.noLeak.판 === false && ev.noLeak.새창 === 'idle'],
    ['★ codex 승인 대기 → 느낌표', ev.codexAlert === true]
  ];
  for (const [name, pass] of evChecks) {
    if (!pass) bad++;
    console.log(`${pass ? '  ' : '✗ '}${name}`);
  }
  console.log(`\n${bad === 0 ? `모두 통과 (${res.length + 2 + evChecks.length}건)` : bad + ' 건 실패'}`);
  } catch (e) {
    bad++;
    console.log('EXCEPTION', e && (e.stack || e.message || e));
  }
  // 무슨 일이 있어도 끝낸다 — 안 그러면 실패가 "멈춤" 으로만 보인다
  setTimeout(() => app.exit(bad ? 1 : 0), 200);
});
