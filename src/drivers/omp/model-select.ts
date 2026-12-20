import { VerifyError } from "../../core/errors.ts";

export interface ListedModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinking?: unknown;
}

export interface ModelChoice {
  provider: string;
  id: string;
  thinkingLevel: string;
  source: "option" | "config" | "default";
}

function listedText(listed: ListedModel[]): string {
  return listed.length === 0
    ? "none"
    : listed.map((row) => `${row.provider}/${row.id}`).join(", ");
}

export function selectModel(
  listed: ListedModel[],
  request: { model: string | null; modelSource: "option" | "config" | null; thinking: string },
  ctx: { profileName: string; configPath: string | null },
): ModelChoice {
  if (request.model !== null) {
    const slash = request.model.indexOf("/");
    const provider = slash === -1 ? request.model : request.model.slice(0, slash);
    const id = slash === -1 ? "" : request.model.slice(slash + 1);
    const found = listed.find((row) => row.provider === provider && row.id === id);
    if (found === undefined) {
      throw new VerifyError(
        "precondition",
        `Model ${request.model} is not listed by omp (listed: ${listedText(listed)})`,
        "pick one of the listed models in --model or launch.model",
      );
    }
    return {
      provider: found.provider,
      id: found.id,
      thinkingLevel: request.thinking,
      source: request.modelSource ?? "option",
    };
  }
  const haiku = listed.filter((row) => row.id.toLowerCase().includes("haiku"));
  const anthropic = haiku.filter((row) => row.provider === "anthropic");
  const pool = anthropic.length > 0 ? anthropic : haiku;
  let chosen: ListedModel | undefined;
  for (const row of pool) {
    if (chosen === undefined || row.id > chosen.id) {
      chosen = row;
    }
  }
  if (chosen === undefined) {
    const configPath = ctx.configPath ?? ".omp/skills/verify/config.json";
    throw new VerifyError(
      "precondition",
      `No Claude Haiku model is listed for profile ${ctx.profileName} (listed: ${listedText(listed)})`,
      `omp --profile ${ctx.profileName} login, or set launch.model in ${configPath}`,
    );
  }
  return {
    provider: chosen.provider,
    id: chosen.id,
    thinkingLevel: request.thinking,
    source: "default",
  };
}
