"use client";

// MCP 연결 시험 상태: 프로젝트 root + 이름별로 메모리에만 둔다 (앱을 다시 켜면 비어도 된다).

import { useSyncExternalStore } from "react";
import { desktop } from "./desktop";

export type McpTestState = { status: "testing" } | { status: "ok"; server: string } | { status: "failed"; error: string; stderr: string };

let states: Record<string, McpTestState> = {};
const listeners = new Set<() => void>();
const keyOf = (root: string, name: string) => `${root}\u0000${name}`;
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const set = (key: string, state: McpTestState) => {
  states = { ...states, [key]: state };
  listeners.forEach((fn) => fn());
};

/** 서버를 시험하고 결과를 상태에 남긴다. 이미 시험 중이면 다시 시작하지 않는다 */
export async function testMcp(root: string, name: string): Promise<void> {
  const key = keyOf(root, name);
  if (states[key]?.status === "testing") return;
  set(key, { status: "testing" });
  try {
    const r = await desktop.mcpTest(name, root);
    set(key, r.ok ? { status: "ok", server: r.server ?? "" } : { status: "failed", error: r.error ?? "BAD_RESPONSE", stderr: r.stderr ?? "" });
  } catch (e) {
    set(key, { status: "failed", error: e instanceof Error ? e.message : String(e ?? "SPAWN_FAILED"), stderr: "" });
  }
}

export function useMcpTests(root: string | null): (name: string) => McpTestState | undefined {
  const snapshot = useSyncExternalStore(subscribe, () => states, () => states);
  return (name) => (root ? snapshot[keyOf(root, name)] : undefined);
}
