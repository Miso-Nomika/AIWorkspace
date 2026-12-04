//! Codex CLI 설치·로그인 확인과, Codex를 창 없이 시간 제한을 두고 실행하는 공용 함수.
//! 상태 확인은 대시보드가 앱 시작 때 한 번과 "다시 확인"을 누를 때만 부른다 (주기 확인 없음). 이 PC의 Codex만 본다.

use crate::agent::{base_command, find_executable, kill_tree};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(15);

pub const INSTALL_HINT: &str = "npm install -g @openai/codex";
pub const LOGIN_HINT: &str = "codex login";

#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CodexStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub logged_in: bool,
    pub detail: Option<String>,
}

/// 실행 결과 (시간이 넘으면 timed_out, code는 None)
pub struct RunOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// CLI를 창 없이 실행한다. stdin 글이 있으면 표준 입력으로 넣고 닫는다. 시간이 넘으면 프로세스 트리를 끝내고 그때까지의 출력을 돌려준다.
/// 실행 자체를 못 하면 None
pub fn run_cli(exe: &Path, cwd: Option<&Path>, args: &[&str], stdin_text: Option<&str>, timeout: Duration) -> Option<RunOutput> {
    let mut cmd = base_command(exe);
    cmd.args(args).stdin(if stdin_text.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().ok()?;
    if let (Some(text), Some(mut stdin)) = (stdin_text, child.stdin.take()) {
        let text = text.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    fn drain<R: Read + Send + 'static>(stream: Option<R>) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut s) = stream {
                let _ = s.read_to_end(&mut bytes);
            }
            String::from_utf8_lossy(&bytes).to_string()
        })
    }
    let out = drain(child.stdout.take());
    let err = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status.code(), false),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                kill_tree(child.id());
                let _ = child.wait();
                break (None, true);
            }
        }
    };
    Some(RunOutput { code, stdout: out.join().unwrap_or_default(), stderr: err.join().unwrap_or_default(), timed_out })
}

/// 설치된 Codex 실행 파일
pub fn executable() -> Option<PathBuf> {
    find_executable(&["codex"])
}

/// `codex --version` 출력(예: "codex-cli 0.167.2")에서 버전 글을 뽑는다
pub fn parse_version(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let last = line.split_whitespace().last()?;
    Some(last.trim_start_matches('v').to_string())
}

/// 상태 판정 (순수 함수). version: 버전 확인 결과(없으면 설치 안 됨), login: `codex login status` 결과 (종료 코드 0 여부, 출력 글) — 확인하지 못했으면 None
pub fn evaluate(version: Option<&str>, login: Option<(bool, &str)>) -> CodexStatus {
    let Some(version) = version else {
        return CodexStatus { installed: false, version: None, logged_in: false, detail: Some(format!("Codex가 설치되어 있지 않습니다. 터미널에서 `{INSTALL_HINT}`로 설치하세요.")) };
    };
    let logged_in = login.is_some_and(|(ok, text)| ok && !text.to_lowercase().contains("not logged in"));
    let detail = if logged_in {
        None
    } else if login.is_none() {
        Some(format!("Codex 로그인 상태를 확인하지 못했습니다. 터미널에서 `{LOGIN_HINT}`를 실행한 뒤 다시 확인하세요."))
    } else {
        Some(format!("Codex에 로그인이 필요합니다. 터미널에서 `{LOGIN_HINT}`를 실행하세요."))
    };
    CodexStatus { installed: true, version: Some(version.to_string()), logged_in, detail }
}

/// 실행 파일을 정해 두고 상태를 확인한다 (시험에서 가짜 codex를 넘길 수 있게)
pub fn status_of(exe: Option<&Path>) -> CodexStatus {
    let Some(exe) = exe else { return evaluate(None, None) };
    let version = run_cli(exe, None, &["--version"], None, VERSION_TIMEOUT)
        .filter(|o| o.code == Some(0))
        .and_then(|o| parse_version(&o.stdout).or_else(|| parse_version(&o.stderr)));
    let Some(version) = version else { return evaluate(None, None) };
    let login = run_cli(exe, None, &["login", "status"], None, LOGIN_TIMEOUT).filter(|o| !o.timed_out).map(|o| (o.code == Some(0), format!("{}\n{}", o.stdout, o.stderr)));
    evaluate(Some(&version), login.as_ref().map(|(ok, text)| (*ok, text.as_str())))
}

/// 로그인되어 있는지만 (이미지 생성 직전 확인용)
pub fn is_ready(exe: &Path) -> Result<(), CodexStatus> {
    let status = status_of(Some(exe));
    if status.installed && status.logged_in { Ok(()) } else { Err(status) }
}

/// Codex 설치·로그인 상태. 대시보드가 앱 시작 때와 "다시 확인"에서만 부른다
#[tauri::command]
pub async fn codex_status() -> CodexStatus {
    tauri::async_runtime::spawn_blocking(|| status_of(executable().as_deref())).await.unwrap_or_else(|_| evaluate(None, None))
}

#[cfg(test)]
#[path = "tests/codex.rs"]
pub(crate) mod tests;
