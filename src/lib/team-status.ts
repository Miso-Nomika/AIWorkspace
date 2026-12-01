// 팀(총괄 + 팀원) 실시간 상태 계산. 스트림 이벤트를 하나씩 넣으면 팀원별 역할·모델·상태·쉬운 말 활동이 나온다.
// 순수 함수·클래스만 두고 화면·저장은 다루지 않는다 (src/lib/backend/claude-stream.ts가 호출).

export type TeamAccess = "member" | "reviewer";
/** waiting=허락 대기, waking=끝난 팀원을 깨우는 중, stopped=끝내지 못하고 멈춤 (총괄이 TaskStop으로 세웠거나 새 지시로 바뀌었거나 알림 없이 실행이 끝남 — done·error와는 다르다) */
export type TeamState = "idle" | "waking" | "working" | "waiting" | "done" | "error" | "stopped";

export interface TeamMember {
  /** 이 호출(박스) 하나의 id — `Agent` 호출이면 그 tool_use id, 끝난 팀원을 SendMessage로 다시 부른 호출이면 그 tool_use id */
  id: string;
  /** 앞선 실행에서 만든 팀원을 다시 부른 호출이면 그 팀원의 스레드 이름 (같은 역할이 여럿일 때 번호 포함) — 칩·스레드 이름으로 그대로 쓴다 */
  name?: string;
  /** SendMessage로 다시 부른 호출일 때 처음 `Agent`를 부른 tool_use id (같은 팀원임을 가리킨다, 칩·스레드는 이것으로 하나로 묶는다) */
  of?: string;
  /** 총괄이 지은 역할 이름 (description의 `:` 앞부분) */
  role: string;
  access: TeamAccess;
  /** 맡은 일 한 줄 (description의 `:` 뒷부분) */
  title: string;
  state: TeamState;
  /** 지금 하는 일 — 쉬운 말 */
  activity?: string;
  /** 실제로 실행된 모델 ID (message.model) */
  model?: string;
  /** SendMessage로 다시 부를 때 쓰는 팀원 식별자 */
  agentId?: string;
  /** 수정한 파일 경로(최대 20개) */
  files: string[];
  /** 마지막 보고 글 */
  report?: string;
  /** 총괄이 이 팀원에게 맡긴 임무(Agent 프롬프트, 깨울 때는 보낸 말) — 최대 8,000자 */
  mission?: string;
  toolCount: number;
  /** 일을 시작한 시각(ISO)과 끝난 시각 — 계획 그래프의 경과 시간용 */
  startedAt?: string;
  endedAt?: string;
  /** 일하는 중인 팀원에게 새 지시를 보내 앞 박스를 stopped로 닫고 이어 만든 박스일 때, 닫힌 앞 박스의 id (배치에서 같은 줄 이어가기) */
  replaces?: string;
}

const MAX_FILES = 20;
/** 아직 일하는 중(끝나지 않은) 상태 */
const isRunning = (state: TeamState) => state === "working" || state === "waking" || state === "waiting";
const DOC_FILES = /(^|[\\/])(작업현황|TODO|기능명세서)\.md$/i;

/** 도구 호출 → 사용자가 이해할 수 있는 한 줄. 내부 라벨(검색·명령 실행)은 쓰지 않는다 */
export function friendlyActivity(name: string, input: Record<string, unknown> = {}): string {
  switch (name) {
    case "Read":
    case "Glob":
    case "Grep":
    case "NotebookRead":
      return "코드 살펴보는 중";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit": {
      const file = String(input.file_path ?? input.notebook_path ?? "");
      return DOC_FILES.test(file) ? "문서 정리하는 중" : "코드 고치는 중";
    }
    case "Bash":
    case "PowerShell": {
      const cmd = String(input.command ?? "");
      if (/\b(test|check|typecheck|eslint|lint|pytest|vitest|jest)\b/i.test(cmd)) return "테스트 돌리는 중";
      if (/\bbuild\b/i.test(cmd)) return "빌드하는 중";
      return "작업 진행 중";
    }
    case "WebSearch":
    case "WebFetch":
      return "자료 찾아보는 중";
    case "Agent":
    case "Task":
      return "팀에 일 나눠 주는 중";
    case "SendMessage":
      return "팀원에게 전달하는 중";
    case "TodoWrite":
      return "계획 세우는 중";
    default:
      return "작업 진행 중";
  }
}

export const WAITING_ACTIVITY = "허락을 기다리는 중";
export const THINKING_ACTIVITY = "생각 정리하는 중";

/** `Agent` 호출의 description("역할 이름: 할 일")과 subagent_type에서 역할·제목·권한 등급을 뽑는다 */
export function parseAgentCall(input: Record<string, unknown>): { role: string; title: string; access: TeamAccess } {
  const description = String(input.description ?? "").trim();
  const type = String(input.subagent_type ?? "").trim();
  const access: TeamAccess = type === "reviewer" ? "reviewer" : "member";
  const colon = description.search(/[:：]/);
  if (colon > 0) {
    return { role: description.slice(0, colon).trim(), title: description.slice(colon + 1).trim(), access };
  }
  return { role: type || description || "팀원", title: description, access };
}

/** Agent 도구 결과에서 팀원 식별자(agentId)를 뽑는다 — user 이벤트의 tool_use_result 또는 결과 글 */
function extractAgentId(result: unknown, text: string): string | undefined {
  if (result && typeof result === "object" && typeof (result as { agentId?: unknown }).agentId === "string") {
    return (result as { agentId: string }).agentId;
  }
  const m = /agentId:\s*([A-Za-z0-9_-]+)/.exec(text);
  return m ? m[1] : undefined;
}

export interface TeamToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** 이 도구를 부른 팀원(없으면 총괄) — 스트림의 parent_tool_use_id */
  parent?: string | null;
}

export interface TeamToolResult {
  toolUseId: string;
  text: string;
  isError: boolean;
  parent?: string | null;
  /** user 이벤트의 tool_use_result (agentId 등) */
  extra?: unknown;
}

/** 앞선 실행에서 이미 만든 팀원 — 이번 실행(전달 턴)에서 깨우는 팀원을 이어서 추적하는 데 쓴다 */
export interface TeamSeed {
  /** 처음 `Agent`를 부른 tool_use id (재개돼도 이 id로 이벤트가 온다) */
  id: string;
  role: string;
  access: TeamAccess;
  title: string;
  agentId: string;
}

/** 앞선 실행(다른 프로세스 포함)에서 만들어 이번 실행이 아직 모르는 팀원 — 이 agentId로 SendMessage를 보내면 새 항목(박스)을 만든다 */
export interface TeamKnown {
  /** 스레드 이름 (번호 포함) */
  name: string;
  access: TeamAccess;
  model?: string;
  /** 처음 `Agent`를 부른 tool_use id (스레드에 저장된 값) */
  toolUseId?: string;
}

/** 프로젝트 폴더 아래 경로면 상대 경로로 (구분자는 슬래시로 통일) */
function relativePath(path: string, root: string): string {
  const p = path.replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return r && p.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? p.slice(r.length + 1) : p;
}

export function createTeamTracker(seeds: TeamSeed[] = [], root = "", known: Record<string, TeamKnown> = {}) {
  const members: TeamMember[] = seeds.map((s) => ({ ...s, state: "idle" as TeamState, files: [], toolCount: 0 }));
  /** 도구 id → 부른 팀원 id (허락 대기 요청이 어느 팀원 것인지 찾을 때 쓴다) */
  const owner = new Map<string, string>();
  /** 알림(task_notification)이 와야 끝나는 팀원 — 백그라운드로 부른 팀원과 SendMessage로 깨운 팀원 */
  const background = new Set<string>();
  /** SendMessage 도구 id → 다시 부른 호출(항목) id */
  const sends = new Map<string, string>();
  /** 처음 Agent id → 그 팀원의 가장 최근 호출(항목) id. 재개된 팀원의 이벤트는 처음 id로 오므로 가장 최근 항목으로 보낸다 */
  const latest = new Map<string, string>();
  let leadModel: string | undefined;

  const byId = (id: string | null | undefined) => (id ? members.find((m) => m.id === id) : undefined);
  /** agentId로 팀원 찾기 — 다시 부른 항목이 있으면 가장 최근 항목 */
  const byAgentId = (agentId: unknown) => (typeof agentId === "string" ? [...members].reverse().find((m) => m.agentId === agentId) : undefined);
  /** 팀원 이벤트의 parent_tool_use_id(처음 Agent id)가 가리키는 팀원의 가장 최근 항목 */
  const byParent = (id: string | null | undefined) => {
    const m = byId(id);
    if (m) return byId(latest.get(m.of ?? m.id)) ?? m;
    return id ? byId(latest.get(id)) : undefined; // 앞선 실행의 팀원을 다시 부른 경우: 이벤트가 처음 Agent id로 온다
  };

  function touch(member: TeamMember | undefined, activity?: string) {
    if (!member) return;
    if (member.state === "waking" || member.state === "idle" || member.state === "waiting") member.state = "working";
    if (activity) member.activity = activity;
  }

  /** 일을 시작·끝낸 시각을 기록한다 (상태가 바뀔 수 있는 호출 끝에서 부른다) */
  function stamp() {
    const now = new Date().toISOString();
    for (const m of members) {
      if (m.state !== "idle") m.startedAt ??= now;
      if (m.state === "done" || m.state === "error" || m.state === "stopped") m.endedAt ??= now;
      else if (m.endedAt) delete m.endedAt; // 다시 깨어난 팀원
    }
  }

  /** 일하는 중인 항목을 stopped로 닫는다 (알림을 더 기다리지 않는다) */
  function stop(member: TeamMember) {
    background.delete(member.id);
    member.state = "stopped";
    member.activity = undefined;
  }

  /** TaskStop의 대상 표기(id·agentId·이름·역할 이름)로 팀원의 가장 최근 항목 찾기 */
  function byRef(ref: unknown): TeamMember | undefined {
    if (typeof ref !== "string" || !ref) return undefined;
    const hit = byId(ref);
    if (hit) return byId(latest.get(hit.of ?? hit.id)) ?? hit;
    const agent = byAgentId(ref);
    if (agent) return agent;
    const names = numberRoles(members);
    for (let i = members.length - 1; i >= 0; i--) {
      if (names[i] === ref || members[i].name === ref || members[i].role === ref) return byId(latest.get(members[i].of ?? members[i].id)) ?? members[i];
    }
    return undefined;
  }

  const api = {
    toolUse(use: TeamToolUse): void {
      const parent = byParent(use.parent);
      if (use.name === "TaskStop" && !parent) {
        // 총괄이 팀원을 직접 세웠다 (task_id 또는 옛 이름 shell_id가 팀원 id·이름)
        const target = byRef(use.input.task_id ?? use.input.shell_id);
        if (target && isRunning(target.state)) stop(target);
        return;
      }
      if (use.name === "Agent" || use.name === "Task") {
        if (parent) return; // 서브의 서브는 막혀 있다 — 들어와도 무시
        const call = parseAgentCall(use.input);
        latest.set(use.id, use.id);
        members.push({ id: use.id, ...call, state: "working", activity: "일 시작하는 중", files: [], toolCount: 0, mission: String(use.input.prompt ?? "").slice(0, 8000) || undefined });
        if (use.input.run_in_background === true) background.add(use.id);
        return;
      }
      if (use.name === "SendMessage" && !parent) {
        const target = byAgentId(use.input.to);
        const old = !target && typeof use.input.to === "string" ? known[use.input.to] : undefined;
        if (target || old) {
          // 다시 부를 때마다 새 항목(박스)을 만든다 — 같은 팀원(of)이고 제목은 SendMessage의 summary
          const root = target ? (target.of ?? target.id) : (old?.toolUseId ?? `known:${String(use.input.to)}`);
          const summary = String(use.input.summary ?? "").trim();
          const role = target ? target.role : (old?.name ?? "").replace(/ \d+$/, "");
          // 아직 일하는 팀원에게 새 지시를 보내면(방향 전환) 앞 박스는 새 지시로 바뀐 것이라 stopped로 닫고, 새 박스가 그대로 이어받는다
          const replaced = target && isRunning(target.state) ? target : undefined;
          if (replaced) stop(replaced);
          members.push({
            id: use.id,
            ...(replaced ? { replaces: replaced.id } : {}),
            of: root,
            ...(target ? (target.name ? { name: target.name } : {}) : { name: old?.name }),
            role,
            access: target ? target.access : (old?.access ?? "member"),
            title: summary || `${target?.title || old?.name || role} (이어서)`,
            state: "waking",
            activity: "깨우는 중",
            model: target ? target.model : old?.model,
            agentId: target ? target.agentId : String(use.input.to),
            files: [],
            toolCount: 0,
            mission: String(use.input.message ?? "").slice(0, 8000) || undefined,
          });
          latest.set(root, use.id);
          background.add(use.id);
          sends.set(use.id, use.id);
        }
        return;
      }
      if (!parent) return;
      owner.set(use.id, parent.id);
      parent.toolCount += 1;
      touch(parent, friendlyActivity(use.name, use.input));
      if (use.name === "Edit" || use.name === "MultiEdit" || use.name === "Write") {
        const file = relativePath(String(use.input.file_path ?? ""), root);
        if (file && !parent.files.includes(file) && parent.files.length < MAX_FILES) parent.files.push(file);
      }
    },

    toolResult(res: TeamToolResult): void {
      const sent = byId(sends.get(res.toolUseId));
      if (sent) {
        // SendMessage는 "재개 중"만 바로 돌려준다 — 팀원의 답은 나중에 task_notification으로 온다
        if (res.isError && sent.state !== "stopped") {
          background.delete(sent.id);
          sent.state = "error";
          sent.activity = undefined;
        }
        return;
      }
      const member = byId(res.toolUseId);
      if (!member) {
        // 팀원 내부 도구의 결과 — 허락을 기다리던 팀원이면 다시 작업 중으로
        const inner = byId(owner.get(res.toolUseId));
        if (inner && inner.state === "waiting") touch(inner, "작업 진행 중");
        return;
      }
      const agentId = extractAgentId(res.extra, res.text);
      if (agentId) member.agentId = agentId;
      if (member.state === "stopped") return; // 이미 멈춘 호출은 늦게 온 결과로 되살리지 않는다
      if (background.has(member.id) && !res.isError) return; // 백그라운드 팀원은 알림이 올 때 끝난다
      member.state = res.isError ? "error" : "done";
      member.activity = undefined;
      const report = res.text.replace(/agentId:[\s\S]*$/, "").trim();
      if (report) member.report = report;
    },

    /** system/task_notification — 백그라운드 팀원의 끝남 */
    taskNotification(toolUseId: unknown, status: unknown, summary?: unknown, taskId?: unknown): void {
      let member = (typeof toolUseId === "string" ? byId(toolUseId) : undefined) ?? byAgentId(taskId);
      if (!member) return;
      // 알림이 처음 Agent id로 와도 다시 부른 항목이 알림을 기다리는 중이면 그 항목의 끝남이다
      const again = byId(latest.get(member.of ?? member.id));
      if (again && again !== member && background.has(again.id) && !background.has(member.id)) member = again;
      background.delete(member.id);
      if (member.state !== "stopped") {
        // completed=끝남, running=계속 일함, failed=실패, 그 밖(killed·stopped·cancelled 등 끝내지 못하고 멈춤)=stopped
        member.state = status === "completed" ? "done" : status === "running" ? "working" : status === "failed" || status === "error" ? "error" : "stopped";
        member.activity = undefined;
      }
      if (typeof summary === "string" && summary.trim()) member.report = summary.trim();
    },

    /** assistant 이벤트의 모델 ID */
    model(parent: string | null | undefined, model: unknown): void {
      if (typeof model !== "string" || !model) return;
      const member = byParent(parent);
      if (member) {
        member.model = model;
        touch(member);
      } else if (!parent) leadModel = model;
    },

    /** 팀원이 글만 쓰는 중 */
    thinking(parent: string | null | undefined): void {
      const member = byParent(parent);
      if (member && member.state !== "done" && member.state !== "error" && member.state !== "stopped") touch(member, THINKING_ACTIVITY);
    },

    /** 허락 요청이 어느 팀원의 도구 때문인지 찾아 허락 대기로 바꾼다. 팀원 것이 아니면 false(총괄 카드에 표시) */
    permission(toolUseId: unknown): boolean {
      const id = typeof toolUseId === "string" ? owner.get(toolUseId) : undefined;
      const member = byId(id);
      if (!member) return false;
      if (member.state === "stopped") return true; // 멈춘 호출의 늦은 요청은 상태를 되살리지 않는다
      member.state = "waiting";
      member.activity = WAITING_ACTIVITY;
      return true;
    },

    /**
     * 결과(result) 이벤트나 프로세스 종료 때 아직 일하는 팀원을 정리한다.
     * 알림을 기다리는 팀원은 첫 result 뒤에도 일하므로 final(프로세스가 끝남)일 때만 정리한다.
     */
    finish(failed: boolean, final = false): void {
      for (const m of members) {
        if (m.state === "done" || m.state === "error" || m.state === "stopped") continue;
        if (!final && background.has(m.id)) continue;
        // 프로세스가 끝났는데 완료를 못 받은 호출은 멈춘 것이다 (일하지 않은 대기 팀원은 전처럼 끝남으로)
        m.state = final && isRunning(m.state) ? "stopped" : failed ? "error" : "done";
        m.activity = undefined;
        background.delete(m.id);
      }
    },

    leadModel: () => leadModel,
    /** 이 id의 항목(호출)이 있는지 — Agent·SendMessage가 새 박스를 만들었는지 확인할 때 */
    has: (id: string): boolean => !!byId(id),
    /** 팀원 이벤트의 처음 Agent id → 그 팀원의 가장 최근 항목 id (다시 부르지 않았으면 그대로) */
    entryOf: (id: string): string => byParent(id)?.id ?? id,
    /** 도구 id를 부른 팀원의 역할 이름 (팀원 것이 아니면 undefined) */
    ownerRole: (toolUseId: unknown): string | undefined => byId(typeof toolUseId === "string" ? owner.get(toolUseId) : undefined)?.role,
    snapshot: (): TeamMember[] => members.map((m) => ({ ...m, files: [...m.files] })),
  };
  // 상태가 바뀔 수 있는 호출마다 시각을 기록한다
  const wrap = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    const result = fn(...args);
    stamp();
    return result;
  };
  return {
    ...api,
    toolUse: wrap(api.toolUse),
    toolResult: wrap(api.toolResult),
    taskNotification: wrap(api.taskNotification),
    model: wrap(api.model),
    thinking: wrap(api.thinking),
    permission: wrap(api.permission),
    finish: wrap(api.finish),
  };
}


const STATE_LABEL: Record<TeamState, string> = {
  idle: "대기",
  waking: "깨우는 중",
  working: "작업 중",
  waiting: "허락 대기",
  done: "완료",
  error: "문제",
  stopped: "중단됨",
};

export function teamStateLabel(state: TeamState): string {
  return STATE_LABEL[state];
}

type Nameable = { role: string; id?: string; of?: string; name?: string };

/**
 * 칩에 보일 이름: 같은 역할이 여럿이면 "개발 담당 2"처럼 번호를 붙인다.
 * 같은 팀원을 다시 부른 항목(of가 같거나 서로의 id)은 한 팀원으로 세어 같은 이름을 쓴다.
 */
export function numberRoles(members: Nameable[]): string[] {
  const keyOf = (m: Nameable, i: number) => m.of ?? m.id ?? `#${i}`;
  const order = new Map<string, string[]>();
  members.forEach((m, i) => {
    if (m.name) return; // 앞선 실행에서 이름이 정해진 팀원
    const keys = order.get(m.role) ?? [];
    const key = keyOf(m, i);
    if (!keys.includes(key)) keys.push(key);
    order.set(m.role, keys);
  });
  return members.map((m, i) => {
    if (m.name) return m.name;
    const keys = order.get(m.role) ?? [];
    if (keys.length < 2) return m.role;
    const n = keys.indexOf(keyOf(m, i)) + 1;
    return n === 1 ? m.role : `${m.role} ${n}`;
  });
}

/** 칩·팀원 열에 쓸 팀원 목록: 다시 부른 항목은 한 팀원으로 묶고 가장 최근 항목의 상태를 쓴다 (이름은 numberRoles와 같다) */
export function uniqueTeammates<T extends Nameable>(members: T[]): { member: T; name: string }[] {
  const names = numberRoles(members);
  const out = new Map<string, { member: T; name: string }>();
  members.forEach((m, i) => out.set(names[i], { member: m, name: names[i] }));
  return [...out.values()];
}
