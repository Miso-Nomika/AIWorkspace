//! 원격 프로젝트의 팀원(member) 작업 검사. 로컬(`subagent_check.rs`)과 같은 판정 로직·결과 글·전달 시점을 쓴다.
//! 원격 PC에는 이 앱의 실행 파일도 jq·python도 없으므로:
//! - 원격 훅은 POSIX sh 스크립트(`aiws-hook.sh`)가 요청 파일만 만들고 결과 파일만 읽어 중계한다.
//! - 판정(대화 기록 해석·프롬프트·Haiku 응답 판정·결과 글)은 이 PC의 Rust 코드가 하고, 원격에서는 Haiku만 실행한다.
//! 폴더 `<지원 폴더>/subagent-check/`: `req/<이름>.json`(훅 입력) · `req/<이름>.done`(처리 끝 표시) · `notes/<agent_id>.<이벤트>.json`(훅 출력).
//!
//! 같은 중계로 이미지 생성 요청도 받는다: 원격 스크립트 `aiws-image.sh`가 `{"kind":"image","pwd","out","files","desc"}`를 `req/img-….json`으로 쓰면
//! 이 PC가 Codex로 만들어(`image_gen::generate`) 원격 `<pwd>/<out>`에 올리고, 결과 글(저장 줄 + `Codex 프롬프트` 줄)을 `notes/<이름>.image.txt`에 쓴 뒤 `.done`을 만든다.

use super::ops::write_replace;
use super::{sh_quote, ssh_command, Conn};
use crate::image_gen;
use crate::subagent_check as check;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::future::Future;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

/// 원격 지원 폴더에 올리는 훅 스크립트 파일 이름
pub const HOOK_FILE: &str = "aiws-hook.sh";
/// 원격 지원 폴더에 올리는 이미지 생성 스크립트 파일 이름
pub const IMAGE_FILE: &str = "aiws-image.sh";
/// 이미지 스크립트가 결과를 기다리는 시간 (초) — Codex 제한 시간보다 길게
const IMAGE_WAIT_SECS: u64 = 330;
const DELIVER_TIMEOUT_SECS: u64 = 10;
/// 요청 알림 줄 머리
const REQ_PREFIX: &str = "AIWS_REQ ";

/// 원격 훅 스크립트 (POSIX sh, 외부 도구는 sed·cat·sleep·mkdir·rm·mv·date 정도). 항상 exit 0 — 팀원을 막지 않는다.
/// 입력 JSON은 한 줄(Claude Code가 보내는 압축 JSON)이라고 보고 sed로 값을 뽑는다.
pub const HOOK_SH: &str = r##"#!/bin/sh
# AIWorkspace 원격 팀원 작업 검사 훅 (앱이 올린다 — 직접 고치지 않는다)
# 사용: sh aiws-hook.sh check    (SubagentStop)
#       sh aiws-hook.sh deliver  (PostToolUse · UserPromptSubmit)
dir="${0%/*}/subagent-check"

# 표준 입력의 JSON 글에서 문자열 값 하나를 뽑는다: field <키>
field() {
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | sed -n '$p'
}

check() {
  input=$(cat)
  t=$(printf '%s' "$input" | field agent_type)
  if [ "$t" != member ]; then echo '{}'; return; fi
  mkdir -p "$dir/req" "$dir/notes" 2>/dev/null || { echo '{}'; return; }
  name="$$-$(date +%s)"
  tmp="$dir/req/.$name.tmp"
  if printf '%s' "$input" > "$tmp" && mv "$tmp" "$dir/req/$name.json"; then
    i=0
    while [ "$i" -lt 170 ] && [ ! -e "$dir/req/$name.done" ]; do
      sleep 1
      i=$((i + 1))
    done
  fi
  rm -f "$dir/req/$name.json" "$dir/req/$name.done" "$tmp"
  echo '{}'
}

deliver() {
  input=$(cat)
  event=$(printf '%s' "$input" | field hook_event_name)
  id=""
  case "$event" in
    PostToolUse)
      case "$input" in
        *'"tool_response"'*)
          resp=$(printf '%s' "$input" | sed 's/.*"tool_response"//')
          status=$(printf '%s' "$resp" | field status)
          case "$status" in
            ''|completed) id=$(printf '%s' "$resp" | field agentId) ;;
          esac
          ;;
      esac
      ;;
    UserPromptSubmit)
      case "$input" in
        *'<task-notification>'*)
          id=$(printf '%s' "$input" | sed 's/<task-id>/\
&/' | sed -n '2s/^<task-id>\([^<]*\)<\/task-id>.*/\1/p')
          ;;
      esac
      ;;
  esac
  case "$id" in
    ''|*[!A-Za-z0-9_-]*) echo '{}'; return ;;
  esac
  if [ "${#id}" -gt 100 ]; then echo '{}'; return; fi
  f="$dir/notes/$id.$event.json"
  if [ -f "$f" ]; then cat "$f"; else echo '{}'; fi
  rm -f "$dir/notes/$id".* 2>/dev/null
}

case "$1" in
  check) check ;;
  deliver) deliver ;;
  *) echo '{}' ;;
esac
exit 0
"##;

/// 원격 이미지 생성 스크립트 (POSIX sh): 요청 파일을 쓰고 결과 글(여러 줄일 수 있음)을 기다려 그대로 출력한다. 성공이면 exit 0, 실패면 1.
/// 사용: `sh aiws-image.sh --out <상대 경로> [--file <프로젝트 안 이미지>]... <사용자 메시지…>` (요청에 현재 폴더 `pwd`를 함께 보낸다)
pub const IMAGE_SH: &str = r##"#!/bin/sh
# AIWorkspace 원격 이미지 생성 (앱이 올린다 — 직접 고치지 않는다)
# 사용: sh aiws-image.sh --out <상대 경로> [--file <프로젝트 안 이미지>]... <사용자 메시지>
dir="${0%/*}/subagent-check"

fail() {
  echo "실패: $1 — $2"
  exit 1
}

# JSON 문자열 값으로 쓸 수 있게 이스케이프한다 (제어 문자 제거, 탭은 공백, 줄바꿈은 \n)
esc() {
  printf '%s' "$1" | tr -d '\000-\010\013-\037' | tr '\t' ' ' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk 'BEGIN{ORS=""} NR>1{print "\\n"} {print}'
}

out=""
files=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || fail BAD_ARGS "--out 값이 없습니다"; out="$2"; shift 2 ;;
    --file) [ $# -ge 2 ] || fail BAD_ARGS "--file 값이 없습니다"; files="$files${files:+,}\"$(esc "$2")\""; shift 2 ;;
    *) break ;;
  esac
done
desc="$*"
[ -n "$out" ] || fail BAD_ARGS "--out 저장 경로가 없습니다"
[ -n "$desc" ] || fail BAD_ARGS "이미지 요청 메시지가 없습니다"

mkdir -p "$dir/req" "$dir/notes" 2>/dev/null || fail CODEX_FAILED "AIWorkspace 중계 폴더를 만들지 못했습니다"
name="img-$$-$(date +%s)"
tmp="$dir/req/.$name.tmp"
here=$(pwd)
printf '{"kind":"image","pwd":"%s","out":"%s","files":[%s],"desc":"%s"}' "$(esc "$here")" "$(esc "$out")" "$files" "$(esc "$desc")" > "$tmp" \
  && mv "$tmp" "$dir/req/$name.json" || { rm -f "$tmp"; fail CODEX_FAILED "요청 파일을 쓰지 못했습니다"; }

i=0
while [ "$i" -lt __WAIT__ ] && [ ! -e "$dir/req/$name.done" ]; do
  sleep 1
  i=$((i + 1))
done
res="$dir/notes/$name.image.txt"
line=""
if [ -f "$res" ]; then line=$(cat "$res"); fi
rm -f "$dir/req/$name.json" "$dir/req/$name.done" "$res" "$tmp"
[ -n "$line" ] || fail TIMEOUT "AIWorkspace 앱이 응답하지 않습니다. 앱이 켜져 있고 원격 연결이 살아 있는지 확인하세요."
printf '%s\n' "$line"
case "$line" in
  실패:*) exit 1 ;;
esac
exit 0
"##;

/// 스크립트 본문 (대기 시간 채움)
pub fn image_script() -> String {
    IMAGE_SH.replace("__WAIT__", &IMAGE_WAIT_SECS.to_string())
}

/// `--settings`의 훅 설정: 로컬 `hooks_settings`와 같은 이벤트·matcher·timeout. command는 `sh '<경로>' check|deliver`
pub fn hooks_settings(script_path: &str) -> Result<Value, String> {
    let q = sh_quote(script_path)?;
    let command = |arg: &str| format!("sh {q} {arg}");
    Ok(json!({
        "SubagentStop": [{
            "hooks": [{ "type": "command", "command": command("check"), "timeout": check::HOOK_TIMEOUT_SECS }]
        }],
        "PostToolUse": [{
            "matcher": "Agent|SendMessage",
            "hooks": [{ "type": "command", "command": command("deliver"), "timeout": DELIVER_TIMEOUT_SECS }]
        }],
        "UserPromptSubmit": [{
            "hooks": [{ "type": "command", "command": command("deliver"), "timeout": DELIVER_TIMEOUT_SECS }]
        }]
    }))
}

/// 원격 `~/`로 시작하는 경로를 원격 홈 폴더로 푼다
pub fn expand_remote_home(path: &str, home: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) => format!("{}/{rest}", home.trim_end_matches('/')),
        None => path.to_string(),
    }
}

/// 원격 접근을 바꿔 끼울 수 있게 한 경계 (시험은 가짜 구현을 쓴다)
pub trait CheckHost: Send + Sync {
    fn read(&self, path: &str) -> impl Future<Output = Result<Vec<u8>, String>> + Send;
    fn write(&self, path: &str, data: &[u8]) -> impl Future<Output = Result<(), String>> + Send;
    /// 작업 폴더 cwd에서 Haiku로 프롬프트를 실행해 응답 글을 얻는다
    fn haiku(&self, prompt: &str, cwd: &str) -> impl Future<Output = Result<String, String>> + Send;
    /// 원격 경로가 있는지
    fn exists(&self, path: &str) -> impl Future<Output = Result<bool, String>> + Send;
    /// 원격 폴더를 (상위까지) 만든다
    fn mkdir(&self, dir: &str) -> impl Future<Output = Result<(), String>> + Send;
    /// 이 PC의 Codex로 이미지를 만든다
    fn make_image(&self, desc: &str, sources: &image_gen::Sources) -> impl Future<Output = Result<image_gen::Made, image_gen::Fail>> + Send;
}

async fn run_check<H: CheckHost>(host: &H, input: &Value, home: &str, fallback_cwd: &str) -> Result<String, String> {
    let path = input.get("agent_transcript_path").and_then(Value::as_str).ok_or("agent_transcript_path 없음")?;
    let bytes = host.read(&expand_remote_home(path, home)).await.map_err(|e| format!("대화 기록을 읽지 못함: {e}"))?;
    let prompt = check::prompt_from_transcript(input, &String::from_utf8_lossy(&bytes))?;
    let cwd = input.get("cwd").and_then(Value::as_str).filter(|c| c.starts_with('/')).unwrap_or(fallback_cwd);
    let output = host.haiku(&prompt, cwd).await?;
    check::note_from_output(&output)
}

/// 요청 하나를 처리한다: 확인 대상이면 판정해 notes 두 파일을 쓰고, 어떤 경우든 마지막에 `.done`을 만든다 (훅이 기다리지 않게).
/// dir: `<지원 폴더>/subagent-check`, name: 요청 이름(확장자 없음)
pub async fn process_request<H: CheckHost>(host: &H, dir: &str, name: &str, home: &str, fallback_cwd: &str) {
    let input: Option<Value> = host.read(&format!("{dir}/req/{name}.json")).await.ok().and_then(|raw| serde_json::from_slice(&raw).ok());
    if input.as_ref().and_then(|v| v.get("kind")).and_then(Value::as_str) == Some("image") {
        let line = match input.as_ref() {
            Some(request) => image_line(host, request, fallback_cwd).await,
            None => String::new(),
        };
        let _ = host.write(&format!("{dir}/notes/{name}.image.txt"), line.as_bytes()).await;
        let _ = host.write(&format!("{dir}/req/{name}.done"), b"").await;
        return;
    }
    let stored = async {
        let input = input?;
        if !check::should_check(&input) {
            return None;
        }
        let id = check::check_agent_id(&input).ok()?.to_string();
        let note = match run_check(host, &input, home, fallback_cwd).await {
            Ok(note) => note,
            Err(e) => check::failure_note(check::failure_reason(&e)),
        };
        Some((id, note))
    }
    .await;
    if let Some((id, note)) = stored {
        for event in ["PostToolUse", "UserPromptSubmit"] {
            let _ = host.write(&format!("{dir}/notes/{id}.{event}.json"), check::delivery_json(event, Some(&note)).as_bytes()).await;
        }
    }
    let _ = host.write(&format!("{dir}/req/{name}.done"), b"").await;
}

/// 이미지 요청 하나를 처리해 결과 글을 돌려준다 (성공은 저장 줄 + `Codex 프롬프트` 줄, 실패는 한 줄)
async fn image_line<H: CheckHost>(host: &H, request: &Value, project: &str) -> String {
    match image_job(host, request, project).await {
        Ok(line) => line,
        Err(fail) => fail.line(),
    }
}

/// 원격 프로젝트 폴더의 이미지 하나를 받아 첨부용으로 확인한다 (없으면 NO_SOURCE)
async fn fetch_source<H: CheckHost>(host: &H, pwd: &str, rel: &str) -> Result<image_gen::Source, image_gen::Fail> {
    let path = format!("{pwd}/{rel}");
    let no = |message: String| image_gen::Fail { code: "NO_SOURCE", message };
    if !host.exists(&path).await.map_err(|e| no(format!("원격에서 이미지를 확인하지 못했습니다: {rel}: {e}")))? {
        return Err(no(format!("프로젝트에서 이미지를 찾지 못했습니다: {rel}. 경로를 확인하세요.")));
    }
    let bytes = host.read(&path).await.map_err(|e| no(format!("원격에서 이미지를 받지 못했습니다: {rel}: {e}")))?;
    image_gen::make_source(rel, bytes)
}

async fn image_job<H: CheckHost>(host: &H, request: &Value, project: &str) -> Result<String, image_gen::Fail> {
    let text = |key: &str| request.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let mut args = vec!["--out".to_string(), text("out")];
    for r in request.get("files").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        args.extend(["--file".to_string(), r.to_string()]);
    }
    args.push(text("desc"));
    let req = image_gen::parse_args(&args)?;
    // 저장 위치는 원격 프로젝트 폴더 안만 허용한다
    let pwd = text("pwd");
    let pwd = pwd.trim_end_matches('/');
    let project = project.trim_end_matches('/');
    let inside = pwd.starts_with('/') && !pwd.split('/').any(|p| p == "..") && (pwd == project || pwd.starts_with(&format!("{project}/")));
    if !inside {
        return Err(image_gen::Fail { code: "BAD_PATH", message: "저장 위치가 원격 프로젝트 폴더 밖입니다. 프로젝트 폴더 안에서 실행하세요.".into() });
    }
    // 첨부 이미지는 원격 프로젝트 폴더에서 받아 온다 (Codex를 부르기 전에 모두 확인)
    let mut sources = image_gen::Sources::default();
    for f in &req.files {
        sources.files.push(fetch_source(host, pwd, f).await?);
    }
    let made = host.make_image(&req.desc, &sources).await?;
    let failure = |code: &'static str, e: String| image_gen::Fail { code, message: format!("원격 프로젝트 폴더에 저장하지 못했습니다: {e}") };
    let first = format!("{pwd}/{}", image_gen::candidate(&req.out, &made.ext, 1));
    if let Some((parent, _)) = first.rsplit_once('/') {
        host.mkdir(parent).await.map_err(|e| failure("BAD_PATH", e))?;
    }
    for n in 1..=999 {
        let rel = image_gen::candidate(&req.out, &made.ext, n);
        if host.exists(&format!("{pwd}/{rel}")).await.map_err(|e| failure("CODEX_FAILED", e))? {
            continue;
        }
        host.write(&format!("{pwd}/{rel}"), &made.bytes).await.map_err(|e| failure("CODEX_FAILED", e))?;
        return Ok(image_gen::success_text(&rel, &made));
    }
    Err(failure("BAD_PATH", "같은 이름의 파일이 너무 많습니다".into()))
}

/// 실제 원격(sftp·ssh)을 쓰는 구현
struct RealHost {
    conn: Arc<Conn>,
    home: String,
    dir: String,
}

static PROMPT_SEQ: AtomicU64 = AtomicU64::new(1);

/// 원격에서 Haiku를 실행하는 스크립트: cwd로 이동 → 로그인 셸 PATH로 claude 실행(프롬프트는 파일에서 표준 입력으로)
pub fn haiku_script(cwd: &str, prompt_file: &str, home: &str) -> Result<String, String> {
    let mut inner = format!("{}exec claude", super::claude::PATH_PREFIX);
    for arg in check::check_args_with(&super::agent::user_instructions_exclude_settings(home)) {
        inner.push(' ');
        inner.push_str(&sh_quote(&arg)?);
    }
    inner.push_str(&format!(" < {}", sh_quote(prompt_file)?));
    Ok(format!("cd {} && exec \"${{SHELL:-sh}}\" -lc {}", sh_quote(cwd)?, sh_quote(&inner)?))
}

impl CheckHost for RealHost {
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        self.conn.sftp.read(path.to_string()).await.map_err(|e| e.to_string())
    }

    async fn write(&self, path: &str, data: &[u8]) -> Result<(), String> {
        write_replace(&self.conn, path, data).await
    }

    async fn haiku(&self, prompt: &str, cwd: &str) -> Result<String, String> {
        let file = format!("{}/prompt-{}-{}.txt", self.dir, std::process::id(), PROMPT_SEQ.fetch_add(1, Ordering::Relaxed));
        write_replace(&self.conn, &file, prompt.as_bytes()).await?;
        let result = match haiku_script(cwd, &file, &self.home) {
            Ok(script) => self.conn.exec_oneshot(&script, Duration::from_secs(check::CHECK_TIMEOUT_SECS)).await,
            Err(e) => Err(e),
        };
        if let Ok(q) = sh_quote(&file) {
            let _ = self.conn.exec_oneshot(&format!("rm -f -- {q}"), Duration::from_secs(15)).await;
        }
        match result {
            Ok(out) if out.success() => Ok(out.stdout_text()),
            Ok(out) => Err(format!("claude 실행 실패(종료 코드 {}): {}", out.code, out.stderr_text().trim())),
            Err(e) if e == "TIMEOUT" => Err("시간 초과".into()),
            Err(e) => Err(e),
        }
    }

    async fn exists(&self, path: &str) -> Result<bool, String> {
        let out = self.conn.exec(&format!("test -e {}", sh_quote(path)?), Duration::from_secs(15)).await?;
        Ok(out.success())
    }

    async fn mkdir(&self, dir: &str) -> Result<(), String> {
        let out = self.conn.exec(&format!("mkdir -p -- {}", sh_quote(dir)?), Duration::from_secs(15)).await?;
        if out.success() { Ok(()) } else { Err(out.stderr_text().trim().to_string()) }
    }

    async fn make_image(&self, desc: &str, sources: &image_gen::Sources) -> Result<image_gen::Made, image_gen::Fail> {
        let (desc, sources) = (desc.to_string(), sources.clone());
        tokio::task::spawn_blocking(move || image_gen::generate(crate::codex::executable().as_deref(), image_gen::codex_home().as_deref(), &desc, &sources, image_gen::TIMEOUT))
            .await
            .unwrap_or_else(|e| Err(image_gen::Fail { code: "CODEX_FAILED", message: e.to_string() }))
    }
}

/// 중계를 멈추려면 버린다 (원격 실행이 끝나면 ssh 프로세스와 처리 중인 작업이 함께 끝난다)
pub struct RemoteCheckGuard(tokio::task::JoinHandle<()>);

impl Drop for RemoteCheckGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 요청 감시 스크립트: 폴더를 만들고 오래된 파일을 지운 뒤, 1초마다 `.done`이 없는 요청을 줄로 알린다.
/// 매 반복 `.` 줄을 내보내 ssh가 끊기면 쓰기 오류로 스스로 끝나게 한다
pub fn watch_script(dir: &str) -> Result<String, String> {
    let q = sh_quote(dir)?;
    let mins = check::STALE_SECS / 60;
    Ok(format!(
        "d={q}; mkdir -p \"$d/req\" \"$d/notes\"; find \"$d\" -type f -mmin +{mins} -exec rm -f {{}} + 2>/dev/null; while :; do echo .; for f in \"$d\"/req/*.json; do [ -e \"$f\" ] || continue; [ -e \"${{f%.json}}.done\" ] || echo \"{REQ_PREFIX}${{f##*/}}\"; done; sleep 1; done"
    ))
}

/// 알림 줄에서 요청 이름(확장자 없음)을 꺼낸다. 이름은 영문·숫자·`-`·`_`만
pub fn parse_request_line(line: &str) -> Option<String> {
    let name = line.trim().strip_prefix(REQ_PREFIX)?.strip_suffix(".json")?;
    (!name.is_empty() && name.len() <= 100 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then(|| name.to_string())
}

/// 원격 실행이 살아 있는 동안 요청을 중계한다. 시작하지 못하면 Err (그때는 훅을 등록하지 않는다)
/// dir: `<지원 폴더>/subagent-check`, home: 원격 홈, project_path: 원격 프로젝트 폴더(입력에 cwd가 없을 때 쓴다)
pub async fn start(conn: Arc<Conn>, dir: String, home: String, project_path: String) -> Result<RemoteCheckGuard, String> {
    let mut cmd = ssh_command();
    cmd.args(conn.host.ssh_options("yes")).arg("-T").arg("--").arg(&conn.host.host).arg(super::agent::sh_wrap(&watch_script(&dir)?)?);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("CONNECTION_FAILED: {e}"))?;
    let stdout = child.stdout.take().ok_or("CONNECTION_FAILED")?;
    let task = tokio::spawn(async move {
        let _child = child; // 중단되면 함께 종료(kill_on_drop)
        let mut jobs = tokio::task::JoinSet::new(); // 중단되면 처리 중인 작업도 함께 취소된다
        let mut seen: HashSet<String> = HashSet::new();
        let host = Arc::new(RealHost { conn, home: home.clone(), dir: dir.clone() });
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(name) = parse_request_line(&line) else { continue };
            if !seen.insert(name.clone()) {
                continue; // 이미 처리 중이거나 처리한 요청
            }
            let (host, dir, home, project) = (host.clone(), dir.clone(), home.clone(), project_path.clone());
            jobs.spawn(async move { process_request(&*host, &dir, &name, &home, &project).await });
        }
    });
    Ok(RemoteCheckGuard(task))
}

#[cfg(test)]
#[path = "../tests/remote_check.rs"]
mod tests;

/// 실제 ssh 서버에서 훅 스크립트(check·deliver)와 중계를 확인한다 (`AIWS_SSH_TEST_PORT` 지정 시).
#[cfg(test)]
#[path = "../tests/remote_check_live.rs"]
mod live_tests;
