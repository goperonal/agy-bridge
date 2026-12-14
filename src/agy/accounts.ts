import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AgyAccountProfile {
  name: string;
  email?: string;
  expectedEmail?: string;
  emailMismatch?: boolean;
  label?: string;
  dirPath: string;
  loggedIn: boolean;
  active: boolean;
}

const LINK_NAME = "antigravity-cli";
const PROFILE_PREFIX = "antigravity-cli-";
const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function readProfileEmail(dirPath: string): string | undefined {
  const tokenFile = path.join(dirPath, "antigravity-oauth-token");
  try {
    if (!fs.existsSync(tokenFile)) return undefined;
    const raw = fs.readFileSync(tokenFile, "utf8").trim();
    if (!raw.startsWith("{")) return undefined;
    const parsed = JSON.parse(raw) as { id_token_email?: unknown };
    if (typeof parsed.id_token_email !== "string") return undefined;
    const email = parsed.id_token_email.trim();
    return email || undefined;
  } catch {
    return undefined;
  }
}

function readProfileLabel(dirPath: string): string | undefined {
  const labelFile = path.join(dirPath, ".label");
  try {
    if (!fs.existsSync(labelFile)) return undefined;
    const raw = fs.readFileSync(labelFile, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    if (!raw) return undefined;
    return raw.slice(0, 40);
  } catch {
    return undefined;
  }
}

function readExpectedEmail(dirPath: string): string | undefined {
  const file = path.join(dirPath, ".expected_email");
  try {
    if (!fs.existsSync(file)) return undefined;
    const raw = fs.readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function hasEmailMismatch(email?: string, expectedEmail?: string): boolean {
  if (!email || !expectedEmail) return false;
  return email.toLowerCase() !== expectedEmail.toLowerCase();
}

/**
 * Stops any stray/sibling `agy` CLI processes (e.g. idle workers from sibling Telegram bridges
 * or background terminal sessions) before moving the global `~/.gemini/antigravity-cli` symlink,
 * preventing an old process from refreshing its cached OAuth token into the newly-selected profile.
 */
export async function stopExternalAgyProcesses(): Promise<void> {
  const uidArgs = typeof process.geteuid === "function" ? ["-u", String(process.geteuid())] : [];
  try {
    execFileSync("pkill", ["-TERM", ...uidArgs, "-x", "agy"], { stdio: "ignore" });
  } catch {
    // exit code 1 means no matching processes — already clean
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, 450));
  try {
    execFileSync("pkill", ["-KILL", ...uidArgs, "-x", "agy"], { stdio: "ignore" });
  } catch {
    // ignore if already exited cleanly
  }
}

function capitalizeProfileName(name: string): string {
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

export function formatAgyAccountDisplay(profile: {
  name: string;
  email?: string;
  emailMismatch?: boolean;
  label?: string;
}): string {
  const base = capitalizeProfileName(profile.name);
  const detail = profile.email || profile.label;
  const mismatchTag = profile.emailMismatch ? " ⚠️MISMATCH" : "";
  return detail ? `${base}(${detail})${mismatchTag}` : `${base}${mismatchTag}`;
}

export function getDefaultGeminiDir(): string {
  return path.join(os.homedir(), ".gemini");
}

export function getActiveAgyAccount(geminiDir = getDefaultGeminiDir()): string | null {
  const linkPath = path.join(geminiDir, LINK_NAME);
  try {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) return null;
    const rawTarget = fs.readlinkSync(linkPath);
    const resolved = path.resolve(geminiDir, rawTarget);
    const base = path.basename(resolved);
    if (base.startsWith(PROFILE_PREFIX)) {
      return base.slice(PROFILE_PREFIX.length);
    }
    return null;
  } catch {
    return null;
  }
}

export function getActiveAgyAccountProfile(
  geminiDir = getDefaultGeminiDir(),
): AgyAccountProfile | null {
  const activeName = getActiveAgyAccount(geminiDir);
  if (!activeName) return null;
  const dirPath = path.join(geminiDir, `${PROFILE_PREFIX}${activeName}`);
  if (!fs.existsSync(dirPath)) return null;
  const email = readProfileEmail(dirPath);
  const expectedEmail = readExpectedEmail(dirPath);
  return {
    name: activeName,
    email,
    expectedEmail,
    emailMismatch: hasEmailMismatch(email, expectedEmail),
    label: readProfileLabel(dirPath),
    dirPath,
    loggedIn: fs.existsSync(path.join(dirPath, "antigravity-oauth-token")),
    active: true,
  };
}

export function listAgyAccounts(geminiDir = getDefaultGeminiDir()): AgyAccountProfile[] {
  if (!fs.existsSync(geminiDir)) return [];
  const activeName = getActiveAgyAccount(geminiDir);
  const profiles: AgyAccountProfile[] = [];

  for (const entry of fs.readdirSync(geminiDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(PROFILE_PREFIX)) continue;
    const name = entry.name.slice(PROFILE_PREFIX.length);
    if (!ACCOUNT_NAME_RE.test(name)) continue;
    const dirPath = path.join(geminiDir, entry.name);
    const loggedIn = fs.existsSync(path.join(dirPath, "antigravity-oauth-token"));
    const email = readProfileEmail(dirPath);
    const expectedEmail = readExpectedEmail(dirPath);
    profiles.push({
      name,
      email,
      expectedEmail,
      emailMismatch: hasEmailMismatch(email, expectedEmail),
      label: readProfileLabel(dirPath),
      dirPath,
      loggedIn,
      active: activeName === name,
    });
  }

  return profiles.sort((a, b) => a.name.localeCompare(b.name));
}

export function switchAgyAccount(
  name: string,
  geminiDir = getDefaultGeminiDir(),
): AgyAccountProfile {
  const clean = name.trim();
  if (!ACCOUNT_NAME_RE.test(clean)) {
    throw new Error(`Nama profil tidak valid: "${clean}"`);
  }

  const targetPath = path.join(geminiDir, `${PROFILE_PREFIX}${clean}`);
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
    throw new Error(`Profil "${clean}" tidak ditemukan (${targetPath}).`);
  }

  const linkPath = path.join(geminiDir, LINK_NAME);
  if (fs.existsSync(linkPath)) {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) {
      throw new Error(
        `${linkPath} bukan symlink. Jalankan migrasi profil terlebih dahulu agar data akun aman.`,
      );
    }
  }

  const tmpLink = path.join(geminiDir, `.${LINK_NAME}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.symlinkSync(targetPath, tmpLink);
    fs.renameSync(tmpLink, linkPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  const email = readProfileEmail(targetPath);
  const expectedEmail = readExpectedEmail(targetPath);
  return {
    name: clean,
    email,
    expectedEmail,
    emailMismatch: hasEmailMismatch(email, expectedEmail),
    label: readProfileLabel(targetPath),
    dirPath: targetPath,
    loggedIn: fs.existsSync(path.join(targetPath, "antigravity-oauth-token")),
    active: true,
  };
}
