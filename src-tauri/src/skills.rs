//! 앱 전체 스킬 보관함: 앱 데이터 `skills/aiws-skills/`(플러그인 폴더)에 두고 Drive 동기화 폴더와 주고받는다.
//! 프로젝트에서 켠 스킬만 실행할 때 `claude --plugin-dir`로 불러온다 (프로젝트 폴더에는 아무것도 쓰지 않는다).

use crate::data;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::AppHandle;

const PLUGIN_NAME: &str = "aiws-skills";
const DEDICATED_FOLDER: &str = ".AIWorkspace";
const PLAIN_EXTS: [&str; 10] = ["md", "txt", "json", "png", "jpg", "jpeg", "gif", "webp", "svg", "yaml"];

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySkill {
    pub name: String,
    pub description: String,
    /// SKILL.md 절대 경로
    pub path: String,
    pub has_scripts: bool,
    /// 폴더 안 파일의 가장 늦은 수정 시각 (ms)
    pub updated_at: u64,
}

fn plugin_json() -> String {
    serde_json::json!({ "name": PLUGIN_NAME, "version": "1.0.0", "description": "AIWorkspace 스킬 보관함" }).to_string()
}

fn write_plugin_json(dir: &Path) -> Result<(), String> {
    let meta = dir.join(".claude-plugin");
    fs::create_dir_all(&meta).map_err(|e| e.to_string())?;
    let file = meta.join("plugin.json");
    if !file.is_file() {
        fs::write(file, plugin_json()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 보관함 플러그인 폴더 (없으면 만든다)
fn library_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data::base_dir(app)?.join("skills").join(PLUGIN_NAME);
    fs::create_dir_all(dir.join("skills")).map_err(|e| e.to_string())?;
    write_plugin_json(&dir)?;
    Ok(dir)
}

pub(crate) fn library_skills_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(library_dir(app)?.join("skills"))
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// (가장 늦은 파일 수정 시각, 스크립트 등 실행 파일이 있는지)
fn scan(dir: &Path) -> (u64, bool) {
    let mut latest = 0;
    let mut scripts = false;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(e.path());
            } else if let Ok(m) = e.metadata() {
                latest = latest.max(m.modified().map(ms).unwrap_or(0));
                let ext = e.path().extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
                if !PLAIN_EXTS.contains(&ext.as_str()) {
                    scripts = true;
                }
            }
        }
    }
    (latest, scripts)
}

/// 폴더를 그대로 복사한다 (심볼릭 링크는 건너뛰고, 파일 수정 시각은 원본과 같게 맞춘다)
fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for e in fs::read_dir(from).map_err(|e| e.to_string())?.flatten() {
        let ft = e.file_type().map_err(|e| e.to_string())?;
        let target = to.join(e.file_name());
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            copy_tree(&e.path(), &target)?;
        } else {
            fs::copy(e.path(), &target).map_err(|e| e.to_string())?;
            if let Ok(t) = e.metadata().and_then(|m| m.modified()) {
                if let Ok(f) = fs::OpenOptions::new().write(true).open(&target) {
                    let _ = f.set_modified(t);
                }
            }
        }
    }
    Ok(())
}

fn replace_tree(from: &Path, to: &Path) -> Result<(), String> {
    if to.exists() {
        fs::remove_dir_all(to).map_err(|e| e.to_string())?;
    }
    copy_tree(from, to)
}

fn skill_dirs(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if crate::instructions::skill_name_ok(&name) && e.path().join("SKILL.md").is_file() {
                out.push(name);
            }
        }
    }
    out.sort();
    out
}

pub(crate) fn list_library(app: &AppHandle) -> Result<Vec<LibrarySkill>, String> {
    let root = library_skills_dir(app)?;
    let mut out = Vec::new();
    for folder in skill_dirs(&root) {
        let dir = root.join(&folder);
        let file = dir.join("SKILL.md");
        let text = fs::read_to_string(&file).unwrap_or_default();
        let (name, desc) = crate::instructions::parse_skill_front(&text);
        let (updated_at, has_scripts) = scan(&dir);
        // name은 항상 폴더 이름 (켜기·끄기, skills_read, 실행 때 스킬 선택의 기준). 머리말 이름이 다르면 설명 앞에 붙인다
        let desc = match name.filter(|n| *n != folder) {
            Some(n) => format!("({n}) {desc}"),
            None => desc,
        };
        out.push(LibrarySkill { name: folder, description: crate::instructions::short(&desc), path: file.to_string_lossy().to_string(), has_scripts, updated_at });
    }
    Ok(out)
}

/// 보관함 스킬의 SKILL.md 내용 (name은 폴더 이름)
#[tauri::command]
pub fn skills_read(app: AppHandle, name: String) -> Result<String, String> {
    if !crate::instructions::skill_name_ok(&name) {
        return Err("INVALID_NAME".into());
    }
    fs::read_to_string(library_skills_dir(&app)?.join(&name).join("SKILL.md")).map_err(|e| e.to_string())
}

/// 설정(sync.json)의 동기화 폴더와 같은지 확인하고, 그 안의 전용 폴더(.AIWorkspace)를 돌려준다
pub(crate) fn sync_base(app: &AppHandle, folder: &str) -> Result<PathBuf, String> {
    let configured = data::load(app, "sync").and_then(|v| v.get("folder").and_then(|f| f.as_str()).map(String::from)).ok_or("SYNC_NOT_CONFIGURED")?;
    if configured != folder {
        return Err("SYNC_NOT_CONFIGURED".into());
    }
    let selected = PathBuf::from(folder);
    if !selected.is_dir() {
        return Err("SYNC_FOLDER_UNAVAILABLE".into());
    }
    if selected.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(DEDICATED_FOLDER)) {
        return Ok(selected);
    }
    let found = fs::read_dir(&selected)
        .ok()
        .and_then(|rd| rd.flatten().find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(DEDICATED_FOLDER) && e.path().is_dir()).map(|e| e.path()));
    match found {
        Some(p) => Ok(p),
        None => {
            let dir = selected.join(DEDICATED_FOLDER);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            Ok(dir)
        }
    }
}

fn sync_dirs(local: &Path, remote: &Path) -> Result<(), String> {
    fs::create_dir_all(remote).map_err(|e| e.to_string())?;
    let mut names = skill_dirs(local);
    for n in skill_dirs(remote) {
        if !names.contains(&n) {
            names.push(n);
        }
    }
    for name in names {
        let (a, b) = (local.join(&name), remote.join(&name));
        let (a_ok, b_ok) = (a.join("SKILL.md").is_file(), b.join("SKILL.md").is_file());
        match (a_ok, b_ok) {
            (true, false) => copy_tree(&a, &b)?,
            (false, true) => copy_tree(&b, &a)?,
            (true, true) => {
                let (ta, tb) = (scan(&a).0, scan(&b).0);
                if ta > tb {
                    replace_tree(&a, &b)?;
                } else if tb > ta {
                    replace_tree(&b, &a)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// 보관함과 Drive 동기화 폴더(.AIWorkspace/skills)를 양쪽으로 맞춘다: 폴더마다 더 늦게 수정된 쪽이 이기고, 삭제는 전파하지 않는다
#[tauri::command]
pub async fn skills_sync(app: AppHandle, folder: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let remote = sync_base(&app, &folder)?.join("skills");
        sync_dirs(&library_skills_dir(&app)?, &remote)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn safe_run_id(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect()
}

/// 앱 내장 스킬 하나를 실행별 플러그인에 쓴다 (`skills/<이름>/SKILL.md`). 보관함의 같은 이름 스킬보다 우선한다
pub(crate) fn write_builtin_skill(plugin_dir: &Path, name: &str, content: &str) -> Result<(), String> {
    let dir = plugin_dir.join("skills").join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("SKILL.md"), content).map_err(|e| e.to_string())
}

/// 이 실행에서 켠 스킬만 담은 임시 플러그인 폴더를 만든다 (`skills/run-<id>/`). 보관함에 없는 스킬은 건너뛴다. 실행이 끝나면 지운다.
/// builtin: 앱 내장 스킬 (이름, SKILL.md 내용) — 켠 스킬이 없어도 이것 때문에 플러그인을 만든다
pub(crate) fn make_run_plugin(app: &AppHandle, run_id: &str, enabled: &[String], builtin: &[(&str, String)]) -> Result<PathBuf, String> {
    let lib = library_skills_dir(app)?;
    let dir = data::base_dir(app)?.join("skills").join(format!("run-{}", safe_run_id(run_id)));
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    write_plugin_json(&dir)?;
    for name in enabled {
        if crate::instructions::skill_name_ok(name) && lib.join(name).join("SKILL.md").is_file() {
            copy_tree(&lib.join(name), &dir.join("skills").join(name))?;
        }
    }
    fs::create_dir_all(dir.join("skills")).map_err(|e| e.to_string())?;
    for (name, content) in builtin {
        write_builtin_skill(&dir, name, content)?;
    }
    Ok(dir)
}

/// 폴더 아래 모든 파일: (상대 경로 `/` 구분, 내용)
pub(crate) fn read_tree(dir: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut out = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    while let Some((d, prefix)) = stack.pop() {
        for e in fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
            let ft = e.file_type().map_err(|e| e.to_string())?;
            let rel = format!("{prefix}{}", e.file_name().to_string_lossy());
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push((e.path(), format!("{rel}/")));
            } else {
                out.push((rel, fs::read(e.path()).map_err(|e| e.to_string())?));
            }
        }
    }
    Ok(out)
}

// ── GitHub 링크로 스킬 설치 ──
// 허용 주소: github.com/{owner}/{repo}/tree/{ref}/{폴더} · .../blob/{ref}/{폴더}/SKILL.md · github.com/{owner}/{repo}(루트의 SKILL.md 또는 skills/<이름>/ 하나).
// GitHub 계정 없이 contents API로 폴더를 훑고 각 파일의 download_url만 받는다. ref에 `/`가 든 브랜치 이름은 지원하지 않는다.

const INSTALL_MAX_FILES: usize = 200;
const INSTALL_MAX_DIRS: usize = 100;
const INSTALL_MAX_DEPTH: usize = 10;
const INSTALL_MAX_BYTES: u64 = 5 * 1024 * 1024;
const INSTALL_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const INSTALL_AGENT: &str = concat!("AIWorkspace/", env!("CARGO_PKG_VERSION"), " (+https://github.com/Miso-Nomika/AIWorkspace)");
const SCRIPT_EXTS: [&str; 9] = ["sh", "ps1", "py", "js", "mjs", "ts", "bat", "cmd", "exe"];

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub name: String,
    pub files: usize,
    pub has_scripts: bool,
    pub installed: bool,
}

#[derive(Debug, PartialEq, Clone)]
pub(crate) struct SkillSource {
    owner: String,
    repo: String,
    git_ref: Option<String>,
    /// 폴더 경로 (저장소 루트면 빈 글)
    path: String,
}

fn ident_ok(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn seg_ok(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && !s.chars().any(|c| c.is_control() || matches!(c, '\\' | '?' | '#' | ':' | '*' | '"' | '<' | '>' | '|' | '%'))
}

/// GitHub 주소 해석 (INVALID_URL)
pub(crate) fn parse_github_url(url: &str) -> Result<SkillSource, String> {
    let bad = || "INVALID_URL".to_string();
    let rest = url.trim().strip_prefix("https://github.com/").ok_or_else(bad)?;
    let rest = rest.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.len() < 2 {
        return Err(bad());
    }
    let owner = segs[0];
    let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
    if !ident_ok(owner) || !ident_ok(repo) || repo == "." || repo == ".." {
        return Err(bad());
    }
    let (owner, repo) = (owner.to_string(), repo.to_string());
    if segs.len() == 2 {
        return Ok(SkillSource { owner, repo, git_ref: None, path: String::new() });
    }
    let kind = segs[2];
    if segs.len() < 4 || !seg_ok(segs[3]) || !segs[4..].iter().all(|s| seg_ok(s)) {
        return Err(bad());
    }
    let git_ref = Some(segs[3].to_string());
    match kind {
        "tree" => Ok(SkillSource { owner, repo, git_ref, path: segs[4..].join("/") }),
        "blob" => {
            if segs.len() < 5 || *segs.last().unwrap() != "SKILL.md" {
                return Err(bad());
            }
            Ok(SkillSource { owner, repo, git_ref, path: segs[4..segs.len() - 1].join("/") })
        }
        _ => Err(bad()),
    }
}

/// 스킬 폴더 안의 상대 경로가 안전한지 (빈 칸·`.`·`..`·역슬래시·절대 경로·드라이브 글자 거부)
pub(crate) fn safe_rel(rel: &str) -> bool {
    !rel.is_empty() && !rel.starts_with('/') && rel.split('/').all(seg_ok)
}

/// 스크립트가 든 스킬인지: 스크립트 확장자 파일이 있거나 `scripts/` 폴더 아래 파일이 있다
pub(crate) fn has_scripts_in(rels: &[String]) -> bool {
    rels.iter().any(|rel| {
        let parts: Vec<&str> = rel.split('/').collect();
        let ext = parts.last().and_then(|f| f.rsplit_once('.')).map(|(_, e)| e.to_ascii_lowercase());
        ext.is_some_and(|e| SCRIPT_EXTS.contains(&e.as_str())) || parts[..parts.len() - 1].iter().any(|p| p.eq_ignore_ascii_case("scripts"))
    })
}

/// 점검용 실행에서는 외부 요청을 막는다
fn install_gate(blocked: bool) -> Result<(), String> {
    if blocked { Err("EXTERNAL_BLOCKED".into()) } else { Ok(()) }
}

/// 주소를 먼저 해석하고(네트워크 없음) 그 다음에 점검용 차단을 본다 — 잘못된 주소는 점검 중에도 INVALID_URL
fn install_preflight(url: &str, blocked: bool) -> Result<SkillSource, String> {
    let src = parse_github_url(url)?;
    install_gate(blocked)?;
    Ok(src)
}

struct Entry {
    name: String,
    path: String,
    kind: String,
    size: u64,
    download_url: Option<String>,
}

fn parse_listing(value: &serde_json::Value) -> Result<Vec<Entry>, String> {
    let items = value.as_array().ok_or("NOT_FOUND")?;
    Ok(items
        .iter()
        .filter_map(|v| {
            Some(Entry {
                name: v["name"].as_str()?.to_string(),
                path: v["path"].as_str()?.to_string(),
                kind: v["type"].as_str()?.to_string(),
                size: v["size"].as_u64().unwrap_or(0),
                download_url: v["download_url"].as_str().map(str::to_string),
            })
        })
        .collect())
}

pub(crate) async fn http_get(client: &reqwest::Client, url: reqwest::Url, accept: &str) -> Result<reqwest::Response, String> {
    let response = client.get(url).header(reqwest::header::ACCEPT, accept).send().await.map_err(|_| "NETWORK".to_string())?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Err("NOT_FOUND".into());
    }
    if !status.is_success() {
        return Err("NETWORK".into());
    }
    Ok(response)
}

pub(crate) async fn read_capped(mut response: reqwest::Response, cap: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "NETWORK".to_string())? {
        if out.len() + chunk.len() > cap {
            return Err("TOO_LARGE".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

async fn list_dir(client: &reqwest::Client, src: &SkillSource, path: &str) -> Result<Vec<Entry>, String> {
    let mut url = reqwest::Url::parse("https://api.github.com").map_err(|_| "INVALID_URL".to_string())?;
    {
        let mut segs = url.path_segments_mut().map_err(|_| "INVALID_URL".to_string())?;
        segs.extend(["repos", src.owner.as_str(), src.repo.as_str(), "contents"]);
        if !path.is_empty() {
            segs.extend(path.split('/'));
        }
    }
    if let Some(r) = &src.git_ref {
        url.query_pairs_mut().append_pair("ref", r);
    }
    let body = read_capped(http_get(client, url, "application/vnd.github+json").await?, 2 * 1024 * 1024).await?;
    let value: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "NETWORK".to_string())?;
    parse_listing(&value)
}

/// 폴더를 훑어 (상대 경로, 내려받을 주소, 크기) 목록을 만든다. 한도(파일 200개·합계 5MB)를 넘으면 TOO_LARGE
async fn collect_files(client: &reqwest::Client, src: &SkillSource, base: &str) -> Result<Vec<(String, String, u64)>, String> {
    let mut files: Vec<(String, String, u64)> = Vec::new();
    let mut total = 0u64;
    let mut dirs = 0usize;
    let mut stack = vec![(base.to_string(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        dirs += 1;
        if dirs > INSTALL_MAX_DIRS || depth > INSTALL_MAX_DEPTH {
            return Err("TOO_LARGE".into());
        }
        for e in list_dir(client, src, &dir).await? {
            match e.kind.as_str() {
                "dir" => stack.push((e.path.clone(), depth + 1)),
                "file" => {
                    let rel = if base.is_empty() { e.path.clone() } else { e.path.strip_prefix(&format!("{base}/")).unwrap_or("").to_string() };
                    if !safe_rel(&rel) {
                        return Err("BAD_NAME".into());
                    }
                    total += e.size;
                    if files.len() + 1 > INSTALL_MAX_FILES || total > INSTALL_MAX_BYTES {
                        return Err("TOO_LARGE".into());
                    }
                    let url = e.download_url.ok_or("NETWORK")?;
                    files.push((rel, url, e.size));
                }
                _ => {} // 심볼릭 링크·서브모듈은 건너뛴다
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

/// GitHub 링크의 스킬 폴더를 받아 보관함 `<이름>/`에 설치한다 (같은 이름은 덮어쓴다 = 업데이트).
/// 스크립트가 든 스킬은 allow_scripts가 아니면 아무것도 쓰지 않고 installed=false로 돌려준다.
/// 오류 코드: INVALID_URL · NOT_FOUND · NO_SKILL_MD · BAD_NAME · TOO_LARGE · NETWORK · EXTERNAL_BLOCKED
#[tauri::command]
pub async fn skills_install_url(app: AppHandle, url: String, allow_scripts: bool) -> Result<InstallResult, String> {
    let src = install_preflight(&url, data::external_blocked())?;
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .timeout(INSTALL_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(INSTALL_AGENT)
        .build()
        .map_err(|_| "NETWORK".to_string())?;

    // 저장소 주소(또는 ref만 있는 tree 주소)는 루트의 SKILL.md나 skills/<이름>/ 하나를 찾는다
    let mut path = src.path.clone();
    if path.is_empty() {
        let root = list_dir(&client, &src, "").await?;
        if !root.iter().any(|e| e.kind == "file" && e.name == "SKILL.md") {
            let skills = root.iter().find(|e| e.kind == "dir" && e.name == "skills").ok_or("NO_SKILL_MD")?;
            let inner: Vec<Entry> = list_dir(&client, &src, &skills.path).await?.into_iter().filter(|e| e.kind == "dir").collect();
            if inner.len() != 1 {
                return Err("NO_SKILL_MD".into());
            }
            path = inner[0].path.clone();
        }
    }
    let name = path.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(&src.repo).to_string();
    if !crate::instructions::skill_name_ok(&name) {
        return Err("BAD_NAME".into());
    }
    let files = collect_files(&client, &src, &path).await?;
    if !files.iter().any(|(rel, _, _)| rel == "SKILL.md") {
        return Err("NO_SKILL_MD".into());
    }
    let rels: Vec<String> = files.iter().map(|f| f.0.clone()).collect();
    let scripts = has_scripts_in(&rels);
    if scripts && !allow_scripts {
        return Ok(InstallResult { name, files: files.len(), has_scripts: true, installed: false });
    }

    // 임시 폴더에 모두 받은 뒤 한 번에 바꿔 넣는다 (중간에 실패하면 기존 스킬은 그대로)
    let library = library_skills_dir(&app)?;
    let tmp = data::base_dir(&app)?.join("skills").join(format!("install-tmp-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let result = async {
        let mut total = 0usize;
        for (rel, url, _) in &files {
            let parsed = reqwest::Url::parse(url).map_err(|_| "NETWORK".to_string())?;
            if parsed.scheme() != "https" || parsed.host_str() != Some("raw.githubusercontent.com") {
                return Err("NETWORK".to_string());
            }
            let bytes = read_capped(http_get(&client, parsed, "*/*").await?, INSTALL_MAX_BYTES as usize).await?;
            total += bytes.len();
            if total as u64 > INSTALL_MAX_BYTES {
                return Err("TOO_LARGE".to_string());
            }
            let target = tmp.join(rel);
            fs::create_dir_all(target.parent().unwrap_or(&tmp)).map_err(|e| e.to_string())?;
            fs::write(&target, bytes).map_err(|e| e.to_string())?;
        }
        replace_tree(&tmp, &library.join(&name))
    }
    .await;
    let _ = fs::remove_dir_all(&tmp);
    result?;
    Ok(InstallResult { name, files: files.len(), has_scripts: scripts, installed: true })
}

#[cfg(test)]
#[path = "tests/skills.rs"]
mod tests;
