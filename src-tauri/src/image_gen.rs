//! 이미지 생성 도구 (Codex 내장 image_gen). 총괄·팀원이 Bash로 이 실행 파일을 부른다:
//! `AIWorkspace --image-gen --out <상대 경로> [--file <프로젝트 안 이미지>]… <사용자 메시지>` — 창 없이 실행하고 결과(저장 줄과 `Codex 프롬프트` 줄)를 출력한다.
//! 흐름: 임시 폴더를 작업 폴더로 `codex exec --json -s read-only` 실행 → 출력의 thread_id로
//! `$CODEX_HOME/generated_images/<thread_id>/`의 이미지를 찾아 → 이 프로세스가 프로젝트 폴더로 복사한다 (Codex는 쓰기 금지라 옮기지 못한다).
//! 끝나면 그 Codex 세션과 generated_images 폴더를 지운다.
//! 원격(SSH) 프로젝트는 원격 sh 스크립트가 `remote/check.rs` 중계로 요청하고, 이 PC가 같은 `generate`로 만들어 원격 폴더에 올린다.

use crate::codex;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 실행 인자
pub const ARG: &str = "--image-gen";
/// Codex 실행 제한 시간
pub const TIMEOUT: Duration = Duration::from_secs(300);
const DELETE_TIMEOUT: Duration = Duration::from_secs(20);
const IMAGE_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "webp", "gif"];
const MAX_IMAGE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DESC_CHARS: usize = 4000;
/// 첨부 이미지 하나의 크기 상한
const MAX_SOURCE_BYTES: usize = 30 * 1024 * 1024;
/// 첨부 이미지 개수 상한
const MAX_FILES: usize = 5;

/// 실패: 코드(CODEX_NOT_INSTALLED·CODEX_LOGIN_REQUIRED·NO_IMAGE·TIMEOUT·BAD_PATH·BAD_ARGS·NO_SOURCE·CODEX_FAILED)와 안내
#[derive(Debug, PartialEq, Clone)]
pub struct Fail {
    pub code: &'static str,
    pub message: String,
}

impl Fail {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Fail { code, message: message.into() }
    }
    /// 결과 한 줄
    pub fn line(&self) -> String {
        format!("실패: {} — {}", self.code, self.message)
    }
}

/// 만든 이미지
#[derive(Debug, Clone)]
pub struct Made {
    pub bytes: Vec<u8>,
    /// 소문자 확장자 (점 없음)
    pub ext: String,
    pub size: Option<(u32, u32)>,
    /// 이미지 파일 이름(확장자 뺌, 예: `exec-<id>`) — 세션 기록의 item.id와 맞춘다
    pub stem: String,
    /// 결과의 두 번째 줄: `Codex 프롬프트: <revisedPrompt>` 또는 못 찾았을 때 `Codex 프롬프트(보낸 지시): <보낸 지시>`
    pub prompt_line: String,
}

#[derive(Debug, PartialEq)]
pub struct Request {
    /// 검증된 상대 경로 (`/` 구분)
    pub out: String,
    /// 사용자 메시지 (Codex에 그대로 넘긴다)
    pub desc: String,
    /// 첨부 이미지 (검증된 상대 경로, 최대 `MAX_FILES`개)
    pub files: Vec<String>,
}

/// Codex에 `-i`로 넘기는 이미지 하나 (검증을 마친 내용)
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    /// 소문자 확장자 (점 없음)
    pub ext: String,
    pub bytes: Vec<u8>,
}

/// 첨부 이미지들 (편집인지 참고인지는 Codex가 사용자 문장으로 판단한다)
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Sources {
    pub files: Vec<Source>,
}

/// 지금 실행이 이미지 생성 호출인지
pub fn requested() -> bool {
    std::env::args().nth(1).is_some_and(|a| a == ARG)
}

fn not_installed() -> Fail {
    Fail::new("CODEX_NOT_INSTALLED", format!("Codex가 이 PC에 설치되어 있지 않습니다. 사용자가 터미널에서 `{}`로 설치해야 합니다.", codex::INSTALL_HINT))
}

fn login_required() -> Fail {
    Fail::new("CODEX_LOGIN_REQUIRED", format!("Codex에 로그인되어 있지 않습니다. 사용자가 터미널에서 `{}`를 실행해야 합니다.", codex::LOGIN_HINT))
}

/// 저장 경로 검증: 비어 있지 않은 상대 경로, 절대 경로·드라이브·`..`·제어 문자 거부. `\`는 `/`로 바꾼다
pub fn validate_rel(path: &str) -> Result<String, Fail> {
    let bad = |why: &str| Fail::new("BAD_PATH", format!("저장 경로가 올바르지 않습니다({why}). 프로젝트 폴더 안의 상대 경로(예: assets/hero.png)만 쓸 수 있습니다."));
    let text = path.trim().replace('\\', "/");
    if text.is_empty() {
        return Err(bad("비어 있음"));
    }
    if text.starts_with('/') || text.contains(':') || text.chars().any(char::is_control) {
        return Err(bad("절대 경로이거나 쓸 수 없는 문자"));
    }
    if text.ends_with('/') {
        return Err(bad("파일 이름 없음"));
    }
    let parts: Vec<&str> = text.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() {
        return Err(bad("비어 있음"));
    }
    if parts.contains(&"..") {
        return Err(bad("프로젝트 밖으로 나감"));
    }
    Ok(parts.join("/"))
}

/// `--out <경로> [--file <이미지>]… <사용자 메시지…>` (`--image-gen` 뒤의 인자)
pub fn parse_args(args: &[String]) -> Result<Request, Fail> {
    let usage = |why: &str| Fail::new("BAD_ARGS", format!("{why}. 사용법: --image-gen --out <저장 경로> [--file <프로젝트 안 이미지>]... \"<사용자 메시지>\""));
    let (mut out, mut files) = (None::<String>, Vec::<String>::new());
    let mut desc: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                out = Some(args.get(i + 1).ok_or_else(|| usage("--out 값이 없습니다"))?.clone());
                i += 2;
            }
            "--file" => {
                files.push(args.get(i + 1).ok_or_else(|| usage("--file 값이 없습니다"))?.clone());
                i += 2;
            }
            other => {
                desc.push(other);
                i += 1;
            }
        }
    }
    // 비어 있는 값(원격 스크립트가 없는 옵션을 빈 글로 보냄)은 없는 것으로 본다
    files.retain(|f| !f.trim().is_empty());
    if files.len() > MAX_FILES {
        return Err(usage(&format!("--file은 {MAX_FILES}개까지 쓸 수 있습니다")));
    }
    let desc = desc.join(" ").trim().to_string();
    if desc.is_empty() {
        return Err(usage("이미지 요청 메시지가 없습니다"));
    }
    if desc.chars().count() > MAX_DESC_CHARS {
        return Err(usage("이미지 요청 메시지가 너무 깁니다"));
    }
    let out = validate_rel(&out.ok_or_else(|| usage("--out 저장 경로가 없습니다"))?)?;
    let files = files.iter().map(|f| validate_rel(f)).collect::<Result<Vec<_>, _>>()?;
    Ok(Request { out, desc, files })
}

/// 이미지 머리글인지 (PNG·JPEG·GIF·WebP)
fn looks_like_image(b: &[u8]) -> bool {
    b.starts_with(b"\x89PNG\r\n\x1a\n") || b.starts_with(&[0xFF, 0xD8, 0xFF]) || b.starts_with(b"GIF8") || (b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP")
}

/// 내용을 확인해 첨부 이미지로 만든다: 이미지 확장자와 머리글이 맞아야 하고 크기 상한 안이어야 한다
pub fn make_source(rel: &str, bytes: Vec<u8>) -> Result<Source, Fail> {
    let ext = rel.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if !IMAGE_EXTS.contains(&ext.as_str()) || !looks_like_image(&bytes) {
        return Err(Fail::new("BAD_PATH", format!("이미지 파일(png·jpg·webp·gif)이 아닙니다: {rel}")));
    }
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err(Fail::new("BAD_PATH", format!("이미지가 너무 큽니다(최대 {}MB): {rel}", MAX_SOURCE_BYTES / 1024 / 1024)));
    }
    Ok(Source { ext, bytes })
}

fn no_source(rel: &str) -> Fail {
    Fail::new("NO_SOURCE", format!("프로젝트에서 이미지를 찾지 못했습니다: {rel}. 경로를 확인하세요."))
}

/// cwd 아래의 상대 경로 이미지를 읽는다 (없으면 NO_SOURCE, 프로젝트 밖을 가리키면 BAD_PATH)
pub fn load_local(cwd: &Path, rel: &str) -> Result<Source, Fail> {
    let rel = validate_rel(rel)?;
    let root = fs::canonicalize(cwd).map_err(|e| Fail::new("BAD_PATH", format!("작업 폴더를 열지 못했습니다: {e}")))?;
    let path = fs::canonicalize(root.join(&rel)).map_err(|_| no_source(&rel))?;
    if !path.starts_with(&root) {
        return Err(Fail::new("BAD_PATH", format!("프로젝트 폴더 밖을 가리킵니다: {rel}")));
    }
    if !path.is_file() {
        return Err(no_source(&rel));
    }
    if fs::metadata(&path).is_ok_and(|m| m.len() > MAX_SOURCE_BYTES as u64) {
        return Err(Fail::new("BAD_PATH", format!("이미지가 너무 큽니다(최대 {}MB): {rel}", MAX_SOURCE_BYTES / 1024 / 1024)));
    }
    make_source(&rel, fs::read(&path).map_err(|e| Fail::new("CODEX_FAILED", format!("이미지를 읽지 못했습니다: {rel}: {e}")))?)
}

/// 요청의 첨부 이미지를 읽는다 (Codex를 부르기 전에 모두 확인한다)
pub fn load_sources(cwd: &Path, req: &Request) -> Result<Sources, Fail> {
    Ok(Sources { files: req.files.iter().map(|f| load_local(cwd, f)).collect::<Result<Vec<_>, _>>()? })
}

/// 저장 경로에서 (확장자를 뺀 경로, 파일 이름만 따로)를 나눈다. 이미지 확장자만 떼고, 아니면 그대로 둔다 (`hero.v1` → `hero.v1.png`)
fn split_ext(rel: &str) -> &str {
    let name_start = rel.rfind('/').map_or(0, |i| i + 1);
    match rel[name_start..].rfind('.') {
        Some(dot) if dot > 0 && IMAGE_EXTS.contains(&rel[name_start + dot + 1..].to_ascii_lowercase().as_str()) => &rel[..name_start + dot],
        _ => rel,
    }
}

/// n번째 후보 이름: 1은 그대로, 2부터 `-v2`·`-v3`… 확장자는 만든 이미지를 따른다
pub fn candidate(rel: &str, ext: &str, n: u32) -> String {
    let stem = split_ext(rel);
    if n <= 1 { format!("{stem}.{ext}") } else { format!("{stem}-v{n}.{ext}") }
}

/// 이미지 크기 (PNG·JPEG·WebP·GIF 머리글)
pub fn image_size(b: &[u8]) -> Option<(u32, u32)> {
    let be32 = |i: usize| b.get(i..i + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]));
    let be16 = |i: usize| b.get(i..i + 2).map(|s| u32::from(u16::from_be_bytes([s[0], s[1]])));
    let le16 = |i: usize| b.get(i..i + 2).map(|s| u32::from(u16::from_le_bytes([s[0], s[1]])));
    let le24 = |i: usize| b.get(i..i + 3).map(|s| u32::from(s[0]) | u32::from(s[1]) << 8 | u32::from(s[2]) << 16);
    if b.starts_with(b"\x89PNG\r\n\x1a\n") && b.get(12..16) == Some(b"IHDR") {
        return Some((be32(16)?, be32(20)?));
    }
    if b.starts_with(b"GIF8") {
        return Some((le16(6)?, le16(8)?));
    }
    if b.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 4 <= b.len() {
            if b[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = b[i + 1];
            if marker == 0xFF {
                i += 1;
                continue;
            }
            if (0xD0..=0xD9).contains(&marker) || marker == 0x01 {
                i += 2;
                continue;
            }
            // SOF0~SOF15 (DHT·JPG·DAC 제외): 높이·너비
            if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
                return Some((be16(i + 7)?, be16(i + 5)?));
            }
            i += 2 + be16(i + 2)? as usize;
        }
        return None;
    }
    if b.len() >= 30 && b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        return match b.get(12..16)? {
            b"VP8X" => Some((le24(24)? + 1, le24(27)? + 1)),
            b"VP8L" => {
                let v = u32::from_le_bytes([b[21], b[22], b[23], b[24]]);
                Some(((v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1))
            }
            b"VP8 " => Some((le16(26)? & 0x3FFF, le16(28)? & 0x3FFF)),
            _ => None,
        };
    }
    None
}

/// `--json` 출력의 `{"type":"thread.started","thread_id":"…"}`에서 id를 뽑는다. 파일 경로에 쓰므로 안전한 글자만 허용한다
pub fn parse_thread_id(stdout: &str) -> Option<String> {
    stdout.lines().filter_map(|l| serde_json::from_str::<serde_json::Value>(l.trim()).ok()).find_map(|v| {
        let id = (v.get("type")?.as_str()? == "thread.started").then(|| v.get("thread_id")?.as_str().map(str::to_string)).flatten()?;
        (!id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then_some(id)
    })
}

/// Codex에 보낼 지시: 사용자 메시지 그대로 (앱이 해석·덧붙임을 하지 않는다)
pub fn build_prompt(desc: &str) -> String {
    desc.to_string()
}

/// 줄바꿈·연속 공백을 공백 하나로 줄여 한 줄로 만든다
pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `<home>/sessions/YYYY/MM/DD/rollout-…-<thread_id>.jsonl` (날짜 폴더 깊이는 찾아서 본다)
fn find_rollout(home: &Path, thread_id: &str) -> Option<PathBuf> {
    let suffix = format!("-{thread_id}.jsonl");
    let mut stack = vec![(home.join("sessions"), 0)];
    while let Some((dir, depth)) = stack.pop() {
        for e in fs::read_dir(&dir).ok()?.flatten() {
            let path = e.path();
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                if depth < 4 {
                    stack.push((path, depth + 1));
                }
            } else if path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("rollout-") && n.ends_with(&suffix)) {
                return Some(path);
            }
        }
    }
    None
}

/// 세션 기록에서 image_gen이 실제로 받은 프롬프트(revisedPrompt)를 읽는다. 이미지 하나 분량의 base64가 한 줄에 들어 있어 매우 길 수 있으므로
/// 줄 단위로 읽고 `image_gen.generation`이 든 줄만 해석한다. 여러 개면 stem(이미지 파일 이름)과 item.id가 같은 것, 없으면 마지막 것
pub fn read_revised_prompt(home: &Path, thread_id: &str, stem: &str) -> Option<String> {
    use std::io::BufRead;
    let file = fs::File::open(find_rollout(home, thread_id)?).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let (mut last, mut exact) = (None::<String>, None::<String>);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if !line.contains("\"image_gen.generation\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };
        let item = &v["payload"]["item"];
        if v["type"] != "event_msg" || v["payload"]["type"] != "item_completed" || item["type"] != "Extension" || item["kind"] != "image_gen.generation" {
            continue;
        }
        let Some(prompt) = item["revisedPrompt"].as_str().map(one_line).filter(|p| !p.is_empty()) else { continue };
        if item["id"].as_str() == Some(stem) {
            exact = Some(prompt.clone());
        }
        last = Some(prompt);
    }
    exact.or(last)
}

/// 결과 두 번째 줄 (못 찾으면 앱이 Codex에 보낸 지시를 대신 붙인다)
pub fn prompt_line(revised: Option<&str>, sent: &str) -> String {
    match revised {
        Some(p) => format!("Codex 프롬프트: {p}"),
        None => format!("Codex 프롬프트(보낸 지시): {}", one_line(sent)),
    }
}

/// 세션 기록 파일을 지운다 (`codex delete`가 지우지 않았을 때를 위해)
fn remove_rollout(home: &Path, thread_id: &str) {
    if let Some(path) = find_rollout(home, thread_id) {
        let _ = fs::remove_file(path);
    }
}

/// Codex 기준 폴더 (`CODEX_HOME` 또는 `~/.codex`)
pub fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(|h| PathBuf::from(h).join(".codex")))
}

fn tail_line(text: &str) -> String {
    let line = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("");
    line.chars().take(200).collect()
}

fn looks_like_login_problem(text: &str) -> bool {
    let t = text.to_lowercase();
    ["not logged in", "log in", "login required", "sign in", "unauthorized", "401", "token expired", "refresh token"].iter().any(|k| t.contains(k))
}

/// generated_images/<id>/ 안에서 가장 늦게 만든 이미지
fn find_image(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(|e| e.path().extension().and_then(|x| x.to_str()).is_some_and(|x| IMAGE_EXTS.contains(&x.to_ascii_lowercase().as_str())))
        .filter(|e| e.metadata().is_ok_and(|m| m.len() <= MAX_IMAGE_BYTES))
        .max_by_key(|e| (e.metadata().and_then(|m| m.modified()).ok(), e.file_name()))
        .map(|e| e.path())
}

/// Codex로 이미지 한 장을 만든다 (저장은 하지 않는다). exe: Codex 실행 파일(없으면 CODEX_NOT_INSTALLED), home: Codex 기준 폴더.
/// 끝나면 어떤 경우든 임시 작업 폴더·Codex 세션·generated_images 폴더를 지운다
/// sources: 첨부 이미지 (임시 작업 폴더에 써서 `-i`로 넘긴다)
pub fn generate(exe: Option<&Path>, home: Option<&Path>, desc: &str, sources: &Sources, timeout: Duration) -> Result<Made, Fail> {
    let exe = exe.ok_or_else(not_installed)?;
    if let Err(status) = codex::is_ready(exe) {
        return Err(if status.installed { login_required() } else { not_installed() });
    }
    let work = std::env::temp_dir().join(format!("aiworkspace-image-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos())));
    fs::create_dir_all(&work).map_err(|e| Fail::new("CODEX_FAILED", format!("임시 폴더를 만들지 못했습니다: {e}")))?;
    let sent = build_prompt(desc);
    // `-i a -i b -` 형태, 지시는 표준 입력
    let mut args: Vec<String> = ["exec", "--skip-git-repo-check", "--ignore-user-config", "--json", "-s", "read-only"].map(String::from).to_vec();
    let base_len = args.len();
    for (n, source) in sources.files.iter().enumerate() {
        let path = work.join(format!("file-{}.{}", n + 1, source.ext));
        if let Err(e) = fs::write(&path, &source.bytes) {
            let _ = fs::remove_dir_all(&work);
            return Err(Fail::new("CODEX_FAILED", format!("첨부 이미지를 임시 폴더에 쓰지 못했습니다: {e}")));
        }
        args.extend(["-i".to_string(), path.to_string_lossy().to_string()]);
    }
    if args.len() > base_len {
        args.push("-".into());
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = codex::run_cli(exe, Some(&work), &arg_refs, Some(&sent), timeout);
    let thread = out.as_ref().and_then(|o| parse_thread_id(&o.stdout));
    let images = thread.as_ref().and_then(|id| home.map(|h| h.join("generated_images").join(id)));
    let mut result = judge(out.as_ref(), images.as_deref());
    // 세션을 지우기 전에 Codex가 실제로 쓴 프롬프트를 읽는다
    if let Ok(made) = result.as_mut() {
        let revised = thread.as_deref().zip(home).and_then(|(id, h)| read_revised_prompt(h, id, &made.stem));
        made.prompt_line = prompt_line(revised.as_deref(), &sent);
    }
    if let Some(id) = &thread {
        let _ = codex::run_cli(exe, None, &["delete", "--force", id], None, DELETE_TIMEOUT);
        if let Some(h) = home {
            remove_rollout(h, id);
        }
    }
    if let Some(dir) = &images {
        let _ = fs::remove_dir_all(dir);
    }
    let _ = fs::remove_dir_all(&work);
    result
}

fn judge(out: Option<&codex::RunOutput>, images: Option<&Path>) -> Result<Made, Fail> {
    let Some(out) = out else { return Err(Fail::new("CODEX_FAILED", "Codex를 실행하지 못했습니다.")) };
    if out.timed_out {
        return Err(Fail::new("TIMEOUT", format!("{}분 안에 이미지가 만들어지지 않았습니다. 다시 시도하세요.", TIMEOUT.as_secs() / 60)));
    }
    if let Some(path) = images.and_then(find_image) {
        let bytes = fs::read(&path).map_err(|e| Fail::new("CODEX_FAILED", format!("만든 이미지를 읽지 못했습니다: {e}")))?;
        let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("png").to_ascii_lowercase();
        let size = image_size(&bytes);
        let stem = path.file_stem().and_then(|x| x.to_str()).unwrap_or("").to_string();
        return Ok(Made { bytes, ext, size, stem, prompt_line: String::new() });
    }
    let all = format!("{}\n{}", out.stderr, out.stdout);
    if out.code != Some(0) {
        if looks_like_login_problem(&all) {
            return Err(login_required());
        }
        let hint = tail_line(&out.stderr);
        let hint = if hint.is_empty() { tail_line(&out.stdout) } else { hint };
        return Err(Fail::new("CODEX_FAILED", format!("Codex 실행이 실패했습니다(종료 코드 {}){}", out.code.map_or("없음".into(), |c| c.to_string()), if hint.is_empty() { String::new() } else { format!(": {hint}") })));
    }
    Err(Fail::new("NO_IMAGE", "Codex가 이미지를 만들지 않았습니다. 한 번 더 시도하세요."))
}

/// 결과 한 줄 (성공): `저장했습니다: <상대 경로> (<가로>x<세로>)`
pub fn success_line(rel: &str, size: Option<(u32, u32)>) -> String {
    match size {
        Some((w, h)) => format!("저장했습니다: {rel} ({w}x{h})"),
        None => format!("저장했습니다: {rel}"),
    }
}

/// 성공 결과: 저장 줄 + `Codex 프롬프트` 줄
pub fn success_text(rel: &str, made: &Made) -> String {
    let line = success_line(rel, made.size);
    if made.prompt_line.is_empty() { line } else { format!("{line}\n{}", made.prompt_line) }
}

/// cwd 아래 rel 위치에 이미지를 저장한다. 같은 이름이 있으면 덮어쓰지 않고 `-v2`, `-v3`…. 저장한 상대 경로를 돌려준다
pub fn save_local(cwd: &Path, rel: &str, made: &Made) -> Result<String, Fail> {
    use std::io::Write;
    let rel = validate_rel(rel)?;
    let root = fs::canonicalize(cwd).map_err(|e| Fail::new("BAD_PATH", format!("작업 폴더를 열지 못했습니다: {e}")))?;
    let first = root.join(candidate(&rel, &made.ext, 1));
    let parent = first.parent().unwrap_or(&root).to_path_buf();
    fs::create_dir_all(&parent).map_err(|e| Fail::new("BAD_PATH", format!("저장 폴더를 만들지 못했습니다: {e}")))?;
    // 심볼릭 링크 등으로 프로젝트 밖을 가리키면 거부한다
    if !fs::canonicalize(&parent).is_ok_and(|p| p.starts_with(&root)) {
        return Err(Fail::new("BAD_PATH", "저장 경로가 프로젝트 폴더 밖을 가리킵니다."));
    }
    for n in 1..=999 {
        let name = candidate(&rel, &made.ext, n);
        match fs::OpenOptions::new().write(true).create_new(true).open(root.join(&name)) {
            Ok(mut file) => {
                file.write_all(&made.bytes).map_err(|e| Fail::new("CODEX_FAILED", format!("이미지를 저장하지 못했습니다: {e}")))?;
                return Ok(name);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(Fail::new("BAD_PATH", format!("이미지를 저장하지 못했습니다: {e}"))),
        }
    }
    Err(Fail::new("BAD_PATH", "같은 이름의 파일이 너무 많아 저장하지 못했습니다."))
}

/// 인자(`--image-gen` 뒤)를 받아 만들고 저장한다. 성공이면 결과 글(저장 줄 + `Codex 프롬프트` 줄)
pub fn run_with(args: &[String], cwd: &Path, exe: Option<&Path>, home: Option<&Path>, timeout: Duration) -> Result<String, Fail> {
    let req = parse_args(args)?;
    let sources = load_sources(cwd, &req)?;
    let made = generate(exe, home, &req.desc, &sources, timeout)?;
    let saved = save_local(cwd, &req.out, &made)?;
    Ok(success_text(&saved, &made))
}

/// 실행 파일 모드의 본체: 결과를 표준 출력에 쓰고 종료 코드(성공 0·실패 1)를 돌려준다
pub fn run() -> i32 {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let (line, code) = match run_with(&args, &cwd, codex::executable().as_deref(), codex_home().as_deref(), TIMEOUT) {
        Ok(line) => (line, 0),
        Err(fail) => (fail.line(), 1),
    };
    println!("{line}");
    code
}

/// 실행에 넣는 내장 스킬 `image-gen`의 SKILL.md. command: 명령 앞부분 (로컬은 `"<실행 파일>" --image-gen`, 원격은 `sh '<스크립트>'`)
pub fn skill_md(command: &str) -> String {
    format!(
        r#"---
name: image-gen
description: 프로젝트에 쓸 비트맵 이미지(사진·일러스트·텍스처·스프라이트·배경 등)를 Codex로 만들어 프로젝트 폴더에 저장한다. 단순 도형·아이콘·로고는 SVG나 CSS로 직접 그리는 편이 낫다.
---

# 이미지 생성 (Codex)

## 언제 쓰나
- 프로젝트에 넣을 사진·일러스트·텍스처·스프라이트·배경 같은 비트맵 이미지를 만들거나 고칠 때.
- 단순 도형·아이콘·로고·차트는 쓰지 않는다 (SVG·CSS·코드로 그린다).

## 명령
Bash로 프로젝트 폴더에서 실행한다. 보통 1~3분, 최대 5분 걸리므로 **Bash의 timeout을 600000(ms)으로 지정**한다.

```
{command} --out <프로젝트 기준 상대 경로> [--file <프로젝트 안 이미지>]... "<사용자 메시지>"
```

- `--out`: 저장할 상대 경로(예: `assets/hero.png`). 같은 이름이 있으면 `hero-v2.png`처럼 저장한다.
- `--file`: 사용자가 가리킨 프로젝트 안 이미지(여러 번, 최대 5개). 첨부만 하며 편집인지 참고인지는 사용자 메시지로 정해진다.
- 사용자의 이미지 요청 메시지를 그대로 넣는다(파일만 `--file`로 붙인다).

## 결과
- 성공 첫 줄: `저장했습니다: <저장 경로> (<가로>x<세로>)`
- 성공 둘째 줄: `Codex 프롬프트: <Codex가 이미지 생성 도구에 넘긴 프롬프트>`
- 실패 한 줄: `실패: <코드> — <안내>`

성공하면 `Codex 프롬프트` 줄을 사용자에게 보여 준다.
"#
    )
}

/// 로컬 실행용 명령 앞부분: 이 실행 파일의 절대 경로 (Bash에서 쓰도록 `/` 구분, 큰따옴표로 감쌈)
pub fn local_command(exe: &Path) -> String {
    format!("\"{}\" {ARG}", exe.to_string_lossy().replace('\\', "/").replace('"', ""))
}

#[cfg(test)]
#[path = "tests/image_gen.rs"]
mod tests;
