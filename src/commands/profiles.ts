import { loadConfig } from "../config/config.ts";
import { resolveProfile } from "../config/resolve.ts";
import type { ProfileEntry, ProfileList } from "../generated/schemas.ts";
import { configFile } from "../paths.ts";
import { findRepository, refuseSession } from "../policy/privacy.ts";
import { oneLine } from "../validation.ts";

/** Lists the profiles of the user's configuration. Throws an InputError. */
export function listProfiles(cwd = process.cwd()): ProfileList {
  const file = configFile();
  const config = loadConfig(file);
  const repository = findRepository(cwd);
  const profiles = Object.keys(config.profiles ?? {}).map(
    (name): ProfileEntry => {
      const locate = resolveProfile(config, name, "locate");
      const { harness, model, effort, backend } = locate;
      const refusal = refuseSession(config, repository, locate, file);
      return {
        name,
        tiers: Object.entries(config.tiers ?? {})
          .filter(([, target]) => target === name)
          .map(([tier]) => tier),
        harness,
        model,
        ...(effort !== undefined && { effort }),
        backend: backend.name,
        provider: backend.provider,
        billing: backend.billing,
        ...(backend.overflow && { overflow: backend.overflow }),
        needs_authorization: backend.needsAuthorization,
        skills: {
          locate: locate.skills,
          implement: resolveProfile(config, name, "implement").skills,
          review: resolveProfile(config, name, "review").skills,
        },
        mcp: Object.keys(locate.mcp),
        sandbox: config.profiles?.[name]?.sandbox ?? "default",
        fallbacks: locate.fallbacks.map(({ profile }) => profile),
        ...(refusal && { forbidden_here: refusal.rule }),
      };
    },
  );
  return { version: 1, config: file, profiles };
}

/** The list as a table for people. */
export function formatProfiles({ config, profiles }: ProfileList): string {
  if (!profiles.length) return `No profiles in ${oneLine(config)}\n`;
  const rows = profiles.map((profile) => {
    const { locate, implement, review } = profile.skills;
    const skills = new Set(
      [locate, implement, review].flatMap(({ available, active }) => [
        ...active,
        ...available,
      ]),
    );
    const notes = [
      profile.needs_authorization && "needs --allow-metered",
      profile.forbidden_here &&
        `forbidden here by privacy.${profile.forbidden_here}`,
      profile.tiers.length && `tier: ${profile.tiers.join(", ")}`,
      profile.fallbacks.length && `then: ${profile.fallbacks.join(", ")}`,
    ];
    return [
      profile.name,
      profile.harness,
      profile.model,
      profile.backend,
      profile.billing,
      [...skills].join(", ") || "-",
      profile.mcp.join(", ") || "-",
      notes.filter(Boolean).join("; ") || "-",
    ].map(oneLine);
  });
  const table = [
    [
      "PROFILE",
      "HARNESS",
      "MODEL",
      "BACKEND",
      "BILLING",
      "SKILLS",
      "MCP",
      "NOTES",
    ],
    ...rows,
  ];
  const widths = (table[0] ?? []).map((_, i) =>
    Math.max(...table.map((row) => row[i]?.length ?? 0)),
  );
  return table
    .map((row) =>
      `${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ")}`.trimEnd(),
    )
    .map((row) => `${row}\n`)
    .join("");
}
