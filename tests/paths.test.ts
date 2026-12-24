import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { configFile, configPaths, stateDir } from "../src/paths.ts";

const saved = { ...process.env };
after(() => {
  process.env = saved;
});

test("a relative XDG directory is ignored, because it would be in the workspace", () => {
  delete process.env.ESTAFETA_CONFIG;
  for (const value of [".config", "./x", "../x", ""]) {
    process.env.XDG_CONFIG_HOME = value;
    process.env.XDG_STATE_HOME = value;
    const config = join(homedir(), ".config", "estafeta");
    assert.equal(configFile(), join(config, "profiles.toml"), value);
    assert.ok(configPaths().includes(config), value);
    assert.equal(stateDir(), join(homedir(), ".local/state/estafeta"), value);
  }
  process.env.XDG_CONFIG_HOME = "/config";
  process.env.XDG_STATE_HOME = "/state";
  assert.equal(configFile(), "/config/estafeta/profiles.toml");
  assert.equal(stateDir(), "/state/estafeta");
});
