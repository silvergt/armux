'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** 렌더러에 노출되는 안전한 API (contextIsolation 사용) */
contextBridge.exposeInMainWorld('armux', {
  platform: process.platform,

  hosts: {
    list: () => ipcRenderer.invoke('hosts:list'),
    save: (profile) => ipcRenderer.invoke('hosts:save', profile),
    remove: (id) => ipcRenderer.invoke('hosts:remove', id),
    canSavePassword: () => ipcRenderer.invoke('hosts:canSavePassword'),
    // 저장해 둔 비밀번호 보기 (접속 창에서 사람이 눌렀을 때만)
    reveal: (id) => ipcRenderer.invoke('hosts:reveal', id)
  },

  ssh: {
    connect: (payload) => ipcRenderer.invoke('ssh:connect', payload),
    spawnLocal: (size) => ipcRenderer.invoke('local:spawn', { size }),
    write: (id, data) => ipcRenderer.send('ssh:write', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.send('ssh:resize', { id, cols, rows }),
    close: (id) => ipcRenderer.send('ssh:close', { id }),
    onReady: (cb) => ipcRenderer.on('ssh:ready', (e, p) => cb(p)),
    onData: (cb) => ipcRenderer.on('ssh:data', (e, p) => cb(p)),
    onExit: (cb) => ipcRenderer.on('ssh:exit', (e, p) => cb(p)),
    onError: (cb) => ipcRenderer.on('ssh:error', (e, p) => cb(p)),
    // 판 상태 관찰기(서버에 직접 물어본 결과)가 한 틱마다 보내 준다
    onPaneState: (cb) => ipcRenderer.on('pane:state', (e, p) => cb(p)),
    // 글자 그림 캐시가 깨질 만한 일(절전 복귀·GPU 재시작·배율 변경)이 생겼다
    onGlyphsStale: (cb) => ipcRenderer.on('ui:glyphsStale', (e, p) => cb(p))
  },

  /** 터미널에서 도는 Claude 를 채팅 화면으로 보기 */
  claudechat: {
    find: (payload) => ipcRenderer.invoke('claudechat:find', payload),
    // armux 세션 (서버에서 헤드리스로 도는 Claude)
    agentInstall: (sessionId) => ipcRenderer.invoke('agent:install', { sessionId }),
    agentStart: (payload) => ipcRenderer.invoke('agent:start', payload),
    agentList: (sessionId) => ipcRenderer.invoke('agent:list', { sessionId }),
    agentSend: (sessionId, id, text) => ipcRenderer.invoke('agent:send', { sessionId, id, text }),
    agentInterrupt: (sessionId, id) => ipcRenderer.invoke('agent:interrupt', { sessionId, id }),
    // 권한 질문에 예·아니오로 답한다 (채팅의 승인 단추)
    agentAnswer: (sessionId, id, ask) => ipcRenderer.invoke('agent:answer', { sessionId, id, ask }),
    agentStop: (sessionId, id) => ipcRenderer.invoke('agent:stop', { sessionId, id }),
    read: (payload) => ipcRenderer.invoke('claudechat:read', payload)
  },

  /** HTML 을 쪽으로 보기 (뷰어의 "웹으로 보기") */
  preview: {
    html: (payload) => ipcRenderer.invoke('preview:html', payload),
    // PDF 처럼 그대로 열어야 하는 파일
    file: (payload) => ipcRenderer.invoke('preview:file', payload)
  },

  /** 파일 탐색기(SFTP) */
  sftp: {
    open: (payload) => ipcRenderer.invoke('sftp:open', payload),
    list: (id, path) => ipcRenderer.invoke('sftp:list', { id, path }),
    realpath: (id, path) => ipcRenderer.invoke('sftp:realpath', { id, path }),
    mkdir: (id, path) => ipcRenderer.invoke('sftp:mkdir', { id, path }),
    createFile: (id, path) => ipcRenderer.invoke('sftp:createFile', { id, path }),
    rename: (id, from, to) => ipcRenderer.invoke('sftp:rename', { id, from, to }),
    remove: (id, path) => ipcRenderer.invoke('sftp:remove', { id, path }),
    readFile: (id, path) => ipcRenderer.invoke('sftp:readFile', { id, path }),
    writeFile: (id, path, base64) => ipcRenderer.invoke('sftp:writeFile', { id, path, base64 }),
    parquetPreview: (payload) => ipcRenderer.invoke('sftp:parquetPreview', payload),
    runNotebook: (payload) => ipcRenderer.invoke('sftp:runNotebook', payload),
    download: (payload) => ipcRenderer.invoke('sftp:download', payload),
    upload: (payload) => ipcRenderer.invoke('sftp:upload', payload),
    pickUpload: (directory) => ipcRenderer.invoke('sftp:pickUpload', { directory }),
    dragOut: (payload) => ipcRenderer.invoke('sftp:dragOut', payload),
    close: (id) => ipcRenderer.send('sftp:close', { id }),
    onProgress: (cb) => ipcRenderer.on('sftp:progress', (e, p) => cb(p))
  },

  /** 앱 정보 / 자동 업데이트 */
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openExternal: (url) => ipcRenderer.send('app:openExternal', url)
  },
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    state: () => ipcRenderer.invoke('update:state'),
    openReleases: () => ipcRenderer.send('update:openReleases'),
    onState: (cb) => ipcRenderer.on('update:state', (e, p) => cb(p))
  },

  /** 창 제어 */
  win: {
    toggleFullScreen: () => ipcRenderer.send('win:toggleFullScreen'),
    toggleDevTools: () => ipcRenderer.send('win:toggleDevTools'),
    // 성능 기록에 실을 메인 프로세스 CPU (최근 1분)
    perfMain: () => ipcRenderer.invoke('perf:main')
  },

  /** AI 채팅 (원격 claude -p / codex exec) */
  ai: {
    ask: (sessionId, prompt, resumeId, tool) =>
      ipcRenderer.invoke('ai:ask', { sessionId, prompt, resumeId, tool }),
    /** 스트리밍판: onDelta 로 사고 과정/답변 조각이 온다 */
    askStream: (reqId, sessionId, prompt, resumeId, tool) =>
      ipcRenderer.invoke('ai:askStream', { reqId, sessionId, prompt, resumeId, tool }),
    onDelta: (cb) => ipcRenderer.on('ai:delta', (e, p) => cb(p)),
    /** 이 서버에 깔려 있는 AI CLI 목록 { claude, codex } */
    tools: (sessionId) => ipcRenderer.invoke('ai:tools', { sessionId })
  },

  /** 웹 페인 (판 안의 브라우저) */
  web: {
    chromeInfo: () => ipcRenderer.invoke('web:chromeInfo'),
    favList: () => ipcRenderer.invoke('web:favList'),
    favAdd: (item) => ipcRenderer.invoke('web:favAdd', item),
    favRemove: (url) => ipcRenderer.invoke('web:favRemove', { url }),
    historySuggest: (query) => ipcRenderer.invoke('web:historySuggest', { query }),
    /** webview 가 새 창을 요청하면(target=_blank) 새 탭으로 열라는 신호 */
    onOpenInNewTab: (cb) => ipcRenderer.on('web:openInNewTab', (e, p) => cb(p)),
    openExternal: (url) => ipcRenderer.send('web:openExternal', url),
    /** 크롬처럼 보이게 할 User-Agent (Electron 표시를 뺀다) */
    userAgent: () =>
      `Mozilla/5.0 (${
        process.platform === 'win32'
          ? 'Windows NT 10.0; Win64; x64'
          : process.platform === 'darwin'
            ? 'Macintosh; Intel Mac OS X 10_15_7'
            : 'X11; Linux x86_64'
      }) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
  },

  /** 메모장 (<userData>/notes/*.md) */
  notes: {
    list: () => ipcRenderer.invoke('notes:list'),
    read: (name) => ipcRenderer.invoke('notes:read', { name }),
    write: (name, content) => ipcRenderer.invoke('notes:write', { name, content }),
    create: (name) => ipcRenderer.invoke('notes:create', { name }),
    rename: (from, to) => ipcRenderer.invoke('notes:rename', { from, to }),
    remove: (name) => ipcRenderer.invoke('notes:remove', { name }),
    reveal: () => ipcRenderer.invoke('notes:reveal'),
    dir: () => ipcRenderer.invoke('notes:dir')
  },

  /**
   * 할 일 판 (서버의 공유보드).
   * 프로젝트·할 일·칠판 글은 접속한 그 서버에 저장된다.
   */
  todo: {
    install: (sessionId) => ipcRenderer.invoke('todo:install', { sessionId }),
    call: (sessionId, cmd, args, timeout) => ipcRenderer.invoke('todo:call', { sessionId, cmd, args, timeout })
  },

  /** 마지막 탭 구성 저장/복원 */
  session: {
    load: () => ipcRenderer.invoke('session:load'),
    save: (snapshot) => ipcRenderer.send('session:save', snapshot)
  },

  /** 앱 밖 알림 (창이 가려져 있을 때 완료/대기를 알린다) */
  notify: {
    alert: (payload) => ipcRenderer.send('notify:alert', payload),
    badge: (count) => ipcRenderer.send('notify:badge', { count }),
    onJump: (cb) => ipcRenderer.on('notify:jump', (e, p) => cb(p))
  },

  /** 절전/복귀 — 깨어나면 끊긴 판을 다시 붙인다 */
  power: {
    onSuspend: (cb) => ipcRenderer.on('power:suspend', () => cb()),
    onResume: (cb) => ipcRenderer.on('power:resume', () => cb())
  },

  /** 켬/끔 설정을 시스템 메뉴 체크 표시에 반영 */
  settings: {
    sync: (opts) => ipcRenderer.send('settings:sync', opts),
    // 바뀐 단축키 — 맥은 시스템 메뉴가 키를 먼저 가져가므로 메뉴를 다시 세워야 한다
    keybinds: (map) => ipcRenderer.send('settings:keybinds', map),
    uiTheme: (mode) => ipcRenderer.send('settings:uiTheme', mode)
  },

  /** 끌어다 놓은 파일 · 붙여넣은 그림을 서버로 (Claude Code 가 읽을 수 있게) */
  drop: {
    upload: (sessionId, connect, localPaths) =>
      ipcRenderer.invoke('drop:upload', { sessionId, connect, localPaths }),
    pasteImage: (sessionId, connect) => ipcRenderer.invoke('drop:pasteImage', { sessionId, connect }),
    tidy: (sessionId) => ipcRenderer.invoke('drop:tidy', { sessionId })
  },

  /** 포트 포워딩 (서버에서 열린 포트를 내 PC 로) */
  ports: {
    start: (sessionId, remotePort, remoteHost, localPort) =>
      ipcRenderer.invoke('ports:start', { sessionId, remotePort, remoteHost, localPort }),
    stop: (id) => ipcRenderer.invoke('ports:stop', { id }),
    list: (sessionId) => ipcRenderer.invoke('ports:list', { sessionId })
  },

  /** 원격 서버의 Claude Code 로그인/사용량 정보 */
  claude: {
    info: (sessionId) => ipcRenderer.invoke('claude:info', { sessionId }),
    installHooks: (sessionId) => ipcRenderer.invoke('claude:installHooks', { sessionId })
  },

  /** Codex(OpenAI) 계정 / 사용량 / 완료 알림 */
  codex: {
    info: (sessionId) => ipcRenderer.invoke('codex:info', { sessionId }),
    installHooks: (sessionId) => ipcRenderer.invoke('codex:installHooks', { sessionId })
  },

  util: {
    pickKeyFile: () => ipcRenderer.invoke('util:pickKeyFile'),
    clipboardRead: () => ipcRenderer.invoke('util:clipboardRead'),
    clipboardWrite: (text) => ipcRenderer.send('util:clipboardWrite', text),
    /** 포커스된 입력칸에 네이티브 편집 명령 (붙여넣기는 이 길로만 된다) */
    edit: (kind) => ipcRenderer.send('util:edit', { kind }),
    openExternal: (url) => ipcRenderer.send('app:openExternal', url),
    confirm: (message, detail, okLabel) => ipcRenderer.invoke('util:confirm', { message, detail, okLabel }),
    /** 드롭된 File 객체의 실제 경로 (Electron 32+ 에서는 file.path 가 없어 이 API 를 써야 한다) */
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file);
      } catch (e) {
        return '';
      }
    }
  },

  /** 메뉴/단축키에서 오는 명령 */
  onMenu: (cb) => {
    const channels = [
      'menu:new-group',
      'menu:new-subtab',
      'menu:split-vertical',
      'menu:split-horizontal',
      'menu:close-tab',
      'menu:ai',
      'menu:quickmemo',
      'menu:copy',
      'menu:paste',
      'menu:cut',
      'menu:selectAll',
      'menu:find',
      'menu:font',
      'menu:help-tmux',
      'menu:help-shortcuts',
      'menu:about',
      'menu:settings',
      'menu:update',
      'menu:toggle-explorer',
      'menu:toggle-notes',
      'menu:option'
    ];
    for (const ch of channels) {
      ipcRenderer.on(ch, (e, arg) => cb(ch.replace('menu:', ''), arg));
    }
  }
});
