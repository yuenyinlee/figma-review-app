import { ReviewPlatform } from "./claude";
import { fetchRepoFiles } from "./githubRepo";

/**
 * The team's design-system reference, read at runtime from the (private)
 * design-system GitHub repo with a read-only token. Nothing from that repo is
 * stored in this (public) repo.
 *
 * Every review gets the general guidance (cheatsheet, principles, foundations);
 * component specs are added only for the components the reviewed frame
 * actually uses, matched by Figma component set name.
 */

const DEFAULT_REPO = "upward-inc/upward-design-system-test";
const FRESH_MS = 10 * 60_000; // serve from memory this long without re-downloading
const MAX_STALE_MS = 24 * 60 * 60_000; // past this, a failing refresh becomes a review error
const MAX_COMPONENT_CHARS = 80_000;

const GENERAL_FILES = [
  "design/guidelines/cheatsheet.md",
  "design/guidelines/principles.md",
  "design/guidelines/foundations/spacing-grid.md",
  "design/guidelines/foundations/radius-elevation.md",
  "design/guidelines/foundations/typography.md",
  "design/guidelines/foundations/color.md",
];
const WEB_SPEC = /^design\/specs\/web\/components\/[^/]+\/[^/]+\.spec\.json$/;

type Json = Record<string, any>;

interface DesignSystemData {
  general: string;
  /** normalized id / name / Figma component set name -> condensed spec */
  byName: Map<string, { title: string; text: string }>;
  loadedAt: number;
}

function stripFrontmatter(md: string): string {
  return md.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}
function asList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) : [];
}
function oneLine(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}
function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Condenses a component spec to what helps judge a Figma frame: description,
 * Figma component sets, props, constraints, rules, accessibility. Token
 * bindings, node ids and build notes are left out.
 */
function condenseSpec(spec: Json): string {
  const out: string[] = [];
  out.push(`## ${spec.name} (${spec.id}) -- ${spec.type}`);
  if (spec.description) out.push(oneLine(spec.description));

  const sets: Json[] = spec.figma?.componentSets ?? [];
  if (sets.length > 0) {
    out.push(
      "Figma component sets: " +
        sets
          .map((s) =>
            s.when ? `${s.name} (${Object.entries(s.when).map(([k, v]) => `${k}=${v}`).join(", ")})` : s.name
          )
          .join("; ")
    );
  }

  const anatomy = spec.anatomy && typeof spec.anatomy === "object" ? Object.keys(spec.anatomy) : [];
  if (anatomy.length > 0) out.push(`Parts: ${anatomy.join(", ")}`);

  const props: [string, Json][] = Array.isArray(spec.props)
    ? spec.props.map((p: Json) => [p.name, p])
    : Object.entries(spec.props ?? {});
  if (props.length > 0) {
    out.push("Props:");
    for (const [name, p] of props) {
      // Callbacks are code API, not something a Figma frame shows.
      if (p.type === "function") continue;
      const values = Array.isArray(p.values) ? p.values.join(" | ") : p.type;
      const def = p.default !== undefined ? `, default ${JSON.stringify(p.default)}` : "";
      const desc = p.description ? ` -- ${oneLine(p.description)}` : "";
      out.push(`- ${name}: ${values}${def}${desc}`);
    }
  }

  const constraints: Json[] = spec.constraints ?? [];
  if (constraints.length > 0) {
    out.push("Constraints:");
    for (const c of constraints) {
      const when = Object.entries(c.when ?? {})
        .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("/") : v}`)
        .join(", ");
      const gone = [
        ...asList(c.unavailable),
        ...Object.entries(c.unavailableValues ?? {}).map(([k, v]) => `${k}=${asList(v).join("/")}`),
      ].join(", ");
      out.push(`- When ${when}: not available -- ${gone}. ${oneLine(c.reason)}`);
    }
  }

  const states = spec.states && typeof spec.states === "object" ? Object.keys(spec.states) : [];
  if (states.length > 0) out.push(`Runtime states: ${states.join(", ")}`);

  const rules = asList(spec.rules);
  if (rules.length > 0) {
    out.push("Rules:");
    for (const r of rules) out.push(`- ${oneLine(r)}`);
  }

  const a = spec.accessibility;
  if (a) {
    const bits = [a.role && `role ${a.role}`, a.name && `name: ${oneLine(a.name)}`].filter(Boolean);
    const keys = (a.keyboard ?? []).map((k: Json) => `${k.key} -- ${oneLine(k.action)}`);
    if (bits.length > 0) out.push(`Accessibility: ${bits.join("; ")}`);
    if (keys.length > 0) out.push(`Keyboard: ${keys.join("; ")}`);
    for (const n of asList(a.notes)) out.push(`- ${oneLine(n)}`);
  }

  return out.join("\n");
}

async function download(): Promise<DesignSystemData> {
  const token = process.env.GITHUB_DESIGN_SYSTEM_TOKEN;
  if (!token) {
    throw new Error(
      "GITHUB_DESIGN_SYSTEM_TOKEN isn't set, so the design-system specs can't be read. " +
        "Add a read-only GitHub token for the design-system repo to the server's environment."
    );
  }
  const files = await fetchRepoFiles(
    {
      repo: process.env.DESIGN_SYSTEM_REPO || DEFAULT_REPO,
      ref: process.env.DESIGN_SYSTEM_REF || undefined,
      token,
    },
    (p) => GENERAL_FILES.includes(p) || WEB_SPEC.test(p)
  );

  const general = GENERAL_FILES.flatMap((f) => {
    const md = files.get(f);
    return md ? [stripFrontmatter(md)] : [];
  }).join("\n\n---\n\n");
  if (!general) throw new Error("The design-system repo was downloaded but contains none of the expected guideline files.");

  const byName = new Map<string, { title: string; text: string }>();
  for (const [p, raw] of files) {
    if (!WEB_SPEC.test(p)) continue;
    let spec: Json;
    try {
      spec = JSON.parse(raw);
    } catch {
      console.log(`[designSystemReference] skipping unparseable spec ${p}`);
      continue;
    }
    const entry = { title: String(spec.name ?? spec.id ?? p), text: condenseSpec(spec) };
    const names = [spec.id, spec.name, ...(spec.figma?.componentSets ?? []).map((s: Json) => s.name)];
    for (const n of names) if (typeof n === "string" && n) byName.set(normalize(n), entry);
  }
  console.log(`[designSystemReference] loaded ${new Set([...byName.values()]).size} component specs`);
  return { general, byName, loadedAt: Date.now() };
}

let cached: DesignSystemData | undefined;
let inFlight: Promise<DesignSystemData> | undefined;

function refresh(): Promise<DesignSystemData> {
  inFlight ??= download()
    .then((data) => {
      cached = data;
      return data;
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}

async function load(): Promise<DesignSystemData> {
  if (cached) {
    const age = Date.now() - cached.loadedAt;
    if (age < FRESH_MS) return cached;
    if (age < MAX_STALE_MS) {
      // Serve what we have; refresh in the background so a GitHub blip never
      // slows or fails a review.
      refresh().catch((e) => console.log(`[designSystemReference] background refresh failed: ${e}`));
      return cached;
    }
  }
  // Nothing cached, or too old to trust: a failure here is surfaced, which is
  // how an expired token becomes visible rather than silently going stale.
  return refresh();
}

/** Starts the first download at server start so the first review doesn't pay for it. */
export function warmDesignSystemReference(): void {
  if (!process.env.GITHUB_DESIGN_SYSTEM_TOKEN) return;
  refresh().catch((e) => console.log(`[designSystemReference] warm-up failed: ${e}`));
}

/**
 * Returns the design-system reference text for the given platform: the
 * general guidance plus the specs for `usedComponentNames` (Figma component
 * names found in the frame; a variant suffix like " (Size=M)" is ignored).
 */
export async function getDesignSystemReference(
  platform: ReviewPlatform,
  usedComponentNames: string[] = []
): Promise<string | undefined> {
  if (platform !== "web") return undefined; // no mobile specs yet

  const data = await load();

  const matched = new Map<string, string>();
  const unmatched = new Set<string>();
  for (const full of usedComponentNames) {
    const base = full.split(" (")[0].trim();
    const entry = data.byName.get(normalize(base));
    if (entry) matched.set(entry.title, entry.text);
    else if (base) unmatched.add(base);
  }
  if (usedComponentNames.length > 0) {
    console.log(
      `[designSystemReference] matched: ${[...matched.keys()].join(", ") || "(none)"}; ` +
        `no spec for: ${[...unmatched].join(", ") || "(none)"}`
    );
  }

  let components = "";
  for (const text of matched.values()) {
    if (components.length + text.length > MAX_COMPONENT_CHARS) break;
    components += (components ? "\n\n" : "") + text;
  }
  return components ? `${data.general}\n\n---\n\n# Component specs\n\n${components}` : data.general;
}
