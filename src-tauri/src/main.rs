// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // 팀원 작업 확인 훅(`--subagent-check`·`--subagent-deliver`)으로 불렸으면 창 없이 판정만 하고 끝낸다
  if aiworkspace_lib::subagent_check_requested() {
    aiworkspace_lib::run_subagent_check();
    return;
  }
  aiworkspace_lib::run();
}
