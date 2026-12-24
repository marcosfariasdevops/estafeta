import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { parse } from "smol-toml";
import type { EstimatorMap, TokenizerName } from "../generated/schemas.ts";
import { check, InputError } from "../validation.ts";

/** Counts the tokens of a text as a model would, about. */
export interface Estimator {
  /** Its tokenizer with its version and factor, for the trace. */
  name: string;
  count(text: string): number;
  /** The same, but timers and events can run between the pieces of a long text. */
  countInSteps(text: string): Promise<number>;
}

interface Tokenizer {
  version: string;
  count(text: string): number;
}

const root = new URL("../../", import.meta.url);

/** Loaded on first use: each one takes about 70 MB and 0.2 s. */
const tokenizers: Record<TokenizerName, () => Promise<Tokenizer>> = {
  async o200k_base() {
    const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
    // the name of a special token in a text is only text
    const options = { disallowedSpecial: new Set<string>() };
    return {
      version: "gpt-tokenizer 4.1.2",
      count: (text) => countTokens(text, options),
    };
  },
  async deepseek() {
    const { Tokenizer } = await import("@huggingface/tokenizers");
    const read = (file: string) =>
      readFileSync(
        new URL(`tokenizers/deepseek-v4.1-flash-1214/${file}`, root),
      );
    const tokenizer = new Tokenizer(
      JSON.parse(gunzipSync(read("tokenizer.json.gz")).toString()),
      JSON.parse(read("tokenizer_config.json").toString()),
    );
    return {
      version: "v4.1-flash-1214",
      count: (text) => {
        // a full cache makes it many times slower
        const model = tokenizer.model as { clear_cache?(): void } | null;
        model?.clear_cache?.();
        return tokenizer.encode(text, { add_special_tokens: false }).ids.length;
      },
    };
  },
  async characters() {
    return { version: "1", count: (text) => [...text].length };
  },
};
const loaded = new Map<TokenizerName, Promise<Tokenizer>>();

let map: EstimatorMap | undefined;
function loadMap(): EstimatorMap {
  if (map) return map;
  const file = new URL("pricing/estimators.toml", root);
  const value: unknown = structuredClone(parse(readFileSync(file, "utf8")));
  const problems = check("estimators", value, { trusted: true });
  if (problems.length) throw new InputError("estimators", problems);
  map = value as EstimatorMap;
  return map;
}

/** The estimator of a model. It works offline. */
export async function estimatorFor(model: string): Promise<Estimator> {
  const id = model.slice(model.lastIndexOf("/") + 1);
  const entry = loadMap().estimators.find(({ prefixes }) =>
    prefixes.some((prefix) => id.startsWith(prefix)),
  );
  if (!entry) throw new Error("the last estimator must match every model");
  const { tokenizer, factor = 1 } = entry;
  let loading = loaded.get(tokenizer);
  if (!loading) {
    loading = tokenizers[tokenizer]();
    loaded.set(tokenizer, loading);
    // the next call tries again
    loading.catch(() => loaded.delete(tokenizer));
  }
  const { version, count } = await loading;
  const total = (tokens: number) => Math.round(tokens * factor);
  return {
    name: `${tokenizer} (${version})${factor === 1 ? "" : ` × ${factor}`}`,
    count: (text) => {
      let tokens = 0;
      for (const piece of pieces(text)) tokens += count(piece);
      return total(tokens);
    },
    countInSteps: async (text) => {
      let tokens = 0;
      for (const piece of pieces(text)) {
        await setImmediate();
        tokens += count(piece);
      }
      return total(tokens);
    },
  };
}

/** The text comes from the jail, so what is counted of it has a limit. */
export const maxCounted = 400_000;
const pieceSize = 32_000;

/** Pieces that a tokenizer handles in a short time, cut between words where it can. */
function* pieces(text: string): Generator<string> {
  const end = Math.min(text.length, maxCounted);
  for (let from = 0; from < end; ) {
    let to = Math.min(from + pieceSize, end);
    if (to < end) {
      const space = text.lastIndexOf(" ", to);
      if (space > from) to = space;
    }
    yield text.slice(from, to);
    from = to;
  }
}
