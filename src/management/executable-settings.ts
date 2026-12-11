import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const settings = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  configFile: z.string().trim().min(1),
  dataDirectory: z.string().trim().min(1),
  credentialsFile: z.string().trim().min(1)
});

export async function executableSettings(path: string) {
  const parsed = settings.parse(JSON.parse(await readFile(path, "utf8")));
  const directory = dirname(resolve(path));
  return {
    port: parsed.port,
    configFile: resolve(directory, parsed.configFile),
    dataDirectory: resolve(directory, parsed.dataDirectory),
    credentialsFile: resolve(directory, parsed.credentialsFile)
  };
}

const reservedCredentialNames = new Set([
  "APPDATA", "COMSPEC", "LOCALCONTAINERMANAGEMENT__CREDENTIALS", "LOCALCONTAINERMANAGEMENT__ERROR",
  "LOCALCONTAINERMANAGEMENT__LAUNCHURL", "HOMEDRIVE", "HOMEPATH",
  "LOCALAPPDATA", "MANAGEMENT__CONFIG", "MANAGEMENT__DIRECTORY", "MANAGEMENT__IDLETIMEOUTMS", "MANAGEMENT__PORT",
  "NODE_OPTIONS", "NODE_PATH", "PATH", "PATHEXT", "PROGRAMDATA", "SYSTEMROOT", "TEMP",
  "TMP", "USERPROFILE", "WINDIR"
]);
const credentialName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((name) => !reservedCredentialNames.has(name.toUpperCase()));

export const credentials = z.array(z.strictObject({
  name: credentialName,
  value: z.string().refine((value) => value.trim().length > 0)
})).min(1).max(64)
  .refine((values) => new Set(values.map((value) => value.name.toUpperCase())).size === values.length,
    "Credential environment-variable names must be unique.")
  .refine((values) => {
    const key = values.find((value) => value.name === "Management__ApiKey")?.value;
    return key !== undefined && key.trim().length >= 32;
  }, "Credentials must include a Management__ApiKey of at least 32 non-blank characters.");
