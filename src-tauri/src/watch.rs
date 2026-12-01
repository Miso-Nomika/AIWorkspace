//! 프로젝트 폴더 실시간 감시.
//! 화면에 보이는 프로젝트 하나만 감시하고, 바뀐 파일 경로를 모아(0.4초 묶음) `project-fs-changed` 이벤트로 알린다.
//! 탐색기 목록과 같은 제외 폴더(node_modules, .git 등)의 변경은 걸러 낸다.
//! 감시를 시작하지 못하는 환경(Linux inotify 한도 초과, Google Drive 마운트 폴더 등)에서는 false를 돌려주고,
//! 프런트엔드가 5초 간격 확인으로 대신한다.

use crate::workspace::{is_ignored_dir, registered_root};
use notify_debouncer_mini::notify::event::{AccessKind, AccessMode};
use notify_debouncer_mini::notify::{recommended_watcher, Event, EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

/// 한 번에 알리는 경로 수 상한. 이 이상이면 프런트엔드는 "열린 파일도 바뀌었을 수 있음"으로 취급한다.
const MAX_PATHS: usize = 500;

/// 지금 감시 중인 프로젝트 (프런트엔드가 넘긴 root 문자열, 감시기). 감시기를 버리면 감시가 멈춘다.
/// 감시를 멈추려면 버린다 (로컬은 감시기, 원격은 감시 작업(ssh 프로세스))
type Guard = Box<dyn Send>;

#[derive(Default)]
pub struct Watching(Mutex<Option<(String, Guard)>>);

pub(crate) fn emit_changed(app: &AppHandle, root: &str, paths: Vec<String>) {
    let _ = app.emit("project-fs-changed", Changed { root: root.to_string(), paths });
}

#[derive(Serialize, Clone)]
struct Changed {
    root: String,
    /// 프로젝트 폴더 기준 상대 경로 ("/" 구분)
    paths: Vec<String>,
}

/// 바뀐 경로를 프로젝트 기준 상대 경로로 바꾸고, 제외 폴더 안의 것은 뺀다.
pub(crate) fn relative_paths(root: &Path, changed: impl Iterator<Item = PathBuf>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in changed {
        let Ok(rel) = path.strip_prefix(root) else { continue };
        if rel.components().any(|c| is_ignored_dir(&c.as_os_str().to_string_lossy())) {
            continue;
        }
        let text = rel.to_string_lossy().replace('\\', "/");
        if !text.is_empty() && !out.contains(&text) {
            out.push(text);
            if out.len() >= MAX_PATHS {
                break;
            }
        }
    }
    out
}

/// 이 이벤트가 파일이 바뀐 것으로 칠 만한지. Linux(inotify)는 파일을 열고 닫기만 해도(OPEN·CLOSE_NOWRITE·ACCESS) 이벤트를 주는데,
/// 앱이 열린 파일을 읽을 때마다 그것이 "변경"으로 보고되어 다시 읽는 일이 끝없이 반복되었다. 접근 이벤트는 쓰기를 닫은 경우(close-write)만 변경으로 친다.
pub(crate) fn counts_as_change(kind: &EventKind) -> bool {
    match kind {
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => true,
        EventKind::Access(_) => false,
        _ => true,
    }
}

/// 감시기가 준 이벤트에서 변경으로 칠 경로만 뽑는다
pub(crate) fn changed_paths(event: &Event) -> Vec<PathBuf> {
    if counts_as_change(&event.kind) { event.paths.clone() } else { Vec::new() }
}

/// 프로젝트 폴더 감시 시작 (이전 감시는 교체). 시작하지 못하면 false.
#[tauri::command]
pub async fn watch_project(app: AppHandle, state: State<'_, Watching>, root: String) -> Result<bool, String> {
    if let Some(remote) = crate::remote::ops::resolve(&app, &root).await? {
        let Some(guard) = crate::remote::watch::start(&app, &remote, root.clone()).await? else { return Ok(false) };
        *state.0.lock().unwrap() = Some((root, Box::new(guard)));
        return Ok(true);
    }
    let canonical = registered_root(&app, &root)?;
    let emit_app = app.clone();
    let key = root.clone();
    let base = canonical.clone();
    // 접근 이벤트를 걸러야 해서 묶음 처리를 직접 한다: 첫 변경 뒤 0.4초 동안 모아 한 번에 알린다. 감시기를 버리면 보내는 쪽이 닫혀 이 스레드도 끝난다
    let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut batch = first;
            let deadline = std::time::Instant::now() + Duration::from_millis(400);
            while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
                match rx.recv_timeout(left) {
                    Ok(more) => batch.extend(more),
                    Err(_) => break,
                }
            }
            let paths = relative_paths(&base, batch.into_iter());
            if !paths.is_empty() {
                let _ = emit_app.emit("project-fs-changed", Changed { root: key.clone(), paths });
            }
        }
    });
    let watcher = recommended_watcher(move |result: notify_debouncer_mini::notify::Result<Event>| {
        let Ok(event) = result else { return };
        let paths = changed_paths(&event);
        if !paths.is_empty() {
            let _ = tx.send(paths);
        }
    });
    let Ok(mut debouncer) = watcher else { return Ok(false) };
    if debouncer.watch(&canonical, RecursiveMode::Recursive).is_err() {
        return Ok(false);
    }
    *state.0.lock().unwrap() = Some((root, Box::new(debouncer)));
    Ok(true)
}

/// 감시 중지. 지금 감시 중인 프로젝트가 root와 같을 때만 멈춘다 (다른 프로젝트로 바뀐 뒤의 늦은 호출이 새 감시를 끄지 않게).
#[tauri::command]
pub fn unwatch_project(state: State<'_, Watching>, root: String) {
    let mut guard = state.0.lock().unwrap();
    if guard.as_ref().is_some_and(|(current, _)| *current == root) {
        *guard = None;
    }
}

#[cfg(test)]
#[path = "tests/watch.rs"]
mod tests;
