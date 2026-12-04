//! 앱 전체 MCP 서버 보관함: 앱 데이터 `mcp/<이름>.json`(서버 하나당 파일 하나)에 두고 Drive 동기화 폴더(`.AIWorkspace/mcp/`)와 주고받는다.
//! 프로젝트 실행은 항상 `--strict-mcp-config`로, 그 프로젝트에서 켠 서버만 실행별 임시 설정 파일(`mcp/runs/run-<id>.json`)로 넘긴다.

use crate::data;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub name: String,
    /// "stdio" | "http" | "sse"
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    /// 파일 수정 시각 (ms). 보관함 파일에는 쓰지 않고 목록을 만들 때 채운다
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

pub(crate) fn name_ok(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ── 보관함 ──

pub(crate) fn library_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data::base_dir(app)?.join("mcp");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn load_dir(dir: &Path) -> Vec<McpServer> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else { return out };
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().is_none_or(|x| x != "json") || !path.is_file() {
            continue;
        }
        let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if !name_ok(&stem) {
            continue;
        }
        let Some(mut server) = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<McpServer>(t.trim_start_matches('\u{feff}')).ok()) else { continue };
        server.name = stem;
        server.updated_at = e.metadata().and_then(|m| m.modified()).ok().map(ms);
        out.push(server);
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.name.cmp(&b.name)));
    out
}

pub(crate) fn list_library(app: &AppHandle) -> Result<Vec<McpServer>, String> {
    Ok(load_dir(&library_dir(app)?))
}

/// 설명 한 줄: stdio는 `명령 인자…`, 그 밖에는 URL
pub(crate) fn describe(s: &McpServer) -> String {
    let text = if s.kind == "stdio" {
        let mut parts = vec![s.command.clone().unwrap_or_default()];
        parts.extend(s.args.clone().unwrap_or_default());
        parts.join(" ")
    } else {
        s.url.clone().unwrap_or_default()
    };
    crate::instructions::short(&text)
}

fn validate(s: &McpServer) -> Result<(), String> {
    if !name_ok(&s.name) {
        return Err("BAD_NAME".into());
    }
    let nonempty = |v: &Option<String>| v.as_deref().is_some_and(|t| !t.trim().is_empty());
    match s.kind.as_str() {
        "stdio" if nonempty(&s.command) => Ok(()),
        "http" | "sse" if nonempty(&s.url) => Ok(()),
        "stdio" | "http" | "sse" => Err("INVALID_SERVER".into()),
        _ => Err("INVALID_SERVER".into()),
    }
}

fn save_to(dir: &Path, servers: &[McpServer]) -> Result<(), String> {
    for s in servers {
        validate(s)?;
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    for s in servers {
        let mut s = s.clone();
        s.updated_at = None;
        let text = serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?;
        let target = dir.join(format!("{}.json", s.name));
        let tmp = dir.join(format!("{}.json.tmp", s.name));
        fs::write(&tmp, text).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── 붙여넣기 해석 ──

fn str_map(v: &Value) -> Option<BTreeMap<String, String>> {
    let obj = v.as_object()?;
    let map: BTreeMap<String, String> = obj
        .iter()
        .map(|(k, v)| (k.clone(), match v { Value::String(s) => s.clone(), other => other.to_string() }))
        .collect();
    (!map.is_empty()).then_some(map)
}

fn server_from_json(name: &str, v: &Value) -> Option<McpServer> {
    let obj = v.as_object()?;
    let command = obj.get("command").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    let url = obj.get("url").or_else(|| obj.get("serverUrl")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    if command.is_none() && url.is_none() {
        return None;
    }
    let kind = match obj.get("type").and_then(Value::as_str).map(str::to_ascii_lowercase).as_deref() {
        Some("stdio") => "stdio",
        Some("sse") => "sse",
        Some("http") | Some("streamable-http") | Some("streamable_http") => "http",
        _ if command.is_some() => "stdio",
        _ => "http",
    };
    let args = obj.get("args").and_then(Value::as_array).map(|a| a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).collect::<Vec<_>>()).filter(|a| !a.is_empty());
    Some(McpServer {
        name: name.to_string(),
        kind: kind.into(),
        command: if kind == "stdio" { command } else { None },
        args: if kind == "stdio" { args } else { None },
        env: if kind == "stdio" { obj.get("env").and_then(str_map) } else { None },
        url: if kind == "stdio" { None } else { url },
        headers: if kind == "stdio" { None } else { obj.get("headers").and_then(str_map) },
        updated_at: None,
    })
}

fn servers_of_map(map: &Map<String, Value>) -> Vec<McpServer> {
    map.iter().filter_map(|(k, v)| server_from_json(k, v)).collect()
}

/// JSON 값에서 서버를 찾는다: `mcpServers`(또는 `servers`) 객체, 서버 객체들만 담은 객체, 그 밖에는 안쪽을 훑는다
fn find_servers(v: &Value) -> Vec<McpServer> {
    let Some(obj) = v.as_object() else { return Vec::new() };
    for key in ["mcpServers", "servers"] {
        if let Some(m) = obj.get(key).and_then(Value::as_object) {
            let found = servers_of_map(m);
            if !found.is_empty() {
                return found;
            }
        }
    }
    if !obj.is_empty() && obj.values().all(|x| x.as_object().is_some_and(|o| o.contains_key("command") || o.contains_key("url"))) {
        let found = servers_of_map(obj);
        if !found.is_empty() {
            return found;
        }
    }
    for child in obj.values() {
        let found = find_servers(child);
        if !found.is_empty() {
            return found;
        }
    }
    Vec::new()
}

/// 글 속 JSON 객체를 앞에서부터 찾아 서버가 있는 첫 객체의 서버들을 돌려준다
fn servers_from_json_text(text: &str) -> Vec<McpServer> {
    let text = text.trim_start_matches('\u{feff}');
    let mut from = 0;
    while let Some(off) = text[from..].find('{') {
        let start = from + off;
        let mut stream = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
        if let Some(Ok(value)) = stream.next() {
            let found = find_servers(&value);
            if !found.is_empty() {
                return found;
            }
            // 이 객체 전체를 건너뛴다
            from = start + stream.byte_offset().max(1);
        } else {
            from = start + 1;
        }
    }
    Vec::new()
}

/// 셸처럼 나눈다: 공백 구분, 작은따옴표·큰따옴표 묶음, `\` 뒤 공백·따옴표는 글자 그대로
pub(crate) fn tokenize(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => quote = None,
            Some('"') if c == '\\' && matches!(chars.peek(), Some('"') | Some('\\')) => cur.push(chars.next().unwrap()),
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                has = true;
            }
            None if c == '\\' && matches!(chars.peek(), Some(' ') | Some('"') | Some('\'')) => {
                cur.push(chars.next().unwrap());
                has = true;
            }
            None if c.is_whitespace() => {
                if has || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    has = false;
                }
            }
            None => cur.push(c),
        }
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn is_url(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

fn server_from_add_tokens(tokens: &[String]) -> Option<McpServer> {
    let mut transport: Option<String> = None;
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    let mut headers: BTreeMap<String, String> = BTreeMap::new();
    let mut pos: Vec<String> = Vec::new();
    let mut rest: Option<Vec<String>> = None;
    let mut i = 0;
    let env_pair = |t: &str, env: &mut BTreeMap<String, String>| -> bool {
        match t.split_once('=') {
            Some((k, v)) if !k.is_empty() && !k.starts_with('-') && !k.contains(['/', ':']) => {
                env.insert(k.to_string(), v.to_string());
                true
            }
            _ => false,
        }
    };
    let header_pair = |t: &str, headers: &mut BTreeMap<String, String>| {
        if let Some((k, v)) = t.split_once(':') {
            headers.insert(k.trim().to_string(), v.trim().to_string());
        }
    };
    while i < tokens.len() {
        let t = tokens[i].as_str();
        i += 1;
        if t == "--" {
            rest = Some(tokens[i..].to_vec());
            break;
        }
        if let Some(v) = t.strip_prefix("--transport=") {
            transport = Some(v.to_string());
        } else if t == "--transport" || t == "-t" {
            transport = tokens.get(i).cloned();
            i += 1;
        } else if t == "--scope" || t == "-s" {
            i += 1;
        } else if t.starts_with("--scope=") {
        } else if let Some(v) = t.strip_prefix("--env=") {
            env_pair(v, &mut env);
        } else if t == "-e" || t == "--env" {
            while i < tokens.len() && !tokens[i].starts_with('-') && env_pair(&tokens[i], &mut env) {
                i += 1;
            }
        } else if let Some(v) = t.strip_prefix("--header=") {
            header_pair(v, &mut headers);
        } else if t == "-H" || t == "--header" {
            if let Some(v) = tokens.get(i) {
                header_pair(v, &mut headers);
            }
            i += 1;
        } else if t.starts_with('-') && t.len() > 1 {
            // 알 수 없는 옵션은 값 없는 옵션으로 보고 건너뛴다
        } else {
            pos.push(t.to_string());
        }
    }
    let name = pos.first()?.clone();
    let transport = transport.map(|t| t.to_ascii_lowercase());
    let (kind, command, args, url) = match rest {
        Some(r) if !r.is_empty() && !matches!(transport.as_deref(), Some("http") | Some("sse")) => ("stdio", Some(r[0].clone()), r[1..].to_vec(), None),
        _ => {
            let target = pos.get(1)?.clone();
            match transport.as_deref() {
                Some("sse") => ("sse", None, Vec::new(), Some(target)),
                Some("http") => ("http", None, Vec::new(), Some(target)),
                _ if is_url(&target) => ("http", None, Vec::new(), Some(target)),
                _ => ("stdio", Some(target), pos[2..].to_vec(), None),
            }
        }
    };
    let stdio = kind == "stdio";
    Some(McpServer {
        name,
        kind: kind.into(),
        command,
        args: (stdio && !args.is_empty()).then_some(args),
        env: (stdio && !env.is_empty()).then_some(env),
        url,
        headers: (!stdio && !headers.is_empty()).then_some(headers),
        updated_at: None,
    })
}

/// 글 속의 `claude mcp add …` 줄을 모두 찾는다 (줄 끝 `\`로 이어진 줄은 합친다)
fn servers_from_add_lines(text: &str) -> Vec<McpServer> {
    let joined = text.replace("\\\r\n", " ").replace("\\\n", " ");
    let mut out = Vec::new();
    for line in joined.lines() {
        let Some(at) = line.find("claude mcp add") else { continue };
        let tokens = tokenize(&line[at..]);
        // claude mcp add (add-json은 제외: 토큰이 정확히 add인 경우만)
        if tokens.len() < 4 || tokens[2] != "add" {
            continue;
        }
        if let Some(s) = server_from_add_tokens(&tokens[3..]) {
            out.push(s);
        }
    }
    out
}

fn dedupe(servers: Vec<McpServer>) -> Vec<McpServer> {
    let mut out: Vec<McpServer> = Vec::new();
    for s in servers {
        match out.iter_mut().find(|o| o.name == s.name) {
            Some(o) => *o = s,
            None => out.push(s),
        }
    }
    out
}

/// 붙여넣은 글에서 서버 목록을 해석한다: `{"mcpServers": …}` · 안쪽 `{이름: {…}}` · `claude mcp add …` 줄. 없으면 NO_MCP_CONFIG
pub(crate) fn parse_text(text: &str) -> Result<Vec<McpServer>, String> {
    let mut found = servers_from_json_text(text);
    if found.is_empty() {
        found = servers_from_add_lines(text);
    }
    if found.is_empty() {
        return Err("NO_MCP_CONFIG".into());
    }
    Ok(dedupe(found))
}

/// 마크다운 코드 블록 (여는 줄의 설명 글 제외한 본문)
fn code_blocks(md: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut cur: Option<(String, Vec<&str>)> = None;
    for line in md.lines() {
        let t = line.trim_start();
        let fence = if t.starts_with("```") { Some("```") } else if t.starts_with("~~~") { Some("~~~") } else { None };
        match (&mut cur, fence) {
            (None, Some(f)) => cur = Some((f.to_string(), Vec::new())),
            (Some((f, body)), Some(g)) if *f == g && t.trim_end_matches(g.chars().next().unwrap()).is_empty() => {
                blocks.push(body.join("\n"));
                cur = None;
            }
            (Some((_, body)), _) => body.push(line),
            _ => {}
        }
    }
    blocks
}

/// README에서 서버 설정을 찾는다: `mcpServers`가 든 첫 코드 블록 → `claude mcp add` 줄 → 서버가 든 다른 JSON 블록
pub(crate) fn extract_from_markdown(md: &str) -> Result<Vec<McpServer>, String> {
    let blocks = code_blocks(md);
    for b in blocks.iter().filter(|b| b.contains("mcpServers")) {
        let found = servers_from_json_text(b);
        if !found.is_empty() {
            return Ok(dedupe(found));
        }
    }
    let found = servers_from_add_lines(md);
    if !found.is_empty() {
        return Ok(dedupe(found));
    }
    for b in &blocks {
        let found = servers_from_json_text(b);
        if !found.is_empty() {
            return Ok(dedupe(found));
        }
    }
    Err("NO_MCP_CONFIG".into())
}

/// GitHub 링크에서 README 원문 주소 후보를 만든다 (INVALID_URL)
pub(crate) fn readme_urls(url: &str) -> Result<Vec<String>, String> {
    readme_urls_at(url, "https://raw.githubusercontent.com")
}

/// `readme_urls`의 본체: README를 내려받을 주소의 앞부분(raw_host)을 받는다 (시험에서 로컬 서버로 바꾼다)
pub(crate) fn readme_urls_at(url: &str, raw_host: &str) -> Result<Vec<String>, String> {
    let bad = || "INVALID_URL".to_string();
    let rest = url.trim().strip_prefix("https://github.com/").ok_or_else(bad)?;
    let rest = rest.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.len() < 2 {
        return Err(bad());
    }
    let src = crate::skills::parse_github_url(&format!("https://github.com/{}/{}", segs[0], segs[1]))?;
    let _ = src;
    let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
    let base = format!("{}/{}/{repo}", raw_host.trim_end_matches('/'), segs[0]);
    let ok = |s: &[&str]| s.iter().all(|x| crate::skills::safe_rel(x));
    if segs.len() == 2 {
        return Ok(["README.md", "readme.md", "Readme.md"].iter().map(|f| format!("{base}/HEAD/{f}")).collect());
    }
    if segs.len() < 4 || !ok(&segs[3..]) {
        return Err(bad());
    }
    let git_ref = segs[3];
    match segs[2] {
        "blob" if segs.len() >= 5 => Ok(vec![format!("{base}/{git_ref}/{}", segs[4..].join("/"))]),
        "tree" => {
            let dir = segs[4..].join("/");
            let dir = if dir.is_empty() { String::new() } else { format!("{dir}/") };
            Ok(["README.md", "readme.md"].iter().map(|f| format!("{base}/{git_ref}/{dir}{f}")).collect())
        }
        _ => Err(bad()),
    }
}

// ── 명령 ──

#[tauri::command]
pub async fn mcp_list(app: AppHandle) -> Result<Vec<McpServer>, String> {
    tauri::async_runtime::spawn_blocking(move || list_library(&app)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_parse(text: String) -> Result<Vec<McpServer>, String> {
    parse_text(&text)
}

/// 같은 이름은 덮어쓴다. 오류: BAD_NAME · INVALID_SERVER
#[tauri::command]
pub async fn mcp_save(app: AppHandle, servers: Vec<McpServer>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_to(&library_dir(&app)?, &servers)).await.map_err(|e| e.to_string())?
}

const FETCH_MAX_BYTES: usize = 2 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

/// GitHub 저장소 링크의 README에서 서버 설정을 찾는다.
/// 오류: INVALID_URL · NOT_FOUND · NO_MCP_CONFIG · NETWORK · EXTERNAL_BLOCKED
#[tauri::command]
pub async fn mcp_fetch_url(url: String) -> Result<Vec<McpServer>, String> {
    let candidates = readme_urls(&url)?;
    if data::external_blocked() {
        return Err("EXTERNAL_BLOCKED".into());
    }
    fetch_from_candidates(candidates).await
}

/// 후보 주소를 차례로 받아 첫 README에서 서버 설정을 찾는다 (404면 다음 후보). 오류: NOT_FOUND · NO_MCP_CONFIG(크기 초과 포함) · NETWORK
async fn fetch_from_candidates(candidates: Vec<String>) -> Result<Vec<McpServer>, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(crate::skills::INSTALL_AGENT)
        .build()
        .map_err(|_| "NETWORK".to_string())?;
    for candidate in candidates {
        let parsed = reqwest::Url::parse(&candidate).map_err(|_| "INVALID_URL".to_string())?;
        match crate::skills::http_get(&client, parsed, "text/plain, */*").await {
            Ok(response) => {
                let bytes = crate::skills::read_capped(response, FETCH_MAX_BYTES).await.map_err(|e| if e == "TOO_LARGE" { "NO_MCP_CONFIG".to_string() } else { e })?;
                return extract_from_markdown(&String::from_utf8_lossy(&bytes));
            }
            Err(e) if e == "NOT_FOUND" => continue,
            Err(e) => return Err(e),
        }
    }
    Err("NOT_FOUND".into())
}

// ── Drive 동기화 ──

/// 파일별로 더 늦게 수정된 쪽이 이긴다 (같으면 그대로). 삭제는 전파하지 않는다
fn sync_dirs(local: &Path, remote: &Path) -> Result<(), String> {
    fs::create_dir_all(local).map_err(|e| e.to_string())?;
    fs::create_dir_all(remote).map_err(|e| e.to_string())?;
    let files = |dir: &Path| -> BTreeMap<String, SystemTime> {
        let mut m = BTreeMap::new();
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                let Some(stem) = name.strip_suffix(".json") else { continue };
                if name_ok(stem) && e.path().is_file() {
                    m.insert(name, e.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH));
                }
            }
        }
        m
    };
    let (a, b) = (files(local), files(remote));
    let copy = |from: &Path, to: &Path, time: SystemTime| -> Result<(), String> {
        fs::copy(from, to).map_err(|e| e.to_string())?;
        if let Ok(f) = fs::OpenOptions::new().write(true).open(to) {
            let _ = f.set_modified(time);
        }
        Ok(())
    };
    for (name, ta) in &a {
        match b.get(name) {
            None => copy(&local.join(name), &remote.join(name), *ta)?,
            Some(tb) if ta > tb => copy(&local.join(name), &remote.join(name), *ta)?,
            Some(tb) if tb > ta => copy(&remote.join(name), &local.join(name), *tb)?,
            _ => {}
        }
    }
    for (name, tb) in &b {
        if !a.contains_key(name) {
            copy(&remote.join(name), &local.join(name), *tb)?;
        }
    }
    Ok(())
}

/// 보관함과 Drive 동기화 폴더(.AIWorkspace/mcp)를 양쪽으로 맞춘다 (환경 변수 값도 그대로 오간다)
#[tauri::command]
pub async fn mcp_sync(app: AppHandle, folder: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let remote = crate::skills::sync_base(&app, &folder)?.join("mcp");
        sync_dirs(&library_dir(&app)?, &remote)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── 실행 ──

/// Windows 로컬 실행에서 MCP 서버에 직접 넣는 환경 변수 (서버 설정의 env가 같은 이름이면 그쪽이 이긴다)
const WINDOWS_ENV_KEYS: [&str; 3] = ["PATH", "SYSTEMROOT", "PROGRAMFILES"];

/// 실행에 넘길 설정 JSON `{"mcpServers": {...}}`. windows_wrap: Windows에서 `npx` 같은 .cmd 실행기는 `cmd /c`로 감싸고 PATH 등을 넣는다
pub(crate) fn run_config_json(servers: &[McpServer], windows_wrap: bool) -> String {
    let mut map = Map::new();
    for s in servers {
        let mut o = Map::new();
        if s.kind == "stdio" {
            let command = s.command.clone().unwrap_or_default();
            let args = s.args.clone().unwrap_or_default();
            let (command, args) = if windows_wrap && matches!(command.to_ascii_lowercase().as_str(), "npx" | "npm" | "pnpm" | "yarn" | "bunx") {
                let mut a = vec!["/c".to_string(), command];
                a.extend(args);
                ("cmd".to_string(), a)
            } else {
                (command, args)
            };
            o.insert("type".into(), json!("stdio"));
            o.insert("command".into(), json!(command));
            o.insert("args".into(), json!(args));
            let mut env: Map<String, Value> = Map::new();
            if windows_wrap {
                // Windows 환경 변수 이름은 `Path`·`SystemRoot`·`ProgramFiles`처럼 대소문자가 섞여 있는데,
                // Claude Code는 MCP 서버에 대문자 이름(PATH 등)으로만 골라 넘겨 서버 쪽에서 빠진다
                // (실제 로그: cmd가 `npx`를 찾지 못함). 이 PC의 값을 대문자 이름으로 직접 넣는다
                for key in WINDOWS_ENV_KEYS {
                    if let Some(v) = std::env::var_os(key) {
                        let v = v.to_string_lossy().to_string();
                        let v = if key == "PATH" { clean_path_list(&v) } else { v };
                        env.insert(key.to_string(), json!(v));
                    }
                }
            }
            if let Some(user) = &s.env {
                for (k, v) in user {
                    env.insert(k.clone(), json!(v));
                }
            }
            if !env.is_empty() {
                o.insert("env".into(), Value::Object(env));
            }
        } else {
            o.insert("type".into(), json!(s.kind));
            o.insert("url".into(), json!(s.url.clone().unwrap_or_default()));
            if let Some(h) = &s.headers {
                o.insert("headers".into(), json!(h));
            }
        }
        map.insert(s.name.clone(), Value::Object(o));
    }
    json!({ "mcpServers": map }).to_string()
}

/// 켜진 이름 중 보관함에 있는 서버만 (켠 순서대로, 중복 제외)
pub(crate) fn enabled_servers(library: &[McpServer], enabled: &[String]) -> Vec<McpServer> {
    let mut out: Vec<McpServer> = Vec::new();
    for name in enabled {
        if out.iter().any(|s| &s.name == name) {
            continue;
        }
        if let Some(s) = library.iter().find(|s| &s.name == name && validate(s).is_ok()) {
            out.push(s.clone());
        }
    }
    out
}

/// 실행 인자: 항상 `--strict-mcp-config`, 설정 파일은 `--mcp-config=<파일>` 한 인자
/// (`--mcp-config <configs...>`는 가변 인자라 `=` 형태로 붙여 뒤 인자를 먹지 않게 한다)
pub(crate) fn run_args(config_path: &str) -> Vec<String> {
    vec!["--strict-mcp-config".into(), format!("--mcp-config={config_path}")]
}

fn safe_run_id(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect()
}


/// PATH 목록에서 빈 항목을 뺀다. 앱이 받은 PATH가 `;C:\WINDOWS\system32;…`처럼 빈 항목으로 시작하면
/// cmd가 PATH에서 아무 프로그램도 찾지 못한다(`chcp`·`npx` 모두 "명령이 아닙니다" — 실제 실패 원인, 재현 확인)
pub(crate) fn clean_path_list(path: &str) -> String {
    path.split(';').map(str::trim).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(";")
}

/// Windows 기본 PATHEXT (MCP 서버 배치 파일에서 직접 정한다)
const WINDOWS_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/// 배치 파일 한 줄에 넣을 인자: 공백·특수 문자가 있으면 큰따옴표로 감싸고 `%`는 `%%`로
pub(crate) fn batch_quote(arg: &str) -> String {
    let a = arg.replace('%', "%%");
    if a.is_empty() || a.chars().any(|c| c.is_whitespace() || "&|<>^()\",;=".contains(c)) {
        format!("\"{}\"", a.replace('"', "\"\""))
    } else {
        a
    }
}

/// Windows 로컬 stdio 서버를 띄우는 배치 파일 내용: PATH를 이 앱의 값으로 직접 정한 뒤 원래 명령을 실행한다.
/// (Claude Code가 띄운 서버에서 설정의 env PATH가 있어도 `npx`를 못 찾는 경우가 실제로 있어, PATH를 서버 프로세스 안에서 정한다)
pub(crate) fn windows_launcher(path_env: &str, command: &str, args: &[String]) -> String {
    let mut line = batch_quote(command);
    for a in args {
        line.push(' ');
        line.push_str(&batch_quote(a));
    }
    // PATHEXT도 먼저 정한다: 실제 로그에서 `chcp`(System32)조차 못 찾았고, PATHEXT에 .COM·.CMD가 빠진 환경에서 같은 오류가 재현됐다
    format!(
        "@echo off\r\nset \"PATHEXT={WINDOWS_PATHEXT}\"\r\nset \"PATH={}\"\r\nchcp 65001 >nul\r\n{line}\r\n",
        path_env.replace('%', "%%").replace('"', "")
    )
}

/// 원격 실행의 설정 JSON: stdio 서버는 로그인 셸(`sh -lc 'exec "$0" "$@"' <명령> <인자…>`)로 띄워 원격 ~/.profile의 PATH를 쓴다.
/// (인터랙티브 셸은 쓰지 않는다 — 프로필이 stdout에 글을 쓰면 MCP 통신이 깨진다)
pub(crate) fn run_config_for_remote(app: &AppHandle, enabled: &[String]) -> Result<String, String> {
    Ok(remote_config_from(&list_library(app)?, enabled))
}

/// `run_config_for_remote`의 본체 (보관함 목록을 받는다): 켠 서버만, stdio는 로그인 셸 명령으로 바꾼다
pub(crate) fn remote_config_from(library: &[McpServer], enabled: &[String]) -> String {
    let mut servers = enabled_servers(library, enabled);
    for s in servers.iter_mut().filter(|s| s.kind == "stdio") {
        let (command, args) = login_shell_argv(s.command.as_deref().unwrap_or_default(), s.args.as_deref().unwrap_or_default());
        s.command = Some(command);
        s.args = Some(args);
    }
    run_config_json(&servers, false)
}

/// 로그인 셸로 명령을 띄우는 (프로그램, 인자)
pub(crate) fn login_shell_argv(command: &str, args: &[String]) -> (String, Vec<String>) {
    let mut a = vec!["-lc".to_string(), "exec \"$0\" \"$@\"".to_string(), command.to_string()];
    a.extend(args.iter().cloned());
    ("sh".to_string(), a)
}

fn version_key(name: &str) -> Vec<u64> {
    name.trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

/// Linux·macOS 로컬 실행·시험용 PATH: 현재 PATH + 바탕화면 실행에서 빠지는 대표 위치(~/.local/bin, nvm 최신 node, volta, bun …)를 중복 없이 이어 붙인다
pub(crate) fn unix_path_env(home: Option<&Path>, current: &str) -> String {
    let mut dirs: Vec<String> = Vec::new();
    let mut push = |d: String| {
        if !d.is_empty() && !dirs.contains(&d) {
            dirs.push(d);
        }
    };
    for p in current.split(':') {
        push(p.trim().to_string());
    }
    if let Some(home) = home {
        let h = |sub: &str| home.join(sub).to_string_lossy().to_string();
        for sub in [".local/bin", ".npm-global/bin", ".cargo/bin", "bin", ".volta/bin", ".bun/bin"] {
            push(h(sub));
        }
        let versions = home.join(".nvm").join("versions").join("node");
        let latest = fs::read_dir(&versions)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().join("bin").is_dir())
            .max_by_key(|e| version_key(&e.file_name().to_string_lossy()));
        if let Some(e) = latest {
            push(e.path().join("bin").to_string_lossy().to_string());
        }
    }
    for d in ["/usr/local/bin", "/usr/bin", "/bin"] {
        push(d.to_string());
    }
    dirs.join(":")
}

fn current_unix_path() -> String {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    unix_path_env(home.as_deref(), &std::env::var("PATH").unwrap_or_default())
}

/// 로컬 실행용 임시 설정 파일 `mcp/runs/run-<id>.json`을 만든다 (Windows는 서버별 배치 파일 `run-<id>-<이름>.cmd`도). 실행이 끝나면 지운다
pub(crate) fn make_run_config(app: &AppHandle, run_id: &str, enabled: &[String]) -> Result<PathBuf, String> {
    let dir = library_dir(app)?.join("runs");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = safe_run_id(run_id);
    let mut servers = enabled_servers(&list_library(app)?, enabled);
    if cfg!(windows) {
        let path_env = clean_path_list(&std::env::var_os("PATH").map(|p| p.to_string_lossy().to_string()).unwrap_or_default());
        for s in servers.iter_mut().filter(|s| s.kind == "stdio") {
            let launcher = dir.join(format!("run-{id}-{}.cmd", s.name));
            let body = windows_launcher(&path_env, s.command.as_deref().unwrap_or_default(), s.args.as_deref().unwrap_or_default());
            fs::write(&launcher, body).map_err(|e| e.to_string())?;
            s.command = Some("cmd".into());
            s.args = Some(vec!["/d".into(), "/c".into(), launcher.to_string_lossy().to_string()]);
        }
    } else {
        apply_unix_path(&mut servers);
    }
    let file = dir.join(format!("run-{id}.json"));
    fs::write(&file, run_config_json(&servers, cfg!(windows))).map_err(|e| e.to_string())?;
    Ok(file)
}

/// 실행이 끝난 뒤 이 실행의 설정 파일과 배치 파일을 지운다
pub(crate) fn remove_run_files(config: &Path) {
    let _ = fs::remove_file(config);
    if let (Some(dir), Some(stem)) = (config.parent(), config.file_stem().and_then(|s| s.to_str())) {
        if let Ok(entries) = fs::read_dir(dir) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with(&format!("{stem}-")) && name.ends_with(".cmd") {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
    }
}

/// stdio 서버 env에 보정한 PATH를 넣는다 (서버가 PATH를 직접 주면 그쪽이 이긴다)
pub(crate) fn apply_unix_path(servers: &mut [McpServer]) {
    let path = current_unix_path();
    for s in servers.iter_mut().filter(|s| s.kind == "stdio") {
        let env = s.env.get_or_insert_with(BTreeMap::new);
        env.entry("PATH".to_string()).or_insert_with(|| path.clone());
    }
}

// ── 연결 시험 ──

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpTestResult {
    pub ok: bool,
    /// "이름 버전" (응답의 serverInfo)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// NOT_FOUND · SPAWN_FAILED · EXITED · TIMEOUT · BAD_RESPONSE · HTTP_ERROR · EXTERNAL_BLOCKED
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 서버가 낸 stderr 끝 2000자 (HTTP는 상태·응답 앞부분)
    pub stderr: String,
}

const TEST_TIMEOUT: Duration = Duration::from_secs(60);
const STDERR_TAIL: usize = 2000;

fn fail(error: &str, stderr: impl Into<String>) -> McpTestResult {
    McpTestResult { ok: false, server: None, error: Some(error.into()), stderr: tail(&stderr.into()) }
}

fn tail(text: &str) -> String {
    let n = text.chars().count();
    if n <= STDERR_TAIL { text.trim().to_string() } else { text.chars().skip(n - STDERR_TAIL).collect::<String>().trim().to_string() }
}

fn initialize_request() -> String {
    json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "aiworkspace", "version": env!("CARGO_PKG_VERSION") } }
    })
    .to_string()
}

fn server_label(result: &Value) -> Option<String> {
    let info = result.get("serverInfo")?;
    let name = info.get("name").and_then(Value::as_str)?;
    Some(match info.get("version").and_then(Value::as_str) {
        Some(v) => format!("{name} {v}"),
        None => name.to_string(),
    })
}

/// 한 줄(또는 본문)이 id 1의 응답이면 그 결과: Ok(server) · Err(오류 글)
fn initialize_reply(value: &Value) -> Option<Result<Option<String>, String>> {
    if value.get("id") != Some(&json!(1)) {
        return None;
    }
    if let Some(err) = value.get("error") {
        return Some(Err(err.to_string()));
    }
    Some(match value.get("result") {
        Some(r) if r.is_object() => Ok(server_label(r)),
        _ => Err(value.to_string()),
    })
}

/// 본문(JSON 또는 SSE `data:` 줄들)에서 initialize 응답을 찾는다
fn reply_in_body(body: &str) -> Option<Result<Option<String>, String>> {
    if let Ok(v) = serde_json::from_str::<Value>(body.trim()) {
        return initialize_reply(&v);
    }
    body.lines().filter_map(|l| l.trim().strip_prefix("data:")).filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok()).find_map(|v| initialize_reply(&v))
}

/// 이미 만든 명령을 띄워 initialize를 보내고 응답을 기다린다. 끝나면 프로세스 트리를 끈다
pub(crate) fn probe_stdio(mut cmd: std::process::Command, timeout: Duration) -> McpTestResult {
    use std::io::{BufRead, Read, Write};
    use std::process::Stdio;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return fail("SPAWN_FAILED", e.to_string()),
    };
    let pid = child.id();
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let err_buf: std::sync::Arc<std::sync::Mutex<Vec<u8>>> = Default::default();
    let err_thread = {
        let buf = err_buf.clone();
        std::thread::spawn(move || {
            let mut r = stderr;
            let mut chunk = [0u8; 4096];
            while let Ok(n) = r.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut b = buf.lock().unwrap();
                b.extend_from_slice(&chunk[..n]);
                let len = b.len();
                if len > 64 * 1024 {
                    b.drain(..len - 64 * 1024);
                }
            }
        })
    };
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            if tx.send(String::from_utf8_lossy(&line).trim().to_string()).is_err() {
                break;
            }
        }
    });
    let sent = stdin.as_mut().map(|w| writeln!(w, "{}", initialize_request()).and_then(|_| w.flush()));
    let deadline = std::time::Instant::now() + timeout;
    let mut outcome: Result<Option<String>, (&str, String)> = Err(("EXITED", String::new()));
    if matches!(sent, Some(Err(_))) {
        outcome = Err(("EXITED", String::new()));
    } else {
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left) {
                Ok(line) => {
                    let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                    match initialize_reply(&v) {
                        Some(Ok(server)) => outcome = Ok(server),
                        Some(Err(e)) => outcome = Err(("BAD_RESPONSE", e)),
                        None => continue,
                    }
                    break;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    outcome = Err(("TIMEOUT", String::new()));
                    break;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    }
    // 정상 종료를 위해 입력을 닫고, 프로세스 트리를 모두 끈다
    drop(stdin);
    let mut exited = child.try_wait().ok().flatten();
    if exited.is_none() && matches!(outcome, Err(("EXITED", _))) {
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(20));
            exited = child.try_wait().ok().flatten();
            if exited.is_some() {
                break;
            }
        }
    }
    crate::agent::kill_tree(pid);
    let _ = child.kill();
    let _ = child.wait();
    for _ in 0..30 {
        if err_thread.is_finished() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut stderr_text = String::from_utf8_lossy(&err_buf.lock().unwrap()).to_string();
    match outcome {
        Ok(server) => McpTestResult { ok: true, server, error: None, stderr: tail(&stderr_text) },
        Err((code, extra)) => {
            if code == "EXITED" {
                if let Some(status) = exited.and_then(|s| s.code()) {
                    stderr_text.push_str(&format!("\n(종료 코드 {status})"));
                }
            } else if !extra.is_empty() {
                stderr_text.push_str(&format!("\n{extra}"));
            }
            fail(code, stderr_text)
        }
    }
}

/// 오류와 그 원인을 `: `로 이어 보여 준다 (reqwest는 "error sending request"만 말해 원인이 안 보인다)
fn error_chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cur = e.source();
    while let Some(s) = cur {
        out.push_str(&format!(": {s}"));
        cur = s.source();
    }
    out
}

/// http/sse 서버에 initialize를 POST한다 (2xx면 성공). 점검용 실행의 차단은 호출하는 쪽에서 본다
pub(crate) async fn probe_http(server: &McpServer, timeout: Duration) -> McpTestResult {
    use reqwest::header::{HeaderName, HeaderValue};
    let Some(url) = server.url.as_deref().and_then(|u| reqwest::Url::parse(u).ok()).filter(|u| matches!(u.scheme(), "http" | "https")) else {
        return fail("HTTP_ERROR", "주소가 올바르지 않습니다");
    };
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let Ok(client) = reqwest::Client::builder().timeout(timeout).user_agent(crate::skills::INSTALL_AGENT).build() else { return fail("HTTP_ERROR", "HTTP 클라이언트를 만들지 못했습니다") };
    let mut req = client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json, text/event-stream")
        .body(initialize_request());
    for (k, v) in server.headers.iter().flatten() {
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            req = req.header(k, v);
        }
    }
    let mut response = match req.send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return fail("TIMEOUT", ""),
        Err(e) => return fail("HTTP_ERROR", error_chain(&e)),
    };
    let status = response.status();
    let mut body: Vec<u8> = Vec::new();
    // 본문은 앞 64KB까지만 본다 (SSE는 응답을 찾으면 바로 멈춘다)
    while body.len() < 64 * 1024 {
        match response.chunk().await {
            Ok(Some(c)) => {
                body.extend_from_slice(&c);
                if status.is_success() && reply_in_body(&String::from_utf8_lossy(&body)).is_some() {
                    break;
                }
            }
            _ => break,
        }
    }
    let text = String::from_utf8_lossy(&body).to_string();
    if !status.is_success() {
        return fail("HTTP_ERROR", format!("HTTP {}\n{text}", status.as_u16()));
    }
    let server = match reply_in_body(&text) {
        Some(Ok(s)) => s,
        _ => None,
    };
    McpTestResult { ok: true, server, error: None, stderr: String::new() }
}

/// 로컬에서 실제 실행과 같은 방식으로 stdio 서버를 띄울 명령을 만든다. 돌려주는 경로는 시험 뒤 지울 임시 파일(Windows 배치 파일)
pub(crate) fn local_stdio_command(server: &McpServer, runs_dir: &Path, tag: &str, cwd: &Path) -> Result<(std::process::Command, Vec<PathBuf>), String> {
    let command = server.command.clone().unwrap_or_default();
    let args = server.args.clone().unwrap_or_default();
    let mut cleanup = Vec::new();
    let mut cmd;
    if cfg!(windows) {
        fs::create_dir_all(runs_dir).map_err(|e| e.to_string())?;
        let path_env = clean_path_list(&std::env::var_os("PATH").map(|p| p.to_string_lossy().to_string()).unwrap_or_default());
        let launcher = runs_dir.join(format!("test-{}-{}.cmd", safe_run_id(tag), server.name));
        fs::write(&launcher, windows_launcher(&path_env, &command, &args)).map_err(|e| e.to_string())?;
        cleanup.push(launcher.clone());
        cmd = std::process::Command::new("cmd");
        cmd.args(["/d", "/c"]).arg(&launcher);
        for key in WINDOWS_ENV_KEYS {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
    } else {
        cmd = std::process::Command::new(&command);
        cmd.args(&args);
        cmd.env("PATH", current_unix_path());
    }
    for (k, v) in server.env.iter().flatten() {
        cmd.env(k, v);
    }
    cmd.current_dir(cwd);
    Ok((cmd, cleanup))
}

/// 원격 PC에서 stdio 서버를 띄우는 ssh 명령 (로그인 셸 PATH, 프로젝트 폴더에서)
fn remote_stdio_command(remote: &crate::remote::ops::RemoteRoot, server: &McpServer) -> Result<std::process::Command, String> {
    let script = crate::remote::agent::mcp_server_script(&remote.path, server.command.as_deref().unwrap_or_default(), server.args.as_deref().unwrap_or_default(), server.env.as_ref())?;
    let mut cmd = std::process::Command::new("ssh");
    cmd.args(remote.conn.host.ssh_options("yes")).arg("-T").arg("--").arg(&remote.conn.host.host).arg(script);
    Ok(cmd)
}

/// 보관함 서버의 연결을 시험한다 (프로젝트 환경: 로컬이면 이 PC, 원격이면 그 원격 PC에서 실제 실행과 같은 방식으로 띄운다).
/// 결과의 error: NOT_FOUND · SPAWN_FAILED · EXITED · TIMEOUT · BAD_RESPONSE · HTTP_ERROR · EXTERNAL_BLOCKED
#[tauri::command]
pub async fn mcp_test(app: AppHandle, name: String, root: String) -> Result<McpTestResult, String> {
    let server = {
        let app = app.clone();
        let name = name.clone();
        tauri::async_runtime::spawn_blocking(move || list_library(&app).map(|l| l.into_iter().find(|s| s.name == name)))
            .await
            .map_err(|e| e.to_string())??
    };
    let Some(server) = server else { return Ok(fail("NOT_FOUND", "")) };
    if server.kind != "stdio" {
        if data::external_blocked() {
            return Ok(fail("EXTERNAL_BLOCKED", ""));
        }
        return Ok(probe_http(&server, TEST_TIMEOUT).await);
    }
    let remote = crate::remote::ops::resolve(&app, &root).await?;
    if let Some(remote) = remote {
        let cmd = remote_stdio_command(&remote, &server)?;
        return tauri::async_runtime::spawn_blocking(move || probe_stdio(cmd, TEST_TIMEOUT)).await.map_err(|e| e.to_string());
    }
    let cwd = crate::workspace::registered_root(&app, &root)?;
    let runs = library_dir(&app)?.join("runs");
    let tag = format!("{}-{}", std::process::id(), SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0));
    tauri::async_runtime::spawn_blocking(move || match local_stdio_command(&server, &runs, &tag, &cwd) {
        Ok((cmd, cleanup)) => {
            let result = probe_stdio(cmd, TEST_TIMEOUT);
            for f in cleanup {
                let _ = fs::remove_file(f);
            }
            result
        }
        Err(e) => fail("SPAWN_FAILED", e),
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "tests/mcp.rs"]
mod tests;
