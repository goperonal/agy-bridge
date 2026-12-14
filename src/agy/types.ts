export interface AgyUsage {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
}

export interface AgyToolError {
  type?: string;
  message?: string;
}

export interface AgyToolInfo {
  name?: string;
  parameters?: Record<string, unknown>;
  output?: unknown;
  error?: AgyToolError;
}

export interface AgyInitPayload {
  cwd?: string;
  tools?: string[];
  permission_mode?: string;
  model?: string;
  agent?: string;
}

export interface AgyInitEvent {
  event: "init";
  conversation_id?: string;
  init?: AgyInitPayload;
}

export interface AgyStepUpdatePayload {
  conversation_id?: string;
  step_index?: number;
  state?: "ACTIVE" | "DONE" | string;
  step_type?: "user_input" | "agent_response" | "tool" | "checkpoint" | string;
  tool_name?: string;
  text_delta?: string;
  duration_seconds?: number;
  usage?: AgyUsage;
  tool_info?: AgyToolInfo;
  subagent_info?: Record<string, unknown>;
}

export interface AgyStepUpdateEvent {
  event: "step_update";
  step_update?: AgyStepUpdatePayload;
}

export interface AgyResultPayload {
  conversation_id?: string;
  status: "SUCCESS" | "INTERRUPTED" | "ERROR" | "TIMEOUT" | "CANCELLED" | string;
  response: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: AgyUsage;
}

export interface AgyResultEvent {
  event: "result";
  result?: AgyResultPayload;
}

export type AgyStreamEvent = AgyInitEvent | AgyStepUpdateEvent | AgyResultEvent;

export interface AgyUserInputEvent {
  event: "user";
  message: {
    role?: "user";
    content: string | Array<{ type: "text"; text: string }>;
  };
}
