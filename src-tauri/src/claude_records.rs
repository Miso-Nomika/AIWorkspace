// 프로젝트를 지울 때 Claude Code가 그 폴더에 남긴 대화 기록을 함께 지운다.
// 기록은 `~/.claude/projects/<인코딩한 경로>/`에 있다: 세션 `<id>.jsonl`과 세션별 하위 폴더(팀원 기록 등).
// 같은 폴더의 `memory/`(Claude Code 자동 메모리)는 남기고, 폴더가 비면 폴더 자체도 지운다.
// 그 폴더 하나 밖은 어떤 것도 지우지 않고, 이름이 정확히 맞는 폴더가 없으면 아무 일도 하지 않는다.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::AppHandle;

/// 지우지 않고 남기는 하위 폴더 (Claude Code 자동 메모리)
const KEEP_DIR: &str = "memory";

/// Claude Code의 프로젝트 폴더 이름: 영문·숫자가 아닌 글자를 모두 `-`로 바꾼다 (UTF-16 단위마다 하나).
/// 예: `C:\Users\me\Desktop\App` → `C--Users-me-Desktop-App`, `/home/me/proj` → `-home-me-proj`. 끝의 경로 구분자는 무시한다.
pub(crate) fn encode_project_dir(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    trimmed.encode_utf16().map(|u| if u < 128 && (u as u8).is_ascii_alphanumeric() { u as u8 as char } else { '-' }).collect()
}

/// 인코딩 결과가 폴더 이름으로 쓸 만한지: 영문·숫자가 하나도 없는(루트 같은) 경로는 거부한다
fn usable_name(name: &str) -> bool {
    name.chars().any(|c| c.is_ascii_alphanumeric()) && !name.contains(['/', '\\']) && name != "." && name != ".."
}

/// 경로 → 폴더 이름. 비었거나 루트·드라이브 루트(`C:`)처럼 보이면 거부한다
fn project_dir_name(path: &str) -> Result<String, String> {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    let drive_root = trimmed.len() == 2 && trimmed.ends_with(':');
    let name = encode_project_dir(path);
    if drive_root || !usable_name(&name) {
        return Err("INVALID_PATH".into());
    }
    Ok(name)
}

/// 한 폴더 안에서 지울 항목인지: 세션 기록(`*.jsonl` 파일)과 하위 폴더 (`memory/` 제외, 심볼릭 링크 제외)
pub(crate) fn is_record_entry(name: &str, is_file: bool, is_dir: bool) -> bool {
    (is_file && name.ends_with(".jsonl")) || (is_dir && name != KEEP_DIR)
}

/// `projects_dir`(= `~/.claude/projects`) 아래에서 이 프로젝트 경로의 기록을 지운다. 지운 항목 수를 돌려준다.
pub(crate) fn delete_in(projects_dir: &Path, project_path: &str) -> Result<usize, String> {
    let name = project_dir_name(project_path)?;
    let dir = projects_dir.join(&name);
    let Ok(meta) = fs::symlink_metadata(&dir) else { return Ok(0) };
    if !meta.is_dir() {
        return Ok(0);
    }
    let mut removed = 0;
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        let file_name = entry.file_name().to_string_lossy().to_string();
        if kind.is_symlink() || !is_record_entry(&file_name, kind.is_file(), kind.is_dir()) {
            continue;
        }
        let path = entry.path();
        let result = if kind.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        if result.is_ok() {
            removed += 1;
        }
    }
    // 비었으면 폴더 자체도 지운다 (남은 것이 있으면 실패하므로 안전하다)
    let _ = fs::remove_dir(&dir);
    Ok(removed)
}

fn local_projects_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let home = tauri::Manager::path(app).home_dir().map_err(|e| e.to_string())?;
    Ok(home.join(".claude").join("projects"))
}

/// 원격 호스트에서 같은 일을 하는 셸 스크립트 (`$HOME/.claude/projects/<인코딩>`만 건드린다)
pub(crate) fn remote_script(project_path: &str) -> Result<String, String> {
    let name = project_dir_name(project_path)?;
    // name은 영문·숫자·-만 담지만 그래도 인용한다
    let q = crate::remote::sh_quote(&name)?;
    Ok(format!(
        "d=\"$HOME/.claude/projects/\"{q}; if [ -d \"$d\" ] && [ ! -L \"$d\" ]; then find \"$d\" -mindepth 1 -maxdepth 1 \\( \\( -type f -name '*.jsonl' \\) -o \\( -type d ! -name {keep} \\) \\) -exec rm -rf -- {{}} +; rmdir \"$d\" 2>/dev/null; fi; true",
        keep = crate::remote::sh_quote(KEEP_DIR)?
    ))
}

/// 프로젝트를 지울 때 Claude Code의 대화 기록(`~/.claude/projects/<경로>/`의 세션 기록·하위 폴더, `memory/` 제외)을 지운다.
/// host_id가 있으면 SSH 원격 호스트의 같은 폴더를 지운다. 폴더가 없으면 아무 일도 없다.
#[tauri::command]
pub async fn claude_records_delete(app: AppHandle, path: String, host_id: Option<String>) -> Result<(), String> {
    match host_id {
        Some(host) => {
            if !crate::remote::is_valid_host_id(&host) {
                return Err("INVALID_HOST".into());
            }
            let script = remote_script(&path)?;
            let conn = crate::remote::get_conn(&app, &host).await?;
            let out = conn.exec(&script, Duration::from_secs(30)).await?;
            if out.success() { Ok(()) } else { Err(out.stderr_text().trim().to_string()) }
        }
        None => delete_in(&local_projects_dir(&app)?, &path).map(|_| ()),
    }
}

#[cfg(test)]
#[path = "tests/claude_records.rs"]
mod tests;
