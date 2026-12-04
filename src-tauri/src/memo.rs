// 프로젝트별 개인 메모: 앱 데이터의 `memos/<projectId>/메모.md` 글 파일 하나.
// 사용자는 뷰어에서, AI는 (로컬 프로젝트 실행에서) 그 폴더를 --add-dir로 받아 읽고 고친다. Drive 동기화·지침 내보내기에는 넣지 않는다.

use crate::data;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

pub(crate) const MEMO_FILE: &str = "메모.md";
const MAX_MEMO_BYTES: usize = 1024 * 1024;

/// 프로젝트 ID로 쓸 수 있는 문자만 (폴더 이름이 되므로 경로 문자·".."를 막는다)
pub(crate) fn is_valid_project_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// base 아래 이 프로젝트의 메모 폴더 경로 (만들지 않는다)
pub(crate) fn memo_dir_in(base: &Path, project_id: &str) -> Result<PathBuf, String> {
    if !is_valid_project_id(project_id) {
        return Err("INVALID_PROJECT_ID".into());
    }
    Ok(base.join("memos").join(project_id))
}

/// 이 프로젝트의 메모 폴더 (AI에게 접근을 줄 때 쓴다). 없으면 만든다
pub(crate) fn ensure_memo_dir(app: &AppHandle, project_id: &str) -> Result<PathBuf, String> {
    let dir = memo_dir_in(&data::base_dir(app)?, project_id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn read_in(dir: &Path) -> Result<String, String> {
    let file = dir.join(MEMO_FILE);
    match fs::metadata(&file) {
        Ok(meta) if meta.len() as usize > MAX_MEMO_BYTES => Err("TOO_LARGE".into()),
        Ok(_) => fs::read(&file).map(|b| String::from_utf8_lossy(&b).to_string()).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

/// 임시 파일에 쓴 뒤 바꿔 넣는다 (도중에 끊겨도 원본이 깨지지 않는다)
fn write_in(dir: &Path, content: &str) -> Result<(), String> {
    if content.len() > MAX_MEMO_BYTES {
        return Err("TOO_LARGE".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temp = dir.join(format!("{MEMO_FILE}.aiws-tmp"));
    if let Err(e) = fs::write(&temp, content.as_bytes()) {
        let _ = fs::remove_file(&temp);
        return Err(e.to_string());
    }
    fs::rename(&temp, dir.join(MEMO_FILE)).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })
}

/// 이 프로젝트의 시스템 지침 파일 경로 (agent.rs가 쓰고, 프로젝트를 지울 때 함께 지운다)
pub(crate) fn instructions_file_in(base: &Path, project_id: &str) -> Result<PathBuf, String> {
    if !is_valid_project_id(project_id) {
        return Err("INVALID_PROJECT_ID".into());
    }
    Ok(base.join("memory").join("instructions").join(format!("{project_id}.md")))
}

/// 프로젝트의 메모 폴더와 지침 파일을 지운다 (없으면 무시)
fn delete_project_in(base: &Path, project_id: &str) -> Result<(), String> {
    delete_in(&memo_dir_in(base, project_id)?)?;
    match fs::remove_file(instructions_file_in(base, project_id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn delete_in(dir: &Path) -> Result<(), String> {
    match fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// 메모를 읽는다 (없으면 빈 글)
#[tauri::command]
pub fn memo_read(app: AppHandle, project_id: String) -> Result<String, String> {
    read_in(&memo_dir_in(&data::base_dir(&app)?, &project_id)?)
}

/// 메모를 통째로 쓴다 (폴더를 만들고, 1MB까지)
#[tauri::command]
pub fn memo_write(app: AppHandle, project_id: String, content: String) -> Result<(), String> {
    write_in(&memo_dir_in(&data::base_dir(&app)?, &project_id)?, &content)
}

/// 프로젝트를 지울 때 그 메모 폴더를 지운다 (없으면 아무 일도 없다)
#[tauri::command]
pub fn memo_delete(app: AppHandle, project_id: String) -> Result<(), String> {
    delete_project_in(&data::base_dir(&app)?, &project_id)
}

#[cfg(test)]
#[path = "tests/memo.rs"]
mod tests;
