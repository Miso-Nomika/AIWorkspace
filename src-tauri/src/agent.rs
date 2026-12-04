//! AI 에이전트 CLI 감지·실행.
//! - 실행 인자는 Rust에서만 만든다 (웹뷰가 임의 인자/명령을 넘길 수 없음).
//! - Claude Code는 양방향 stream-json으로 실행한다: 표준 입력으로 사용자 메시지와 권한 응답을 보내고,
//!   표준 출력으로 이벤트(권한 요청 control_request 포함)를 받는다 — 터미널의 승인 절차와 같다.
//! - 작업 폴더는 등록된 프로젝트 폴더로 제한한다.
//! - 표준 출력은 줄 단위로 그대로 전달하고, 형식 해석은 프런트엔드 어댑터가 맡는다.

use crate::workspace::registered_root;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct AgentSpec {
    id: &'static str,
    executables: &'static [&'static str],
}

/// 지원 에이전트. 현재 Claude Code만.
/// 다른 에이전트를 추가하려면 여기에 항목을 넣고 build_args에 실행 인자를, 프런트엔드 backend/local.ts PARSERS에 출력 해석기를 추가한다.
const AGENTS: &[AgentSpec] = &[AgentSpec { id: "claude-code", executables: &["claude"] }];

/// default = 터미널 기본(변경·명령 전 확인), acceptEdits = 파일 수정 자동 허용
const PERMISSION_MODES: &[&str] = &["default", "acceptEdits"];
const MAX_ALLOWED_RULES: usize = 100;

type SharedStdin = Arc<Mutex<Option<ChildStdin>>>;

/// 실행 중인 에이전트 프로세스 (run_id → pid / 표준 입력)
#[derive(Default)]
pub struct AgentRuns {
    pids: Mutex<HashMap<String, u32>>,
    /// 원격 실행: run_id → (hostId, 원격 프로세스 PID — 원격이 첫 줄로 알려 준다)
    remote: Mutex<HashMap<String, (String, Arc<Mutex<Option<u32>>>)>>,
    stdins: Mutex<HashMap<String, SharedStdin>>,
    /// run_id → 실행 중에 사용자가 보내 아직 답(result)을 못 받은 메시지 수 (표준 입력을 닫는 시점 판단용)
    inputs: Mutex<HashMap<String, Arc<AtomicUsize>>>,
    cancelled: Mutex<HashSet<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    id: &'static str,
    installed: bool,
    path: Option<String>,
    version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRequest {
    run_id: String,
    agent: String,
    root: String,
    prompt: String,
    session_id: Option<String>,
    permission_mode: String,
    /// "항상 허용"한 규칙 (예: "Bash(npm run build *)", "Edit")
    #[serde(default)]
    allowed_tools: Vec<String>,
    /// 총괄(메인) 모델 (sonnet · opus · fable, 팀원에게 말을 전달하는 턴만 haiku). 없으면 opus
    #[serde(default)]
    lead_model: Option<String>,
    /// 첨부 이미지 (base64)
    #[serde(default)]
    images: Vec<ImageInput>,
    /// 이 프로젝트에서 켠 보관함 스킬 이름 (실행 때 `--plugin-dir`로 불러온다)
    #[serde(default)]
    enabled_skills: Vec<String>,
    /// 이 프로젝트에서 켠 보관함 MCP 서버 이름 (실행 때 `--strict-mcp-config`와 `--mcp-config`로 이 서버만 넘긴다)
    #[serde(default)]
    enabled_mcp: Vec<String>,
    /// 프로젝트 ID — 로컬 실행에서 이 프로젝트의 개인 메모 폴더를 AI에게 열어 주는 데 쓴다 (원격 실행에서는 쓰지 않는다)
    #[serde(default)]
    project_id: Option<String>,
    /// 이 프로젝트에서 이미지 생성(Codex) 도구를 켰는지 — 켜면 실행에 내장 스킬 `image-gen`이 들어간다
    #[serde(default)]
    image_gen: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageInput {
    media_type: String,
    data: String,
}

impl ImageInput {
    pub(crate) fn new(media_type: &str, data: String) -> Self {
        Self { media_type: media_type.into(), data }
    }
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentEvent {
    Stdout { line: String },
    Stderr { line: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExit {
    code: Option<i32>,
    cancelled: bool,
}

fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    // 바탕화면 아이콘으로 실행하면 최근 추가된 PATH가 반영되지 않을 수 있어 대표 설치 위치를 함께 본다.
    #[cfg(windows)]
    {
        if let Some(home) = std::env::var_os("USERPROFILE") {
            dirs.push(PathBuf::from(&home).join(".local").join("bin"));
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
    }
    #[cfg(not(windows))]
    {
        // 데스크톱 환경에서 실행하면 셸 설정(~/.bashrc 등)의 PATH가 빠지는 경우가 많다
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            for sub in [".local/bin", ".npm-global/bin", ".cargo/bin", "bin"] {
                dirs.push(home.join(sub));
            }
        }
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/bin"));
    }
    dirs
}

pub(crate) fn find_executable(names: &[&str]) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat"] } else { &[""] };
    for dir in search_dirs() {
        for name in names {
            for ext in exts {
                let candidate = dir.join(format!("{name}{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// .cmd/.bat(npm 설치형)는 cmd를 거쳐 실행한다. 콘솔 창은 띄우지 않는다.
pub(crate) fn base_command(exe: &Path) -> Command {
    let is_script = exe
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    let mut cmd = if is_script {
        let mut c = Command::new("cmd");
        c.args(["/D", "/C"]).arg(exe);
        c
    } else {
        Command::new(exe)
    };
    // 상위 Claude Code 세션의 환경 변수가 있으면 독립 실행되도록 제거한다 (일반 실행에서는 없음).
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy();
        if k == "CLAUDECODE" || k.starts_with("CLAUDE_CODE_") || k == "CLAUDE_PID" || k == "CLAUDE_JOB_DIR" {
            cmd.env_remove(&key);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    cmd
}

fn read_version(exe: &Path) -> Option<String> {
    let mut child = base_command(exe)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let mut out = String::new();
    std::io::Read::read_to_string(child.stdout.as_mut()?, &mut out).ok()?;
    out.lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

/// 설치된 에이전트 CLI와 버전을 찾는다.
#[tauri::command]
pub async fn agent_detect() -> Vec<AgentStatus> {
    tauri::async_runtime::spawn_blocking(|| {
        AGENTS
            .iter()
            .map(|spec| {
                let path = find_executable(spec.executables);
                let version = path.as_deref().and_then(read_version);
                AgentStatus {
                    id: spec.id,
                    installed: path.is_some(),
                    path: path.map(|p| p.to_string_lossy().to_string()),
                    version,
                }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// 허용 규칙 형식: `도구이름` 또는 `도구이름(내용)` — 줄바꿈·제어 문자 불가
fn is_safe_rule(rule: &str) -> bool {
    if rule.is_empty() || rule.len() > 300 || rule.chars().any(|c| c.is_control()) {
        return false;
    }
    let (name, rest) = match rule.find('(') {
        Some(i) => (&rule[..i], &rule[i..]),
        None => (rule, ""),
    };
    let name_ok = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ':');
    name_ok && (rest.is_empty() || (rest.starts_with('(') && rest.ends_with(')') && rest.len() > 2))
}

// ── 역할 분담: 총괄(메인 모델, 기본 Opus) + 팀원 1종(member, Sonnet) ──
// 총괄이 요청 크기를 보고 직접 처리하거나 팀을 짠다. 총괄이 호출 프롬프트에 팀원의 역할·할 일을 쓰고 description에 `역할 이름: 할 일`을 적는다.
// 앱이 정의하는 팀원 타입은 member(수정 가능) 하나뿐이다. `Agent` 도구를 막아 팀원이 또 팀원을 부를 수 없다.
// (역할 만드는 방식·팀 구성 기준은 src/lib/memory-prompt.ts의 AGENT_ROLES_RULES)

/// 총괄 모델 선택지 (Claude Code 별칭). haiku는 화면에서 고르지 않고 팀원에게 말을 전달하는 턴에만 쓴다
const LEAD_MODELS: [&str; 4] = ["haiku", "sonnet", "opus", "fable"];
const DEFAULT_LEAD_MODEL: &str = "opus";

fn pick_model<'a>(choice: &'a Option<String>, allowed: &[&str], default: &'a str) -> Result<&'a str, String> {
    match choice.as_deref() {
        None => Ok(default),
        Some(m) if allowed.contains(&m) => Ok(m),
        Some(_) => Err("INVALID_MODEL".into()),
    }
}

/// 팀원 정의 (Claude Code --agents 형식). description은 총괄이 부를 때의 기준이다.
/// `tools`를 비워 총괄의 도구(웹·스킬·MCP 포함)를 그대로 물려받고, 팀원 호출(Agent·Workflow)만 뺀다.
const AGENTS_JSON: &str = r#"{
  "member": {
    "description": "총괄이 일 하나를 맡기려고 만드는 팀원입니다. 호출 프롬프트에 적힌 파일을 읽고 고치며 명령과 테스트를 실행합니다. 분야별로 나눈 일(개발·디자인·사운드·문서 등)에 씁니다.",
    "prompt": "당신은 총괄이 만든 팀원입니다. 역할과 할 일은 호출 프롬프트에 있습니다. 그 일만 아래 규칙에 따라 합니다.\n- 받은 파일만 고칩니다. 작업현황.md와 git(커밋·푸시)은 건드리지 않습니다.\n- 할 일과 상관없는 탐색·전체 검사·빌드는 하지 않고, 바꾼 것만 확인합니다.\n- 결정이 필요한 것은 보고에 적습니다.\n- 끝나면 총괄에게 필요한 것만 짧게 보고합니다: 바꾼 파일, 돌린 검사와 결과, 남은 문제, 작업현황.md에 넣을 내용. 과정은 늘어놓지 않습니다.",
    "disallowedTools": ["Agent", "Workflow", "AskUserQuestion"],
    "model": "sonnet"
  }
}"#;

/// 팀원이 또 팀원을 부르지 못하게 막는 서브 타입. general-purpose와 claude는 `Agent` 도구를 가진다(Explore·Plan·web-fetch·statusline-setup은 없음).
/// 타입 없이 `Agent`를 부르면 general-purpose로 가서 거부된다. (한 인자에 쉼표로 잇는다)
/// 긴 대화가 컨텍스트 창의 이 비율(%)에서 자동 요약되게 하는 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` 값 (프로젝트 작업 에이전트 전용)
pub(crate) const AUTOCOMPACT_PCT: &str = "50";
const DISALLOWED_AGENTS: &str = "Agent(general-purpose),Agent(claude)";

/// 실행에 넣는 앱 내장 스킬: 이미지 생성이 켜졌고 명령(앞부분)을 알면 `image-gen`
fn image_gen_builtin(on: bool, command: Option<String>) -> Vec<(&'static str, String)> {
    match (on, command) {
        (true, Some(command)) => vec![("image-gen", crate::image_gen::skill_md(&command))],
        _ => Vec::new(),
    }
}

/// 설치된 Claude Code 실행 파일 (팀원 작업 확인 훅이 새 Haiku 세션을 띄울 때 쓴다)
pub(crate) fn claude_executable() -> Option<PathBuf> {
    AGENTS.first().and_then(|spec| find_executable(spec.executables))
}

/// 로컬 프로젝트 실행의 `--settings` 값: 전역 지침 제외(claudeMdExcludes)에, exe가 있으면 팀원 작업 확인 훅(SubagentStop)을 더한다.
/// 훅은 이 PC의 AIWorkspace 실행 파일을 부르므로 원격(SSH) 실행에는 넣지 않는다 (원격 PC에는 실행 파일이 없다).
pub(crate) fn local_run_settings(home: &str, hook_exe: Option<&Path>) -> String {
    let mut settings: Value = serde_json::from_str(&crate::remote::agent::user_instructions_exclude_settings(home)).unwrap_or_else(|_| serde_json::json!({}));
    if let (Some(exe), Some(map)) = (hook_exe, settings.as_object_mut()) {
        map.insert("hooks".into(), crate::subagent_check::hooks_settings(exe));
    }
    settings.to_string()
}

fn agents_json() -> &'static str {
    AGENTS_JSON
}

/// 팀원 정의 파일 경로 (앱 데이터 폴더). 내용이 바뀔 때만 다시 쓴다.
fn agents_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = crate::memory::export_path(app).ok()?.parent()?.parent()?.join("agents");
    let path = dir.join(AGENTS_FILE_NAME);
    let json = agents_json();
    if std::fs::read_to_string(&path).map_or(true, |old| old != json) {
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&path, json).ok()?;
    }
    Some(path)
}

const AGENTS_FILE_NAME: &str = "aiworkspace-agents.json";

/// memory_file: 공통 메모리 파일 (있으면 시스템 프롬프트에 덧붙여 에이전트가 항상 참고하게 한다)
/// agents_file: 팀원(member) 정의 파일
/// 사용자 개인 메모 파일 위치를 알리는 한 줄 (메모 폴더 경로 → 메모 파일 경로)
fn memo_prompt_line(dir: &Path) -> String {
    format!("사용자 메모 파일: {} — 사용자가 메모를 언급하면 이 파일을 읽고 고칩니다.", dir.join(crate::memo::MEMO_FILE).to_string_lossy())
}

/// 시스템 지침 파일 내용: 공통 메모리 뒤에 메모 안내 한 줄
fn instructions_text(memory: Option<&str>, memo_line: Option<&str>) -> String {
    let mut text = memory.unwrap_or_default().trim_end().to_string();
    if let Some(line) = memo_line {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(line);
    }
    if !text.is_empty() {
        text.push('\n');
    }
    text
}

/// 지침 파일을 앱 데이터에 쓴다(프로젝트마다 하나, 내용이 같으면 다시 쓰지 않는다). 실패하면 None
fn write_instructions_file(app: &AppHandle, project_id: Option<&str>, body: &str) -> Option<PathBuf> {
    let base = crate::data::base_dir(app).ok()?;
    let path = match project_id {
        Some(id) => crate::memo::instructions_file_in(&base, id).ok()?,
        None => base.join("memory").join("instructions").join("default.md"),
    };
    fs::create_dir_all(path.parent()?).ok()?;
    if fs::read_to_string(&path).map_or(true, |old| old != body) {
        fs::write(&path, body).ok()?;
    }
    Some(path)
}

fn build_args(agent: &str, req: &AgentRunRequest, memory_file: Option<&Path>, agents_file: Option<&Path>) -> Result<Vec<String>, String> {
    match agent {
        "claude-code" => {
            if !PERMISSION_MODES.contains(&req.permission_mode.as_str()) {
                return Err("INVALID_PERMISSION_MODE".into());
            }
            validate_images(&req.images)?;
            let mut args: Vec<String> = [
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                // 권한 확인이 필요한 작업은 AIWorkspace(호스트)가 표준 입출력으로 사용자에게 묻고 답한다
                "--permission-prompt-tool",
                "stdio",
                "--permission-mode",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
            args.push(req.permission_mode.clone());
            args.push("--model".into());
            args.push(pick_model(&req.lead_model, &LEAD_MODELS, DEFAULT_LEAD_MODEL)?.into());
            // 팀원이 또 팀원을 부르지 못하게 막는다(한 인자, 쉼표로 이음). 가변 인자 옵션이지만 뒤에 다른 옵션이 이어지므로 여기서 끝난다
            args.push("--disallowedTools".into());
            args.push(DISALLOWED_AGENTS.into());
            if let Some(file) = agents_file {
                args.push("--agents".into());
                args.push(file.to_string_lossy().to_string());
            }
            let resume = req.session_id.as_deref().filter(|s| is_safe_session_id(s));
            // 이어 가는 세션은 처음 받은 시스템 지침을 그대로 쓰고 새 파일 내용을 다시 읽지 않는다(실제 확인) — 첫 턴에만 넘긴다
            if let (Some(file), None) = (memory_file, resume) {
                args.push("--append-system-prompt-file".into());
                args.push(file.to_string_lossy().to_string());
            }
            if let Some(sid) = resume {
                args.push("--resume".into());
                args.push(sid.into());
            }
            let rules: Vec<&String> = req.allowed_tools.iter().filter(|r| is_safe_rule(r)).take(MAX_ALLOWED_RULES).collect();
            if !rules.is_empty() {
                // 가변 인자 옵션이므로 반드시 마지막에 둔다
                args.push("--allowedTools".into());
                args.extend(rules.into_iter().cloned());
            }
            Ok(args)
        }
        _ => Err("AGENT_NOT_SUPPORTED".into()),
    }
}

const MAX_IMAGES: usize = 5;
const MAX_IMAGE_BYTES_TOTAL: usize = 20 * 1024 * 1024;
const IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// 첨부 이미지 검사: 개수·형식·크기·base64 문자만 허용
fn validate_images(images: &[ImageInput]) -> Result<(), String> {
    if images.len() > MAX_IMAGES {
        return Err("TOO_MANY_IMAGES".into());
    }
    let mut total = 0;
    for image in images {
        let base64_only = image.data.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='));
        if !IMAGE_TYPES.contains(&image.media_type.as_str()) || image.data.is_empty() || !base64_only {
            return Err("INVALID_IMAGE".into());
        }
        total += image.data.len();
    }
    if total > MAX_IMAGE_BYTES_TOTAL {
        return Err("IMAGE_TOO_LARGE".into());
    }
    Ok(())
}

/// 사용자 메시지(JSON 한 줄). 이미지가 있으면 이미지 블록 뒤에 글을 붙인 배열 형식
pub(crate) fn user_message(prompt: &str, images: &[ImageInput]) -> String {
    let content = if images.is_empty() {
        serde_json::json!(prompt)
    } else {
        let mut blocks: Vec<Value> = images
            .iter()
            .map(|i| serde_json::json!({ "type": "image", "source": { "type": "base64", "media_type": i.media_type, "data": i.data } }))
            .collect();
        blocks.push(serde_json::json!({ "type": "text", "text": prompt }));
        Value::Array(blocks)
    };
    serde_json::json!({ "type": "user", "message": { "role": "user", "content": content } }).to_string()
}

/// 세션별로 "마지막으로 Claude에게 전달된 지침 본문"을 기억하는 최대 개수
const MAX_BASELINES: usize = 20;
static BASELINE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Baseline {
    pub sid: String,
    pub text: String,
}

fn instruction_lines(text: &str) -> Vec<&str> {
    text.lines().map(|l| l.trim_end()).filter(|l| !l.trim().is_empty()).collect()
}

/// 처음(마지막) 받은 지침 old와 지금 지침 new를 줄 단위 집합으로 비교해, 바뀐 줄이 있으면 사용자 메시지 앞에 붙일 블록을 만든다.
/// 같으면 None. 위치만 바뀐 줄·빈 줄은 무시한다.
pub(crate) fn instructions_update_block(old: &str, new: &str) -> Option<String> {
    let old_lines = instruction_lines(old);
    let new_lines = instruction_lines(new);
    let old_set: HashSet<&str> = old_lines.iter().copied().collect();
    let new_set: HashSet<&str> = new_lines.iter().copied().collect();
    let mut seen = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for l in &new_lines {
        if !old_set.contains(l) && seen.insert(*l) {
            out.push(format!("+ {l}"));
        }
    }
    for l in &old_lines {
        if !new_set.contains(l) && seen.insert(*l) {
            out.push(format!("- {l}"));
        }
    }
    if out.is_empty() {
        return None;
    }
    Some(format!(
        "<aiws-instructions-update>\n처음 받은 시스템 지침 이후 아래처럼 바뀌었습니다. 지금부터 바뀐 지침을 따르세요(+ 추가, - 삭제).\n{}\n</aiws-instructions-update>\n\n",
        out.join("\n")
    ))
}

/// 기준 목록에 세션 기준을 넣는다(같은 세션이면 갱신하며 맨 뒤로). 최근 max개만 유지한다.
pub(crate) fn baseline_put(entries: &mut Vec<Baseline>, sid: &str, text: &str, max: usize) {
    entries.retain(|e| e.sid != sid);
    entries.push(Baseline { sid: sid.to_string(), text: text.to_string() });
    if entries.len() > max {
        let drop = entries.len() - max;
        entries.drain(..drop);
    }
}

fn baseline_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::memory::export_path(app)?.parent().map(Path::to_path_buf).ok_or("INVALID_PATH")?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("instructions-baseline.json"))
}

fn baseline_load(app: &AppHandle) -> Vec<Baseline> {
    baseline_path(app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn baseline_get(app: &AppHandle, sid: &str) -> Option<String> {
    let _g = BASELINE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    baseline_load(app).into_iter().find(|e| e.sid == sid).map(|e| e.text)
}

fn baseline_save(app: &AppHandle, sids: &[&str], text: &str) {
    let _g = BASELINE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(path) = baseline_path(app) else { return };
    let mut entries = baseline_load(app);
    for sid in sids {
        baseline_put(&mut entries, sid, text, MAX_BASELINES);
    }
    if let Ok(json) = serde_json::to_string(&entries) {
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

/// 실행 결과 줄에서 session_id를 뽑는다
fn session_id_of(text: &str) -> Option<String> {
    if !text.contains("session_id") {
        return None;
    }
    let v: Value = serde_json::from_str(text).ok()?;
    v["session_id"].as_str().filter(|s| is_safe_session_id(s)).map(str::to_string)
}

fn write_line(stdin: &SharedStdin, line: &str) -> Result<(), String> {
    let mut guard = stdin.lock().unwrap();
    let pipe = guard.as_mut().ok_or("RUN_INPUT_CLOSED")?;
    pipe.write_all(line.as_bytes()).and_then(|_| pipe.write_all(b"\n")).and_then(|_| pipe.flush()).map_err(|e| e.to_string())
}

pub(crate) fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        // 실행 시 새 프로세스 그룹으로 띄우므로 그룹 전체(-pid)를 종료한다
        let _ = Command::new("kill").args(["-9", &format!("-{pid}")]).status();
    }
}

/// 표준 입력을 언제 닫을지 정한다. CLI는 입력이 닫혀야 종료하므로 한 번의 요청이 끝나면 닫는데,
/// 백그라운드 작업(Bash run_in_background 등)이 남아 있으면 작업이 끝난 뒤 같은 프로세스가 다음 턴을 이어가며
/// 권한을 다시 물을 수 있다. 그때까지 입력을 열어 둬야 권한 응답이 "Stream closed"로 실패하지 않는다.
#[derive(Default)]
struct StdinGate {
    running_tasks: bool,
    result_seen: bool,
    /// 실행 중에 보낸 사용자 메시지 중 아직 result로 이어지지 않은 수 (agent_send가 올린다)
    pending: Arc<AtomicUsize>,
}

#[derive(Debug, PartialEq)]
enum GateAction {
    None,
    /// 지금 닫는다
    Close,
    /// 잠시 새 활동이 없으면 닫는다 (남은 작업이 끝났지만 다음 턴이 시작되지 않는 경우 대비)
    CloseIfIdle,
}

impl StdinGate {
    fn on_event(&mut self, event: &Value) -> GateAction {
        match event["type"].as_str() {
            Some("result") => {
                self.result_seen = true;
                // 실행 중에 보낸 메시지가 있었다면 그 답이 이 result 뒤에 이어질 수 있다(앞 턴에 합쳐졌다면 이어지지 않는다) — 바로 닫지 않고 잠시 기다린다
                let had_input = self.pending.swap(0, Ordering::SeqCst) > 0;
                if self.running_tasks { GateAction::None } else if had_input { GateAction::CloseIfIdle } else { GateAction::Close }
            }
            Some("system") if event["subtype"] == "background_tasks_changed" => {
                self.running_tasks = event["tasks"].as_array().is_some_and(|t| !t.is_empty());
                if !self.running_tasks && self.result_seen { GateAction::CloseIfIdle } else { GateAction::None }
            }
            _ => GateAction::None,
        }
    }
}

/// 마지막 작업이 끝난 뒤 다음 턴이 시작되길 기다리는 시간
const IDLE_CLOSE_DELAY: Duration = Duration::from_secs(10);

/// close_on_result: 요청이 끝나면(백그라운드 작업이 남았으면 그 작업까지) 표준 입력을 닫아 CLI가 종료되게 한다
fn spawn_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    channel: Channel<AgentEvent>,
    stderr: bool,
    close_on_result: Option<SharedStdin>,
    remote_pid: Option<Arc<Mutex<Option<u32>>>>,
    sid_sink: Option<Arc<Mutex<Option<String>>>>,
    pending_inputs: Option<Arc<AtomicUsize>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut gate = StdinGate { pending: pending_inputs.unwrap_or_default(), ..StdinGate::default() };
        let activity = Arc::new(AtomicUsize::new(0));
        for line in BufReader::new(reader).split(b'\n').map_while(Result::ok) {
            let text = String::from_utf8_lossy(&line).trim_end_matches('\r').to_string();
            if text.is_empty() {
                continue;
            }
            if let (true, Some(sink)) = (stderr, &remote_pid) {
                if let Some(pid) = crate::remote::agent::parse_pid_line(&text) {
                    *sink.lock().unwrap() = Some(pid);
                    continue; // 앱 내부용 줄이라 화면에는 보내지 않는다
                }
            }
            activity.fetch_add(1, Ordering::Relaxed);
            if let Some(sink) = &sid_sink {
                let mut g = sink.lock().unwrap();
                if g.is_none() {
                    *g = session_id_of(&text);
                }
            }
            if let Some(stdin) = &close_on_result {
                match serde_json::from_str::<Value>(&text).map(|v| gate.on_event(&v)) {
                    Ok(GateAction::Close) => {
                        stdin.lock().unwrap().take();
                    }
                    Ok(GateAction::CloseIfIdle) => {
                        let (stdin, activity) = (stdin.clone(), activity.clone());
                        std::thread::spawn(move || {
                            let seen = activity.load(Ordering::Relaxed);
                            std::thread::sleep(IDLE_CLOSE_DELAY);
                            if activity.load(Ordering::Relaxed) == seen {
                                stdin.lock().unwrap().take();
                            }
                        });
                    }
                    _ => {}
                }
            }
            let event = if stderr { AgentEvent::Stderr { line: text } } else { AgentEvent::Stdout { line: text } };
            if channel.send(event).is_err() {
                break;
            }
        }
    })
}

/// 에이전트를 프로젝트 폴더에서 실행한다. 출력은 channel로 줄 단위 전달, 종료되면 결과를 돌려준다.
#[tauri::command]
pub async fn agent_run(
    app: AppHandle,
    runs: State<'_, AgentRuns>,
    request: AgentRunRequest,
    on_event: Channel<AgentEvent>,
) -> Result<AgentExit, String> {
    let spec = AGENTS.iter().find(|a| a.id == request.agent).ok_or("AGENT_NOT_SUPPORTED")?;
    let remote = crate::remote::ops::resolve(&app, &request.root).await?;
    let remote_pid: Option<Arc<Mutex<Option<u32>>>> = remote.as_ref().map(|_| Arc::new(Mutex::new(None)));
    let mut temp_skills: Option<PathBuf> = None;
    let mut memo_line: Option<String> = None;
    let mut remote_skills: Option<String> = None;
    let mut remote_mcp: Option<String> = None;
    let mut temp_mcp: Option<PathBuf> = None;
    // 원격 팀원 작업 검사 중계 (실행이 끝나 이 함수가 반환되면 버려져 멈춘다)
    let mut check_guard: Option<crate::remote::check::RemoteCheckGuard> = None;
    // 이 실행에서 Claude에게 넘기는 지침 본문 (--resume은 처음 지침만 쓰므로 바뀐 줄을 사용자 메시지에 붙이는 데 쓴다)
    let instructions_body: String;

    let mut child: Child = if let Some(remote) = &remote {
        // 원격 프로젝트: 지침 파일을 원격에 올리고, 이 PC에서 ssh를 띄워 원격 claude의 표준 입출력을 그대로 잇는다
        let memory = crate::memory::export_path(&app).ok().and_then(|p| std::fs::read_to_string(p).ok());
        let memory_name = "AIWORKSPACE_MEMORY.md";
        instructions_body = memory.clone().unwrap_or_default();
        let agents_upload = (AGENTS_FILE_NAME.to_string(), agents_json().to_string());
        let (memory_path, agents_path, remote_home) = crate::remote::agent::upload_support_files_named(&app, remote, memory, &memory_name, Some(agents_upload)).await?;
        let mut args = build_args(spec.id, &request, memory_path.as_deref().map(Path::new), agents_path.as_deref().map(Path::new))?;
        // 원격 PC 사용자의 전역 지침(~/.claude/CLAUDE.md)은 읽지 않는다 — 공통 메모리는 항상 이 PC의 것만 쓴다.
        // (--setting-sources만으로는 전역 CLAUDE.md가 막히지 않아 claudeMdExcludes를 함께 쓴다. 프로젝트 폴더의 CLAUDE.md는 그대로 읽힌다)
        // 팀원(member) 작업 검사·이미지 생성: 요청 중계를 시작하고 그때만 훅·이미지 스킬을 넣는다 (중계가 없으면 기다리기만 하므로)
        let support_dir = crate::remote::agent::support_dir(&app, &remote_home);
        let hook_script = format!("{support_dir}/{}", crate::remote::check::HOOK_FILE);
        check_guard = crate::remote::check::start(remote.conn.clone(), format!("{support_dir}/subagent-check"), remote_home.clone(), remote.path.clone()).await.ok();
        let builtin = image_gen_builtin(request.image_gen && check_guard.is_some(), Some(format!("sh {}", crate::remote::sh_quote(&format!("{support_dir}/{}", crate::remote::check::IMAGE_FILE))?)));
        if !request.enabled_skills.is_empty() || !builtin.is_empty() {
            let run_plugin = crate::skills::make_run_plugin(&app, &request.run_id, &request.enabled_skills, &builtin)?;
            let files = crate::skills::read_tree(&run_plugin);
            let _ = fs::remove_dir_all(&run_plugin);
            let dir = crate::remote::agent::upload_skills_dir(&app, remote, &request.run_id, &files?).await?;
            remote_skills = Some(dir.clone());
            let at = args.iter().position(|a| a == "--allowedTools").unwrap_or(args.len());
            args.splice(at..at, ["--plugin-dir".to_string(), dir]);
        }
        // MCP: 항상 strict. 켠 서버만 담은 설정 파일을 원격에 올려 그 경로를 넘긴다 (실행이 끝나면 지운다)
        let mcp_text = crate::mcp::run_config_for_remote(&app, &request.enabled_mcp)?;
        let mcp_path = crate::remote::agent::upload_mcp_config(remote, &support_dir, &request.run_id, &mcp_text).await?;
        remote_mcp = Some(mcp_path.clone());
        let at = args.iter().position(|a| a == "--allowedTools").unwrap_or(args.len());
        args.splice(at..at, crate::mcp::run_args(&mcp_path));
        let settings = crate::remote::agent::remote_run_settings(&remote_home, check_guard.as_ref().map(|_| hook_script.as_str()))?;
        let at = args.iter().position(|a| a == "--allowedTools").unwrap_or(args.len());
        args.splice(at..at, ["--setting-sources".to_string(), "project,local".to_string(), "--settings".to_string(), settings]);
        let script = crate::remote::agent::run_script(&remote.path, &args)?;
        let mut cmd = Command::new("ssh");
        cmd.args(remote.conn.host.ssh_options("yes")).arg("-T").arg("--").arg(&remote.conn.host.host).arg(script);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt as _;
            cmd.process_group(0);
        }
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("SPAWN_FAILED: {e}"))?
    } else {
        let root = registered_root(&app, &request.root)?;
        let exe = find_executable(spec.executables).ok_or("AGENT_NOT_INSTALLED")?;
        let mut extra: Vec<String> = Vec::new();
        // 개인 메모 폴더를 AI가 읽고 고칠 수 있게 연다 (팀원에게도 적용된다). 폴더를 만들지 못하면 메모 없이 실행한다
        if let Some(dir) = request.project_id.as_deref().and_then(|id| crate::memo::ensure_memo_dir(&app, id).ok()) {
            memo_line = Some(memo_prompt_line(&dir));
            extra.extend(["--add-dir".to_string(), dir.to_string_lossy().to_string()]);
        }
        // 시스템 지침 파일 = 공통 메모리 + (있으면) 메모 파일 안내 한 줄. 프로젝트마다 내용이 고정이라 매 턴 같다
        let memory_text = crate::memory::export_path(&app).ok().and_then(|p| fs::read_to_string(p).ok());
        instructions_body = instructions_text(memory_text.as_deref(), memo_line.as_deref());
        let memory_file = if instructions_body.is_empty() { None } else { write_instructions_file(&app, request.project_id.as_deref(), &instructions_body) };
        let mut args = build_args(spec.id, &request, memory_file.as_deref(), agents_file(&app).as_deref())?;
        let builtin = image_gen_builtin(request.image_gen, std::env::current_exe().ok().map(|exe| crate::image_gen::local_command(&exe)));
        if !request.enabled_skills.is_empty() || !builtin.is_empty() {
            let dir = crate::skills::make_run_plugin(&app, &request.run_id, &request.enabled_skills, &builtin)?;
            extra.extend(["--plugin-dir".to_string(), dir.to_string_lossy().to_string()]);
            temp_skills = Some(dir);
        }
        // MCP: 항상 strict, 켠 서버만 실행별 임시 설정 파일로 넘긴다
        match crate::mcp::make_run_config(&app, &request.run_id, &request.enabled_mcp) {
            Ok(file) => {
                extra.extend(crate::mcp::run_args(&file.to_string_lossy()));
                temp_mcp = Some(file);
            }
            Err(e) => {
                if let Some(p) = &temp_skills {
                    let _ = fs::remove_dir_all(p);
                }
                return Err(e);
            }
        }
        if !extra.is_empty() {
            let at = args.iter().position(|a| a == "--allowedTools").unwrap_or(args.len());
            args.splice(at..at, extra);
        }
        // 전역 지침(~/.claude/CLAUDE.md·rules)은 읽지 않는다 — 공통 메모리는 총괄 지침 파일로만 받는다(팀원 토큰 절감). 사용자 설정·훅은 그대로 둔다
        if let Ok(home) = tauri::Manager::path(&app).home_dir() {
            let home = home.to_string_lossy().replace('\\', "/");
            let at = args.iter().position(|a| a == "--allowedTools").unwrap_or(args.len());
            // 팀원(member)이 끝나면 새 Haiku 세션이 지시대로 했는지 확인한다 (이 실행 파일의 `--subagent-check`)
            let hook_exe = std::env::current_exe().ok();
            args.splice(at..at, ["--settings".to_string(), local_run_settings(&home, hook_exe.as_deref())]);
        }
        base_command(&exe)
            .env("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", AUTOCOMPACT_PCT)
            .args(&args)
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                if let Some(p) = &temp_skills {
                    let _ = fs::remove_dir_all(p);
                }
                if let Some(p) = &temp_mcp {
                    crate::mcp::remove_run_files(p);
                }
                format!("SPAWN_FAILED: {e}")
            })?
    };

    let _check_guard = check_guard;
    let pid = child.id();
    runs.pids.lock().unwrap().insert(request.run_id.clone(), pid);
    if let (Some(remote), Some(sink)) = (&remote, &remote_pid) {
        runs.remote.lock().unwrap().insert(request.run_id.clone(), (remote.host_id.clone(), sink.clone()));
    }

    // 표준 입력은 실행이 끝날 때까지 열어 두고 권한 응답(agent_respond)에 쓴다
    let stdin: SharedStdin = Arc::new(Mutex::new(child.stdin.take()));
    runs.stdins.lock().unwrap().insert(request.run_id.clone(), stdin.clone());
    let pending_inputs: Arc<AtomicUsize> = Arc::default();
    runs.inputs.lock().unwrap().insert(request.run_id.clone(), pending_inputs.clone());
    // 이어서 하는 대화면 처음 받은 지침과 달라진 줄을 이번 메시지 맨 앞에 붙인다 (저장 메시지·말풍선에는 남지 않는다)
    let resume_sid = request.session_id.as_deref().filter(|s| is_safe_session_id(s)).map(str::to_string);
    let mut prompt = request.prompt.clone();
    if let Some(sid) = &resume_sid {
        if let Some(old) = baseline_get(&app, sid) {
            if let Some(block) = instructions_update_block(&old, &instructions_body) {
                prompt = format!("{block}{prompt}");
            }
        }
        baseline_save(&app, &[sid.as_str()], &instructions_body);
    }
    let sid_sink: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    if let Err(e) = write_line(&stdin, &user_message(&prompt, &request.images)) {
        kill_tree(pid);
        runs.pids.lock().unwrap().remove(&request.run_id);
        runs.stdins.lock().unwrap().remove(&request.run_id);
        runs.inputs.lock().unwrap().remove(&request.run_id);
        runs.remote.lock().unwrap().remove(&request.run_id);
        return Err(format!("SPAWN_FAILED: {e}"));
    }
    let out = spawn_reader(child.stdout.take().unwrap(), on_event.clone(), false, Some(stdin), None, Some(sid_sink.clone()), Some(pending_inputs));
    let err = spawn_reader(child.stderr.take().unwrap(), on_event.clone(), true, None, remote_pid.clone(), None, None);

    let status = tauri::async_runtime::spawn_blocking(move || {
        let status = child.wait();
        let _ = out.join();
        let _ = err.join();
        status
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    if let Some(p) = &temp_skills {
        let _ = fs::remove_dir_all(p);
    }
    if let Some(p) = &temp_mcp {
        crate::mcp::remove_run_files(p);
    }
    if let (Some(remote), Some(dir)) = (&remote, &remote_skills) {
        crate::remote::agent::remove_skills_dir(remote, dir).await;
    }
    if let (Some(remote), Some(path)) = (&remote, &remote_mcp) {
        crate::remote::agent::remove_skills_dir(remote, path).await;
    }
    // 새 세션(또는 세션 id가 바뀐 이어가기)은 결과에 나온 session_id의 기준을 이번 지침 본문으로 기록한다
    let observed = sid_sink.lock().unwrap().clone();
    if let Some(sid) = observed.as_deref() {
        if resume_sid.as_deref() != Some(sid) {
            baseline_save(&app, &[sid], &instructions_body);
        }
    }
    runs.pids.lock().unwrap().remove(&request.run_id);
    runs.stdins.lock().unwrap().remove(&request.run_id);
    runs.inputs.lock().unwrap().remove(&request.run_id);
    let remote_entry = runs.remote.lock().unwrap().remove(&request.run_id);
    let cancelled = runs.cancelled.lock().unwrap().remove(&request.run_id);
    if let Some((host_id, sink)) = remote_entry {
        let remote_pid = *sink.lock().unwrap();
        // 정상 종료가 아니면(연결 끊김·중지) 원격에 남은 프로세스를 정리한다 (연결이 살아 있을 때만 닿는다)
        if status.code() != Some(0) {
            if let Some(remote_pid) = remote_pid {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { crate::remote::agent::kill_remote(&app, &host_id, remote_pid).await });
            }
        }
        if status.code() == Some(127) && !cancelled {
            let _ = on_event.send(AgentEvent::Stderr { line: "원격 PC에서 claude를 찾지 못했습니다. 원격 PC에 Claude Code를 설치하고 `claude`를 한 번 실행해 로그인하세요. (설정의 원격 접속에서 \"연결 시험\"으로 확인할 수 있습니다)".into() });
        }
        if status.code() == Some(255) && !cancelled {
            let _ = on_event.send(AgentEvent::Stderr { line: "CONNECTION_LOST: 원격 연결이 끊겼습니다. 다시 보내면 마지막 상태에서 이어서 진행합니다.".into() });
        }
    }
    Ok(AgentExit { code: status.code(), cancelled })
}

/// 실행 중인 에이전트의 권한 요청(control_request)에 답한다.
/// 웹뷰가 임의 입력을 보내지 못하도록 control_response 형식만 허용한다.
#[tauri::command]
pub async fn agent_respond(app: AppHandle, run_id: String, message: Value) -> Result<(), String> {
    if message["type"] != "control_response" || !message["response"]["request_id"].is_string() {
        return Err("INVALID_RESPONSE".into());
    }
    // 파이프 쓰기가 막혀도 메인 스레드가 멈추지 않도록 백그라운드 스레드에서 한다
    tauri::async_runtime::spawn_blocking(move || {
        let runs = tauri::Manager::state::<AgentRuns>(&app);
        let stdin = runs.stdins.lock().unwrap().get(&run_id).cloned().ok_or("RUN_NOT_FOUND")?;
        write_line(&stdin, &message.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 실행 중인 총괄에게 사용자 메시지를 더 보낸다 (총괄이 팀원을 기다리며 쉬고 있을 때도, 일하는 중에도 — 일하는 중이면 CLI가 줄 세워 두었다가 처리한다).
/// 표준 입력이 이미 닫혔거나 실행이 끝났으면 RUN_NOT_FOUND / RUN_INPUT_CLOSED — 호출한 쪽이 새 실행으로 보낸다.
#[tauri::command]
pub async fn agent_send(app: AppHandle, run_id: String, text: String) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("EMPTY_MESSAGE".into());
    }
    tauri::async_runtime::spawn_blocking(move || agent_send_blocking(&tauri::Manager::state::<AgentRuns>(&app), run_id, text))
        .await
        .map_err(|e| e.to_string())?
}

fn agent_send_blocking(runs: &AgentRuns, run_id: String, text: String) -> Result<(), String> {
    let stdin = runs.stdins.lock().unwrap().get(&run_id).cloned().ok_or("RUN_NOT_FOUND")?;
    let pending = runs.inputs.lock().unwrap().get(&run_id).cloned();
    // 쓰기 전에 올려 둔다 — result가 먼저 읽혀 입력이 닫히는 경쟁을 막는다 (쓰기에 실패하면 되돌린다)
    if let Some(p) = &pending {
        p.fetch_add(1, Ordering::SeqCst);
    }
    let sent = write_line(&stdin, &user_message(&text, &[]));
    if sent.is_err() {
        if let Some(p) = &pending {
            if p.load(Ordering::SeqCst) > 0 {
                p.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }
    sent
}

/// 실행 중인 에이전트를 중지한다 (하위 프로세스 포함).
#[tauri::command]
pub async fn agent_cancel(app: AppHandle, runs: State<'_, AgentRuns>, run_id: String) -> Result<bool, String> {
    let pid = runs.pids.lock().unwrap().get(&run_id).copied();
    let remote = runs.remote.lock().unwrap().get(&run_id).cloned();
    Ok(match pid {
        Some(pid) => {
            runs.cancelled.lock().unwrap().insert(run_id);
            // 원격 실행이면 원격 claude와 하위 프로세스를 먼저 끝낸다 (이 PC의 ssh만 끊으면 원격에 남을 수 있다)
            if let Some((host_id, sink)) = remote {
                let remote_pid = *sink.lock().unwrap();
                if let Some(remote_pid) = remote_pid {
                    crate::remote::agent::kill_remote(&app, &host_id, remote_pid).await;
                }
            }
            kill_tree(pid);
            true
        }
        None => false,
    })
}

// ── 구독 플랜 · 사용량 확인 (상단 사용량 막대) ──

/** CLI를 실행해 표준 출력을 모은다. 시간이 넘으면 중단하고 None. 입력은 받지 않는다. */
pub(crate) fn capture(exe: &Path, cwd: Option<&Path>, args: &[&str], timeout: Duration) -> Option<String> {
    let mut cmd = base_command(exe);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut stdout, &mut text);
        text
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                kill_tree(child.id());
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok()
}

/// 구독 플랜: subscriptionType(예: "pro")과 세부 등급 planTier(Max의 5x·20x 구분이 들어 있을 수 있음)
#[derive(Serialize, PartialEq, Debug)]
pub struct PlanInfo {
    subscription: String,
    tier: Option<String>,
}

/// 플랜 값 하나: 64자 이하, 영문·숫자·_·- 만 (화면에 그대로 보여 주므로 낯선 문자는 받지 않는다)
fn plan_field(value: &Value, key: &str) -> Option<String> {
    let text = value.get(key)?.as_str()?.trim();
    let valid = !text.is_empty() && text.len() <= 64 && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    valid.then(|| text.to_string())
}

/// `claude auth status` 출력(JSON)에서 구독 플랜(subscriptionType·planTier)만 꺼낸다. 이메일·조직 등 다른 정보는 읽지도 저장하지도 않는다.
fn parse_plan(json: &str) -> Option<PlanInfo> {
    let value: Value = serde_json::from_str(json).ok()?;
    Some(PlanInfo { subscription: plan_field(&value, "subscriptionType")?, tier: plan_field(&value, "planTier") })
}

/// 구독 플랜 (예: pro). 로그인하지 않았거나 API 키 사용이면 None.
#[tauri::command]
pub async fn claude_plan() -> Option<PlanInfo> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = find_executable(&["claude"])?;
        parse_plan(&capture(&exe, None, &["auth", "status"], Duration::from_secs(10))?)
    })
    .await
    .ok()
    .flatten()
}

/// 사용량 확인 실행이 겹치지 않게 한다 (화면의 새로고침·트레이 메뉴·자동 새로고침이 동시에 CLI를 띄우지 않도록).
pub static PROBE_LOCK: Mutex<()> = Mutex::new(());

/// 가장 작은 모델로 한 번 실행해 rate_limit_event 한 줄을 얻는다 (블로킹, 비용은 거의 없다). 호출하는 쪽이 PROBE_LOCK을 잡는다.
pub fn probe_line(app: &AppHandle) -> Option<String> {
    let cwd = crate::data::base_dir(app).ok()?;
    std::fs::create_dir_all(&cwd).ok()?;
    let exe = find_executable(&["claude"])?;
    let args = ["-p", ".", "--model", "haiku", "--tools", "", "--no-session-persistence", "--output-format", "stream-json", "--verbose"];
    let output = capture(&exe, Some(&cwd), &args, Duration::from_secs(60))?;
    output.lines().find(|line| line.contains("\"type\":\"rate_limit_event\"")).map(str::to_string)
}

/// 사용량 확인: 가장 작은 모델로 한 번 실행해 rate_limit_event 한 줄을 돌려준다 (사용자가 누를 때·처음 한 번만 — 비용은 거의 없다).
#[tauri::command]
pub async fn claude_usage_probe(app: AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = PROBE_LOCK.lock().ok()?;
        probe_line(&app)
    })
    .await
    .ok()
    .flatten()
}

// ── 턴마다 공통 메모리 학습 (Haiku) ──

const ANALYZE_SYSTEM_PROMPT: &str = "사용자 메시지에서 공통 메모리에 저장할 피드백을 골라 요청한 형식으로만 답합니다.";
const ANALYZE_TIMEOUT: Duration = Duration::from_secs(240);
const MAX_ANALYZE_PROMPT: usize = 80_000;

/// 분석 전용 실행 인자: 도구 없음, 세션 저장 안 함, 기본 시스템 프롬프트 대신 분석 지시만 사용.
/// 프롬프트(대화 기록)는 표준 입력으로 넘긴다 — 인자 주입 불가.
fn analyze_args(model: &str) -> Vec<String> {
    ["-p", "--output-format", "text", "--tools", "", "--no-session-persistence", "--model", model, "--system-prompt", ANALYZE_SYSTEM_PROMPT]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// 분석에 쓸 수 있는 모델 (없으면 haiku). 목록 밖의 값은 거부한다
fn analyze_model(model: Option<&str>) -> Result<&'static str, String> {
    match model {
        None | Some("haiku") => Ok("haiku"),
        Some(_) => Err("INVALID_MODEL".into()),
    }
}

fn run_analyze(exe: &Path, cwd: &Path, prompt: &str, model: &str) -> Result<String, String> {
    let mut child = base_command(exe)
        .args(analyze_args(model))
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("SPAWN_FAILED: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("SPAWN_FAILED: stdin")?;
    let input = prompt.to_string();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(input.as_bytes());
        // 여기서 stdin이 닫혀 CLI가 입력 끝을 안다
    });
    let mut stdout = child.stdout.take().ok_or("SPAWN_FAILED: stdout")?;
    let mut stderr = child.stderr.take().ok_or("SPAWN_FAILED: stderr")?;
    let out = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut stdout, &mut s);
        s
    });
    let err = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut stderr, &mut s);
        s
    });
    let deadline = Instant::now() + ANALYZE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                kill_tree(child.id());
                let _ = child.wait();
                return Err("ANALYZE_TIMEOUT".into());
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let _ = writer.join();
    let stdout = out.join().unwrap_or_default();
    let stderr = err.join().unwrap_or_default();
    if !status.success() {
        let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        let tail: String = detail.chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
        return Err(format!("ANALYZE_FAILED: {tail}"));
    }
    Ok(stdout)
}

/// 턴마다 학습용 분석 (Claude Code, 도구 없음). 결과 텍스트의 학습 태그 해석은 프런트엔드(memory-turn.ts)가 맡는다.
#[tauri::command]
pub async fn memory_analyze(app: AppHandle, prompt: String, model: Option<String>) -> Result<String, String> {
    if prompt.trim().is_empty() || prompt.len() > MAX_ANALYZE_PROMPT {
        return Err("INVALID_PROMPT".into());
    }
    let model = analyze_model(model.as_deref())?;
    let exe = find_executable(&["claude"]).ok_or("AGENT_NOT_INSTALLED")?;
    // 프로젝트 폴더가 아닌 앱 데이터 폴더에서 실행한다 (도구가 없으므로 파일에 접근하지 않음)
    let cwd = crate::memory::export_path(&app)?.parent().map(Path::to_path_buf).ok_or("INVALID_PATH")?;
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || run_analyze(&exe, &cwd, &prompt, model))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "tests/agent.rs"]
mod tests;
