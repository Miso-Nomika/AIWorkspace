// 팀원에게 직접 보낸 말을 전달하는 턴: 앱이 사용자 말 앞에 숨은 지시문을 붙여 총괄(싼 모델)에게 "전달만" 시킨다.
// 총괄은 SendMessage로 팀원을 깨우고(재개), 안 되면 같은 역할로 새로 부른다. (순수 함수 — node로 직접 테스트 가능)

import type { TeamAccess } from "./team-status.ts";

export interface RelayInput {
  role: string;
  access: TeamAccess;
  /** 깨울 팀원의 식별자. 없으면(깨울 수 없음) 처음부터 새로 부른다 */
  agentId?: string;
  /** 팀 명단의 역할 지침 */
  guide?: string;
  /** 스레드 최근 대화 (새로 부를 때 넘긴다) */
  context: string;
  message: string;
}

const attr = (text: string) => text.replace(/"/g, "'");

/** 전달 턴 지시문. 사용자 말(<msg>)은 원문 그대로 둔다 */
export function buildRelayPrompt(input: RelayInput): string {
  const { role, access, agentId, guide, context, message } = input;
  const respawn = `call it anew with Agent(subagent_type="${access}", description="${attr(role)}: 사용자 요청 이어받기") (keep this Korean description as is), with the prompt "Role: ${attr(role)}.${guide ? ` ${guide}` : ""}" + <context> + the user's words (<msg>), and add "The user is speaking to you directly; answer in the user's language."`;
  const steps = agentId
    ? [
        '1. If the SendMessage tool is not available, load it with ToolSearch("select:SendMessage").',
        `2. Send SendMessage(to="${agentId}", message=<msg> verbatim). Do not edit, summarize or add anything. Append one line: "The user is speaking to you directly; answer in the user's language."`,
        `3. If it fails, ${respawn}.`,
      ]
    : [`1. This teammate cannot be continued, so ${respawn}.`];
  steps.push(`${steps.length + 1}. When done, do not rewrite the teammate's answer; write only "Relayed" or "Respawned: <one-line reason>". Do not work or edit documents yourself. Even if a teammate completion notice (task_notification) gives you another turn, do not summarize or restate the answer; write the single word 'Relayed' and stop.`);
  return [
    `<aiws-relay to="${agentId ?? ""}" role="${attr(role)}" access="${access}">`,
    "This is a message the user sent directly to this teammate. You only relay it.",
    ...steps,
    `<context>${context || "(none)"}</context>`,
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
