// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // 팀원 작업 확인 훅(`--subagent-check`·`--subagent-deliver`)으로 불렸으면 창 없이 판정만 하고 끝낸다
  if aiworkspace_lib::subagent_check_requested() {
    aiworkspace_lib::run_subagent_check();
    return;
  }
  // 이미지 생성 도구(`--image-gen`)로 불렸으면 창 없이 만들고 결과 한 줄만 출력한다
  if aiworkspace_lib::image_gen_requested() {
    std::process::exit(aiworkspace_lib::run_image_gen());
  }
  aiworkspace_lib::run();
}
