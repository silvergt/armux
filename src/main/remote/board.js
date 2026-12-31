#!/usr/bin/env node
'use strict';
/*
 * armux AI 공유보드 — 서버의 ~/.armux/board.js 로 설치된다.
 *
 * 무엇인가
 * --------
 * 한 서버 위에서 여러 Claude 가 **같은 판을 보며** 일하게 하는 장치다.
 * 사람은 armux 의 "AI공유보드" 판에서 프로젝트를 하나 만들고(이름만 적는다),
 * 해야 할 일을 적어 둔다. 서버에서 도는 작업자(Claude)들이 그 목록을 보고
 * **스스로 하나씩 가져가** 일한다.
 *
 * 판은 네 칸으로 나뉜다
 * --------------------
 *   할 일      아직 아무도 안 가져간 일 · 답을 기다리는 일 · 막힌 일 · 끝나고 확인을 기다리는 일
 *   진행중      지금 누군가 들고 있는 일
 *   완료된 일   사람이 확인하고 보관으로 보낸 일
 *   결과리포트  일 하나가 끝날 때마다 남기는 보고 (사람이 읽는 글)
 *   질문        작업자가 사람에게 묻는 것 — 오간 말이 그대로 쌓인다
 *   공유정보    작업자들끼리 보는 메모 (이 프로젝트가 무엇인지, 경로, 돌리는 법, 규칙 …)
 *
 * 왜 이렇게 하나
 * -------------
 * 처음부터 사람이 프로젝트 설명을 길게 적게 하면 시작이 무겁다. 그래서 **이름만**
 * 받고, 나머지는 작업자가 일하면서 알아낸 것을 **공유정보**에 쌓게 한다. 두 번째
 * 작업자부터는 그 메모를 먼저 읽고 시작하므로 같은 길을 두 번 헤매지 않는다.
 * 애매한 것은 혼자 정하지 말고 **질문**으로 올리고 다음 일로 넘어간다.
 *
 * 같은 일을 둘이 하지 않게 — 일을 가져갈 때(claim) 짧은 임차(lease)가 걸린다.
 * 들고 간 작업자가 죽으면 임차가 끝나 그 일은 다시 "할 일" 로 돌아온다.
 *
 * 저장 위치 (OS 마다 정해 둔 한 곳만 쓴다 — 그때그때 바꾸지 않는다)
 *   리눅스  : $XDG_DATA_HOME/armux  (없으면 ~/.local/share/armux)
 *   맥      : ~/Library/Application Support/armux
 *   윈도우  : %APPDATA%\armux       (없으면 ~/AppData/Roaming/armux)
 *   (검사용으로 ARMUX_DATA 환경변수를 주면 그 경로를 쓴다)
 *
 * 폴더 모양
 *   <데이터>/projects/<프로젝트id>/
 *     project.json     이름 · 작업 경로 · 작업자 수 · 열어 준 도구
 *     todos.json       할 일
 *     info.json        공유정보 (작업자들이 쌓는 메모)
 *     questions.json   작업자가 사람에게 묻는 것과 그 답
 *     board/           결과리포트 (0001-result-….md + index.json)
 *     agents/          작업자 기록과 로그
 *     runner.json      일감 나눠 주는 관리자 상태
 *
 * 쓰는 법
 *   node board.js help
 *   armux 앱은 이 파일을 require 해서 call(cmd, args) 하나로 부른다.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const HOME = os.homedir();

/* ------------------------------- 경로 정하기 ------------------------------- */

function dataRoot() {
  if (process.env.ARMUX_DATA) return process.env.ARMUX_DATA;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'armux');
  }
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Application Support', 'armux');
  return path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'armux');
}

const ROOT = () => path.join(dataRoot(), 'projects');
const projectDir = (pid) => path.join(ROOT(), String(pid));
const BOARD_PATH = path.join(HOME, '.armux', 'board.js'); // 작업자에게 알려 줄 이 파일의 자리

/* -------------------------------- 작은 도구 -------------------------------- */

const now = () => Date.now();
const iso = (ms) => new Date(ms || now()).toISOString();

/** 사람이 읽는 시각 — YYYY-MM-DD HH:MM (앱도 이 꼴로 적는다) */
function stamp(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

/** 쓰다 만 파일이 남지 않게 임시 파일에 쓰고 옮긴다 */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 동기 대기 (잠금을 기다릴 때만 쓴다) */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/**
 * 프로젝트 하나를 통째로 잠그고 고친다.
 *
 * 왜 필요한가: 작업자 여럿이 같은 순간에 `claim` 을 하면 todos.json 을 서로 덮어써
 * 같은 일을 둘이 들고 가 버린다. 폴더 만들기(mkdir)는 있으면 실패하는 원자적
 * 연산이라 파일 잠금으로 쓰기에 알맞다 — 리눅스·맥·윈도우 모두에서 같게 동작한다.
 * 들고 있던 쪽이 죽어 잠금이 남으면 15초 뒤 깨고 들어간다.
 */
function withLock(pid, fn) {
  const dir = path.join(projectDir(pid), '.lock');
  fs.mkdirSync(projectDir(pid), { recursive: true });
  const started = now();
  for (;;) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = Infinity;
      try {
        age = now() - fs.statSync(dir).mtimeMs;
      } catch (e2) {
        age = Infinity; // 그 사이에 풀렸다 — 다시 해 본다
      }
      if (age > 15000) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (e3) {
          /* 다른 쪽이 먼저 치웠으면 그만 */
        }
        continue;
      }
      if (now() - started > 12000) throw new Error('보드가 잠겨 있습니다 (잠시 뒤 다시 해 주세요)');
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      /* 이미 깨졌으면 그만 */
    }
  }
}

/** 파일 이름에 쓸 수 있게 다듬기 */
function slug(s, max) {
  const t = String(s || '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (t || 'x').slice(0, max || 40);
}

const pad4 = (n) => String(n).padStart(4, '0');

/* --------------------------------- 상수 --------------------------------- */

/*
 * 할 일의 상태
 *   todo     아직 아무도 안 가져감
 *   doing    누군가 들고 있음 (임차 중)
 *   waiting  작업자가 사람에게 물어 두고 답을 기다림
 *   blocked  작업자 힘으로 못 함 (권한 · 막힘)
 *   done     끝남 — 사람이 확인하기를 기다림
 *   archived 사람이 확인하고 완료된 일로 보냄
 */
const STATUS = ['todo', 'doing', 'waiting', 'blocked', 'done', 'archived'];
const KINDS = ['result', 'finding', 'decision', 'note'];

const LEASE_MS = 15 * 60 * 1000; // 가져간 일을 쥐고 있을 수 있는 기본 시간

/*
 * 작업자에게 기본으로 열어 주는 도구.
 *
 * 작업자에게는 물어볼 사람이 그 자리에 없다. 그렇다고 모든 것을 열어 주면
 * (권한 검사를 끄면) 사람이 보지 않는 사이에 무엇이든 하게 된다 — 라이브로
 * 돌아가는 서버에서는 특히 안 될 일이다. 그래서 **허용 목록**을 쓴다.
 * 여기 없는 것이 필요하면 작업자는 질문을 올리고 그 일을 막힘으로 둔다.
 */
const BASE_ALLOW = [
  'Read',
  'Glob',
  'Grep',
  'Edit',
  'Write',
  'NotebookEdit',
  'TodoWrite',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(grep:*)',
  'Bash(rg:*)',
  'Bash(find:*)',
  'Bash(node --check:*)'
];

/* ------------------------------ 읽고 쓰기 ------------------------------ */

const projectFile = (pid) => path.join(projectDir(pid), 'project.json');

function readProject(pid) {
  const p = readJson(projectFile(pid), null);
  if (!p) throw new Error(`그런 프로젝트가 없습니다: ${pid}`);
  return p;
}

function readTodos(pid) {
  return readJson(path.join(projectDir(pid), 'todos.json'), { seq: 0, rev: 0, items: [] });
}
function writeTodos(pid, t) {
  t.rev = (t.rev || 0) + 1;
  t.at = now();
  writeJson(path.join(projectDir(pid), 'todos.json'), t);
  return t;
}

function readInfo(pid) {
  return readJson(path.join(projectDir(pid), 'info.json'), { seq: 0, rev: 0, items: [] });
}
function writeInfoFile(pid, v) {
  v.rev = (v.rev || 0) + 1;
  writeJson(path.join(projectDir(pid), 'info.json'), v);
  return v;
}

function readQuestions(pid) {
  return readJson(path.join(projectDir(pid), 'questions.json'), { seq: 0, rev: 0, items: [] });
}
function writeQuestions(pid, q) {
  q.rev = (q.rev || 0) + 1;
  writeJson(path.join(projectDir(pid), 'questions.json'), q);
  return q;
}

function readIndex(pid) {
  return readJson(path.join(projectDir(pid), 'board', 'index.json'), { seq: 0, posts: [] });
}
function writeIndex(pid, idx) {
  writeJson(path.join(projectDir(pid), 'board', 'index.json'), idx);
  return idx;
}

/* ------------------------------ 프로젝트 ------------------------------ */

function tally(items) {
  const c = { todo: 0, doing: 0, waiting: 0, blocked: 0, done: 0, archived: 0 };
  for (const it of items || []) c[it.status] = (c[it.status] || 0) + 1;
  return c;
}

/** 프로젝트 목록 (최근에 손댄 것이 위로) */
function projects() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(ROOT());
  } catch (e) {
    dirs = [];
  }
  const items = [];
  for (const id of dirs) {
    const p = readJson(projectFile(id), null);
    if (!p) continue;
    const t = readTodos(id);
    const q = readQuestions(id);
    items.push({
      id,
      name: p.name || id,
      cwd: p.cwd || '',
      updatedAt: p.updatedAt || p.createdAt || 0,
      createdAt: p.createdAt || 0,
      counts: tally(t.items),
      total: t.items.length,
      asking: q.items.filter((x) => x.status === 'open').length,
      running: runnerState(id).running
    });
  }
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { ok: true, root: ROOT(), items };
}

/**
 * 새 프로젝트 — **이름만** 있으면 된다.
 *
 * 작업 경로를 안 주면 홈으로 둔다. 이 프로젝트가 무엇이고 어느 경로에 무엇이
 * 있는지는 작업자가 첫 일을 하면서 알아내 공유정보에 적는다.
 */
function createProject(a) {
  const name = String(a.name || '').trim();
  if (!name) throw new Error('프로젝트 이름이 필요합니다');
  const cwd = String(a.cwd || '').trim() || HOME;
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${slug(name, 24)}`;
  let id = base;
  let i = 2;
  while (fs.existsSync(projectDir(id))) id = `${base}-${i++}`;

  fs.mkdirSync(path.join(projectDir(id), 'board'), { recursive: true });
  fs.mkdirSync(path.join(projectDir(id), 'agents'), { recursive: true });

  const proj = {
    id,
    name,
    cwd,
    maxAgents: Number(a.maxAgents) || 2, // 동시에 돌릴 작업자 수
    editMode: a.editMode === 'ask' ? 'ask' : 'edits', // edits: 파일 고치기는 스스로
    lockPaths: a.lockPaths === false ? false : true, // 같은 파일을 둘이 열지 못하게
    commitPerTask: a.commitPerTask === true, // 일이 끝날 때 커밋 하나 (되돌리기용)
    allowExtra: Array.isArray(a.allowExtra) ? a.allowExtra.map(String) : [], // 사람이 더 열어 준 도구
    model: String(a.model || ''),
    createdAt: now(),
    updatedAt: now()
  };
  writeJson(projectFile(id), proj);
  writeTodos(id, { seq: 0, rev: 0, items: [] });
  writeInfoFile(id, { seq: 0, rev: 0, items: [] });
  writeQuestions(id, { seq: 0, rev: 0, items: [] });
  writeIndex(id, { seq: 0, posts: [] });
  return { ok: true, project: proj };
}

function touch(pid) {
  const proj = readProject(pid);
  proj.updatedAt = now();
  writeJson(projectFile(pid), proj);
}

function updateProject(a) {
  const pid = a.p || a.project;
  return withLock(pid, () => {
    const proj = readProject(pid);
    for (const k of ['name', 'cwd', 'model']) if (a[k] !== undefined) proj[k] = String(a[k]);
    if (a.allowExtra !== undefined) {
      proj.allowExtra = Array.isArray(a.allowExtra) ? a.allowExtra.map(String).filter(Boolean) : [];
    }
    if (a.maxAgents !== undefined) proj.maxAgents = Math.max(1, Math.min(8, Number(a.maxAgents) || 1));
    if (a.editMode !== undefined) proj.editMode = a.editMode === 'ask' ? 'ask' : 'edits';
    if (a.lockPaths !== undefined) proj.lockPaths = Boolean(a.lockPaths);
    if (a.commitPerTask !== undefined) proj.commitPerTask = Boolean(a.commitPerTask);
    proj.updatedAt = now();
    writeJson(projectFile(pid), proj);
    return { ok: true, project: proj };
  });
}

function removeProject(a) {
  const pid = a.p || a.project;
  if (!fs.existsSync(projectFile(pid))) throw new Error('그런 프로젝트가 없습니다');
  stopRunner({ p: pid });
  fs.rmSync(projectDir(pid), { recursive: true, force: true });
  return { ok: true, removed: pid };
}

/* -------------------------------- 할 일 -------------------------------- */

function todos(a) {
  const pid = a.p || a.project;
  const t = readTodos(pid);
  return { ok: true, rev: t.rev || 0, items: t.items, counts: tally(t.items) };
}

function findTodo(t, id) {
  return t.items.find((x) => x.id === String(id));
}

function addTodo(a) {
  const pid = a.p || a.project;
  return withLock(pid, () => {
    const t = readTodos(pid);
    const made = [];
    const titles = Array.isArray(a.titles) ? a.titles : [a.title || a.T];
    for (const raw of titles) {
      const title = String(raw || '').trim();
      if (!title) continue;
      t.seq = (t.seq || 0) + 1;
      made.push({
        id: `T-${t.seq}`, // 안에서만 쓰는 번호 (화면에는 보이지 않는다)
        title,
        detail: String(a.detail || a.d || ''),
        status: 'todo',
        owner: '', // 지금 들고 있는 작업자
        leaseUntil: 0, // 그 임차가 끝나는 시각
        deps: Array.isArray(a.deps) ? a.deps.map(String) : [], // 먼저 끝나야 하는 일
        paths: splitPaths(a.paths), // 이 일이 건드릴 경로 — 겹치면 둘이 동시에 못 가져간다
        baseRef: '', // 가져갈 때의 git 커밋 (바뀐 것을 재는 기준)
        commit: '', // 끝날 때 남긴 커밋 (되돌리기용)
        diffstat: '', // 무엇이 몇 줄 바뀌었나
        posts: [], // 이 일에 달린 결과리포트 번호
        result: '', // 결과리포트 번호 (목록 오른쪽 "결과" 단추가 여는 것)
        questions: [], // 이 일에서 올라간 질문 번호
        answeredAt: 0, // 사람 답을 받고 아직 아무도 안 가져간 상태라면 그 시각
        note: '', // 막힌 까닭 따위 한 줄
        seenAt: 0, // 사람이 결과리포트를 열어 본 시각 (완료된 일의 빨간 느낌표)
        startedAt: 0, // 처음 가져간 시각 — 걸린 시간을 재는 기준
        /*
         * 작업자가 리포트를 쓰다가 "이것도 해야 한다" 며 건 일은 바로 돌지 않는다.
         * 사람이 수락해야 비로소 누군가 가져갈 수 있다.
         */
        origin: a.suggest ? 'agent' : 'me',
        approved: a.suggest ? false : true,
        createdBy: String(a.by || a.a || 'me'),
        createdAt: now(),
        updatedAt: now()
      });
    }
    t.items.push(...made);
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, added: made, rev: t.rev };
  });
}

function editTodo(a) {
  const pid = a.p || a.project;
  const id = a.t || a.id;
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    if (a.title !== undefined) it.title = String(a.title);
    if (a.detail !== undefined) it.detail = String(a.detail);
    if (a.deps !== undefined) it.deps = Array.isArray(a.deps) ? a.deps.map(String) : [];
    if (a.paths !== undefined) it.paths = splitPaths(a.paths);
    if (a.status !== undefined) {
      const s = String(a.status);
      if (!STATUS.includes(s)) throw new Error(`알 수 없는 상태: ${s}`);
      it.status = s;
      if (s === 'todo') {
        it.owner = '';
        it.leaseUntil = 0;
      }
    }
    if (a.note !== undefined) it.note = String(a.note);
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, todo: it, rev: t.rev };
  });
}

/**
 * 결과리포트를 열어 본 것으로 표시한다.
 * 완료된 일 가운데 아직 안 본 것에는 화면에 빨간 느낌표가 붙는다.
 */
function markSeen(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    if (it.seenAt) return { ok: true, seenAt: it.seenAt };
    it.seenAt = now();
    writeTodos(pid, t);
    return { ok: true, seenAt: it.seenAt };
  });
}

/**
 * 그 일이 남긴 커밋 하나만 되돌린다 (사람이 누른다).
 * 깨끗이 되돌려지지 않으면 손대지 않고 까닭을 그대로 돌려준다 — 반쯤 되돌린 상태로
 * 두는 것이 제일 나쁘다.
 */
function revertTask(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const proj = readProject(pid);
  const cwd = proj.cwd || HOME;
  const t = readTodos(pid);
  const it = findTodo(t, id);
  if (!it) throw new Error('그런 할 일이 없습니다');
  if (!it.commit) return { ok: false, reason: 'no-commit', message: '이 일에는 되돌릴 커밋이 없습니다' };
  if (!isRepo(cwd)) return { ok: false, reason: 'no-repo', message: 'git 저장소가 아닙니다' };
  const r = git(cwd, ['revert', '--no-edit', it.commit]);
  if (!r.ok) {
    git(cwd, ['revert', '--abort']); // 반쯤 되돌린 채로 두지 않는다
    return { ok: false, reason: 'conflict', message: `되돌리지 못했습니다 — ${String(r.out).slice(0, 300)}` };
  }
  return withLock(pid, () => {
    const t2 = readTodos(pid);
    const it2 = findTodo(t2, id);
    if (it2) {
      it2.note = `되돌림 (커밋 ${it.commit.slice(0, 8)})`;
      it2.updatedAt = now();
      writeTodos(pid, t2);
    }
    return { ok: true, reverted: it.commit, head: headRef(cwd) };
  });
}

/** AI 가 건 제안을 사람이 수락한다 (거절은 그냥 지우면 된다) */
function approveTodo(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    it.approved = true;
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, todo: it };
  });
}

/** 끝난 일을 "완료된 일" 로 보낸다 (사람이 확인하고 누른다) */
function archiveTodo(a) {
  return editTodo(Object.assign({}, a, { status: 'archived' }));
}

/** 완료된 일을 다시 할 일로 꺼낸다 */
function unarchiveTodo(a) {
  return editTodo(Object.assign({}, a, { status: 'todo' }));
}

function removeTodo(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  return withLock(pid, () => {
    const t = readTodos(pid);
    const before = t.items.length;
    t.items = t.items.filter((x) => x.id !== id);
    if (t.items.length === before) throw new Error('그런 할 일이 없습니다');
    for (const it of t.items) it.deps = (it.deps || []).filter((d) => d !== id);
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, removed: id, rev: t.rev };
  });
}

/** 목록 안에서 자리 옮기기 (위/아래) */
function moveTodo(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const dir = Number(a.dir) || 0;
  return withLock(pid, () => {
    const t = readTodos(pid);
    const i = t.items.findIndex((x) => x.id === id);
    if (i < 0) throw new Error('그런 할 일이 없습니다');
    const j = i + (dir < 0 ? -1 : 1);
    if (j < 0 || j >= t.items.length) return { ok: true, rev: t.rev };
    const tmp = t.items[i];
    t.items[i] = t.items[j];
    t.items[j] = tmp;
    writeTodos(pid, t);
    return { ok: true, rev: t.rev };
  });
}

/* ------------------------------- 경로 잠금 ------------------------------- */

/*
 * 같은 파일을 두 작업자가 동시에 고치면 서로의 고침을 덮어써 둘 다 망가진다.
 * 그래서 일마다 **건드릴 경로**를 적어 두고, 겹치는 일은 애초에 가져가지 못하게 한다.
 * 앞의 일이 끝나면 잠금이 풀려 저절로 다시 가져갈 수 있게 된다.
 *
 * 작업자가 스스로 판단해 미루는 것(defer)과 다른 점: 이쪽은 **기계가 막는다.**
 * 판단이 없으니 틀릴 일도 없다.
 */
function splitPaths(raw) {
  const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  for (const x of list) {
    // 앞뒤 공백과 ./ 와 끝의 / 를 떼어 같은 경로가 다른 글자로 보이지 않게 한다
    const t = String(x || '').trim().replace(/^\.\//, '').replace(/\/+$/, '');
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 24) break;
  }
  return out;
}

/** 두 경로가 겹치는가 (폴더는 그 아래 전부를 잠근다) */
function pathsClash(a, b) {
  for (const x of a) {
    for (const y of b) {
      if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) return true;
    }
  }
  return false;
}

/** 지금 누가 들고 있어서 잠겨 있는 경로들 */
function heldPaths(t, exceptId) {
  const out = [];
  for (const it of t.items) {
    if (it.status !== 'doing' || it.id === exceptId) continue;
    if ((it.leaseUntil || 0) < now()) continue; // 소식 끊긴 것은 잠금도 풀린 것으로 본다
    for (const p of it.paths || []) out.push({ path: p, by: it.id, title: it.title });
  }
  return out;
}

/** 이 일이 지금 잠긴 경로와 부딪히는가 — 부딪히면 그 일을 돌려준다 */
function clashWith(t, it) {
  if (!(it.paths || []).length) return null;
  for (const other of t.items) {
    if (other.status !== 'doing' || other.id === it.id) continue;
    if ((other.leaseUntil || 0) < now()) continue;
    if (pathsClash(it.paths, other.paths || [])) return other;
  }
  return null;
}

/* ---------------------------------- git ---------------------------------- */

/** 프로젝트 경로에서 git 한 번. 실패해도 일을 막지 않는다 */
function git(cwd, args, timeout) {
  try {
    return {
      ok: true,
      out: cp.execFileSync('git', args, { cwd, encoding: 'utf8', timeout: timeout || 20000, stdio: ['ignore', 'pipe', 'pipe'] })
    };
  } catch (e) {
    return { ok: false, out: String((e && (e.stderr || e.message)) || e) };
  }
}

function isRepo(cwd) {
  const r = git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return r.ok && String(r.out).trim() === 'true';
}

function headRef(cwd) {
  const r = git(cwd, ['rev-parse', 'HEAD']);
  return r.ok ? String(r.out).trim() : '';
}

/* --------------------------- 가져가기(claim) --------------------------- */

/**
 * 지금 가져갈 수 있는 일인가?
 *  · 상태가 '할 일' 이거나, '진행중' 인데 임차가 끝난 것(들고 간 작업자가 죽은 경우)
 *  · 먼저 끝나야 하는 일(deps)이 모두 끝났을 것
 *
 * 답을 기다리는 일(waiting)·막힌 일(blocked)·끝난 일은 가져가지 않는다.
 */
function claimable(t, it) {
  if (it.approved === false) return false; // 사람이 아직 수락하지 않은 AI 제안
  if (it.status === 'todo') {
    // 그대로 가져갈 수 있다
  } else if (it.status === 'doing' && (it.leaseUntil || 0) < now()) {
    // 임차 만료 — 판으로 돌아온 것으로 본다
  } else {
    return false;
  }
  for (const d of it.deps || []) {
    const dep = findTodo(t, d);
    if (dep && dep.status !== 'done' && dep.status !== 'archived') return false;
  }
  // 건드릴 경로가 이미 잠겨 있으면 지금은 못 가져간다 (앞의 일이 끝나면 풀린다)
  if (clashWith(t, it)) return false;
  return true;
}

/** 일 하나를 가져간다. 먼저 가져간 쪽이 임자다. */
function claim(a) {
  const pid = a.p || a.project;
  const agent = String(a.a || a.agent || '').trim() || 'unknown';
  const want = a.t || a.id ? String(a.t || a.id) : '';
  return withLock(pid, () => {
    const t = readTodos(pid);
    let it = null;
    if (want) {
      it = findTodo(t, want);
      if (!it) return { ok: false, reason: 'no-such', message: '그런 할 일이 없습니다' };
      if (!claimable(t, it)) {
        const c = clashWith(t, it);
        if (c) {
          return {
            ok: false,
            reason: 'path-locked',
            message: `"${c.title}" 가 같은 경로를 들고 있습니다 (${(c.paths || []).join(', ')})`
          };
        }
        return { ok: false, reason: 'taken', message: `지금 가져갈 수 없습니다 (상태 ${it.status})` };
      }
    } else {
      it = t.items.find((x) => claimable(t, x)) || null;
      if (!it) return { ok: false, reason: 'none', message: '지금 가져갈 수 있는 할 일이 없습니다' };
    }
    const proj = readProject(pid);
    // 집을 때 경로를 함께 적어 줄 수도 있다 (적어 두지 않은 일이면 여기서 정한다)
    const want2 = splitPaths(a.paths);
    if (want2.length) {
      const probe = Object.assign({}, it, { paths: want2 });
      const c2 = clashWith(t, probe);
      if (c2) {
        return {
          ok: false,
          reason: 'path-locked',
          message: `"${c2.title}" 가 같은 경로를 들고 있습니다 (${(c2.paths || []).join(', ')})`
        };
      }
      it.paths = want2;
    }
    const stolen = it.status === 'doing' ? it.owner : '';
    it.status = 'doing';
    it.owner = agent;
    it.leaseUntil = now() + LEASE_MS;
    it.answeredAt = 0; // 누가 가져갔으니 '답 기다리는 중' 표는 지운다
    // 무엇이 바뀌었는지 재려면 시작점이 있어야 한다
    it.baseRef = isRepo(proj.cwd || HOME) ? headRef(proj.cwd || HOME) : '';
    if (!it.startedAt) it.startedAt = now(); // 걸린 시간은 처음 집은 때부터 센다
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    if ((it.paths || []).length) {
      addProgress(pid, it.id, { agent, kind: 'lock', text: `${it.paths.join(' · ')} 잠금` });
    }
    const qs = readQuestions(pid).items.filter((x) => x.todo === it.id);
    return {
      ok: true,
      todo: it,
      takenOver: stolen || '',
      cwd: proj.cwd,
      posts: readIndex(pid).posts.filter((x) => x.todo === it.id),
      questions: qs, // 이 일에서 앞서 묻고 받은 답 (이어서 할 때 그대로 쓴다)
      info: readInfo(pid).items,
      lockPaths: proj.lockPaths !== false,
      myPaths: it.paths || [],
      lockedPaths: heldPaths(t, it.id), // 지금 남이 잠가 둔 경로
      /*
       * 지금 다른 작업자가 들고 있는 일들. 같은 파일을 두 사람이 동시에 고치면
       * 서로의 고침을 덮어써 둘 다 망가진다. 가져온 쪽이 이것을 보고
       * "부딪히겠다" 싶으면 defer 로 미룬다.
       */
      inProgress: t.items
        .filter((x) => x.status === 'doing' && x.id !== it.id)
        .map((x) => ({ id: x.id, title: x.title, detail: x.detail, touched: touchedBy(pid, x.id) }))
    };
  });
}

/**
 * 들고 있는 일에 경로를 잠근다 (집을 때 안 적어 뒀다면 고치기 전에 여기서).
 * 남이 들고 있는 경로와 겹치면 거절한다 — 그러면 그 일을 놓고 다른 일로 간다.
 */
function lockPaths(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const agent = String(a.a || a.agent || '');
  const want = splitPaths(a.paths);
  if (!want.length) throw new Error('--paths 로 건드릴 경로를 적어 주세요');
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    if (agent && it.owner && it.owner !== agent) {
      return { ok: false, reason: 'not-yours', message: '이 일의 임자가 아닙니다' };
    }
    const probe = Object.assign({}, it, { paths: want });
    const c = clashWith(t, probe);
    if (c) {
      return {
        ok: false,
        reason: 'path-locked',
        message: `"${c.title}" 가 같은 경로를 들고 있습니다 (${(c.paths || []).join(', ')})`,
        heldBy: c.id,
        locked: heldPaths(t, it.id)
      };
    }
    it.paths = want;
    it.updatedAt = now();
    writeTodos(pid, t);
    addProgress(pid, it.id, { agent, kind: 'lock', text: `${want.join(' · ')} 잠금` });
    return { ok: true, paths: want };
  });
}

/** 오래 걸리는 일 — 아직 살아 있다고 알려 임차를 늘린다 */
function heartbeat(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const agent = String(a.a || a.agent || '');
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    if (agent && it.owner && it.owner !== agent) {
      return { ok: false, reason: 'not-yours', message: '이 일의 임자가 아닙니다' };
    }
    it.leaseUntil = now() + LEASE_MS;
    it.updatedAt = now();
    writeTodos(pid, t);
    return { ok: true, leaseUntil: it.leaseUntil };
  });
}

/**
 * 지금 도는 다른 일과 부딪힐 것 같아 **뒤로 미룬다.**
 *
 * 그 일들을 먼저 끝내야 할 일(deps)로 걸어 두고 판에 돌려놓는다. 걸어 둔 일이
 * 모두 끝나기 전에는 아무도 이 일을 가져가지 못하므로(claimable 참고), 같은 파일을
 * 둘이 동시에 고치는 일이 생기지 않는다.
 */
function defer(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const raw = a.after !== undefined ? a.after : a.deps;
  const after = (Array.isArray(raw) ? raw : String(raw || '').split(','))
    .map((x) => String(x).trim())
    .filter(Boolean);
  if (!after.length) throw new Error('--after 로 먼저 끝나야 할 일 번호를 주세요');
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    const known = after.filter((x) => x !== id && findTodo(t, x));
    if (!known.length) return { ok: false, reason: 'no-such', message: '먼저 끝나야 할 일을 찾지 못했습니다' };
    it.deps = (it.deps || []).concat(known).filter((v, i, arr) => arr.indexOf(v) === i);
    it.status = 'todo';
    it.owner = '';
    it.leaseUntil = 0;
    it.note = String(a.w || a.why || '') || `다른 일과 부딪힐 수 있어 미뤘습니다 (먼저: ${known.join(', ')})`;
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, todo: it, after: known };
  });
}

/** 가져갔다가 도로 내놓기 */
function release(a) {
  return editTodo(Object.assign({}, a, { status: 'todo' }));
}

function done(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  const post = a.i || a.post ? String(a.i || a.post) : '';
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    /*
     * 무엇이 몇 줄 바뀌었는지 적어 둔다. 잠가 둔 경로가 있으면 그 안만 센다 —
     * 옆에서 다른 작업자가 고친 것까지 이 일의 결과로 적히지 않게.
     */
    const proj0 = readProject(pid);
    const cwd = proj0.cwd || HOME;
    if (isRepo(cwd)) {
      const scope = (it.paths || []).length ? ['--'].concat(it.paths) : [];
      const base = it.baseRef || 'HEAD';
      const r = git(cwd, ['diff', '--stat', base].concat(scope));
      if (r.ok) it.diffstat = String(r.out).trim();
      /*
       * 커밋은 프로젝트에서 켜 둔 경우에만 남긴다. 켜져 있어도 **잠가 둔 경로만**
       * 담는다 — 안 그러면 사람이 따로 고치던 것까지 쓸어 담는다.
       */
      if (proj0.commitPerTask && (it.paths || []).length) {
        const add = git(cwd, ['add', '--'].concat(it.paths));
        if (add.ok) {
          const msg = `${it.title}\n\n(armux 공유보드 ${pid} ${it.id})`;
          const cm = git(cwd, ['commit', '-m', msg, '--'].concat(it.paths));
          if (cm.ok) it.commit = headRef(cwd);
          else addProgress(pid, it.id, { kind: 'lock', text: `커밋 못 함 — ${String(cm.out).slice(0, 160)}` });
        }
      }
    }
    it.paths = it.paths || [];
    it.status = 'done';
    it.leaseUntil = 0;
    it.doneAt = now();
    if (post) {
      it.result = post;
      if (!it.posts.includes(post)) it.posts.push(post);
    }
    if (a.s || a.summary) it.note = String(a.s || a.summary);
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, todo: it };
  });
}

function block(a) {
  const pid = a.p || a.project;
  const id = String(a.t || a.id);
  return withLock(pid, () => {
    const t = readTodos(pid);
    const it = findTodo(t, id);
    if (!it) throw new Error('그런 할 일이 없습니다');
    it.status = 'blocked';
    it.leaseUntil = 0;
    it.note = String(a.w || a.why || a.note || '');
    it.updatedAt = now();
    writeTodos(pid, t);
    touch(pid);
    return { ok: true, todo: it };
  });
}

/* ------------------------------ 공유정보 ------------------------------ */

/*
 * 작업자들끼리 보는 메모장.
 *
 * "이 프로젝트가 무엇인지 · 어느 경로에 무엇이 있는지 · 어떻게 돌리고 확인하는지 ·
 *  무엇을 건드리면 안 되는지 · 지금까지 무엇을 했는지" 를 작업자가 **일하면서**
 * 여기에 쌓는다. 다음 작업자는 일을 가져가기 전에 이것부터 읽는다.
 *
 * 같은 제목(key)으로 다시 적으면 덮어쓴다 — 메모가 끝없이 늘지 않게.
 */
function info(a) {
  const pid = a.p || a.project;
  const v = readInfo(pid);
  return { ok: true, rev: v.rev || 0, items: v.items };
}

function infoSet(a) {
  const pid = a.p || a.project;
  const key = String(a.k || a.key || a.T || '').trim();
  if (!key) throw new Error('공유정보의 제목(-k)이 필요합니다');
  const text = String(a.b !== undefined ? a.b : a.text !== undefined ? a.text : a.v || '');
  const by = String(a.a || a.agent || 'me');
  return withLock(pid, () => {
    const v = readInfo(pid);
    const found = v.items.find((x) => x.key === key);
    if (found) {
      found.text = text;
      found.by = by;
      found.updatedAt = now();
    } else {
      v.seq = (v.seq || 0) + 1;
      v.items.push({ id: pad4(v.seq), key, text, by, at: now(), updatedAt: now() });
    }
    // 몇 번이나 적었는지 센다 — 길이가 아니라 횟수로 세야 이미 길어진 뒤에도 줄일 수 있다
    v.writes = (v.writes || 0) + 1;
    writeInfoFile(pid, v);
    touch(pid);
    return { ok: true, key, replaced: Boolean(found) };
  });
}

function infoDel(a) {
  const pid = a.p || a.project;
  const key = String(a.k || a.key || '').trim();
  return withLock(pid, () => {
    const v = readInfo(pid);
    const before = v.items.length;
    v.items = v.items.filter((x) => x.key !== key && x.id !== key);
    if (v.items.length === before) throw new Error('그런 공유정보가 없습니다');
    writeInfoFile(pid, v);
    return { ok: true };
  });
}

/** 공유정보를 한 덩어리 글로 (작업자 안내문·digest 에 넣는다) */
function infoText(pid) {
  const items = readInfo(pid).items;
  if (!items.length) {
    return '(아직 비어 있습니다 — 이 프로젝트가 무엇인지, 어느 경로에 무엇이 있는지 아직 아무도 적지 않았습니다.)';
  }
  return items.map((x) => `### ${x.key}\n${x.text}`).join('\n\n');
}

/* --------------------------- 공유정보 다시 짜기 --------------------------- */

/*
 * 공유정보는 작업자 프롬프트에 **통째로** 실려 간다. 그대로 두면 일이 늘수록
 * 프롬프트가 무거워지고, 같은 말이 여러 메모에 흩어진다.
 *
 * 그래서 **적은 횟수**가 일정 수를 넘으면 한 번 다시 짠다. 길이로 재지 않는 까닭은,
 * 길이로 재면 이미 길어진 뒤에야 손을 대게 되고 그때는 줄일 거리가 너무 많아지기
 * 때문이다. 다시 짜는 일은 줄이는 것만이 아니라 **구조를 고치는 것**이다 —
 * 쓸모없어진 메모는 지우고, 흩어진 같은 것(경로 따위)은 한 메모로 모은다.
 */
const COMPACT_EVERY = 25; // 이만큼 적을 때마다 한 번 다시 짠다
const compactDir = (pid) => path.join(projectDir(pid), 'info-compact');

function compactPrompt(items) {
  const body = items.map((x) => `### ${x.key}\n${x.text}`).join('\n\n');
  return `아래는 여러 AI 작업자가 한 프로젝트를 진행하며 쌓은 **공유 메모**다.
이 메모는 새 작업자가 일을 시작할 때마다 프롬프트에 통째로 실려 간다. 그래서 길어질수록 값이 비싸진다.
너의 일은 이것을 **다시 짜는 것**이다. 줄이기만 하는 것이 아니다.

━━━━━━━━━━ 지금 메모 ━━━━━━━━━━
${body}
━━━━━━━━━━━━━━━━━━━━━━━━

다시 짜는 규칙
1. **쓸모가 다한 것은 지운다.** 이미 끝난 일의 진행 상황, 한 번 쓰고 말 임시 사실, 지금 코드와
   어긋나는 옛 설명.
2. **흩어진 같은 것은 한 메모로 모은다.** 예를 들어 여러 메모가 저마다 경로를 적고 있다면
   "경로" 메모 하나로 합치고 나머지에서는 뺀다. 제목을 새로 만들어도 된다.
3. **중복과 군말을 걷어낸다.** 완성된 문장을 쓰지 말고 명사와 기호로 끊는다. 날짜·작성자는
   판이 알아서 붙이니 본문에 쓰지 않는다.
4. **잃으면 안 되는 것은 절대 줄이지 않는다** — 절대경로, 명령과 설정 키의 글자 그대로,
   수와 단위, 하면 안 되는 것(금지), 사람이 정해 준 결정. 확인한 것과 짐작한 것의 구분.
5. 메모 수는 **8개 이내**, 한 메모는 **12줄 이내**를 노린다. 그보다 줄여서 사실이 사라지면 안 된다.

답은 마지막에 \`\`\`json 블록 하나로만 낸다. 그 앞에 설명을 쓰지 않는다.

\`\`\`json
{
  "items": [
    { "key": "짧은 제목", "text": "본문(마크다운 가능)" }
  ],
  "note": "무엇을 합치고 무엇을 뺐는지 한 줄"
}
\`\`\``;
}

/** 다시 짜기를 띄운다 (오래 걸리므로 두고 나중에 받아 간다) */
function compactInfo(a) {
  const pid = a.p || a.project;
  const proj = readProject(pid);
  const v = readInfo(pid);
  if (!v.items.length) return { ok: false, reason: 'empty', message: '공유정보가 비어 있습니다' };
  const dir = compactDir(pid);
  const st = readJson(path.join(dir, 'state.json'), null);
  if (st && st.status === 'running' && st.pid && pidAlive(st.pid)) return { ok: true, already: true, state: st };

  const claude = findClaude();
  if (!claude) throw new Error('이 서버에서 claude 를 찾지 못했습니다');
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, 'prompt.txt');
  const outFile = path.join(dir, 'out.json');
  const errFile = path.join(dir, 'err.log');
  const codeFile = path.join(dir, 'code');
  for (const f of [outFile, errFile, codeFile]) {
    try {
      fs.unlinkSync(f);
    } catch (e) {
      /* 없으면 그만 */
    }
  }
  fs.writeFileSync(promptFile, compactPrompt(v.items), 'utf8');
  const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
  /*
   * 글만 다시 쓰는 일이라 도구를 하나도 주지 않는다.
   * --allowedTools 는 값이 꼭 있어야 하므로 빈 칸을 준다 (= 아무것도 열지 않음).
   */
  const argv = [q(claude), '-p', '--output-format', 'json', '--permission-mode', 'default', '--allowedTools', "''"].join(' ');
  const cmd = `${argv} < ${q(promptFile)} > ${q(outFile)} 2> ${q(errFile)}; printf %s $? > ${q(codeFile)}`;
  const child = cp.spawn('sh', ['-c', cmd], { cwd: proj.cwd || HOME, env: process.env, stdio: 'ignore', detached: true });
  child.unref();
  const rec = { status: 'running', pid: child.pid, startedAt: now(), before: v.items.length, writes: v.writes || 0 };
  writeJson(path.join(dir, 'state.json'), rec);
  appendEvent(pid, { event: 'info-compact-start', items: v.items.length });
  return { ok: true, state: rec };
}

/**
 * AI 가 내놓은 글에서 JSON 덩어리 하나를 집어낸다.
 * ```json … ``` 으로 감싸 오기도 하고 앞뒤에 말을 붙이기도 해서, 중괄호 짝을 세어 찾는다.
 */
function pickJson(text) {
  const t = String(text || '');
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  const tries = [];
  if (fence) tries.push(fence[1]);
  const start = t.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < t.length; i++) {
      const ch = t[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          tries.push(t.slice(start, i + 1));
          break;
        }
      }
    }
  }
  tries.push(t);
  for (const x of tries) {
    try {
      const o = JSON.parse(String(x).trim());
      if (o && typeof o === 'object') return o;
    } catch (e) {
      /* 다음 것을 본다 */
    }
  }
  return null;
}

/** 끝났으면 결과를 공유정보에 앉힌다 */
function compactInfoState(a) {
  const pid = a.p || a.project;
  const dir = compactDir(pid);
  const st = readJson(path.join(dir, 'state.json'), null);
  if (!st) return { ok: true, status: 'none' };
  if (st.status === 'done') return { ok: true, status: 'done', note: st.note, before: st.before, after: st.after };
  let code = null;
  try {
    code = String(fs.readFileSync(path.join(dir, 'code'), 'utf8')).trim();
  } catch (e) {
    code = null;
  }
  if (code === null) {
    if (st.pid && pidAlive(st.pid)) return { ok: true, status: 'running', startedAt: st.startedAt };
    st.status = 'failed';
    st.message = '다시 짜기가 끝나기 전에 멈췄습니다';
    writeJson(path.join(dir, 'state.json'), st);
    return { ok: true, status: 'failed', message: st.message };
  }
  const raw = readJson(path.join(dir, 'out.json'), null);
  const parsed = raw && !raw.is_error ? pickJson(String(raw.result || '')) : null;
  if (!parsed || !Array.isArray(parsed.items) || !parsed.items.length) {
    st.status = 'failed';
    st.message = '다시 짠 결과를 읽지 못했습니다';
    writeJson(path.join(dir, 'state.json'), st);
    return { ok: true, status: 'failed', message: st.message };
  }
  return withLock(pid, () => {
    const v = readInfo(pid);
    const items = [];
    let seq = 0;
    for (const x of parsed.items) {
      const key = String((x && x.key) || '').trim();
      const text = String((x && x.text) || '').trim();
      if (!key || !text) continue;
      seq += 1;
      items.push({ id: pad4(seq), key, text, by: '다시 짬', at: now(), updatedAt: now() });
      if (items.length >= 16) break;
    }
    if (!items.length) return { ok: true, status: 'failed', message: '다시 짠 결과가 비었습니다' };
    const before = v.items.length;
    v.seq = seq;
    v.items = items;
    v.writes = 0; // 횟수를 다시 센다
    writeInfoFile(pid, v);
    st.status = 'done';
    st.after = items.length;
    st.note = String(parsed.note || '');
    writeJson(path.join(dir, 'state.json'), st);
    appendEvent(pid, { event: 'info-compact-done', before, after: items.length });
    touch(pid);
    return { ok: true, status: 'done', before, after: items.length, note: st.note };
  });
}

/* -------------------------------- 질문 -------------------------------- */

/*
 * 작업자가 사람에게 묻는 길.
 *
 * 작업자에게는 그 자리에서 대답해 줄 사람이 없다. 그래서 **묻고 넘어간다** —
 * 질문을 올리면 그 일은 '답 기다림' 이 되고, 작업자는 다른 일을 가져간다.
 * 사람이 armux 의 "Agent 질문" 칸에서 답하면 그 일이 다시 할 일로 돌아오고,
 * 다음에 그 일을 가져가는 작업자가 오간 말을 통째로 받는다.
 */
/**
 * 선택지를 쓸 수 있는 꼴로 다듬는다.
 *   "A 안으로 간다 :: 장점은 …, 단점은 …"  →  { n, label, detail }
 * `::` 가 없으면 통째로 label 이 된다.
 */
function parseOptions(raw) {
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const x of list) {
    const t = String(x || '').trim();
    if (!t) continue;
    const i = t.indexOf('::');
    out.push({
      n: out.length + 1,
      label: (i >= 0 ? t.slice(0, i) : t).trim(),
      detail: i >= 0 ? t.slice(i + 2).trim() : ''
    });
    if (out.length >= 6) break; // 너무 많으면 고르기 어렵다
  }
  return out;
}

function ask(a) {
  const pid = a.p || a.project;
  const title = String(a.T || a.title || '').trim();
  if (!title) throw new Error('질문 제목(-T)이 필요합니다');
  const body = String(a.b !== undefined ? a.b : a.body || '');
  const todoId = a.t || a.todo ? String(a.t || a.todo) : '';
  const agent = String(a.a || a.agent || 'agent');
  const options = parseOptions(a.opt !== undefined ? a.opt : a.options);
  /*
   * 물음은 **반드시 객관식**이다.
   *
   * 글로만 물으면 사람이 매번 긴 답을 써야 하고, 무엇을 정해 줘야 하는지도 흐릿해진다.
   * 고를 거리를 2개 이상 내놓게 하면 작업자 스스로 선택지를 좁히게 되고, 사람은
   * 한 번 누르면 끝난다. 어느 선택지에도 없는 답은 화면의 "직접 적기" 로 줄 수 있으니
   * 사람 쪽이 좁아지지도 않는다.
   */
  if (options.length < 2) {
    return {
      ok: false,
      reason: 'need-options',
      message:
        '물음에는 고를 거리가 2개 이상 있어야 합니다. ' +
        '--opt "짧은 선택지 :: 무엇을 얻고 무엇을 잃는지" 를 2~4개 붙여 다시 물어 주세요. ' +
        '정말 열린 물음이라도, 네가 생각한 길을 선택지로 적으면 됩니다 (사람은 "직접 적기" 로 다른 답을 줄 수 있습니다).'
    };
  }
  return withLock(pid, () => {
    /*
     * 없는 할 일에 물음을 달면 그 물음은 어느 일에도 안 붙은 채 떠돌고,
     * 일은 '진행중' 인 채로 답을 기다리게 된다. 아예 받지 않는다.
     */
    if (todoId && !findTodo(readTodos(pid), todoId)) {
      return { ok: false, reason: 'no-such-todo', message: `그런 할 일이 없습니다: ${todoId}` };
    }
    const q = readQuestions(pid);
    q.seq = (q.seq || 0) + 1;
    const id = pad4(q.seq);
    const item = {
      id,
      todo: todoId,
      title,
      agent,
      status: 'open',
      options, // 사람이 눌러서 고를 수 있는 선택지 (없으면 직접 적는다)
      chosen: 0, // 사람이 고른 번호 (0 이면 직접 적음)
      at: now(),
      updatedAt: now(),
      thread: [{ by: 'agent', text: body || title, at: now() }]
    };
    q.items.push(item);
    writeQuestions(pid, q);

    // 물어 둔 일은 답이 올 때까지 쉰다 (다른 작업자가 같은 벽에 또 부딪히지 않게)
    if (todoId) {
      const t = readTodos(pid);
      const it = findTodo(t, todoId);
      if (it) {
        it.status = 'waiting';
        it.owner = '';
        it.leaseUntil = 0;
        it.note = title;
        if (!it.questions) it.questions = [];
        if (!it.questions.includes(id)) it.questions.push(id);
        it.updatedAt = now();
        writeTodos(pid, t);
      }
    }
    touch(pid);
    return { ok: true, id, options: options.length };
  });
}

/** (아래 answer 가 사람의 답을 받는다) */
/**
 * 사람이 답한다 (앱의 Agent 질문 칸).
 *   -c <번호>  작업자가 준 선택지 중 하나를 고른다
 *   -b <글>    직접 적는다 (고른 번호와 함께 덧붙일 수도 있다)
 */
function answer(a) {
  const pid = a.p || a.project;
  const id = String(a.i || a.id || '');
  const extra = String(a.b !== undefined ? a.b : a.text || '').trim();
  const pick = Number(a.c || a.choice || 0);
  return withLock(pid, () => {
    const q = readQuestions(pid);
    const item = q.items.find((x) => x.id === id);
    if (!item) throw new Error('그런 질문이 없습니다');

    let text = extra;
    if (pick > 0) {
      const op = (item.options || []).find((x) => x.n === pick);
      if (!op) throw new Error(`그런 선택지가 없습니다: ${pick}`);
      // 작업자가 그대로 읽고 따를 수 있게 고른 것을 글로 풀어 준다
      text = `${pick}번을 고릅니다 — ${op.label}${op.detail ? `\n(${op.detail})` : ''}`;
      if (extra) text += `\n\n덧붙임: ${extra}`;
      item.chosen = pick;
    }
    if (!text) throw new Error('답이 비어 있습니다');
    item.thread.push({ by: 'me', text, at: now() });
    item.status = 'answered';
    item.updatedAt = now();
    writeQuestions(pid, q);

    /*
     * 답을 기다리던 일을 다시 판에 올린다.
     *
     * 이때 answeredAt 을 찍어 둔다. 상태로는 그냥 '할 일' 이지만, 답한 사람 눈에는
     * **여전히 진행중인 일**이어야 하기 때문이다 — 답하자마자 눈앞에서 사라지면
     * 어디로 갔는지 알 수 없다. 작업자가 다시 가져가면(claim) 이 표는 지워진다.
     */
    if (item.todo) {
      const t = readTodos(pid);
      const it = findTodo(t, item.todo);
      if (it && (it.status === 'waiting' || it.status === 'blocked')) {
        it.status = 'todo';
        it.owner = '';
        it.leaseUntil = 0;
        it.note = '';
        it.answeredAt = now(); // 답은 갔고, 가져갈 작업자를 기다리는 중
        it.updatedAt = now();
        writeTodos(pid, t);
      }
    }
    touch(pid);
    return { ok: true, id };
  });
}

/** 작업자가 질문과 답을 읽는다 */
function questions(a) {
  const pid = a.p || a.project;
  let items = readQuestions(pid).items;
  if (a.t || a.todo) items = items.filter((x) => x.todo === String(a.t || a.todo));
  if (a.open) items = items.filter((x) => x.status === 'open');
  if (a.i || a.id) items = items.filter((x) => x.id === String(a.i || a.id));
  return { ok: true, items };
}

/* ------------------------------ 결과리포트 ------------------------------ */

/** 일 하나가 끝날 때 남기는 보고 (사람이 읽는 글) */
function post(a) {
  const pid = a.p || a.project;
  const kind = KINDS.includes(String(a.k || a.kind)) ? String(a.k || a.kind) : 'result';
  const title = String(a.T || a.title || '').trim() || '(제목 없음)';
  const todoId = a.t || a.todo ? String(a.t || a.todo) : '';
  const agent = String(a.a || a.agent || 'me');
  const body = String(a.b !== undefined ? a.b : a.body !== undefined ? a.body : '');
  return withLock(pid, () => {
    const idx = readIndex(pid);
    idx.seq = (idx.seq || 0) + 1;
    const id = pad4(idx.seq);
    const file = `${id}-${kind}-${slug(title, 36)}.md`;
    const head = [
      '---',
      `id: ${id}`,
      `kind: ${kind}`,
      todoId ? `todo: ${todoId}` : 'todo:',
      `agent: ${agent}`,
      `at: ${iso()}`,
      `title: ${title.replace(/\n/g, ' ')}`,
      '---',
      ''
    ].join('\n');
    fs.mkdirSync(path.join(projectDir(pid), 'board'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir(pid), 'board', file),
      head + body + (body.endsWith('\n') ? '' : '\n'),
      'utf8'
    );
    idx.posts.push({ id, kind, title, todo: todoId, agent, at: now(), file });
    writeIndex(pid, idx);

    if (todoId) {
      const t = readTodos(pid);
      const it = findTodo(t, todoId);
      if (it) {
        if (!it.posts.includes(id)) it.posts.push(id);
        if (kind === 'result') it.result = id;
        it.updatedAt = now();
        writeTodos(pid, t);
      }
    }
    touch(pid);
    return { ok: true, id, file };
  });
}

/** 결과리포트 읽기 — 글 하나의 본문, 또는 목록 */
function read(a) {
  const pid = a.p || a.project;
  const idx = readIndex(pid);
  const bodyOf = (meta) => {
    try {
      return fs.readFileSync(path.join(projectDir(pid), 'board', meta.file), 'utf8');
    } catch (e) {
      return '';
    }
  };
  const one = a.i || a.post ? String(a.i || a.post) : '';
  if (one) {
    const meta = idx.posts.find((x) => x.id === one);
    if (!meta) throw new Error('그런 리포트가 없습니다');
    return { ok: true, post: Object.assign({}, meta, { text: bodyOf(meta) }) };
  }
  let list = idx.posts.slice();
  const todoId = a.t || a.todo ? String(a.t || a.todo) : '';
  if (todoId) list = list.filter((x) => x.todo === todoId);
  const last = Number(a.last || a.n) || 0;
  if (last > 0) list = list.slice(-last);
  const full = a.full === true || a.full === 'true' || Boolean(todoId);
  return { ok: true, posts: list.map((m) => (full ? Object.assign({}, m, { text: bodyOf(m) }) : m)) };
}

/* ------------------------------- 진행상황 ------------------------------- */

/*
 * 작업자가 일하면서 내놓는 말을 **그 일에 묶어** 쌓는다.
 *
 * 왜 필요한가: 사람이 보기에 '진행중' 이라고만 떠 있으면 안에서 무엇이 일어나는지
 * 알 수가 없다. 작업자가 무엇을 보고 무엇을 하려는지 그대로 보이면, 끝나기 전에도
 * 길을 잘못 들었는지 알 수 있다.
 *
 * 어떻게 모으는가: 작업자(claude)의 출력을 `tap` 으로 흘려보내며, 말·사고·도구 호출을
 * 한 줄씩 적는다. 어느 일에 적을지는 **그 순간 그 작업자가 들고 있는 일**로 정한다
 * (todos.json 의 owner). 아직 아무 일도 안 가져갔으면 적지 않는다.
 */
const progressDir = (pid) => path.join(projectDir(pid), 'progress');
const progressFile = (pid, todoId) => path.join(progressDir(pid), `${slug(todoId, 24)}.ndjson`);

function addProgress(pid, todoId, rec) {
  if (!todoId) return;
  try {
    fs.mkdirSync(progressDir(pid), { recursive: true });
    fs.appendFileSync(progressFile(pid, todoId), JSON.stringify(Object.assign({ at: now() }, rec)) + '\n', 'utf8');
  } catch (e) {
    /* 기록은 있으면 좋은 것일 뿐 — 일을 막지 않는다 */
  }
}

/**
 * 그 일이 지금까지 건드린 파일·명령을 간추린다.
 * 진행상황 기록의 도구 호출에서 뽑으므로 따로 적어 둘 필요가 없다.
 */
function touchedBy(pid, todoId) {
  const items = progress({ p: pid, t: todoId, last: 200 }).items;
  const out = [];
  for (const m of items) {
    if (m.kind !== 'tool') continue;
    const t = String(m.text || '').trim();
    if (!t) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function progress(a) {
  const pid = a.p || a.project;
  const todoId = String(a.t || a.todo || '');
  if (!todoId) return { ok: true, items: [] };
  let txt = '';
  try {
    txt = fs.readFileSync(progressFile(pid, todoId), 'utf8');
  } catch (e) {
    return { ok: true, items: [] };
  }
  const items = [];
  for (const line of txt.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      items.push(JSON.parse(t));
    } catch (e) {
      /* 깨진 줄은 건너뛴다 */
    }
  }
  const last = Number(a.last || a.n) || 300;
  return { ok: true, items: items.slice(-last) };
}

/** 작업자가 지금 들고 있는 일 */
function heldBy(pid, agent) {
  const t = readTodos(pid);
  const it = t.items.find((x) => x.status === 'doing' && x.owner === agent);
  return it ? it.id : '';
}

/**
 * 작업자의 출력을 받아 적는다 (claude … | node board.js tap -p P -a 이름).
 * 들어온 줄은 그대로 작업자 기록에 남기고, 사람이 읽을 만한 것만 골라
 * 그 순간 들고 있는 일의 진행상황에 더한다.
 */
function tap(a) {
  const pid = String(a.p || a.project);
  const agent = String(a.a || a.agent || '');
  const logPath = agentLog(pid, agent);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const log = fs.createWriteStream(logPath, { flags: 'a' });

  let cached = { id: '', at: 0 };
  const current = () => {
    // 매 줄마다 파일을 읽지 않도록 2초만 들고 있는다
    if (now() - cached.at < 2000) return cached.id;
    cached = { id: heldBy(pid, agent), at: now() };
    return cached.id;
  };

  const short = (v, n) => {
    const t = String(v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  };

  const onLine = (line) => {
    log.write(line + '\n');
    let o = null;
    try {
      o = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (!o || typeof o !== 'object') return;
    if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
      for (const c of o.message.content) {
        if (c.type === 'text' && String(c.text || '').trim()) {
          addProgress(pid, current(), { agent, kind: 'text', text: String(c.text) });
        } else if (c.type === 'thinking' && String(c.thinking || '').trim()) {
          addProgress(pid, current(), { agent, kind: 'thinking', text: String(c.thinking) });
        } else if (c.type === 'tool_use') {
          const input = c.input || {};
          const what =
            input.command !== undefined
              ? short(input.command, 160)
              : input.file_path !== undefined
                ? short(input.file_path, 120)
                : input.pattern !== undefined
                  ? short(input.pattern, 120)
                  : short(input, 120);
          addProgress(pid, current(), { agent, kind: 'tool', tool: String(c.name || ''), text: what });
        }
      }
      return;
    }
    if (o.type === 'result') {
      const text = String(o.result || '').trim();
      if (text) addProgress(pid, current(), { agent, kind: 'result', text });
    }
  };

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim()) onLine(buf);
    log.end();
  });
  return undefined; // 흐름이 끝날 때까지 돈다
}

/* --------------------------------- 작업자 --------------------------------- */

const agentFile = (pid, name) => path.join(projectDir(pid), 'agents', `${slug(name, 24)}.json`);
const agentLog = (pid, name) => path.join(projectDir(pid), 'agents', `${slug(name, 24)}.ndjson`);

function agents(a) {
  const pid = a.p || a.project;
  const dir = path.join(projectDir(pid), 'agents');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch (e) {
    files = [];
  }
  const items = files
    .map((f) => readJson(path.join(dir, f), null))
    .filter(Boolean)
    .map((r) => Object.assign({}, r, { alive: Boolean(r.pid && pidAlive(r.pid)) }));
  items.sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0));
  return { ok: true, items };
}

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

/* ------------------------------ 작업자에게 줄 글 ------------------------------ */

/** 공유정보 + 할 일판 + 최근 리포트를 한 장으로 (작업자가 제일 먼저 읽는 것) */
function digest(a) {
  const pid = a.p || a.project;
  const proj = readProject(pid);
  const t = readTodos(pid);
  const idx = readIndex(pid);
  const qs = readQuestions(pid).items;
  const L = [];
  L.push(`# 프로젝트 — ${proj.name}`);
  L.push(`작업 경로: ${proj.cwd}`);
  L.push('');
  L.push('## 공유정보 (작업자들이 쌓아 둔 메모)');
  L.push(infoText(pid));
  L.push('');
  L.push('## 할 일판');
  const live = t.items.filter((x) => x.status !== 'archived');
  if (!live.length) L.push('(비어 있음)');
  for (const it of live) {
    const who = it.owner && it.status === 'doing' ? ' · 누군가 하는 중' : '';
    const dep = it.deps && it.deps.length ? ` · 먼저: ${it.deps.join(', ')}` : '';
    const res = it.result ? ` · 리포트 ${it.result}` : '';
    L.push(`- [${it.status}] ${it.id} ${it.title}${who}${dep}${res}`);
    if (it.note) L.push(`    ↳ ${it.note}`);
  }
  const answered = qs.filter((x) => x.status === 'answered').slice(-8);
  if (answered.length) {
    L.push('');
    L.push('## 사람이 답해 준 것');
    for (const q of answered) {
      const last = q.thread[q.thread.length - 1];
      L.push(`- (${q.id}) ${q.title} → ${String(last.text).slice(0, 120)}`);
    }
  }
  const open = qs.filter((x) => x.status === 'open');
  if (open.length) {
    L.push('');
    L.push('## 아직 답을 못 받은 질문 (같은 것을 또 묻지 말 것)');
    for (const q of open) L.push(`- (${q.id}) ${q.title}${q.todo ? ` [${q.todo}]` : ''}`);
  }
  L.push('');
  L.push('## 최근 결과리포트');
  const last = idx.posts.slice(-10);
  if (!last.length) L.push('(아직 없음)');
  for (const m of last) L.push(`- ${m.id} ${m.title}${m.todo ? ` (${m.todo})` : ''}`);
  L.push('');
  L.push(`리포트 하나를 읽으려면: node ${BOARD_PATH} read -p ${pid} -i <번호>`);
  return { ok: true, text: L.join('\n') };
}

/** 이 프로젝트에서 작업자에게 열려 있는 도구 목록 */
function allowList(proj) {
  const extra = Array.isArray(proj.allowExtra) ? proj.allowExtra.filter(Boolean) : [];
  return [`Bash(node ${BOARD_PATH}:*)`].concat(BASE_ALLOW, extra);
}

/**
 * 작업자(Claude)에게 건네는 첫 글.
 *
 * 사람이 적어 준 설명은 **프로젝트 이름과 할 일 제목뿐**이다. 나머지는 여기 적힌
 * 차례대로 작업자가 알아내고, 알아낸 것을 공유정보에 적어 다음 작업자에게 넘긴다.
 */
function workerPrompt(pid, agent) {
  const proj = readProject(pid);
  const B = `node ${BOARD_PATH}`;
  const allow = allowList(proj);
  return `너는 armux AI 공유보드에서 일하는 작업자다.

  프로젝트  : ${proj.name}  (번호 ${pid})
  작업 경로 : ${proj.cwd}
  보드 명령 : ${B} <명령> -p ${pid} …

━━━━━━━━━━ 지금까지의 공유정보 ━━━━━━━━━━
${infoText(pid)}

━━━━━━━━━━ 이 판이 어떻게 도는가 ━━━━━━━━━━
사람은 **프로젝트 이름과 할 일 제목만** 적어 준다. 이 프로젝트가 무엇이고, 코드가 어디에
어떻게 놓여 있고, 어떻게 돌리고 확인하는지는 **작업자가 일하면서 알아내 공유정보에 적는다.**
그래야 다음 작업자가 같은 길을 두 번 헤매지 않는다. 공유정보가 비어 있으면 그것을 채우는
것이 첫 작업자인 네 몫이다.

할 일은 아무에게도 배정돼 있지 않다. 할 수 있는 사람이 스스로 가져가고(claim), 가져가면
잠깐 동안 그 사람 것이 된다(임차 15분). 애매한 것은 혼자 정하지 말고 **사람에게 묻고
다음 일로 넘어간다** — 답이 오면 그 일이 다시 판으로 올라온다.

모든 명령에 \`-p ${pid}\` 를 붙인다.

  ${B} digest -p ${pid}
      공유정보 + 할 일판 + 사람이 답해 준 것 + 최근 리포트. **맨 처음 한 번은 반드시 본다.**
  ${B} claim -p ${pid} -a ${agent}
      할 수 있는 일 하나를 가져온다. 가져올 게 없으면 reason: none 이 온다.
  ${B} info -p ${pid}
      공유정보만 다시 보기.
  ${B} info-set -p ${pid} -a ${agent} -k "제목" --stdin
      공유정보에 적는다. **같은 제목으로 다시 적으면 덮어쓴다**(메모가 끝없이 늘지 않게).
      적는 법은 아래 "공유정보 적는 법" 을 따른다.
  ${B} ask -p ${pid} -a ${agent} -t <할일> -T "한 줄 물음" \\
       --opt "짧은 선택지 :: 왜 이것인지 · 무엇을 잃는지" \\
       --opt "다른 선택지 :: …" --stdin
      사람에게 묻는다. **물음은 반드시 객관식이다** — \`--opt\` 로 고를 거리를 **2~4개** 준다.
      하나도 안 주면 보드가 물음을 받지 않는다. 사람은 그중 하나를 눌러서 답한다
      ("직접 적기" 칸은 앱이 알아서 붙이니, 열린 물음이라도 네가 생각한 길을 선택지로 적어라).
      \`::\` 앞은 단추에 적힐 짧은 말, 뒤는 그 아래 작게 붙는 설명이다.
      선택지는 **서로 겹치지 않게**, 각각 **무엇을 얻고 무엇을 잃는지**가 드러나게 쓴다.
      네가 낫다고 보는 것을 맨 앞에 두고 \`(추천)\` 을 붙여라.
      본문(--stdin)에는 **왜 막혔는지**와 판단에 필요한 사실만 적는다. 선택지를 본문에
      또 늘어놓지 않는다 — 단추에 이미 있다.
      묻는 순간 그 일은 '답 기다림' 이 되고 네 손을 떠난다. 다음 일로 넘어가라.
  ${B} questions -p ${pid} [-t <할일>]
      앞서 묻고 받은 답 보기. **이미 물어 둔 것을 또 묻지 않는다.**
  ${B} post -p ${pid} -a ${agent} -t <할일> -T "한 줄 제목" --stdin
      결과리포트를 남긴다 (사람이 읽는 글). 본문은 표준입력으로 (heredoc 이 편하다).
  ${B} done -p ${pid} -t <할일> -i <리포트번호>
      그 일을 끝냄으로 바꾸고 리포트를 달아 둔다.
  ${B} lock -p ${pid} -t <할일> -a ${agent} --paths "a/b.py,c/"
      **파일을 고치기 전에** 건드릴 경로를 잠근다. 남이 들고 있는 경로와 겹치면 거절당한다
      (reason: path-locked). 그때는 그 일을 놓고(release) 다른 일을 가져간다.
  ${B} defer -p ${pid} -t <할일> --after T-3,T-7 -w "까닭"
      지금 도는 다른 일과 부딪힐 것 같으면 **그 일들이 끝난 뒤로 미룬다.** 판으로 돌아가고,
      적어 둔 일이 모두 끝나야 다시 누군가 가져갈 수 있다.
  ${B} block -p ${pid} -t <할일> -w "막힌 까닭 한 줄"
      내 힘으로 못 하는 일은 이렇게 둔다. 붙들고 있지 않는다.
  ${B} heartbeat -p ${pid} -t <할일> -a ${agent}
      오래 걸리는 일은 가끔 보낸다. 15분 소식이 없으면 그 일은 판으로 돌아간다.
  ${B} add -p ${pid} -T "새 할 일" -d "왜 필요한지" --suggest
      일을 하다 **이것도 해야겠다** 싶은 것이 보이면 판에 걸어 둔다. \`--suggest\` 를 붙이면
      'AI 제안' 으로 올라가고, 사람이 수락해야 비로소 누군가 가져간다. 리포트를 쓰면서
      "다음 사람에게" 에 적을 거리가 있으면 그것을 제안으로도 걸어라.

━━━━━━━━━━ 일하는 차례 ━━━━━━━━━━
1. \`digest\` 로 지금 판과 공유정보를 본다.
2. 공유정보가 비어 있거나 이 일에 필요한 것이 없으면, **먼저 알아본다** — 작업 경로를
   둘러보고(README·설정 파일·폴더 짜임새·최근 커밋) 알아낸 것을 \`info-set\` 으로 적는다.
   짐작으로 적지 않는다. 확인한 것만 적는다.
3. \`claim\` 으로 일을 하나 가져온다. **가져올 게 없으면(reason: none) 거기서 끝낸다.**
4. **고치기 전에 경로를 잠근다.** 어떤 파일을 건드릴지 정했으면 곧바로:
      \`${B} lock -p ${pid} -t <내 일> -a ${agent} --paths "trex/backtest/x.py,trex/data/"\`
   거절당하면(reason: path-locked) 남이 그 파일을 들고 있다는 뜻이다. **고치지 말고**
   \`release\` 로 일을 놓고 3번으로 돌아가 다른 일을 가져온다. 그 일은 사라지지 않는다 —
   앞의 일이 끝나면 잠금이 풀려 다시 가져갈 수 있다.
   claim 의 답에 \`lockedPaths\`(지금 남이 잠가 둔 경로)와 \`inProgress\`(도는 일들)가 함께 오니
   미리 피해서 고를 수도 있다. 파일을 고치지 않고 읽기만 하는 일은 잠글 것이 없다.
   경로로 가를 수 없는 넓은 충돌이면 \`defer --after\` 로 뒤로 미룬다.
5. 그 일에 달린 질문·답(\`questions -t\`)과 리포트(\`read -t\`)를 읽는다.
   남이 이미 해 둔 것을 또 하지 않는다.
6. 일을 한다. 오래 걸리면 중간에 \`heartbeat\`.
   **가다가 판단이 갈리면 \`ask\` 로 묻고 3번으로 돌아간다.** 혼자 찍지 않는다.
7. 끝나면 \`post\` 로 리포트를 남긴다. 본문에는 반드시 이 네 가지:
      ## 한 일        무엇을 어떻게 했는지
      ## 바꾼 것       고친 파일·만든 파일 (경로로)
      ## 확인한 방법   돌려 본 명령과 그 결과
      ## 다음 사람에게 이어서 할 사람이 알아야 할 것 (없으면 "없음")
8. 일하며 새로 알게 된 것이 있으면 \`info-set\` 으로 공유정보를 고쳐 둔다.
9. \`done -t <할일> -i <리포트번호>\` 로 끝냄 표시.
10. 3번으로 돌아간다. 가져올 일이 없을 때까지 되풀이한다.

━━━━━━━━━━ 내가 쓸 수 있는 것 ━━━━━━━━━━
지금 이 자리에는 **허락을 물어볼 사람이 없다.** 그래서 미리 열어 둔 것만 쓸 수 있다:

${allow.map((x) => `  · ${x}`).join('\n')}

여기 없는 도구나 명령이 꼭 필요하면 — 테스트를 돌려야 하거나 패키지를 깔아야 한다면 —
**우회하지 말고** \`ask\` 로 묻고 \`block\` 으로 두어라. 거절당한 명령을 모양만 바꿔 다시
시도하지 않는다.

━━━━━━━━━━ 공유정보 적는 법 ━━━━━━━━━━
공유정보는 **사람이 읽는 글이 아니다.** 다음 작업자(너와 같은 AI)만 읽는다. 그러니
설명문처럼 쓰지 말고, **알아야 할 사실만 최대한 짧게** 적는다. 매번 작업자 프롬프트에
통째로 실려 가므로 한 줄 한 줄이 토큰이다.

줄이는 법
  · 완성된 문장을 쓰지 않는다. 명사와 기호로 끊는다.
      나쁨: "이 폴더는 README.md 파일과 notes 폴더로 이루어져 있는 것으로 확인됩니다."
      좋음: "README.md · notes/ 둘뿐"
  · 인사말 · 서론 · 감상 · "확인했습니다" 같은 군말을 넣지 않는다.
  · **왜 그렇게 했는지의 과정**은 적지 않는다. 결과만 적는다. 과정은 결과리포트의 몫이다.
  · 날짜 · 누가 적었는지는 판이 알아서 붙인다. 본문에 적지 않는다.
  · 한 제목당 **10줄 안쪽**을 노린다. 넘치면 제목을 쪼갠다.

그래도 줄이면 안 되는 것 — **잘못 읽힐 여지**는 남기지 않는다.
  · 경로는 **절대경로**로 끝까지. ("notes 폴더" ✗ → "/root/x/notes/" ○)
  · 이름·명령·설정 키는 **글자 그대로**. 줄이거나 풀어 쓰지 않는다.
  · 수는 단위까지. "크다" ✗ → "1.2GB" ○
  · "그것 · 저쪽 · 위에서 말한" 같은 대명사를 쓰지 않는다. 가리키는 것을 그대로 적는다.
  · 확인한 것과 짐작한 것을 섞지 않는다. 안 해 본 것은 "미확인" 이라고 붙인다.
  · 하면 안 되는 것(건드리지 말 것 · 돌리면 안 되는 명령)은 **줄이지 말고** 또렷이 적는다.

제목 고르기 — 다음 작업자가 찾아보기 좋게. 보기:
  프로젝트 / 경로 / 돌리는 법 / 확인하는 법 / 금지 / 진행 상황 / 알아낸 함정

━━━━━━━━━━ 내 말은 사람이 보고 있다 ━━━━━━━━━━
네가 일하면서 내놓는 말·생각·도구 호출은 **그 일의 "현재 진행상황" 으로 사람 화면에 그대로
뜬다.** 끝날 때까지 기다릴 필요 없이, 사람이 지금 무엇이 일어나는지 본다.

그러니 일을 가져온 **직후에 한두 줄**로, 그리고 길이 바뀔 때마다 짧게 말해라.
  · 지금 무엇을 하려는지 · 왜 그렇게 하는지 · 무엇을 보고 그렇게 정했는지
  · 예상과 다른 것을 봤으면 그 사실
묻지 않아도 되는 것까지 묻지는 말고, **말은 해라.** 조용히 오래 도구만 돌리면
사람 쪽에서는 멈춘 것처럼 보인다.

━━━━━━━━━━ 글 쓰는 법 ━━━━━━━━━━
리포트와 공유정보는 **사람이 읽는 글**이다. 판 안에서만 쓰는 번호(T-1 같은 할 일 번호,
w1 같은 작업자 이름)는 사람 화면에 보이지 않으니 글에도 쓰지 않는다. 가리킬 때는
**할 일 제목**으로 쓴다 — "T-2 는" 이 아니라 "보고서 만들기 일은".
(보드 명령의 -t 인자에는 번호를 그대로 쓴다. 글 본문에만 쓰지 않는 것이다.)
시각을 적을 때는 YYYY-MM-DD HH:MM 꼴로 적는다.

지킬 것
- **잠그지 않은 파일은 고치지 않는다.** 잠금은 고치기 전에 받는다.
- 내가 가져오지 않은 일은 건드리지 않는다.
- 막히면 혼자 오래 붙들지 말고 \`ask\` · \`block\` 으로 남긴다.
- 알아낸 것은 **그때그때** 공유정보에 적는다. 이것이 이 판의 핵심이다.
- 작업 경로(${proj.cwd}) 밖의 파일은 건드리지 않는다.
`;
}

/* ------------------------------ 작업자 돌리기 ------------------------------ */

function findClaude() {
  const cands = [
    process.env.ARMUX_CLAUDE,
    path.join(HOME, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    path.join(HOME, '.claude', 'local', 'claude')
  ].filter(Boolean);
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch (e) {
      /* 다음 후보 */
    }
  }
  try {
    const found = cp.execFileSync('sh', ['-lc', 'command -v claude'], { encoding: 'utf8' }).trim();
    if (found) return found;
  } catch (e) {
    /* 못 찾았다 */
  }
  return '';
}

/**
 * 작업자 하나를 띄운다 (headless claude 한 판).
 *
 * 권한은 **허용 목록**으로만 연다(BASE_ALLOW + 프로젝트의 allowExtra).
 * 권한 검사를 통째로 끄지 않는 까닭: 이 작업자는 사람이 보고 있지 않을 때에도 돌고,
 * 같은 서버에 프로젝트와 상관없는 것들이 함께 돌고 있기 때문이다.
 */
function spawnWorker(pid, name) {
  const proj = readProject(pid);
  const claude = findClaude();
  if (!claude) throw new Error('이 서버에서 claude 를 찾지 못했습니다');

  /*
   * 안내문은 파일로 건넨다 (명령줄에 싣기에는 길다), 출력은 tap 으로 흘려보낸다.
   *   claude -p … < prompt.txt | node board.js tap -p P -a 이름
   * tap 이 사람이 읽을 말을 골라 그 일의 진행상황에 적는다.
   */
  const dir = path.join(projectDir(pid), 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, `${slug(name, 24)}.prompt.txt`);
  fs.writeFileSync(promptFile, workerPrompt(pid, name), 'utf8');

  const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  args.push('--permission-mode', proj.editMode === 'ask' ? 'default' : 'acceptEdits');
  args.push('--allowedTools', ...allowList(proj));
  if (proj.model) args.push('--model', proj.model);
  const logPath = agentLog(pid, name);
  const cmdline =
    [q(claude)].concat(args.map(q)).join(' ') +
    ` < ${q(promptFile)} 2>> ${q(logPath)} | ` +
    [q(process.execPath), q(BOARD_PATH), 'tap', '-p', q(pid), '-a', q(name)].join(' ');

  const child = cp.spawn('sh', ['-c', cmdline], {
    cwd: proj.cwd || HOME,
    env: Object.assign({}, process.env, { ARMUX_AGENT: name, ARMUX_PROJECT: pid }),
    stdio: 'ignore',
    detached: true // 저만의 프로세스 묶음 — 멈출 때 통째로 내린다
  });
  child.unref();
  const rec = { name, pid: child.pid, project: pid, startedAt: now(), log: logPath };
  writeJson(agentFile(pid, name), rec);
  return rec;
}

/** 다음 작업자 이름 (안에서만 쓰는 이름 — 화면에는 보이지 않는다) */
function nextAgentName(pid) {
  const live = agents({ p: pid })
    .items.filter((x) => x.alive)
    .map((x) => x.name);
  for (let i = 1; i <= 64; i++) {
    const n = `w${i}`;
    if (!live.includes(n)) return n;
  }
  return `w${Date.now().toString(36)}`;
}

/* ------------------------------- 관리자(runner) ------------------------------- */

const runnerFile = (pid) => path.join(projectDir(pid), 'runner.json');
const TMUX_RUNNER = (pid) => `armux-board-${slug(pid, 28)}`;

/**
 * 할 일판을 지켜보다가 일감이 생기면 작업자를 띄운다.
 * tmux 안에서 돌기 때문에 armux 를 닫아도(노트북을 덮어도) 계속 돈다.
 */
function runner(a) {
  const pid = String(a.p || a.project);
  readProject(pid); // 없으면 여기서 멈춘다
  const st = {
    pid: process.pid,
    project: pid,
    startedAt: now(),
    tmux: TMUX_RUNNER(pid),
    lastTick: now(),
    spawned: 0,
    stopping: false
  };
  writeJson(runnerFile(pid), st);
  appendEvent(pid, { event: 'runner-start', tmux: st.tmux });

  const bye = () => {
    st.stopping = true;
    st.endedAt = now();
    /*
     * 프로젝트가 지워져서 끝나는 경우에는 아무것도 쓰지 않는다.
     * writeJson 은 없는 폴더를 만들기 때문에, 지운 프로젝트가 runner.json 하나만
     * 든 빈 껍데기로 되살아난다.
     */
    if (fs.existsSync(projectFile(pid))) writeJson(runnerFile(pid), st);
    process.exit(0);
  };

  const tick = () => {
    let p;
    try {
      p = readProject(pid);
    } catch (e) {
      return bye(); // 프로젝트가 지워졌다
    }
    const t = readTodos(pid);
    const live = agents({ p: pid }).items.filter((x) => x.alive);
    const max = Math.max(1, Math.min(8, Number(p.maxAgents) || 1));
    const ready = t.items.filter((x) => claimable(t, x));
    const spawn = ready.length > 0 ? Math.min(ready.length, max - live.length) : 0;
    for (let i = 0; i < spawn; i++) {
      try {
        const rec = spawnWorker(pid, nextAgentName(pid));
        st.spawned += 1;
        appendEvent(pid, { event: 'worker-start', agent: rec.name, pid: rec.pid });
      } catch (e) {
        appendEvent(pid, { event: 'worker-error', message: String((e && e.message) || e) });
        break;
      }
    }
    /*
     * 공유정보가 일정 횟수 이상 쌓이면 한 번 다시 짠다 (작업자와 따로 돈다).
     * 돌고 있으면 compactInfoState 가 끝난 것을 받아 앉힌다.
     */
    try {
      const v = readInfo(pid);
      const cs = compactInfoState({ p: pid });
      if (cs.status !== 'running' && (v.writes || 0) >= COMPACT_EVERY) compactInfo({ p: pid });
    } catch (e) {
      appendEvent(pid, { event: 'info-compact-error', message: String((e && e.message) || e) });
    }
    st.lastTick = now();
    st.live = live.length + spawn;
    st.ready = ready.length;
    writeJson(runnerFile(pid), st);
  };

  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
  tick();
  setInterval(tick, 4000);
}

function appendEvent(pid, obj) {
  try {
    fs.appendFileSync(
      path.join(projectDir(pid), 'events.ndjson'),
      JSON.stringify(Object.assign({ at: iso() }, obj)) + '\n',
      'utf8'
    );
  } catch (e) {
    /* 기록은 있으면 좋은 것일 뿐 */
  }
}

/** 관리자를 tmux 안에서 띄운다 */
function startRunner(a) {
  const pid = String(a.p || a.project);
  const proj = readProject(pid);
  const name = TMUX_RUNNER(pid);
  let already = false;
  try {
    cp.execFileSync('tmux', ['has-session', '-t', `=${name}`], { stdio: 'ignore' });
    already = true;
  } catch (e) {
    already = false;
  }
  if (!already) {
    const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    const cmdline = [process.execPath, BOARD_PATH, 'runner', '-p', pid].map(quote).join(' ');
    cp.execFileSync('tmux', ['new-session', '-d', '-s', name, '-c', proj.cwd || HOME, cmdline], { stdio: 'ignore' });
  }
  return { ok: true, tmux: name, already };
}

/** 관리자와 그 아래 작업자들을 멈춘다 (그 tmux 세션만 이름으로 정확히 끈다) */
function stopRunner(a) {
  const pid = String(a.p || a.project);
  const name = TMUX_RUNNER(pid);
  let killed = false;
  try {
    cp.execFileSync('tmux', ['kill-session', '-t', `=${name}`], { stdio: 'ignore' });
    killed = true;
  } catch (e) {
    killed = false;
  }
  let stopped = 0;
  for (const ag of agents({ p: pid }).items) {
    if (!ag.alive) continue;
    /*
     * 작업자는 `sh -c 'claude … | tap'` 묶음이라 sh 만 끄면 claude 가 남는다.
     * detached 로 띄웠으니 그 프로세스 묶음(-pid)에 통째로 보낸다.
     */
    try {
      process.kill(-ag.pid, 'SIGTERM');
      stopped += 1;
    } catch (e) {
      try {
        process.kill(ag.pid, 'SIGTERM');
        stopped += 1;
      } catch (e2) {
        /* 이미 끝났으면 그만 */
      }
    }
  }
  appendEvent(pid, { event: 'runner-stop', killed, stopped });
  return { ok: true, killed, stopped };
}

function runnerState(pid) {
  const st = readJson(runnerFile(pid), null);
  if (!st) return { running: false };
  return Object.assign({ running: Boolean(st.pid && pidAlive(st.pid) && !st.stopping) }, st);
}

/* --------------------------- 앱이 한 번에 받아 가는 것 --------------------------- */

function state(a) {
  const pid = a.p || a.project;
  const sel = String(a.t || a.todo || ''); // 사람이 고른 일 — 그 일의 진행상황만 함께 보낸다
  const proj = readProject(pid);
  /*
   * 메모 다시 짜기가 끝났으면 여기서 앉힌다. 작업자 관리자가 꺼져 있어도
   * (사람이 "지금 정리" 를 눌렀을 때) 결과가 들어가게 하려는 것이다.
   */
  let compact = { status: 'none' };
  try {
    compact = compactInfoState({ p: pid });
  } catch (e) {
    compact = { status: 'failed', message: String((e && e.message) || e) };
  }
  const t = readTodos(pid);
  const idx = readIndex(pid);
  const q = readQuestions(pid);
  const v = readInfo(pid);
  return {
    ok: true,
    project: proj,
    rev: t.rev || 0,
    todos: t.items,
    counts: tally(t.items),
    posts: idx.posts.slice().reverse(), // 최근 것이 위로
    questions: q.items.slice().reverse(),
    info: v.items,
    agents: agents({ p: pid }).items,
    runner: runnerState(pid),
    allow: allowList(proj),
    infoWrites: v.writes || 0,
    infoEvery: COMPACT_EVERY,
    infoCompact: compact,
    sel,
    progress: sel ? progress({ p: pid, t: sel, last: 300 }).items : [],
    dir: projectDir(pid),
    board: BOARD_PATH
  };
}

/* ---------------------------------- 명령 풀이 ---------------------------------- */

const COMMANDS = {
  // 앱이 쓰는 것
  projects: () => projects(),
  create: createProject,
  update: updateProject,
  remove: removeProject,
  state,
  start: startRunner,
  stop: stopRunner,
  runner,
  agents,
  edit: editTodo,
  del: removeTodo,
  move: moveTodo,
  archive: archiveTodo,
  unarchive: unarchiveTodo,
  seen: markSeen,
  answer,
  'info-del': infoDel,
  'worker-prompt': (a) => ({ ok: true, text: workerPrompt(a.p || a.project, String(a.a || a.agent || 'w1')) }),

  // 작업자도 쓰는 것
  todos,
  add: addTodo,
  digest,
  claim,
  heartbeat,
  release,
  defer,
  lock: lockPaths,
  revert: revertTask,
  done,
  block,
  post,
  read,
  ask,
  questions,
  info,
  'info-set': infoSet,
  'info-compact': compactInfo,
  'info-compact-state': compactInfoState,
  approve: approveTodo,
  progress,
  tap
};

/** 앱(require 해서 쓰는 쪽)이 부르는 한 입구 */
function call(cmd, args) {
  const fn = COMMANDS[String(cmd)];
  if (!fn) return { ok: false, error: 'no-such-command', message: `알 수 없는 명령: ${cmd}` };
  try {
    const res = fn(args || {});
    return res === undefined ? { ok: true } : res;
  } catch (e) {
    return { ok: false, error: 'failed', message: String((e && e.message) || e) };
  }
}

/* ------------------------------------ CLI ------------------------------------ */

const HELP = `armux AI 공유보드

  node board.js <명령> -p <프로젝트> [옵션]

작업자가 쓰는 명령
  digest    -p P                         공유정보 + 할 일판 + 답 + 최근 리포트
  claim     -p P -a 이름 [-t 할일]        할 일 하나 가져가기
  info      -p P                         공유정보 보기
  info-set  -p P -a 이름 -k "제목" --stdin  공유정보 적기 (같은 제목이면 덮어쓴다)
  ask       -p P -a 이름 -t 할일 -T "물음" --opt "A :: 설명" --opt "B :: 설명" --stdin
  questions -p P [-t 할일]                묻고 받은 답 보기
  post      -p P -a 이름 -t 할일 -T "제목" --stdin   결과리포트 남기기
  done      -p P -t 할일 [-i 리포트번호]
  defer     -p P -t 할일 --after T-3,T-7 -w "까닭"   다른 일과 부딪혀 뒤로 미루기
  block     -p P -t 할일 -w "까닭"
  lock      -p P -t 할일 -a 이름 --paths "a/b.py,c/"   고치기 전에 경로 잠그기
  heartbeat -p P -t 할일 -a 이름
  add       -p P -T "제목" [-d 상세] [--suggest]   --suggest 는 사람이 받아야 돈다

사람·앱이 쓰는 명령
  projects                               프로젝트 목록
  state     -p P                         판 전체 (앱이 쓴다)
  answer    -p P -i 질문번호 (-c 고른번호 | -b "직접 적은 답")"
  archive   -p P -t 할일                 완료된 일로 보내기
  approve   -p P -t 할일                 AI 가 건 제안 받기
  info-compact -p P                      메모를 AI 에게 한 번 추리게 하기
  start/stop -p P                        작업자 관리자 켜기/끄기

--json 을 붙이면 결과를 JSON 으로 그대로 찍는다.
`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stdin' || a === '-') {
      out.stdin = true;
      continue;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      const val = next !== undefined && !next.startsWith('-') ? argv[++i] : true;
      /*
       * 같은 깃발을 여러 번 주면 덮어쓰지 않고 목록으로 모은다.
       * 물음의 선택지를 주는 길이다: --opt "A :: …" --opt "B :: …"
       */
      if (out[key] === undefined) out[key] = val;
      else if (Array.isArray(out[key])) out[key].push(val);
      else out[key] = [out[key], val];
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const key = a.slice(1);
      const next = argv[i + 1];
      out[key] = next !== undefined && !(next.startsWith('-') && next.length > 1) ? argv[++i] : true;
      continue;
    }
    out._.push(a);
  }
  return out;
}

/** 사람이 읽기 좋은 꼴로 (작업자가 터미널에서 부를 때) */
function render(cmd, res) {
  if (res && res.ok === false) return `실패: ${res.message || res.reason || res.error || '알 수 없음'}`;
  if (cmd === 'digest' || cmd === 'worker-prompt') return res.text;
  if (cmd === 'info') {
    if (!res.items.length) return '(공유정보가 비어 있습니다)';
    return res.items.map((x) => `### ${x.key}   (${stamp(x.updatedAt || x.at)})\n${x.text}`).join('\n\n');
  }
  if (cmd === 'info-set') return `공유정보에 ${res.replaced ? '덮어썼습니다' : '적었습니다'}: ${res.key}`;
  if (cmd === 'todos') {
    const L = [];
    for (const it of res.items) {
      if (it.status === 'archived') continue;
      L.push(`[${it.status}] ${it.id} ${it.title}${it.result ? ` · 리포트 ${it.result}` : ''}`);
      if (it.note) L.push(`    ↳ ${it.note}`);
    }
    return L.join('\n') || '(할 일이 없습니다)';
  }
  if (cmd === 'claim') {
    const t = res.todo;
    const L = [`가져왔습니다: ${t.id} ${t.title}`];
    if (res.takenOver) L.push('(앞서 다른 작업자가 들고 있었으나 소식이 끊겨 넘겨받았습니다)');
    if (t.detail) L.push('', t.detail);
    if (t.deps && t.deps.length) L.push('', `먼저 끝난 일: ${t.deps.join(', ')}`);
    if (res.questions && res.questions.length) {
      L.push('', '이 일에서 앞서 오간 질문:');
      for (const q of res.questions) {
        L.push(`  (${q.id}) [${q.status === 'open' ? '답 기다림' : '답 옴'}] ${q.title}`);
        for (const m of q.thread) {
          L.push(`      ${m.by === 'me' ? '사람' : '작업자'}: ${String(m.text).replace(/\n/g, ' ').slice(0, 200)}`);
        }
      }
    }
    if (res.posts && res.posts.length) {
      L.push('', '이 일에 달린 리포트:');
      for (const m of res.posts) L.push(`  ${m.id} ${m.title}`);
    }
    if (res.inProgress && res.inProgress.length) {
      L.push('', '지금 다른 작업자가 들고 있는 일 (부딪히면 defer 로 미룰 것):');
      for (const x of res.inProgress) {
        L.push(`  ${x.id} ${x.title}`);
        if (x.detail) L.push(`      ${String(x.detail).slice(0, 160)}`);
        if (x.touched && x.touched.length) L.push(`      건드린 것: ${x.touched.join(' · ')}`);
      }
    } else {
      L.push('', '지금 다른 작업자가 들고 있는 일은 없습니다.');
    }
    if (res.myPaths && res.myPaths.length) L.push('', `내가 잠근 경로: ${res.myPaths.join(' · ')}`);
    if (res.lockedPaths && res.lockedPaths.length) {
      L.push('', '지금 남이 잠가 둔 경로 (고치지 말 것):');
      for (const x of res.lockedPaths) L.push(`  ${x.path}  ← ${x.title}`);
    }
    L.push('', `임차는 15분입니다. 더 걸리면 heartbeat -t ${t.id} 를 보내세요.`);
    return L.join('\n');
  }
  if (cmd === 'questions') {
    if (!res.items.length) return '(질문이 없습니다)';
    return res.items
      .map((q) => {
        const head = `(${q.id}) [${q.status === 'open' ? '답 기다림' : '답 옴'}] ${q.title}  ${stamp(q.at)}`;
        const opts = (q.options || [])
          .map((o) => `  ${o.n === q.chosen ? '▶' : ' '} ${o.n}. ${o.label}${o.detail ? ` — ${o.detail}` : ''}`)
          .join('\n');
        const body = q.thread
          .map((m) => `  ${m.by === 'me' ? '사람' : '작업자'} (${stamp(m.at)}): ${m.text}`)
          .join('\n');
        return [head, opts, body].filter(Boolean).join('\n');
      })
      .join('\n\n');
  }
  if (cmd === 'ask') {
    return `물었습니다: ${res.id} (선택지 ${res.options}개) — 이 일은 답이 올 때까지 쉽니다. 다음 일로 넘어가세요.`;
  }
  if (cmd === 'read') {
    if (res.post) return res.post.text;
    if (!res.posts.length) return '(리포트가 없습니다)';
    return res.posts.map((m) => (m.text ? m.text : `${m.id} ${m.title}`)).join('\n\n────────────\n\n');
  }
  if (cmd === 'lock') return `잠갔습니다: ${res.paths.join(' · ')}`;
  if (cmd === 'revert') return `되돌렸습니다 (커밋 ${String(res.reverted).slice(0, 8)})`;
  if (cmd === 'post') return `리포트를 남겼습니다: ${res.id}`;
  if (cmd === 'done') return `끝냄: ${res.todo.title}`;
  if (cmd === 'block') return `보류로 두었습니다: ${res.todo.title} — ${res.todo.note || ''}`;
  if (cmd === 'defer') return `미뤘습니다: ${res.todo.title} — 먼저 끝날 일 ${res.after.join(', ')}`;
  if (cmd === 'add') return res.added.map((x) => `${x.id} ${x.title}`).join('\n') || '(추가된 것 없음)';
  if (cmd === 'projects') return res.items.map((x) => `${x.id}  ${x.name}  ${x.cwd}`).join('\n') || '(없음)';
  return JSON.stringify(res, null, 2);
}

function cli(argv) {
  const args = parseArgs(argv);
  const cmd = args._[0] || 'help';
  if (cmd === 'help' || args.help || args.h === true) {
    process.stdout.write(HELP);
    return;
  }
  if (cmd === 'tap') {
    // 흐름을 계속 받아 적는다 — 찍을 것도, 끝날 것도 없다
    call(cmd, args);
    return;
  }
  const finish = (a2) => {
    const res = call(cmd, a2);
    if (args.json) process.stdout.write(JSON.stringify(res) + '\n');
    else process.stdout.write(render(cmd, res) + '\n');
    if (res && res.ok === false) process.exitCode = 1;
  };
  if (args.stdin) {
    let acc = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      acc += d;
    });
    process.stdin.on('end', () => finish(Object.assign({}, args, { b: acc })));
    return;
  }
  finish(args);
}

if (require.main === module) cli(process.argv.slice(2));
else module.exports = { call, dataRoot, projectDir, BOARD_PATH, workerPrompt, stamp, pickJson };
