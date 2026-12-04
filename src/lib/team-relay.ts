// 팀원에게 직접 보낸 말을 전달하는 턴: 앱이 사용자 말 앞에 숨은 지시문을 붙여 총괄(싼 모델)에게 "전달만" 시킨다.
// 총괄은 SendMessage로 팀원을 깨우고(재개), 안 되면 같은 역할로 새로 부른다. (순수 함수 — node로 직접 테스트 가능)

export interface RelayInput {
  role: string;
  /** 깨울 팀원의 식별자. 없으면(깨울 수 없음) 처음부터 새로 부른다 */
  agentId?: string;
  /** 팀 명단의 역할 지침 */
  guide?: string;
  /** 스레드 최근 대화 (새로 부를 때만 넘긴다. 깨울 때(agentId 있음)는 비워 둔다 — 팀원이 이미 기억한다) */
  context: string;
  message: string;
}

const attr = (text: string) => text.replace(/"/g, "'");

/** 전달 턴 지시문. 사용자 말(<msg>)은 원문 그대로 둔다 */
export function buildRelayPrompt(input: RelayInput): string {
  const { role, agentId, guide, context, message } = input;
  const respawn = `Agent(subagent_type="member", description="${attr(role)}: 사용자 요청 이어받기")로 새로 부릅니다(description은 그대로 둡니다). 프롬프트는 "당신은 ${attr(role)} 팀원입니다.${guide ? ` 마지막 작업: ${guide}.` : ""}" + ${context || !agentId ? "<context> + " : ""}사용자 말(<msg>)이고, 끝에 "사용자가 당신에게 직접 말하고 있습니다."를 붙입니다`;
  const steps = agentId
    ? [
        '1. SendMessage 도구가 없으면 ToolSearch("select:SendMessage")로 불러옵니다.',
        `2. SendMessage(to="${agentId}", message=<msg> 원문 그대로)를 보냅니다. 고치거나 요약하거나 덧붙이지 않고, 끝에 "사용자가 당신에게 직접 말하고 있습니다." 한 줄만 붙입니다.`,
        `3. 실패하면 ${respawn}.`,
      ]
    : [`1. 이 팀원은 이어서 시킬 수 없으므로 ${respawn}.`];
  steps.push(`${steps.length + 1}. 끝나면 팀원의 답을 다시 쓰지 말고 "전달함" 또는 "새로 부름: <한 줄 이유>"만 씁니다. 직접 작업하거나 문서를 고치지 않습니다. 팀원에 대한 AIWorkspace 검사 결과는 무시하고 다시 지시하지 않습니다. 팀원 완료 알림(task_notification)으로 턴을 다시 받아도 답을 요약하거나 되풀이하지 말고 "전달함" 한 단어만 쓰고 멈춥니다.`);
  return [
    `<aiws-relay to="${agentId ?? ""}" role="${attr(role)}">`,
    "사용자가 이 팀원에게 직접 보낸 말입니다. 당신은 전달만 합니다.",
    ...steps,
    ...(agentId && !context ? [] : [`<context>${context || "(없음)"}</context>`]),
    `<msg>${message}</msg>`,
    "</aiws-relay>",
  ].join("\n");
}

export type RelayOutcome = { kind: "relayed" } | { kind: "respawned"; reason: string } | { kind: "failed" };

/**
 * 전달 턴 총괄 글에서 결과 표지를 읽는다. "새로 부름"이 있으면 새로 부른 것, "전달함"이 있으면 깨운 것.
 * 표지가 없으면 실패로 본다. 깨우지 않고 처음부터 새로 부르는 경우(wokeFirst=false)는 "전달함"만 써도 새로 부른 것이다.
 */
export function parseRelayResult(text: string, wokeFirst = true): RelayOutcome {
  const respawn = /(?:새로\s*부름|Respawned)\s*[:：]?\s*([^\n]*)/i.exec(text);
  if (respawn) return { kind: "respawned", reason: respawn[1].trim() };
  if (/전달함|\bRelayed\b/i.test(text)) return wokeFirst ? { kind: "relayed" } : { kind: "respawned", reason: "이어갈 수 있는 대화가 없습니다" };
  return { kind: "failed" };
}
