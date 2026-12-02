//! 팀원(member) 작업 확인 훅. 확인 결과는 총괄에게 전해지고, 다시 시킬지는 총괄이 정한다 (팀원을 막거나 다시 시키지 않는다).
//! 흐름 (모두 이 실행 파일이 맡는다 — 따로 설치할 것이 없다):
//! 1. SubagentStop → `--subagent-check`: member 팀원이 끝나면 새 Haiku 세션이 "총괄의 지시 ↔ 팀원이 실제로 한 일"을 비교하고,
//!    결과 글을 `<임시 폴더>/aiworkspace-subagent-check/<agent_id>.txt`에 적는다. 팀원은 그대로 끝나게 둔다(항상 통과).
//! 2. PostToolUse(Agent·SendMessage)·UserPromptSubmit → `--subagent-deliver`: 팀원 결과가 총괄에게 돌아오는 순간 그 파일을 읽어
//!    `additionalContext`로 총괄 대화에 넣는다. 앞서 부른 팀원(포그라운드)은 Agent 도구 결과로, 백그라운드 팀원은
//!    완료 알림(`<task-notification>`이 UserPromptSubmit으로 들어옴)으로 돌아오며 `<task-id>`가 agent_id와 같다 (실제 Claude Code로 확인).
//! - Haiku 호출이 실패하거나 시간이 넘으면 아무것도 적지 않고 로그만 남긴다.
//! - 로컬 프로젝트 실행에만 등록한다 (원격 PC에는 이 실행 파일이 없다).

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// 훅 실행 인자: 팀원이 끝났을 때 확인
pub const HOOK_ARG: &str = "--subagent-check";
/// 훅 실행 인자: 확인 결과를 총괄에게 전달
pub const DELIVER_ARG: &str = "--subagent-deliver";
/// Claude Code가 확인 훅을 기다려 주는 시간 (초)
pub const HOOK_TIMEOUT_SECS: u64 = 180;
/// 전달 훅 시간 (초) — 파일 하나만 읽는다
const DELIVER_TIMEOUT_SECS: u64 = 10;
/// Haiku 확인에 주는 시간 (훅 시간보다 짧게)
const CHECK_TIMEOUT: Duration = Duration::from_secs(150);
const MAX_INSTRUCTION_CHARS: usize = 12_000;
const MAX_REPORT_CHARS: usize = 6_000;
const MAX_REASON_CHARS: usize = 2_000;
/// 이 시간이 지나도록 전달되지 않은 결과 파일은 지운다
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// 지금 실행이 훅 호출인지
pub fn requested() -> bool {
    std::env::args().skip(1).any(|a| a == HOOK_ARG || a == DELIVER_ARG)
}

/// `--settings`에 넣을 훅 설정 (셸 없이 `<exe> <인자>`를 직접 실행):
/// SubagentStop → 확인, PostToolUse(Agent|SendMessage)·UserPromptSubmit → 결과 전달
pub fn hooks_settings(exe: &Path) -> Value {
    let exe = exe.to_string_lossy();
    json!({
        "SubagentStop": [{
            "hooks": [{ "type": "command", "command": exe, "args": [HOOK_ARG], "timeout": HOOK_TIMEOUT_SECS }]
        }],
        "PostToolUse": [{
            "matcher": "Agent|SendMessage",
            "hooks": [{ "type": "command", "command": exe, "args": [DELIVER_ARG], "timeout": DELIVER_TIMEOUT_SECS }]
        }],
        "UserPromptSubmit": [{
            "hooks": [{ "type": "command", "command": exe, "args": [DELIVER_ARG], "timeout": DELIVER_TIMEOUT_SECS }]
        }]
    })
}

/// 이 입력(SubagentStop)을 확인해야 하는지: member 팀원이고, 한 번 다시 시킨 뒤가 아니며, 보고 글이 있을 때
pub fn should_check(input: &Value) -> bool {
    let agent_type = input.get("agent_type").and_then(Value::as_str).unwrap_or("");
    let active = input.get("stop_hook_active").and_then(Value::as_bool).unwrap_or(false);
    let report = input.get("last_assistant_message").and_then(Value::as_str).unwrap_or("");
    agent_type == "member" && !active && !report.trim().is_empty()
}

/// 한 줄 기록(user 항목)에서 지시 글을 꺼낸다. 도구 결과만 있는 항목과 하네스가 넣은 항목(작업 알림·시스템 알림·system-reminder뿐인 글)은 None.
/// 총괄이 보낸 지시는 평범한 user 항목이거나, 팀원이 일하는 중·다시 깨운 뒤 도착한 항목(`origin.kind`가 coordinator·human)이다.
fn instruction_text(v: &Value) -> Option<String> {
    let message = v.get("message");
    let role = message.and_then(|m| m.get("role")).and_then(Value::as_str).or_else(|| v.get("type").and_then(Value::as_str));
    if role != Some("user") {
        return None;
    }
    if v.pointer("/origin/kind").and_then(Value::as_str) == Some("task-notification") {
        return None;
    }
    let content = message.and_then(|m| m.get("content")).or_else(|| v.get("content"));
    let text = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    let head = text.trim_start();
    let injected = head.is_empty()
        || head.starts_with("<task-notification>")
        || head.starts_with("[SYSTEM NOTIFICATION")
        || (head.starts_with("<system-reminder>") && head.trim_end().ends_with("</system-reminder>") && head.matches("<system-reminder>").count() == 1);
    if injected { None } else { Some(text) }
}

/// 팀원 대화 기록(JSONL)에서 총괄의 가장 최근 지시 = 지금 검사할 일. 이어서 시킨 팀원(SendMessage)은 첫 지시가 아니라 마지막 지시가 이번 일이다
pub fn latest_instruction(transcript: &str) -> Option<String> {
    transcript.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter_map(|v| instruction_text(&v)).last()
}

/// 지시에서 팀원을 가리키는 짧은 이름: 중간에 도착한 메시지의 머리말과 `<…>` 블록 줄을 건너뛴 첫 줄
pub fn instruction_label(instruction: &str) -> String {
    const PREFIX: &str = "The coordinator sent a message while you were working:";
    let text = instruction.trim_start();
    let mut text = text.strip_prefix(PREFIX).unwrap_or(text).trim_start();
    // 앱이 앞에 붙인 `<aiws-…>…</aiws-…>` 블록(팀 명단·지침 변경)은 건너뛴다
    while text.starts_with("<aiws-") {
        match text.find("</aiws-").and_then(|i| text[i..].find('>').map(|j| i + j + 1)) {
            Some(end) => text = text[end..].trim_start(),
            None => break,
        }
    }
    text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('<')).unwrap_or("").to_string()
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

/// Haiku에게 보낼 확인 프롬프트
pub fn build_check_prompt(instruction: &str, report: &str) -> String {
    [
        "A lead instructed a teammate to do some work in this project folder. The teammate says it is done.",
        "Check whether the teammate did exactly what the lead instructed, by comparing the instruction with what is actually in the files (use Read, Grep and Glob).",
        "",
        "Rules:",
        "- Check only what the instruction asked: the files to change, the scope, the exact wording or values, deletions, and things it said not to touch.",
        "- Do not judge code style, naming or quality, and do not do a full review.",
        "- Trust the teammate's report only where you cannot see the result in the files.",
        "- If something the instruction asked for is missing, partly done, or different, or something it said not to do was done, answer ok:false.",
        "- The reason must be a concrete instruction to the teammate saying what is missing or different and what to do about it (file names and exact text where possible).",
        "- Output a single JSON object only, no explanation and no code block marks:",
        "{\"ok\":true}",
        "{\"ok\":false,\"reason\":\"<what is missing or different, as a concrete instruction to the teammate>\"}",
        "",
        "## Lead's instruction to the teammate",
        &clip(instruction, MAX_INSTRUCTION_CHARS),
        "",
        "## Teammate's report",
        &clip(report, MAX_REPORT_CHARS),
    ]
    .join("\n")
}

/// Haiku의 판정
#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// 지시대로 됨
    Ok,
    /// 어긋남 (총괄에게 전할 이유)
    Problem(String),
    /// 읽을 수 없는 응답 (JSON이 아님·ok가 불리언이 아님·이유 없는 ok:false) — 아무것도 전하지 않는다
    Unclear,
}

/// Haiku 응답에서 판정을 읽는다
pub fn parse_verdict(output: &str) -> Verdict {
    let (Some(start), Some(end)) = (output.find('{'), output.rfind('}')) else { return Verdict::Unclear };
    if end <= start {
        return Verdict::Unclear;
    }
    let Ok(v) = serde_json::from_str::<Value>(&output[start..=end]) else { return Verdict::Unclear };
    match v.get("ok").and_then(Value::as_bool) {
        Some(true) => Verdict::Ok,
        Some(false) => match v.get("reason").and_then(Value::as_str).map(str::trim).filter(|r| !r.is_empty()) {
            Some(r) => Verdict::Problem(clip(r, MAX_REASON_CHARS)),
            None => Verdict::Unclear,
        },
        None => Verdict::Unclear,
    }
}

/// 총괄에게 보낼 결과 글. reason이 있으면 어긋남, 없으면 지시대로 됨. label: 팀원을 가리키는 짧은 이름(지시의 첫 줄)
pub fn verdict_note(label: &str, reason: Option<&str>) -> String {
    let who = if label.trim().is_empty() { "the teammate".to_string() } else { format!("teammate `{}`", clip(label, 80)) };
    match reason {
        Some(r) => format!(
            "AIWorkspace check of {who} (a separate Haiku session compared your instruction with the actual files): the work does NOT match your instruction. Missing or different: {r}\nIf you agree, re-instruct this teammate with SendMessage to fix exactly this; otherwise decide yourself."
        ),
        None => format!("AIWorkspace check of {who} (a separate Haiku session compared your instruction with the actual files): the work matches your instruction."),
    }
}

/// 훅 출력 JSON: 이벤트에 맞는 additionalContext로 총괄 대화에 글을 넣는다. 글이 없으면 빈 객체
pub fn delivery_json(event: &str, note: Option<&str>) -> String {
    match note {
        Some(text) => json!({ "hookSpecificOutput": { "hookEventName": event, "additionalContext": text } }).to_string(),
        None => "{}".to_string(),
    }
}

/// 결과 파일 이름에 쓸 수 있는 agent_id인지 (영문·숫자·`-`·`_`만, 1~100자)
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 백그라운드 팀원의 완료 알림 프롬프트(`<task-notification>…<task-id>X</task-id>…`)에서 agent_id를 꺼낸다
pub fn notification_agent_id(prompt: &str) -> Option<String> {
    if !prompt.contains("<task-notification>") {
        return None;
    }
    let rest = &prompt[prompt.find("<task-id>")? + "<task-id>".len()..];
    let id = rest[..rest.find("</task-id>")?].trim();
    safe_id(id).then(|| id.to_string())
}

/// Agent·SendMessage 도구 결과(PostToolUse)에서 끝난 팀원의 agent_id를 꺼낸다. 백그라운드로 막 시작한 것(async_launched·running)은 아직 끝나지 않았으므로 None
pub fn tool_agent_id(input: &Value) -> Option<String> {
    let response = input.get("tool_response")?;
    let status = response.get("status").and_then(Value::as_str).unwrap_or("completed");
    if status != "completed" {
        return None;
    }
    let id = response.get("agentId").and_then(Value::as_str)?;
    safe_id(id).then(|| id.to_string())
}

/// 전달할 결과가 어느 팀원 것인지: PostToolUse면 도구 결과, UserPromptSubmit이면 완료 알림에서
pub fn delivered_agent_id(input: &Value) -> Option<String> {
    match input.get("hook_event_name").and_then(Value::as_str)? {
        "PostToolUse" => tool_agent_id(input),
        "UserPromptSubmit" => notification_agent_id(input.get("prompt").and_then(Value::as_str).unwrap_or("")),
        _ => None,
    }
}

fn results_dir() -> PathBuf {
    std::env::temp_dir().join("aiworkspace-subagent-check")
}

fn result_path(dir: &Path, agent_id: &str) -> PathBuf {
    dir.join(format!("{agent_id}.txt"))
}

fn store_note(dir: &Path, agent_id: &str, note: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > STALE_AFTER);
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    std::fs::write(result_path(dir, agent_id), note).map_err(|e| e.to_string())
}

/// 결과 파일을 읽고 지운다 (한 번만 전달)
fn take_note(dir: &Path, agent_id: &str) -> Option<String> {
    let path = result_path(dir, agent_id);
    let note = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    Some(note).filter(|n| !n.trim().is_empty())
}

/// `~/`로 시작하는 경로를 홈 폴더로 푼다
fn expand_home(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

/// 읽기 전용 도구만 쓰는 Haiku 실행 인자 (세션 저장 없음, 훅 전부 끔 — 이 확인이 또 다른 훅을 부르지 않게)
pub fn check_args() -> Vec<String> {
    [
        "-p",
        "--model",
        "haiku",
        "--no-session-persistence",
        "--output-format",
        "text",
        "--tools",
        "Read,Grep,Glob",
        "--settings",
        "{\"disableAllHooks\":true}",
        "--allowedTools",
        "Read",
        "Grep",
        "Glob",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

fn run_haiku(prompt: &str, cwd: &Path) -> Result<String, String> {
    let exe = crate::agent::claude_executable().ok_or("claude를 찾지 못했습니다")?;
    let mut cmd = crate::agent::base_command(&exe);
    cmd.args(check_args()).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("stdin")?;
    let text = prompt.to_string();
    std::thread::spawn(move || {
        let _ = stdin.write_all(text.as_bytes());
    });
    let mut stdout = child.stdout.take().ok_or("stdout")?;
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        out
    });
    let deadline = Instant::now() + CHECK_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("시간 초과".into());
            }
        }
    }
    reader.join().map_err(|_| "읽기 실패".to_string())
}

/// 훅 본체: 표준 입력의 훅 JSON을 읽는다. 항상 정상 종료(통과)하고 팀원을 막지 않는다
pub fn run_hook() {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let deliver = std::env::args().skip(1).any(|a| a == DELIVER_ARG);
    let out = if deliver { deliver_note(&raw, &results_dir()) } else { check_and_store(&raw, &results_dir()) };
    match out {
        Ok(json) => println!("{json}"),
        Err(e) => {
            eprintln!("[subagent-check] 건너뜀: {e}");
            println!("{{}}");
        }
    }
}

/// SubagentStop: member 팀원이면 Haiku로 확인해 결과를 적는다. 출력은 항상 빈 객체(팀원은 그대로 끝난다)
fn check_and_store(raw: &str, dir: &Path) -> Result<String, String> {
    let input: Value = serde_json::from_str(raw).map_err(|e| format!("입력 해석 실패: {e}"))?;
    if !should_check(&input) {
        return Ok("{}".into());
    }
    let agent_id = input.get("agent_id").and_then(Value::as_str).filter(|id| safe_id(id)).ok_or("agent_id 없음")?;
    let path = input.get("agent_transcript_path").and_then(Value::as_str).ok_or("agent_transcript_path 없음")?;
    let transcript = std::fs::read_to_string(expand_home(path)).map_err(|e| format!("대화 기록을 읽지 못함: {e}"))?;
    let instruction = latest_instruction(&transcript).ok_or("총괄의 지시를 찾지 못함")?;
    let report = input.get("last_assistant_message").and_then(Value::as_str).unwrap_or("");
    let cwd = input.get("cwd").and_then(Value::as_str).map(PathBuf::from).filter(|p| p.is_dir()).or_else(|| std::env::current_dir().ok()).ok_or("작업 폴더 없음")?;
    let output = run_haiku(&build_check_prompt(&instruction, report), &cwd)?;
    let label = instruction_label(&instruction);
    // 읽을 수 없는 응답이면 아무것도 전하지 않는다
    match parse_verdict(&output) {
        Verdict::Ok => store_note(dir, agent_id, &verdict_note(&label, None))?,
        Verdict::Problem(reason) => store_note(dir, agent_id, &verdict_note(&label, Some(&reason)))?,
        Verdict::Unclear => return Err("확인 결과를 읽지 못함".into()),
    }
    Ok("{}".into())
}

/// PostToolUse·UserPromptSubmit: 끝난 팀원의 확인 결과가 있으면 총괄 대화에 넣는다
fn deliver_note(raw: &str, dir: &Path) -> Result<String, String> {
    let input: Value = serde_json::from_str(raw).map_err(|e| format!("입력 해석 실패: {e}"))?;
    let Some(id) = delivered_agent_id(&input) else { return Ok("{}".into()) };
    let event = input.get("hook_event_name").and_then(Value::as_str).unwrap_or("");
    Ok(delivery_json(event, take_note(dir, &id).as_deref()))
}

#[cfg(test)]
#[path = "tests/subagent_check.rs"]
mod tests;
