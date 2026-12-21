// Private input for one command (happy-cli-go `secret_input.go`): the agent's
// `run_with_secret` tool parks a request in agentState.requests. The card
// shows the exact command; the typed values go back on the session RPC only,
// never into a message, a draft or storage. The agent gets scrubbed output.

export const SECRET_TOOL = "run_with_secret";
export const SECRET_RESPOND_METHOD = "secret-input-respond";

export interface SecretField {
  name: string;
  label: string;
  /** Shown while typing (a username). */
  visible: boolean;
}

export interface SecretRequest {
  command: string;
  cwd: string;
  /** Runs on a terminal; the values answer its prompts. */
  tty: boolean;
  /** The agent's own words, so never presented as Happy's. */
  reason: string;
  fields: SecretField[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** undefined when this build can't answer the request: a newer CLI may speak
 * another method, and an approval must show everything it approves. */
export function secretRequestOf(input: unknown): SecretRequest | undefined {
  if (!isObj(input) || input.method !== SECRET_RESPOND_METHOD || !str(input.command).trim() || !Array.isArray(input.fields)) return undefined;
  const fields = input.fields.map((f): SecretField | undefined => {
    const name = isObj(f) ? str(f.name) : "";
    return isObj(f) && name ? { name, label: str(f.label).trim() || name, visible: f.visible === true } : undefined;
  });
  if (!fields.length || !fields.every((f) => f !== undefined)) return undefined;
  return { command: str(input.command), cwd: str(input.cwd), tty: input.tty === true, reason: str(input.reason).trim(), fields };
}

/** Tells an agent whose turn already ended that the answer is in. */
export const secretNudge = (id: string): string => `I entered the private input you asked for (request_id \`${id}\`).`;

export function parseSecretResponse(res: unknown): { waiting: boolean } {
  if (!isObj(res) || res.success !== true) throw new Error((isObj(res) && str(res.error)) || "The session did not accept the input");
  return { waiting: res.waiting === true };
}
