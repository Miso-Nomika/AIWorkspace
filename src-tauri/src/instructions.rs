// 작업 흐름의 "지침" 탭: 앱 지침 · 프로젝트 CLAUDE.md · 프로젝트 스킬(.claude/skills/*/SKILL.md) 목록과 앱 지침 본문.
// 로컬·원격 프로젝트가 같은 규칙(머리말 해석·이름 검증)을 쓴다. 내용은 기존 read_project_file로 연다.

use serde::Serialize;
use tauri::AppHandle;

use crate::workspace::{owned_root, OwnedRoot};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstructionItem {
    /// "app" | "project" | "skill" | "library" | "mcp"
    kind: &'static str,
    label: String,
    /// 프로젝트 기준 상대 경로 (app은 None, library는 SKILL.md 절대 경로, mcp는 보관함 파일 절대 경로)
    path: Option<String>,
    description: String,
}

const DESC_MAX: usize = 90;

/// SKILL.md 머리말(--- … ---)에서 name·description을 읽는다 (여러 줄 값 `>`·`|` 포함)
pub(crate) fn parse_skill_front(text: &str) -> (Option<String>, String) {
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, String::new());
    }
    let mut name = None;
    let mut desc = String::new();
    let mut in_desc = false;
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let indented = line.starts_with(' ') || line.starts_with('\t');
        if in_desc && indented {
            if !desc.is_empty() {
                desc.push(' ');
            }
            desc.push_str(line.trim());
            continue;
        }
        in_desc = false;
        if let Some((key, value)) = line.split_once(':') {
            let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
            match key.trim() {
                "name" if !value.is_empty() => name = Some(value.to_string()),
                "description" => {
                    in_desc = true;
                    if !matches!(value, ">" | "|" | ">-" | "|-") {
                        desc = value.to_string();
                    }
                }
                _ => {}
            }
        }
    }
    (name, desc)
}

pub(crate) fn short(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() <= DESC_MAX {
        return text.to_string();
    }
    let cut: String = text.chars().take(DESC_MAX).collect();
    format!("{cut}…")
}

pub(crate) fn skill_name_ok(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\']) && !name.starts_with('.')
}

fn skill_item(folder: &str, text: &str) -> InstructionItem {
    let (name, desc) = parse_skill_front(text);
    InstructionItem {
        kind: "skill",
        label: name.unwrap_or_else(|| folder.to_string()),
        path: Some(format!(".claude/skills/{folder}/SKILL.md")),
        description: short(&desc),
    }
}

fn app_item() -> InstructionItem {
    InstructionItem { kind: "app", label: "앱 지침".into(), path: None, description: "모든 사용자에게 같은 앱 고정 규칙".into() }
}

fn project_item() -> InstructionItem {
    InstructionItem { kind: "project", label: "CLAUDE.md".into(), path: Some("CLAUDE.md".into()), description: "프로젝트 지침".into() }
}

fn local_items(root: &std::path::Path) -> Vec<InstructionItem> {
    let mut items = vec![app_item()];
    if root.join("CLAUDE.md").is_file() {
        items.push(project_item());
    }
    let mut skills = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root.join(".claude").join("skills")) {
        for entry in entries.flatten() {
            let folder = entry.file_name().to_string_lossy().to_string();
            if !skill_name_ok(&folder) {
                continue;
            }
            let file = entry.path().join("SKILL.md");
            if let Ok(text) = std::fs::read_to_string(&file) {
                skills.push(skill_item(&folder, &text));
            }
        }
    }
    skills.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    items.extend(skills);
    items
}

async fn remote_items(root: &crate::remote::ops::RemoteRoot) -> Result<Vec<InstructionItem>, String> {
    let mut items = vec![app_item()];
    if crate::remote::ops::read_optional(root, "CLAUDE.md").await?.is_some() {
        items.push(project_item());
    }
    let mut skills = Vec::new();
    // 폴더가 없으면 목록은 비어 있다 (오류로 보지 않는다)
    if let Ok(entries) = root.conn.sftp.read_dir(root.abs(".claude/skills")).await {
        for entry in entries {
            let folder = entry.file_name();
            if !skill_name_ok(&folder) {
                continue;
            }
            if let Some(text) = crate::remote::ops::read_optional(root, &format!(".claude/skills/{folder}/SKILL.md")).await? {
                skills.push(skill_item(&folder, &text));
            }
        }
    }
    skills.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    items.extend(skills);
    Ok(items)
}

#[tauri::command]
pub async fn instructions_list(app: AppHandle, root: String) -> Result<Vec<InstructionItem>, String> {
    let mut items = match owned_root(&app, &root).await? {
        OwnedRoot::Local(path) => tauri::async_runtime::spawn_blocking(move || local_items(&path)).await.map_err(|e| e.to_string())?,
        OwnedRoot::Remote(remote) => match remote_items(&remote).await {
            // 연결이 끊긴 채로 요청이 가면 한 번 다시 연결해서 다시 읽는다 (읽기만 하므로 안전하다)
            Err(e) if e == "CONNECTION_LOST" => {
                let remote = crate::remote::ops::resolve(&app, &root).await?.ok_or("NOT_REGISTERED")?;
                remote_items(&remote).await?
            }
            other => other?,
        },
    };
    // 앱 전체 스킬 보관함 (이 PC의 앱 데이터)
    let mut library: Vec<InstructionItem> = crate::skills::list_library(&app)
        .unwrap_or_default()
        .into_iter()
        .map(|s| InstructionItem { kind: "library", label: s.name, path: Some(s.path), description: s.description })
        .collect();
    library.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    items.extend(library);
    // 앱 전체 MCP 서버 보관함 (스킬 보관함 항목 뒤, 이름순)
    if let (Ok(dir), Ok(servers)) = (crate::mcp::library_dir(&app), crate::mcp::list_library(&app)) {
        items.extend(servers.iter().map(|s| InstructionItem {
            kind: "mcp",
            label: s.name.clone(),
            path: Some(dir.join(format!("{}.json", s.name)).to_string_lossy().to_string()),
            description: crate::mcp::describe(s),
        }));
    }
    Ok(items)
}
