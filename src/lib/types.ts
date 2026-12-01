// 도메인 타입. 나중에 DB/API 스키마와 맞춰 확장한다.


/** 지원 에이전트. 현재 Claude Code만 — 추가 시 agents.ts의 안내 참고 */
export type AgentId = "claude-code";

/**
 * 에이전트 권한 (Claude Code permission mode와 같음)
 * - default: 터미널 기본 — 파일 수정·명령 실행 전에 AIWorkspace가 승인을 묻는다
 * - acceptEdits: 파일 수정은 자동 허용, 명령 실행은 승인 요청
 * - plan: 읽기·계획만
 * - auto: 자동 승인 — 권한 요청에 AIWorkspace가 대신 '허용'으로 답한다 (CLI는 acceptEdits로 실행).
 *         CLI의 권한 확인 자체를 끄는 bypassPermissions와 달리 CLI의 거부 규칙은 그대로 적용되고,
 *         질문(AskUserQuestion)·계획 승인(ExitPlanMode)은 계속 사용자에게 묻는다.
 */
export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto";

/** 총괄(메인) 모델 — Claude Code --model 별칭. 팀을 짜고 작업현황.md를 관리한다 */
export type LeadModel = "sonnet" | "opus" | "fable";
/** 한 번의 실행에 쓰는 모델: 총괄 모델, 또는 팀원에게 말을 전달하는 턴만 haiku */
export type RunModel = LeadModel | "haiku";

/** 한 번의 응답에 든 시간·비용 (Claude Code result 이벤트) */
export interface RunStats {
  durationMs?: number;
  /** API 요금 기준 추정액(USD). 구독 사용자는 실제 청구액이 아니다 */
  costUsd?: number;
  /** 총괄이 실제로 실행된 모델 ID (예: claude-opus-5-5) */
  model?: string;
  /** 5시간 세션 사용률 증가분(%p). 같은 계정의 다른 사용분이 섞일 수 있는 근사치 */
  sessionPct?: number;
}

/** 총괄 답변 아래에 보이는 팀 요약 한 줄 (팀원의 도구 기록은 저장하지 않는다) */
export interface TeamSummary {
  role: string;
  /** 같은 팀원을 다시 부른 호출은 같은 값(스레드 이름) — 칩에서 한 팀원으로 묶을 때 쓴다 */
  of?: string;
  access: "member" | "reviewer";
  title: string;
  status: "done" | "error" | "working" | "stopped";
  model?: string;
  toolCount: number;
  /** 이 호출이 일을 시작·끝낸 시각(ISO) — 다시 켠 뒤에도 작업 흐름의 가지 배치를 그대로 그리는 데 쓴다 */
  startedAt?: string;
  endedAt?: string;
}

/** 총괄 답변에서 팀원 스레드로 가는 한 줄 링크 */
export interface TeamLink {
  role: string;
  messageId: string;
  text: string;
}

/** 에이전트 도구 사용 기록 (명령 출력·수정 내용을 펼쳐 볼 수 있음) */
export interface ActivityItem {
  id: string;
  label: string;
  /** 실행한 명령, 수정 diff 등 */
  detail?: string;
  /** 도구 실행 결과 */
  output?: string;
  isError?: boolean;
  /** 권한이 거부되어 실행되지 않음 */
  denied?: boolean;
  /** 팀원이 한 일이면 그 팀원의 id (없으면 총괄) */
  by?: string;
}

/** 프로젝트 폴더가 실제로 있는 위치 (어느 PC의 어느 경로) */
export interface ProjectLocation {
  deviceId: string;
  deviceName?: string;
  /** 로컬이면 이 PC의 경로, 원격(SSH)이면 원격 PC의 절대 경로 */
  path: string;
  /** SSH로 접속하는 원격 폴더인 경우 접속 정보의 id (설정의 "원격 접속"에 저장된 접속). 이때 deviceId는 이 앱이 있는 PC다 */
  remote?: { hostId: string };
}

export interface Project {
  id: string;
  name: string;
  description: string;
  agent: AgentId;
  createdAt: string; // ISO
  location?: ProjectLocation; // 없으면 폴더 미연결 (이전 버전의 시연용 프로젝트)
  permissionMode?: PermissionMode; // 기본 default (터미널과 같음)
  /** "항상 허용"한 규칙 (예: "Bash(npm run build *)") — 다음 실행부터 묻지 않음 */
  allowedTools?: string[];
  leadModel?: LeadModel; // 총괄 모델, 기본 opus
  /** 팀원 역할별 모델 — 없으면 둘 다 sonnet */
  /** 예전 데이터용(개발·테스트 모델) — 팀 명단 역할의 model로 옮겨진 뒤 지워진다. 새로 쓰지 않는다 */
  memberModels?: { dev?: "sonnet" | "opus"; test?: "sonnet" | "opus" };
}

export interface FileNode {
  name: string;
  type: "file" | "folder";
  children?: FileNode[];
  /** 폴더를 읽었을 때 그 안의 전체 항목 수 (children이 이보다 적으면 이름순 앞 50,000개만 담긴 것 — 끝에 안내 줄을 보인다) */
  total?: number;
  content?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  agent: AgentId;
  createdAt: string; // ISO
  activity?: (ActivityItem | string)[]; // 에이전트 도구 사용 기록 (0.3.x는 문자열)
  notes?: string[]; // 참고 사항 (중지, 권한 거부 등)
  error?: boolean;
  images?: string[]; // 사용자가 첨부한 이미지의 작은 미리보기 (data URL)
  stats?: RunStats; // 응답에 걸린 시간·비용
  team?: TeamSummary[]; // 이번 답변에서 총괄이 부린 팀원 요약
  teamLinks?: TeamLink[]; // 팀원 스레드로 가는 한 줄 링크
  compactBoundary?: boolean; // 이 답변 중 Claude Code가 대화를 자동 요약했다
  trimmedBefore?: boolean; // 이 메시지 앞의 오래된 대화가 요약되어 지워졌다
}

/** 공통(개인) 메모리: 분류 없는 글 한 덩어리(줄 목록). AI가 전담해 관리하고 모든 PC가 Google Drive로 동기화한다 (나중에 쓴 쪽이 이김). */
export interface Memory {
  text: string;
  /** 옛 프로젝트 이름별 전용 규칙(줄 목록) — 더 이상 새로 쓰지 않는다(프로젝트 지식은 Claude Code 자체 메모리가 맡는다). 옛 데이터 호환용으로만 남겨 둔다 */
  projects: Record<string, string>;
  updatedAt: string; // ISO — 동기화 병합 기준 (비었으면 한 번도 쓰지 않은 것)
  updatedBy: string; // 마지막으로 수정한 기기 ID
  schema?: number; // 저장 형식 번호 (없으면 옛 형식). 앱이 아는 번호보다 크면 덮어쓰지 않는다
}
