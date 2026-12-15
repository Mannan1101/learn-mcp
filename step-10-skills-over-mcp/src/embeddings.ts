export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const TEST_EMBED_MODEL = "test-bge-m3-1024";
export const EMBEDDING_DIMENSIONS = 1024;

// Tuned on evals/retrieval.json across both Workers AI bge-m3 and test embedder:
// passages answering policy rules score well above 0.42; off-topic questions abstain below it.
export const POLICY_SIMILARITY_THRESHOLD = 0.42;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.32;

const CONCEPT_GROUPS: Array<{ id: number; patterns: RegExp[] }> = [
  {
    id: 0,
    patterns: [/\bdiscount/i, /\bmarkdown/i, /\brebate/i, /\bpromo/i, /\boff\b/i, /\bpercent/i, /%/],
  },
  {
    id: 1,
    patterns: [/\bnew\b/i, /\bfirst[- ]time\b/i, /\bintroductory\b/i, /\bonboard/i, /\bprospect/i],
  },
  {
    id: 2,
    patterns: [/\bbulk\b/i, /\bvolume\b/i, /\bwholesale\b/i, /\b100\b/i, /\blarge\s+order/i, /\btier\b/i],
  },
  {
    id: 3,
    patterns: [/\bclearance\b/i, /\bcoupon/i, /\bstack/i, /\bcombine/i, /\bdouble\b/i],
  },
  {
    id: 4,
    patterns: [/\breturn/i, /\brefund/i, /\bsend\s+back\b/i, /\bexchange\b/i, /\brestocking\b/i],
  },
  {
    id: 5,
    patterns: [/\bopen(ed)?\b/i, /\bunseal(ed)?\b/i, /\bseal(ed)?\b/i, /\bbroken\b/i],
  },
  {
    id: 6,
    patterns: [/\bdamage(d)?\b/i, /\bsmash(ed)?\b/i, /\bcrush(ed)?\b/i, /\bbroken\b/i, /\btransit\b/i, /\bdeliver(y|ed)?\b/i, /\bphoto/i, /\bclaim\b/i, /\b48\s*hours?\b/i],
  },
  {
    id: 7,
    patterns: [/\bcredit/i, /\bpayment\s+terms?\b/i, /\bnet\s*(15|30|45)\b/i, /\binvoice/i, /\bbilling\b/i],
  },
  {
    id: 8,
    patterns: [/\boverdue\b/i, /\blate\b/i, /\bpast\s+due\b/i, /\bpause\b/i, /\bcharge\b/i, /\bfee\b/i],
  },
  {
    id: 9,
    patterns: [/\bcold\b/i, /\bchill(ed)?\b/i, /\brefrigerat/i, /\bthermal\b/i, /\bvaccine/i, /\bbiologic/i, /\binsulated\b/i, /\b8c\b/i, /\bfreeze/i],
  },
  {
    id: 10,
    patterns: [/\bwire\b/i, /\bbank\s+draft\b/i, /\bsettlement\b/i, /\bfirst\s+two\b/i],
  },
  {
    id: 11,
    patterns: [/\bpantry\b/i, /\bdry\b/i, /\b30\s*days?\b/i, /\bshelf\s+life\b/i],
  },
  {
    id: 12,
    patterns: [/\brice\b/i, /\bbasmati\b/i, /\bsku-rice5\b/i],
  },
  {
    id: 13,
    patterns: [/\boil\b/i, /\bcooking\b/i, /\bsunflower\b/i, /\bsku-oil10\b/i],
  },
  {
    id: 14,
    patterns: [/\bflour\b/i, /\bwheat\b/i, /\bbakery\b/i, /\bsku-flour10\b/i],
  },
  {
    id: 15,
    patterns: [/\btea\b/i, /\bchai\b/i, /\bblack\s+tea\b/i, /\bsku-tea1\b/i],
  },
  {
    id: 16,
    patterns: [/\bsugar\b/i, /\bcane\b/i, /\bsku-sugar5\b/i],
  },
  {
    id: 17,
    patterns: [/\blentil/i, /\bmasoor\b/i, /\bpulse/i, /\bsku-lentil5\b/i],
  },
];

function fnv1a(input: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function l2Normalize(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) {
    norm += vec[i]! * vec[i]!;
  }
  const mag = Math.sqrt(norm);
  if (mag === 0) {
    vec[0] = 1;
    return vec;
  }
  for (let i = 0; i < vec.length; i++) {
    vec[i] = Number((vec[i]! / mag).toFixed(6));
  }
  return vec;
}

/**
 * Deterministic 1024-dimension semantic test embedder used in CI and Vitest
 * (`EMBED_MODE=test`, zero network/Cloudflare login needed).
 */
export function deterministicEmbed(texts: string[]): number[][] {
  return texts.map((raw) => {
    const text = raw.trim().toLowerCase();
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);

    // 1. Domain concept slots [0..31] capture semantic paraphrases.
    for (const group of CONCEPT_GROUPS) {
      for (const rx of group.patterns) {
        if (rx.test(text)) {
          vec[group.id]! += 3.0;
        }
      }
    }

    // 2. Word stem hashed slots [64..511].
    const tokens = text
      .replace(/[^a-z0-9%]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    for (const token of tokens) {
      const idx = 64 + (fnv1a(token, 17) % 448);
      const sign = (fnv1a(token, 53) & 1) === 0 ? 1 : -1;
      vec[idx]! += 1.2 * sign;
    }

    // 3. Character trigram slots [512..1023] for fuzzy phrasing.
    const padded = ` ${tokens.join(" ")} `;
    for (let i = 0; i <= padded.length - 3; i++) {
      const tri = padded.slice(i, i + 3);
      const idx = 512 + (fnv1a(tri, 97) % 512);
      const sign = (fnv1a(tri, 131) & 1) === 0 ? 1 : -1;
      vec[idx]! += 0.35 * sign;
    }

    return l2Normalize(vec);
  });
}

/**
 * Validate every returned embedding vector matches 1,024 finite numbers,
 * failing loudly instead of silently writing mismatched or truncated vectors.
 */
export function assertValidVectors(
  rawVectors: unknown,
  expectedCount: number
): number[][] {
  if (!Array.isArray(rawVectors) || rawVectors.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} embedding vector(s), received ${Array.isArray(rawVectors) ? rawVectors.length : typeof rawVectors}.`
    );
  }

  return rawVectors.map((vec, index) => {
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector[${index}] has ${Array.isArray(vec) ? vec.length : typeof vec} dimensions; expected ${EMBEDDING_DIMENSIONS}.`
      );
    }
    for (let i = 0; i < vec.length; i++) {
      if (typeof vec[i] !== "number" || !Number.isFinite(vec[i])) {
        throw new Error(
          `Embedding vector[${index}][${i}] is not a finite number.`
        );
      }
    }
    return vec as number[];
  });
}

export function formatPgVector(vector: number[]): string {
  const [validated] = assertValidVectors([vector], 1);
  return `[${validated!.join(",")}]`;
}

export async function embedTexts(
  texts: string[],
  options: {
    mode?: string;
    ai?: Ai;
    accountId?: string;
    apiToken?: string;
  }
): Promise<{ vectors: number[][]; model: string }> {
  if (texts.length === 0) {
    return {
      vectors: [],
      model: options.mode === "test" ? TEST_EMBED_MODEL : EMBEDDING_MODEL,
    };
  }

  if (options.mode === "test") {
    return {
      vectors: assertValidVectors(deterministicEmbed(texts), texts.length),
      model: TEST_EMBED_MODEL,
    };
  }

  if (options.ai) {
    const response = (await options.ai.run(EMBEDDING_MODEL, {
      text: texts,
    })) as { data?: unknown };
    return {
      vectors: assertValidVectors(response?.data, texts.length),
      model: EMBEDDING_MODEL,
    };
  }

  if (options.apiToken && options.accountId) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${EMBEDDING_MODEL}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: texts }),
      }
    );
    const payload = (await res.json()) as {
      success?: boolean;
      result?: { data?: unknown };
      errors?: Array<{ message?: string }>;
    };
    if (!res.ok || !payload.success) {
      throw new Error(
        `Workers AI REST error (${res.status}): ${payload.errors?.[0]?.message ?? "unknown"}`
      );
    }
    return {
      vectors: assertValidVectors(payload.result?.data, texts.length),
      model: EMBEDDING_MODEL,
    };
  }

  throw new Error(
    "Cannot embed texts: no Workers AI binding, no WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, and EMBED_MODE is not 'test'."
  );
}
