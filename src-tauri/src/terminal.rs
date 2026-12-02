//! 터미널 — 앱 안의 셸 창. 셸을 PTY(Windows ConPTY·Linux openpty)로 띄운다.
//!
//! - 셸은 이름표(key)마다 하나씩이다: 프로젝트 선택 화면의 터미널("home", 홈 폴더에서 시작)과 프로젝트 화면 뷰어 아래의
//!   프로젝트별 터미널("p-<프로젝트 id>", 그 프로젝트 폴더에서 시작, 원격(SSH) 프로젝트는 ssh로 접속한 원격 폴더). 동시에 8개까지이고
//!   넘으면 화면에서 떼어 둔 가장 오래된 셸부터 끈다.
//! - 셸 종류·인자·시작 폴더는 여기서 고정한다. 화면(웹뷰)은 입력 글자, 창 크기만 보낼 수 있고, 시작 폴더는 등록된 프로젝트만 쓸 수 있다.
//! - 출력은 바이트 그대로 화면에 넘기고, 최근 256KB만 메모리에 보관한다(다른 화면에 갔다 돌아오면 다시 그려 줌).
//!   디스크·로그에는 입력도 출력도 남기지 않는다.
//! - 웹뷰가 보낸 글자가 사람이 친 것인지 스크립트가 넣은 것인지는 여기서 구별할 수 없다(웹뷰를 믿는 구조).

use crate::remote::{self, sh_quote};
use crate::data;
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};

/// 다시 그리기용으로 보관하는 최근 출력의 최대 크기
const MAX_BUFFER: usize = 256 * 1024;

/// 출력을 화면에 넘기는 함수. false를 돌려주면(화면이 사라짐) 더 보내지 않는다
type Sink = Box<dyn FnMut(&[u8]) -> bool + Send>;

#[derive(Default)]
struct Shared {
    buffer: Vec<u8>,
    sink: Option<Sink>,
    alive: bool,
    /// 셸을 띄운 횟수 번호: 시작 감시가 셸을 다시 띄우면 올라간다. 옛 셸의 출력·종료는 번호가 달라 무시한다
    generation: u64,
    /// 이스케이프 시퀀스·제어 문자를 뺀 보이는 글자가 한 번이라도 나왔는지 (시작 감시용 — 읽을 때마다 갱신하고 버퍼를 다시 훑지 않는다)
    output_seen: bool,
    scan: VtScan,
}

impl Shared {
    /// 출력을 보관하고(최근 MAX_BUFFER만) 화면으로 넘긴다
    fn push(&mut self, bytes: &[u8]) {
        if !self.output_seen && self.scan.feed(bytes) {
            self.output_seen = true;
        }
        self.buffer.extend_from_slice(bytes);
        if self.buffer.len() > MAX_BUFFER {
            let cut = self.buffer.len() - MAX_BUFFER;
            self.buffer.drain(..cut);
        }
        if let Some(sink) = self.sink.as_mut() {
            if !sink(bytes) {
                self.sink = None;
            }
        }
    }
}

/// 다시 그릴 때는 터미널이 답을 보내게 만드는 질문(커서 위치 ESC[6n, 장치 속성 ESC[c·ESC[0c)을 뺀다 —
/// 이미 지난 질문에 화면이 또 답하면 그 답이 글자로 셸 입력에 섞여 들어간다.
fn strip_queries(bytes: &[u8]) -> Vec<u8> {
    const QUERIES: [&[u8]; 3] = [b"[6n", b"[0c", b"[c"];
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(q) = QUERIES.iter().find(|q| bytes[i..].starts_with(q)) {
            i += q.len();
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

/// 셸이 끝났을 때 불리는 함수 (시작 감시가 셸을 다시 띄워도 같은 함수를 쓴다)
type ExitFn = Arc<Mutex<Box<dyn Fn() + Send>>>;

/// 시작한 셸이 이만큼 지나도 아무 출력이 없으면 멈춘 것으로 보고 한 번 다시 띄운다 (Windows ConPTY가 드물게 출력 없이 멈춘다)
const START_WATCHDOG: std::time::Duration = std::time::Duration::from_secs(5);

/// 시작 감시가 셸을 다시 띄워야 하는지: 셸이 살아 있고, 아직 출력이 하나도 없고, 아직 다시 띄운 적이 없을 때만 (한 번만)
pub(crate) fn needs_respawn(alive: bool, output_seen: bool, generation: u64) -> bool {
    alive && !output_seen && generation == 0
}

/// 출력에서 "셸이 실제로 뭔가 썼는지"를 가리는 작은 VT 해석기. ConPTY(conhost)는 셸이 돌지 않아도 시작할 때 자기 제어 시퀀스
/// (ESC[?9001h·ESC[2J 등)를 내보내므로 바이트 수만으로는 알 수 없다. 이스케이프 시퀀스(CSI·OSC·DCS 등)와 제어 문자·공백을 뺀 뒤
/// 보이는 글자가 하나라도 나오면 출력이 있는 것이다. 읽기 조각이 시퀀스 중간에서 끊겨도 되도록 상태를 이어 간다.
#[derive(Default, Clone, Copy, PartialEq, Debug)]
enum VtState {
    #[default]
    Ground,
    /// ESC 다음 (중간 문자 0x20~0x2f가 올 수 있다)
    Esc,
    /// ESC [ … 끝 문자(0x40~0x7e)까지
    Csi,
    /// ESC ] · ESC P · ESC X · ESC ^ · ESC _ … BEL 또는 ST(ESC \)까지
    Str,
    /// Str 안에서 ESC를 만났다 (다음이 `\`면 끝)
    StrEsc,
}

#[derive(Default)]
struct VtScan(VtState);

impl VtScan {
    /// 조각을 먹이고 보이는 글자가 있었는지 돌려준다
    fn feed(&mut self, bytes: &[u8]) -> bool {
        let mut printable = false;
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            match self.0 {
                VtState::Ground => match b {
                    0x1b => self.0 = VtState::Esc,
                    0x00..=0x20 | 0x7f => {}
                    _ => printable = true,
                },
                VtState::Esc => match b {
                    b'[' => self.0 = VtState::Csi,
                    b']' | b'P' | b'X' | b'^' | b'_' => self.0 = VtState::Str,
                    0x20..=0x2f => {}
                    0x1b => {}
                    _ => self.0 = VtState::Ground,
                },
                VtState::Csi => match b {
                    0x40..=0x7e => self.0 = VtState::Ground,
                    0x1b => self.0 = VtState::Esc,
                    _ => {}
                },
                VtState::Str => match b {
                    0x07 => self.0 = VtState::Ground,
                    0x1b => self.0 = VtState::StrEsc,
                    _ => {}
                },
                VtState::StrEsc => {
                    if b == b'\\' {
                        self.0 = VtState::Ground;
                    } else {
                        self.0 = VtState::Esc;
                        continue; // 이 글자는 새 ESC 시퀀스의 다음 글자로 다시 본다
                    }
                }
            }
            i += 1;
        }
        printable
    }
}

/// PTY 한 쌍과 그 위의 셸 (다시 띄우면 통째로 바뀐다)
struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    size: PtySize,
}

/// 셸 하나와 연결된 PTY
pub struct Session {
    /// 셸을 띄울 때마다 올라가는 번호 (옛 셸의 종료 알림이 새 셸에 섞이지 않게 구별한다)
    id: u64,
    shared: Arc<Mutex<Shared>>,
    pty: Arc<Mutex<Pty>>,
    on_exit: ExitFn,
}

/// PTY를 열고 셸을 띄운 뒤 출력을 읽는 스레드와 끝나기를 기다리는 스레드를 시작한다. generation이 현재 번호와 다르면(다시 띄워 옛 셸이 된 경우) 출력·종료를 무시한다
fn spawn_pty(cmd: CommandBuilder, size: PtySize, shared: &Arc<Mutex<Shared>>, generation: u64, on_exit: &ExitFn) -> Result<Pty, String> {
    let pair = native_pty_system().openpty(size).map_err(|e| format!("PTY_FAILED: {e}"))?;
    let mut child: Box<dyn Child + Send + Sync> = pair.slave.spawn_command(cmd).map_err(|e| format!("SHELL_FAILED: {e}"))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| format!("PTY_FAILED: {e}"))?;
    let writer = pair.master.take_writer().map_err(|e| format!("PTY_FAILED: {e}"))?;
    let killer = child.clone_killer();

    let out = shared.clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut s = out.lock().unwrap();
                    if s.generation != generation {
                        break;
                    }
                    s.push(&chunk[..n]);
                }
            }
        }
    });
    // 셸이 끝나기를 기다린다 (ConPTY는 셸이 끝나도 읽기 쪽이 바로 닫히지 않는다)
    let state = shared.clone();
    let exit = on_exit.clone();
    std::thread::spawn(move || {
        let _ = child.wait();
        {
            let mut s = state.lock().unwrap();
            if s.generation != generation {
                return; // 시작 감시가 다시 띄우려고 끈 옛 셸 — 세션이 끝난 것이 아니다
            }
            s.alive = false;
        }
        (exit.lock().unwrap())();
    });
    Ok(Pty { master: pair.master, writer, killer, size })
}

impl Session {
    /// 셸을 띄운다. 셸이 끝나면 on_exit가 한 번 불린다.
    pub fn start(cmd: CommandBuilder, cols: u16, rows: u16, on_exit: impl Fn() + Send + 'static) -> Result<Session, String> {
        let size = PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 };
        let shared = Arc::new(Mutex::new(Shared { alive: true, ..Default::default() }));
        let on_exit: ExitFn = Arc::new(Mutex::new(Box::new(on_exit)));
        let pty = spawn_pty(cmd, size, &shared, 0, &on_exit)?;
        Ok(Session { id: 0, shared, pty: Arc::new(Mutex::new(pty)), on_exit })
    }

    /// 시작 감시: START_WATCHDOG 안에 아무 출력이 없으면 그 셸을 끄고 같은 세션 안에서 한 번만 다시 띄운다 (화면은 그대로 이어진다, 반복하지 않는다)
    pub fn arm_start_watchdog(&self, cmd: CommandBuilder) {
        let (shared, pty, on_exit) = (self.shared.clone(), self.pty.clone(), self.on_exit.clone());
        std::thread::spawn(move || {
            std::thread::sleep(START_WATCHDOG);
            {
                let mut s = shared.lock().unwrap();
                if !needs_respawn(s.alive, s.output_seen, s.generation) {
                    return;
                }
                s.generation = 1; // 옛 셸의 종료가 세션 종료로 번지지 않게 끄기 전에 올린다
            }
            let mut guard = pty.lock().unwrap();
            let _ = guard.killer.kill();
            match spawn_pty(cmd, guard.size, &shared, 1, &on_exit) {
                Ok(new) => *guard = new,
                Err(_) => {
                    shared.lock().unwrap().alive = false;
                    (on_exit.lock().unwrap())();
                }
            }
        });
    }

    pub fn alive(&self) -> bool {
        self.shared.lock().unwrap().alive
    }

    /// 화면에 연결되어 있는지 (연결이 없으면 셸만 살아 있는 상태)
    fn attached(&self) -> bool {
        self.shared.lock().unwrap().sink.is_some()
    }

    /// 출력을 받을 곳을 바꾼다. 그동안 쌓인 출력을 먼저 보내고(순서가 섞이지 않게 같은 잠금 안에서) 이어서 새 출력을 보낸다.
    pub fn set_sink(&self, mut sink: Sink) {
        let mut s = self.shared.lock().unwrap();
        if !s.buffer.is_empty() && !sink(&strip_queries(&s.buffer)) {
            return;
        }
        s.sink = Some(sink);
    }

    pub fn clear_sink(&self) {
        self.shared.lock().unwrap().sink = None;
    }

    pub fn write(&mut self, data: &[u8]) -> Result<(), String> {
        if !self.alive() {
            return Err("TERMINAL_ENDED".into());
        }
        let mut pty = self.pty.lock().unwrap();
        pty.writer.write_all(data).and_then(|_| pty.writer.flush()).map_err(|e| format!("TERMINAL_WRITE_FAILED: {e}"))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let size = PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 };
        let mut pty = self.pty.lock().unwrap();
        pty.size = size;
        pty.master.resize(size).map_err(|e| format!("PTY_FAILED: {e}"))
    }

    pub fn kill(&mut self) {
        let _ = self.pty.lock().unwrap().killer.kill();
    }

    #[cfg(test)]
    fn buffered(&self) -> Vec<u8> {
        self.shared.lock().unwrap().buffer.clone()
    }
}

/// 동시에 둘 수 있는 셸 수 (넘으면 화면에서 떼어 둔 가장 오래된 셸부터 끈다)
const MAX_SESSIONS: usize = 8;

#[derive(Default)]
pub struct TerminalState {
    sessions: Mutex<HashMap<String, Session>>,
    /// 셸을 새로 띄울 때마다 올라간다
    next_id: Arc<AtomicU64>,
}

impl TerminalState {
    /// 앱을 끌 때 셸 프로세스도 함께 끈다
    pub fn shutdown(&self) {
        for (_, mut s) in self.sessions.lock().unwrap().drain() {
            s.kill();
        }
    }
}

/// 셸 이름표: 영문·숫자·-·_ 64자 이하 ("home" 또는 "p-<프로젝트 id>")
pub(crate) fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 셸이 8개를 넘을 때 끌 셸: 화면에 연결되지 않은 것 중 가장 오래된(번호가 작은) 것. (이름표, 번호, 화면 연결 여부) 목록에서 고른다
pub(crate) fn pick_eviction(sessions: &[(String, u64, bool)]) -> Option<String> {
    sessions.iter().filter(|(_, _, attached)| !attached).min_by_key(|(_, id, _)| *id).map(|(key, _, _)| key.clone())
}

fn home_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().home_dir().ok().filter(|p| p.is_dir())
}

/// 이 PC에서 쓸 셸 명령. Windows: pwsh(PowerShell 7)가 PATH에 있으면 그것, 없으면 PowerShell 5.1. Linux: $SHELL(없으면 /bin/bash)
pub fn shell_command(home: Option<PathBuf>) -> CommandBuilder {
    #[cfg(windows)]
    let mut cmd = {
        let has_pwsh = std::env::var_os("PATH")
            .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join("pwsh.exe").is_file()))
            .unwrap_or(false);
        let mut c = CommandBuilder::new(if has_pwsh { "pwsh.exe" } else { "powershell.exe" });
        // 한글·일본어가 외부 프로그램 출력에서도 깨지지 않도록 입출력을 UTF-8로 맞춘다
        c.args([
            "-NoLogo",
            "-NoExit",
            "-Command",
            "[Console]::InputEncoding=[Console]::OutputEncoding=$OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
        ]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = CommandBuilder::new(std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/bash".into()));
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if let Some(dir) = home {
        cmd.cwd(dir);
    }
    cmd
}

// ── 프로젝트 터미널: 시작 폴더(로컬) 또는 ssh 접속(원격) ──

/// `\\?\C:\…` → `C:\…` (네트워크 `\\?\UNC\…`는 그대로 둔다). 확장 경로 접두사는 셸의 시작 폴더로 쓸 수 없다
pub(crate) fn strip_verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

/// 원격 폴더에서 로그인 셸을 시작하는 명령 (경로는 sh_quote 처리)
fn remote_command(path: &str) -> Result<String, String> {
    Ok(format!("cd {} && exec ${{SHELL:-sh}} -l", sh_quote(path)?))
}

/// ssh로 원격 셸을 여는 인자: 비밀번호·확인 질문을 터미널에서 받아야 하므로 BatchMode는 뺀다. 첫 칸은 프로그램 이름
pub(crate) fn ssh_args(options: &[String], host: &str, path: &str) -> Result<Vec<String>, String> {
    let mut args = vec![if cfg!(windows) { "ssh.exe" } else { "ssh" }.to_string()];
    let mut skip = false;
    for (i, a) in options.iter().enumerate() {
        if skip {
            skip = false;
            continue;
        }
        if a == "-o" && options.get(i + 1).is_some_and(|v| v == "BatchMode=yes") {
            skip = true;
            continue;
        }
        args.push(a.clone());
    }
    args.push("-t".into());
    args.push("--".into());
    args.push(host.into());
    args.push(remote_command(path)?);
    Ok(args)
}

/// ssh 셸 명령 (args[0]이 프로그램)
fn ssh_shell_command(args: &[String]) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(&args[0]);
    cmd.args(&args[1..]);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd
}

/// 등록된 프로젝트 폴더에서 시작하는 셸 명령을 만든다. 로컬은 그 폴더, 원격(SSH)은 접속 정보로 ssh (접속은 이 터미널 안에서 이뤄진다)
fn project_command(app: &AppHandle, root: &str) -> Result<CommandBuilder, String> {
    if root.starts_with(remote::ROOT_PREFIX) {
        let (host_id, path) = remote::parse_root(root).ok_or("NOT_REGISTERED")?;
        let projects = data::load(app, "projects").unwrap_or_default();
        let registered = projects.as_array().into_iter().flatten().any(|p| {
            p.pointer("/location/remote/hostId").and_then(|v| v.as_str()) == Some(host_id.as_str())
                && p.pointer("/location/path").and_then(|v| v.as_str()).is_some_and(|stored| stored.trim_end_matches('/') == path)
        });
        if !registered {
            return Err("NOT_REGISTERED".into());
        }
        let host = remote::find_host(app, &host_id)?;
        return Ok(ssh_shell_command(&ssh_args(&host.ssh_options("yes"), &host.host, &path)?));
    }
    let dir = crate::workspace::registered_root(app, root)?;
    Ok(shell_command(Some(strip_verbatim(&dir))))
}

fn start_session(app: &AppHandle, state: &TerminalState, key: &str, root: Option<&str>, cols: u16, rows: u16) -> Result<Session, String> {
    let cmd = match root {
        Some(root) => project_command(app, root)?,
        None => shell_command(home_dir(app)),
    };
    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    let name = key.to_string();
    // 시작 감시용 (Windows 로컬 셸만 — ssh는 접속이 오래 걸려 출력이 늦을 수 있다)
    let watch_cmd = if cfg!(windows) && !root.is_some_and(|r| r.starts_with(remote::ROOT_PREFIX)) { Some(cmd.clone()) } else { None };
    let mut session = Session::start(cmd, cols, rows, move || {
        // 지금 이 이름표의 셸이 이 셸일 때만 알린다 (다시 시작하거나 끈 옛 셸의 종료는 알리지 않는다)
        let current = handle.state::<TerminalState>().sessions.lock().ok().and_then(|m| m.get(&name).map(|s| s.id));
        if current == Some(id) {
            let _ = handle.emit("terminal-exit", name.clone());
        }
    })?;
    session.id = id;
    if let Some(cmd) = watch_cmd {
        session.arm_start_watchdog(cmd);
    }
    Ok(session)
}

/// 새 셸을 둘 자리를 만든다: 8개가 차 있으면 화면에서 떼어 둔 가장 오래된 셸을 끈다
fn make_room(sessions: &mut HashMap<String, Session>) -> Result<(), String> {
    if sessions.len() < MAX_SESSIONS {
        return Ok(());
    }
    let list: Vec<(String, u64, bool)> = sessions.iter().map(|(k, s)| (k.clone(), s.id, s.attached())).collect();
    let victim = pick_eviction(&list).ok_or("TERMINAL_LIMIT")?;
    if let Some(mut old) = sessions.remove(&victim) {
        old.kill();
    }
    Ok(())
}

fn make_sink(on_data: Channel<InvokeResponseBody>) -> Sink {
    Box::new(move |bytes| on_data.send(InvokeResponseBody::Raw(bytes.to_vec())).is_ok())
}

/// 화면을 연결한다. 그 이름표의 셸이 없으면 시작하고(root가 있으면 그 프로젝트 폴더, 없으면 홈 폴더), 보관해 둔 최근 출력을 먼저 보낸다. 셸이 살아 있으면 true
#[tauri::command]
pub async fn terminal_attach(app: AppHandle, key: String, root: Option<String>, cols: u16, rows: u16, on_data: Channel<InvokeResponseBody>) -> Result<bool, String> {
    // 셸 시작·PTY 쓰기는 막힐 수 있으므로 메인(GTK) 스레드가 아닌 백그라운드 스레드에서 한다
    blocking(move || {
        if !valid_key(&key) {
            return Err("INVALID_TERMINAL".into());
        }
        let state = app.state::<TerminalState>();
        let mut guard = state.sessions.lock().unwrap();
        if !guard.contains_key(&key) {
            make_room(&mut guard)?;
            let session = start_session(&app, &state, &key, root.as_deref(), cols, rows)?;
            guard.insert(key.clone(), session);
        }
        let session = guard.get(&key).unwrap();
        let _ = session.resize(cols, rows);
        session.set_sink(make_sink(on_data));
        Ok(session.alive())
    })
    .await
}

/// 블로킹 작업을 백그라운드 스레드에서 돌린다
async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job).await.map_err(|e| e.to_string())?
}

/// 화면이 사라질 때 연결만 끊는다 (셸은 계속 살아 있다)
#[tauri::command]
pub fn terminal_detach(state: State<'_, TerminalState>, key: String) {
    if let Some(s) = state.sessions.lock().unwrap().get(&key) {
        s.clear_sink();
    }
}

/// 사용자가 친 글자를 셸에 보낸다
#[tauri::command]
pub async fn terminal_write(app: AppHandle, key: String, data: String) -> Result<(), String> {
    // 글자 순서가 뒤바뀌지 않도록 쓰기를 도착 순서대로 한 번에 하나씩 처리한다 (tokio Mutex는 대기 순서를 지킨다)
    static WRITE_ORDER: tauri::async_runtime::Mutex<()> = tauri::async_runtime::Mutex::const_new(());
    let _turn = WRITE_ORDER.lock().await;
    blocking(move || {
        let state = app.state::<TerminalState>();
        let mut guard = state.sessions.lock().unwrap();
        match guard.get_mut(&key) {
            Some(s) => s.write(data.as_bytes()),
            None => Err("TERMINAL_ENDED".into()),
        }
    })
    .await
}

#[tauri::command]
pub async fn terminal_resize(app: AppHandle, key: String, cols: u16, rows: u16) -> Result<(), String> {
    blocking(move || {
        let state = app.state::<TerminalState>();
        let guard = state.sessions.lock().unwrap();
        match guard.get(&key) {
            Some(s) => s.resize(cols, rows),
            None => Ok(()),
        }
    })
    .await
}

/// 그 이름표의 셸을 끄고 새로 시작한다 ("종료됨 · 다시 시작")
#[tauri::command]
pub async fn terminal_restart(app: AppHandle, key: String, root: Option<String>, cols: u16, rows: u16, on_data: Channel<InvokeResponseBody>) -> Result<bool, String> {
    blocking(move || {
        if !valid_key(&key) {
            return Err("INVALID_TERMINAL".into());
        }
        let state = app.state::<TerminalState>();
        let mut guard = state.sessions.lock().unwrap();
        if let Some(mut old) = guard.remove(&key) {
            old.kill();
        }
        make_room(&mut guard)?;
        let session = start_session(&app, &state, &key, root.as_deref(), cols, rows)?;
        session.set_sink(make_sink(on_data));
        let alive = session.alive();
        guard.insert(key, session);
        Ok(alive)
    })
    .await
}

#[cfg(test)]
#[path = "tests/terminal.rs"]
mod tests;
