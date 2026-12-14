import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemberAppearance, MemberAuthor } from "../imports/contracts/web";

export const memberPrincipalPattern = /^[0-9a-f]{64}$/;
export const memberColorPattern = /^#[0-9a-f]{6}$/i;
const memberNamePattern = /^[A-Za-z0-9_.@-]{1,64}$/;

function privateObject(path: string): Record<string, unknown> {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 128 * 1024) throw new Error("invalid member appearance file");
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid member appearance file");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// A local migration may attach independently verified historical input IDs.
// Live browser calls have no endpoint for creating these links.
export function readLegacyMemberAuthors(state: string, thread: string): MemberAppearance["legacy"] {
  const rows = privateObject(join(state, "member-legacy", thread + ".json"));
  return Object.fromEntries(Object.entries(rows).flatMap(([item, row]) => {
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(item) || !row || typeof row !== "object") return [];
    const { id, name } = row as MemberAuthor;
    return typeof id === "string" && memberPrincipalPattern.test(id) && typeof name === "string" &&
      memberNamePattern.test(name) && createHash("sha256").update(name.toLowerCase()).digest("hex") === id
      ? [[item, { id, name }]] : [];
  }));
}

export function isMemberParticipant(state: string, thread: string, member: string, legacy: MemberAppearance["legacy"]) {
  if (!memberPrincipalPattern.test(member)) return false;
  if (Object.values(legacy).some(author => author.id === member)) return true;
  try {
    const stat = lstatSync(join(state, "member-participants", thread, member));
    return stat.isFile() && (stat.mode & 0o077) === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function readMemberColors(state: string, thread: string, legacy: MemberAppearance["legacy"]): MemberAppearance["colors"] {
  const colors = privateObject(join(state, "member-colors.json"));
  return Object.fromEntries(Object.entries(colors).flatMap(([member, color]) =>
    typeof color === "string" && memberColorPattern.test(color) && isMemberParticipant(state, thread, member, legacy) ? [[member, color]] : []));
}

export function saveMemberColor(state: string, member: string, color: string) {
  const filename = join(state, "member-colors.json");
  const updated = { ...privateObject(filename), [member]: color.toLowerCase() };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const staged = join(state, randomUUID() + ".next");
  try {
    writeFileSync(staged, JSON.stringify(updated), { flag: "wx", mode: 0o600, flush: true });
    renameSync(staged, filename);
  } finally { rmSync(staged, { force: true }); }
}
