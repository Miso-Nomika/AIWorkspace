//! 팀원(member) 작업 확인 훅. 확인 결과는 총괄에게 전해지고, 다시 시킬지는 총괄이 정한다 (팀원을 막거나 다시 시키지 않는다).
//! 흐름 (모두 이 실행 파일이 맡는다 — 따로 설치할 것이 없다):
//! 1. SubagentStop → `--subagent-check`: member 팀원이 끝나면 새 Haiku 세션이 "총괄의 지시 ↔ 팀원이 실제로 한 일"을 비교하고,
//!    결과 글을 `<임시 폴더>/aiworkspace-subagent-check/<agent_id>.txt`에 적는다. 팀원은 그대로 끝나게 둔다(항상 통과).
//! 2. PostToolUse(Agent·SendMessage)·UserPromptSubmit → `--subagent-deliver`: 팀원 결과가 총괄에게 돌아오는 순간 그 파일을 읽어
//!    `additionalContext`로 총괄 대화에 넣는다. 앞서 부른 팀원(포그라운드)은 Agent 도구 결과로, 백그라운드 팀원은
//!    완료 알림(`<task-notification>`이 UserPromptSubmit으로 들어옴)으로 돌아오며 `<task-id>`가 agent_id와 같다 (실제 Claude Code로 확인).
//! - Haiku 호출이 실패하거나 시간이 넘거나 응답을 읽을 수 없으면 "확인하지 못함" 글을 적어 총괄이 통과와 구별하게 한다.
//! - 원격 프로젝트는 원격 PC에 이 실행 파일이 없으므로 `remote/check.rs`가 같은 판정 함수(프롬프트·판정·결과 글)를 쓰고
//!   원격에는 sh 훅 스크립트만 올려 요청을 중계한다.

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
/// 앞 대화(지시·보고)에 주는 글자 수. 넘치면 오래된 것부터 버린다
const MAX_EARLIER_CHARS: usize = 12_000;
/// 팀원 보고에 주는 글자 수. Haiku 입력은 지시 12,000 + 앞 대화 12,000 + 보고 12,000자 안쪽이라 넉넉하다.
/// 넘으면 앞·뒤를 남기고 가운데를 줄인다 (`clip_middle`)
const MAX_REPORT_CHARS: usize = 12_000;
/// 앞 대화(참고용)의 보고 하나에 주는 글자 수 (앞 대화 전체 상한 안에 지시와 함께 들어가도록 작게)
const MAX_EARLIER_REPORT_CHARS: usize = 4_000;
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
    let text = strip_system_reminders(&text);
    let head = text.trim_start();
    let injected = head.is_empty() || head.starts_with("<task-notification>") || head.starts_with("[SYSTEM NOTIFICATION");
    if injected { None } else { Some(text.trim().to_string()) }
}

/// 하네스가 붙인 `<system-reminder>…</system-reminder>` 블록을 모두 지운다. 닫는 태그가 없는 블록은 그대로 둔다
fn strip_system_reminders(text: &str) -> String {
    const OPEN: &str = "<system-reminder>";
    const CLOSE: &str = "</system-reminder>";
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        let Some(len) = rest[start..].find(CLOSE) else { break };
        out.push_str(&rest[..start]);
        rest = &rest[start + len + CLOSE.len()..];
    }
    out.push_str(rest);
    out
}

/// 한 줄 기록(assistant 항목)의 text 블록 글을 이어 붙인다 (도구 호출·생각 블록은 뺀다)
fn assistant_text(v: &Value) -> Option<String> {
    let message = v.get("message");
    let role = message.and_then(|m| m.get("role")).and_then(Value::as_str).or_else(|| v.get("type").and_then(Value::as_str));
    if role != Some("assistant") {
        return None;
    }
    let text = match message.and_then(|m| m.get("content")).or_else(|| v.get("content")) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    Some(text).filter(|t| !t.trim().is_empty())
}

/// 팀원이 일하는 중에 총괄이 SendMessage를 보내면 Claude Code가 그 메시지 앞에 붙이는 머리말 (앱이 쓰는 글이 아니라 영어로 온다)
const MID_WORK_PREFIX: &str = "The coordinator sent a message while you were working:";

/// 팀원 대화 기록(JSONL)에서 대화 흐름: (총괄의 지시, 그 뒤 팀원의 최종 보고). 보고는 다음 지시 전 assistant 항목 중 마지막 text 글이고 없으면 빈 글.
/// 일하는 중에 도착한 메시지(MID_WORK_PREFIX)는 같은 일에 대한 추가 지시이므로 새 지시로 나누지 않고 직전 지시에 덧붙인다
pub fn conversation_turns(transcript: &str) -> Vec<(String, String)> {
    let mut turns: Vec<(String, String)> = Vec::new();
    for v in transcript.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        if let Some(instruction) = instruction_text(&v) {
            match (instruction.strip_prefix(MID_WORK_PREFIX), turns.last_mut()) {
                (Some(extra), Some(turn)) => turn.0.push_str(&format!("\n\n[일하는 중 추가 지시]\n{}", extra.trim())),
                _ => turns.push((instruction, String::new())),
            }
        } else if let (Some(text), Some(turn)) = (assistant_text(&v), turns.last_mut()) {
            turn.1 = text;
        }
    }
    turns
}

/// 팀원 대화 기록에서 총괄의 가장 최근 지시 = 지금 검사할 일. 이어서 시킨 팀원(SendMessage)은 첫 지시가 아니라 마지막 지시가 이번 일이다
#[cfg(test)]
pub fn latest_instruction(transcript: &str) -> Option<String> {
    conversation_turns(transcript).pop().map(|(instruction, _)| instruction)
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

/// 보고가 상한을 넘으면 앞 3분의 1과 뒤 3분의 2를 남기고 가운데를 줄인다 (보고 끝에는 바꾼 파일·결과 요약이 오므로 뒤를 더 남긴다)
fn clip_middle(text: &str, max: usize) -> String {
    let text = text.trim();
    let total = text.chars().count();
    if total <= max {
        return text.to_string();
    }
    let head_len = max / 3;
    let tail_len = max - head_len;
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(total - tail_len).collect();
    format!("{head}\n[…가운데 {}자 생략…]\n{tail}", total - max)
}

/// 앞 대화 글: 지시·보고를 순서대로 `[지시 n]`/`[팀원 보고 n]`으로. 글자 수 상한을 넘으면 오래된 것부터 버린다
fn earlier_conversation(earlier: &[(String, String)]) -> String {
    let mut blocks: Vec<String> = Vec::new();
    let mut used = 0;
    for (i, (instruction, report)) in earlier.iter().enumerate().rev() {
        let mut block = format!("[지시 {}]\n{}", i + 1, clip(instruction, MAX_INSTRUCTION_CHARS));
        if !report.trim().is_empty() {
            block.push_str(&format!("\n[팀원 보고 {}]\n{}", i + 1, clip_middle(report, MAX_EARLIER_REPORT_CHARS)));
        }
        let len = block.chars().count();
        if used + len > MAX_EARLIER_CHARS && !blocks.is_empty() {
            break;
        }
        used += len;
        blocks.push(clip(&block, MAX_EARLIER_CHARS));
    }
    blocks.reverse();
    blocks.join("\n\n")
}

/// Haiku에게 보낼 확인 프롬프트. earlier: 마지막 지시 이전의 (지시, 보고), instruction: 지금 판정할 마지막 지시
pub fn build_check_prompt(earlier: &[(String, String)], instruction: &str, report: &str) -> String {
    let mut lines: Vec<String> = [
        "총괄이 팀원에게 이 프로젝트 폴더에서 할 일을 지시했고, 팀원은 끝났다고 합니다.",
        "지시와 실제 파일 내용을 비교해(Read·Grep·Glob 사용) 팀원이 지시대로 했는지 확인합니다.",
        "",
        "규칙:",
        "- 지시가 요구한 것만 확인합니다: 바꿀 파일, 범위, 정확한 문구나 값, 삭제, 건드리지 말라고 한 것.",
        "- 지금 지시만 판정합니다. 앞 대화는 지금 지시가 무엇을 가리키는지 이해하는 데만 쓰고, 이미 끝난 앞 지시는 판정하지 않습니다.",
        "- 지금 지시에 [일하는 중 추가 지시]가 있으면 원래 지시와 함께 판정하고, 둘이 충돌하면 추가 지시를 따릅니다.",
        "- 코드 스타일·이름·품질은 판정하지 않고, 전체 리뷰도 하지 않습니다.",
        "- 파일에서 결과를 볼 수 없는 부분만 팀원 보고를 믿습니다.",
        "- 지시한 것이 빠졌거나 일부만 됐거나 다르면, 또는 하지 말라고 한 것을 했으면 ok:false로 답합니다.",
        "- reason에는 무엇이 빠졌거나 다른지와 어떻게 고칠지를 팀원에게 주는 구체적인 지시로 씁니다(가능하면 파일 이름과 정확한 문구까지).",
        "- JSON 객체 하나만 출력합니다:",
        "{\"ok\":true}",
        "{\"ok\":false,\"reason\":\"<빠졌거나 다른 점, 팀원에게 주는 구체적인 지시로>\"}",
        "",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let earlier_text = earlier_conversation(earlier);
    if !earlier_text.is_empty() {
        lines.extend(["## 앞 대화 (참고용 — 판정하지 않음)".to_string(), earlier_text, String::new()]);
    }
    lines.extend(["## 지금 지시 (이것만 판정)".to_string(), clip(instruction, MAX_INSTRUCTION_CHARS), String::new(), "## 팀원 보고".to_string()]);
    if report.trim().chars().count() > MAX_REPORT_CHARS {
        lines.push("(보고가 길어 앞부분과 끝부분만 보냄 — 가운데 생략은 보내는 쪽에서 줄인 것이므로 잘린 것을 문제로 보지 않는다)".to_string());
    }
    lines.push(clip_middle(report, MAX_REPORT_CHARS));
    lines.join("\n")
}

/// Haiku의 판정
#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// 지시대로 됨
    Ok,
    /// 어긋남 (총괄에게 전할 이유)
    Problem(String),
    /// 읽을 수 없는 응답 (JSON이 아님·ok가 불리언이 아님·이유 없는 ok:false) — "확인하지 못함"으로 전한다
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

/// 총괄에게 보낼 결과 글. reason이 있으면 어긋남, 없으면 지시대로 됨. 글은 그 팀원의 도구 결과·종료 알림과 함께 전달되므로 팀원을 가리키지 않는다
pub fn verdict_note(reason: Option<&str>) -> String {
    match reason {
        Some(r) => format!(
            "AIWorkspace 작업 검사(별도 Haiku 세션이 총괄의 지시와 실제 파일을 비교함): 이 팀원의 작업이 지시와 다릅니다. 빠졌거나 다른 점: {r}\n동의하면 SendMessage로 이 팀원에게 정확히 이것만 고치도록 다시 지시하고, 아니면 직접 판단하세요."
        ),
        None => "AIWorkspace 작업 검사(별도 Haiku 세션이 총괄의 지시와 실제 파일을 비교함): 이 팀원의 작업은 지시대로 됐습니다.".to_string(),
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

/// 이 PC 사용자의 전역 지침(CLAUDE.md·rules)을 읽지 않게 하는 `--settings` 값 (Claude 설정 폴더 기준, 경로 구분자는 /)
fn local_exclude_settings() -> String {
    let dir = crate::memory::claude_config_dir().map(|d| d.to_string_lossy().replace('\\', "/")).unwrap_or_default();
    json!({ "claudeMdExcludes": [format!("{dir}/CLAUDE.md"), format!("{dir}/rules/**")] }).to_string()
}

/// 로컬 Haiku 실행 인자 (이 PC 사용자 설정 기준)
pub fn check_args() -> Vec<String> {
    check_args_with(&local_exclude_settings())
}

/// 읽기 전용 도구만 쓰는 Haiku 실행 인자. 세션 저장 없음, 사용자 설정(project,local만)·사용자 MCP·전역 지침(claudeMdExcludes)은 읽지 않고, 훅은 전부 끈다(이 확인이 또 다른 훅을 부르지 않게).
/// exclude_settings: 전역 지침을 제외하는 `--settings` JSON (원격은 원격 홈 기준) — disableAllHooks와 한 객체로 합친다
pub fn check_args_with(exclude_settings: &str) -> Vec<String> {
    let mut settings: Value = serde_json::from_str(exclude_settings).unwrap_or_else(|_| json!({}));
    if let Some(map) = settings.as_object_mut() {
        map.insert("disableAllHooks".into(), Value::Bool(true));
    }
    let settings = settings.to_string();
    let mut args: Vec<String> = [
        "-p",
        "--model",
        "haiku",
        "--no-session-persistence",
        "--output-format",
        "text",
        "--tools",
        "Read,Grep,Glob",
        "--setting-sources",
        "project,local",
        "--strict-mcp-config",
        "--settings",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.push(settings);
    // 가변 인자 옵션은 마지막
    args.extend(["--allowedTools", "Read", "Grep", "Glob"].map(String::from));
    args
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

/// 확인하지 못했을 때 총괄에게 보낼 글
pub fn failure_note(reason: &str) -> String {
    format!("AIWorkspace가 이 팀원의 작업을 검사하지 못했습니다(이유: {}). 필요하면 직접 확인하세요.", clip(reason, 200))
}

/// SubagentStop: member 팀원이면 Haiku로 확인해 결과를 적는다. 출력은 항상 빈 객체(팀원은 그대로 끝난다).
/// agent_id를 안 뒤에 확인이 실패하면 "확인하지 못함" 글을 대신 적는다
fn check_and_store(raw: &str, dir: &Path) -> Result<String, String> {
    check_with(raw, dir, run_haiku)
}

/// `check_and_store`의 본체. run: 프롬프트와 작업 폴더로 Haiku 응답을 얻는 함수 (시험에서 바꿔 끼운다)
fn check_with(raw: &str, dir: &Path, run: impl Fn(&str, &Path) -> Result<String, String>) -> Result<String, String> {
    let input: Value = serde_json::from_str(raw).map_err(|e| format!("입력 해석 실패: {e}"))?;
    if !should_check(&input) {
        return Ok("{}".into());
    }
    let agent_id = input.get("agent_id").and_then(Value::as_str).filter(|id| safe_id(id)).ok_or("agent_id 없음")?;
    if let Err(e) = verify(&input, agent_id, dir, &run) {
        let _ = store_note(dir, agent_id, &failure_note(failure_reason(&e)));
        return Err(e);
    }
    Ok("{}".into())
}

/// 실패 문구를 총괄에게 알릴 사유로 분류한다 (로컬·원격 공통)
pub fn failure_reason(e: &str) -> &'static str {
    if e.contains("시간 초과") {
        "시간 초과"
    } else if e.contains("대화 기록") || e.contains("지시를 찾지") {
        "팀원 대화 기록을 읽지 못함"
    } else if e.contains("해석하지") {
        "검사 결과를 해석하지 못함"
    } else {
        "검사를 실행하지 못함"
    }
}

/// 팀원 대화 기록과 훅 입력으로 Haiku 확인 프롬프트를 만든다 (로컬·원격 공통)
pub fn prompt_from_transcript(input: &Value, transcript: &str) -> Result<String, String> {
    let mut turns = conversation_turns(transcript);
    let (instruction, _) = turns.pop().ok_or("총괄의 지시를 찾지 못함")?;
    let report = input.get("last_assistant_message").and_then(Value::as_str).unwrap_or("");
    Ok(build_check_prompt(&turns, &instruction, report))
}

/// Haiku 응답을 총괄에게 보낼 결과 글로 (읽을 수 없는 응답은 Err) (로컬·원격 공통)
pub fn note_from_output(output: &str) -> Result<String, String> {
    match parse_verdict(output) {
        Verdict::Ok => Ok(verdict_note(None)),
        Verdict::Problem(reason) => Ok(verdict_note(Some(&reason))),
        Verdict::Unclear => Err("확인 결과를 해석하지 못함".into()),
    }
}

/// 훅 입력에서 검사할 팀원의 안전한 agent_id
pub fn check_agent_id(input: &Value) -> Result<&str, &'static str> {
    input.get("agent_id").and_then(Value::as_str).filter(|id| safe_id(id)).ok_or("agent_id 없음")
}

/// 24시간이 지난 결과 파일을 지울 시간 (로컬·원격 공통)
pub const STALE_SECS: u64 = STALE_AFTER.as_secs();

/// Haiku 확인 시간 제한 (로컬·원격 공통)
pub const CHECK_TIMEOUT_SECS: u64 = CHECK_TIMEOUT.as_secs();

fn verify(input: &Value, agent_id: &str, dir: &Path, run: &impl Fn(&str, &Path) -> Result<String, String>) -> Result<(), String> {
    let path = input.get("agent_transcript_path").and_then(Value::as_str).ok_or("agent_transcript_path 없음")?;
    let transcript = std::fs::read_to_string(expand_home(path)).map_err(|e| format!("대화 기록을 읽지 못함: {e}"))?;
    let prompt = prompt_from_transcript(input, &transcript)?;
    let cwd = input.get("cwd").and_then(Value::as_str).map(PathBuf::from).filter(|p| p.is_dir()).or_else(|| std::env::current_dir().ok()).ok_or("작업 폴더 없음")?;
    let output = run(&prompt, &cwd)?;
    store_note(dir, agent_id, &note_from_output(&output)?)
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
