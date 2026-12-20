import { readFileSync } from "node:fs";

export function procIdentity(pid: number): { alive: false } | { alive: true; startTime: string } {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return { alive: false };
  }
  const commEnd = stat.lastIndexOf(")");
  if (commEnd === -1) {
    return { alive: false };
  }
  const fields = stat.slice(commEnd + 2).split(" ");
  const startTime = fields[19];
  if (startTime === undefined) {
    return { alive: false };
  }
  return { alive: true, startTime };
}

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}
