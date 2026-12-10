import fetch from "node-fetch";

const FIGMA_API_BASE = "https://api.figma.com/v1";

// Figma's image render endpoint can be slow for large/complex pages. Without
// a timeout, a stuck render would hang the request forever with no error.
const REQUEST_TIMEOUT_MS = 45_000;

// Claude allows individual images up to 8000px, but a request bundling many
// images at once (a review's frame plus every design-system reference page)
// is held to a stricter per-image cap of 2000px -- and Claude downsamples
// anything past ~1568px for interpretation anyway, so aiming below that
// costs nothing. We look up each node's real size and pick the largest scale
// that stays safely under the target. We target well under it because
// effects like drop shadows can extend the rendered PNG past the node's
// reported bounding box, and Figma's own pixel rounding can push things over
// a tight target.
const SAFE_TARGET_PX = 1568;
const DEFAULT_SCALE = 2;
// A little margin under the 2000px many-image hard limit, and how many
// times to retry a render that still comes out oversized (effects/rotation
// can make Figma's actual render bigger than the bounding-box estimate
// predicted).
const HARD_CAP_PX = 1900;
const MAX_RENDER_ATTEMPTS = 5;

export interface ImageResult {
  base64: string;
  mediaType: "image/png";
}

function getFigmaToken(): string {
  const token = process.env.FIGMA_TOKEN;
  if (!token) {
    throw new Error("FIGMA_TOKEN is not set in the environment (.env file)");
  }
  return token;
}

/**
 * Token used only to post review comments, so they can appear under a
 * dedicated account (e.g. design@upward.jp) while FIGMA_TOKEN -- which
 * needs a Full or Dev seat, since reads like file/node lookups are heavily
 * rate-limited for View/Collab seats -- does all the reading. Falls back to
 * FIGMA_TOKEN when unset, so a single-token setup keeps working unchanged.
 */
function getFigmaCommentToken(): string {
  return process.env.FIGMA_COMMENT_TOKEN || getFigmaToken();
}

/**
 * Parses a Figma "Copy link to selection" URL into a file key + node ID,
 * e.g. https://www.figma.com/design/ABC123/My-File?node-id=1-23
 *   -> { fileKey: "ABC123", nodeId: "1:23" }
 */
export function parseFigmaLink(link: string): { fileKey: string; nodeId: string } {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error(`"${link}" is not a valid URL`);
  }

  const fileKeyMatch = url.pathname.match(/\/(file|design)\/([a-zA-Z0-9]+)/);
  if (!fileKeyMatch) {
    throw new Error(
      'Could not find a file key in that Figma link. Make sure it looks like ' +
        "https://www.figma.com/design/FILE_KEY/... (copied via \"Copy link to selection\")"
    );
  }
  const fileKey = fileKeyMatch[2];

  const nodeIdParam = url.searchParams.get("node-id");
  if (!nodeIdParam) {
    throw new Error(
      'That Figma link doesn\'t include a node-id. In Figma, right-click the ' +
        'frame and choose "Copy link to selection" rather than just copying the ' +
        "browser URL."
    );
  }
  const nodeId = nodeIdParam.replace("-", ":");

  return { fileKey, nodeId };
}

type FetchResponse = Awaited<ReturnType<typeof fetch>>;

// However long Figma's own Retry-After header asks us to wait, this is a
// live, synchronous, user-facing request -- the reviewer is watching a
// spinner, not a background job. Waiting out a real Retry-After (which can
// legitimately be tens of seconds to minutes under sustained rate limiting)
// makes for a far worse experience than just failing fast with a clear
// error the user can retry a moment later.
const MAX_RETRY_DELAY_MS = 8_000;

/**
 * Figma's API occasionally returns a transient 500 ("Internal error, please
 * try again later"), especially when rendering large/complex nodes, and can
 * also return a 429 when a review's burst of per-node image requests (one
 * design-system reference page at a time) outpaces its rate limit. Retry a
 * few times with capped backoff before giving up -- honors Retry-After's
 * *presence* (a hint this is worth retrying at all) but not its exact
 * duration, since that can be far longer than acceptable for a live request.
 */
async function fetchWithRetry(
  url: string,
  options: Parameters<typeof fetch>[1],
  maxAttempts = 3
): Promise<FetchResponse> {
  let res: FetchResponse;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    res = await fetch(url, options);
    const isRetryable = res.status >= 500 || res.status === 429;
    if (res.ok || !isRetryable || attempt === maxAttempts) {
      return res;
    }
    const delayMs = Math.min(2000 * attempt, MAX_RETRY_DELAY_MS);
    console.log(
      `[figma] got ${res.status} from Figma, retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})`
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return res!;
}

/**
 * Builds the error for a failed Figma API response. For rate limits, also
 * surfaces Figma's own rate-limit headers -- Retry-After says how long until
 * it clears, and X-Figma-Rate-Limit-Type ("low" = a View/Collab seat's very
 * small allowance, "high" = a Full/Dev seat) says whether this is a brief
 * burst or a permanent ceiling on the token's account.
 */
async function figmaError(label: string, res: FetchResponse): Promise<Error> {
  const body = await res.text();
  let message = `${label}: ${res.status} ${body}`;
  if (res.status === 429) {
    const info = ["retry-after", "x-figma-plan-tier", "x-figma-rate-limit-type"]
      .map((h) => (res.headers.get(h) ? `${h}=${res.headers.get(h)}` : null))
      .filter(Boolean)
      .join(", ");
    if (info) message += ` [${info}]`;
  }
  return new Error(message);
}

async function downloadImageBuffer(url: string) {
  const imageRes = await fetch(url, { timeout: REQUEST_TIMEOUT_MS });
  if (!imageRes.ok) {
    throw new Error(`Failed to download rendered image: ${imageRes.status}`);
  }
  return imageRes.buffer();
}

/** Reads width/height straight out of a PNG's IHDR chunk (bytes 16-23). */
function getPngDimensions(buffer: Buffer): { width: number; height: number } {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export async function getNodeDimensions(
  fileKey: string,
  nodeId: string
): Promise<{ width: number; height: number } | null> {
  const token = getFigmaToken();
  const url = `${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(
    nodeId
  )}`;

  const res = await fetchWithRetry(url, {
    headers: { "X-Figma-Token": token },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    throw await figmaError("Figma node lookup failed", res);
  }

  interface NodeBox {
    absoluteBoundingBox?: { x: number; y: number; width: number; height: number };
    children?: NodeBox[];
  }

  const json = (await res.json()) as {
    nodes: Record<string, { document?: NodeBox } | null>;
  };

  const doc = json.nodes[nodeId]?.document;
  if (!doc) return null;

  if (doc.absoluteBoundingBox) {
    return { width: doc.absoluteBoundingBox.width, height: doc.absoluteBoundingBox.height };
  }

  // Pages (CANVAS nodes) have no bounding box of their own -- they're an
  // unbounded surface, not a shape. Derive an effective size instead from
  // the union of their direct children's boxes, so a design-system
  // reference page (rather than a single frame) still gets scaled safely.
  if (doc.children && doc.children.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const child of doc.children) {
      const box = child.absoluteBoundingBox;
      if (!box) continue;
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }
    if (minX !== Infinity) {
      return { width: maxX - minX, height: maxY - minY };
    }
  }

  return null;
}

/**
 * Picks the largest render scale (up to DEFAULT_SCALE) that keeps both
 * image dimensions under Claude's 8000px limit. Falls back to a
 * conservative scale if the node's size can't be determined.
 */
async function computeSafeScale(fileKey: string, nodeId: string): Promise<number> {
  try {
    const dims = await getNodeDimensions(fileKey, nodeId);
    if (!dims || dims.width <= 0 || dims.height <= 0) return 1;

    const largestDimension = Math.max(dims.width, dims.height);
    const safeScale = SAFE_TARGET_PX / largestDimension;
    // No lower floor here: staying under Claude's hard 8000px limit always
    // wins over image quality -- a small/compressed image that succeeds
    // beats a "nicer" one the API just rejects outright.
    const scale = Math.min(DEFAULT_SCALE, safeScale);
    console.log(
      `[figma] node ${nodeId} is ${Math.round(dims.width)}x${Math.round(
        dims.height
      )}px -> using scale ${scale.toFixed(2)}`
    );
    return scale;
  } catch {
    return 1;
  }
}

async function renderNodeUrl(fileKey: string, nodeId: string, scale: number): Promise<string> {
  const token = getFigmaToken();
  const renderUrl = `${FIGMA_API_BASE}/images/${encodeURIComponent(
    fileKey
  )}?ids=${encodeURIComponent(nodeId)}&format=png&scale=${scale}`;

  const renderRes = await fetchWithRetry(renderUrl, {
    headers: { "X-Figma-Token": token },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!renderRes.ok) {
    throw await figmaError("Figma image render request failed", renderRes);
  }

  const renderJson = (await renderRes.json()) as {
    images: Record<string, string | null>;
    err?: string;
  };

  if (renderJson.err) {
    throw new Error(`Figma image render error: ${renderJson.err}`);
  }

  const imageUrl = renderJson.images[nodeId];
  if (!imageUrl) {
    throw new Error(
      `Figma did not return an image for node ${nodeId}. Check the file key and node ID.`
    );
  }

  return imageUrl;
}

/**
 * Renders a node and verifies the *actual* rendered pixel size rather than
 * trusting the bounding-box estimate -- effects (shadows, blurs) or
 * rotation can make Figma's real render bigger than computeSafeScale
 * predicted. Re-renders smaller if still oversized.
 */
async function fetchSingleNodeImage(fileKey: string, nodeId: string): Promise<ImageResult> {
  let scale = await computeSafeScale(fileKey, nodeId);

  for (let attempt = 1; attempt <= MAX_RENDER_ATTEMPTS; attempt++) {
    const imageUrl = await renderNodeUrl(fileKey, nodeId, scale);
    const buffer = await downloadImageBuffer(imageUrl);
    const dims = getPngDimensions(buffer);
    const largest = Math.max(dims.width, dims.height);

    if (largest <= HARD_CAP_PX) {
      return { base64: buffer.toString("base64"), mediaType: "image/png" };
    }

    console.log(
      `[figma] node ${nodeId} rendered at ${dims.width}x${dims.height}px (over Claude's limit), retrying smaller`
    );
    scale = scale * (HARD_CAP_PX / largest) * 0.95;
  }

  throw new Error(
    `Could not render node ${nodeId} under Claude's image size limit after ${MAX_RENDER_ATTEMPTS} attempts.`
  );
}

/**
 * Renders a single Figma node as a PNG and returns it as base64 data,
 * ready to hand to Claude's vision input.
 */
export async function fetchFrameImageBase64(
  fileKey: string,
  nodeId: string
): Promise<ImageResult> {
  return fetchSingleNodeImage(fileKey, nodeId);
}

interface FigmaTreeNode {
  id: string;
  name: string;
  type: string;
  characters?: string;
  children?: FigmaTreeNode[];
}

/**
 * Finds a node whose name starts with the given prefix (case-insensitive) --
 * either a dedicated top-level page (canvas), or a section/frame living on
 * any page. This lets the brief be a whole page, or just a section box
 * dropped on the same page as the designs. Returns null if no match is
 * found -- this feature is optional, so a missing brief just means we skip
 * it.
 */
async function findBriefNodeId(fileKey: string, namePrefix: string): Promise<string | null> {
  const token = getFigmaToken();
  // depth=2 returns every page plus each page's immediate children (top-level
  // frames/sections), which is enough to spot a "Project Brief" section/frame
  // without pulling the full, potentially huge, document tree.
  const url = `${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}?depth=2`;

  const res = await fetchWithRetry(url, {
    headers: { "X-Figma-Token": token },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    throw await figmaError("Figma file lookup failed", res);
  }

  const json = (await res.json()) as {
    document: { children: FigmaTreeNode[] };
  };

  const lowerPrefix = namePrefix.trim().toLowerCase();
  const matchesName = (node: FigmaTreeNode) =>
    node.name.trim().toLowerCase().startsWith(lowerPrefix);

  for (const page of json.document.children) {
    // A dedicated page named "Project Brief"
    if (page.type === "CANVAS" && matchesName(page)) {
      return page.id;
    }
    // A section or frame named "Project Brief" living on any page
    const child = (page.children ?? []).find(
      (node) => (node.type === "SECTION" || node.type === "FRAME") && matchesName(node)
    );
    if (child) return child.id;
  }

  return null;
}

function collectText(node: FigmaTreeNode, lines: string[]): void {
  if (node.type === "TEXT" && node.characters) {
    lines.push(node.characters);
  }
  if (node.children) {
    for (const child of node.children) {
      collectText(child, lines);
    }
  }
}

/**
 * Fetches the full text content of a page (all TEXT nodes, in document
 * order), joined into one block.
 */
async function getPageTextContent(fileKey: string, pageNodeId: string): Promise<string> {
  const token = getFigmaToken();
  const url = `${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(
    pageNodeId
  )}`;

  const res = await fetchWithRetry(url, {
    headers: { "X-Figma-Token": token },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    throw await figmaError("Figma page content lookup failed", res);
  }

  const json = (await res.json()) as {
    nodes: Record<string, { document: FigmaTreeNode } | null>;
  };

  const doc = json.nodes[pageNodeId]?.document;
  if (!doc) return "";

  const lines: string[] = [];
  collectText(doc, lines);
  return lines.join("\n\n").trim();
}

const PROJECT_BRIEF_NAME = "project brief";

/**
 * Looks for something named "Project Brief" (or starting with that phrase)
 * in the given file -- a dedicated page, or a section/frame on any page --
 * and returns its full text content, or undefined if none exists. This lets
 * each project's own Figma file carry its own brief, with no per-project
 * config needed on our end.
 */
export async function fetchProjectBrief(fileKey: string): Promise<string | undefined> {
  const nodeId = await findBriefNodeId(fileKey, PROJECT_BRIEF_NAME);
  if (!nodeId) return undefined;

  const text = await getPageTextContent(fileKey, nodeId);
  return text.length > 0 ? text : undefined;
}

/**
 * Same idea as fetchProjectBrief, but scoped to a single page -- each page
 * gets its own project brief, and a review must never pick up a brief that
 * happens to live on a different page. Fetches that one page's full subtree
 * (no depth limit, unlike the whole-file scan above) and searches it alone.
 */
export async function fetchProjectBriefOnPage(
  fileKey: string,
  pageNodeId: string
): Promise<string | undefined> {
  const token = getFigmaToken();
  const url = `${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(
    pageNodeId
  )}`;

  const res = await fetchWithRetry(url, {
    headers: { "X-Figma-Token": token },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    throw await figmaError("Figma page lookup failed", res);
  }

  const json = (await res.json()) as {
    nodes: Record<string, { document: FigmaTreeNode } | null>;
  };

  const page = json.nodes[pageNodeId]?.document;
  if (!page) return undefined;

  const lowerPrefix = PROJECT_BRIEF_NAME.toLowerCase();
  const matchesName = (node: FigmaTreeNode) => node.name.trim().toLowerCase().startsWith(lowerPrefix);

  function findBrief(node: FigmaTreeNode): FigmaTreeNode | null {
    if ((node.type === "SECTION" || node.type === "FRAME") && matchesName(node)) return node;
    if (node.children) {
      for (const child of node.children) {
        const found = findBrief(child);
        if (found) return found;
      }
    }
    return null;
  }

  let briefNode: FigmaTreeNode | null = null;
  for (const child of page.children ?? []) {
    briefNode = findBrief(child);
    if (briefNode) break;
  }
  if (!briefNode) return undefined;

  const lines: string[] = [];
  collectText(briefNode, lines);
  const text = lines.join("\n\n").trim();
  return text.length > 0 ? text : undefined;
}

/**
 * Posts a comment on a Figma file, pinned to a specific node at an optional
 * offset (in the node's own coordinate units, i.e. the same units as its
 * width/height) -- defaults to the node's top-left corner.
 * Returns the created comment's ID.
 */
export async function postFigmaComment(
  fileKey: string,
  nodeId: string,
  message: string,
  offset: { x: number; y: number } = { x: 0, y: 0 }
): Promise<string> {
  const token = getFigmaCommentToken();

  const res = await fetchWithRetry(`${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/comments`, {
    method: "POST",
    headers: {
      "X-Figma-Token": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message,
      client_meta: {
        node_id: nodeId,
        node_offset: offset,
      },
    }),
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    throw await figmaError("Figma post-comment request failed", res);
  }

  const json = (await res.json()) as { id: string };
  return json.id;
}

/**
 * Posts a plain (not pinned to any layer) comment on a file, as the comment
 * account. Used to keep review feedback in a dedicated Figma file.
 */
export async function postFileComment(fileKey: string, message: string): Promise<string> {
  const res = await fetchWithRetry(`${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/comments`, {
    method: "POST",
    headers: {
      "X-Figma-Token": getFigmaCommentToken(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ message, client_meta: { x: 0, y: 0 } }),
    timeout: REQUEST_TIMEOUT_MS,
  });
  if (!res.ok) {
    throw await figmaError("Figma post-comment request failed", res);
  }
  return ((await res.json()) as { id: string }).id;
}

export interface FileComment {
  id: string;
  message: string;
  created_at: string;
  parent_id?: string;
}

/** Lists every comment on a file (oldest first, as Figma returns them). */
export async function listFileComments(fileKey: string): Promise<FileComment[]> {
  const res = await fetchWithRetry(`${FIGMA_API_BASE}/files/${encodeURIComponent(fileKey)}/comments`, {
    headers: { "X-Figma-Token": getFigmaCommentToken() },
    timeout: REQUEST_TIMEOUT_MS,
  });
  if (!res.ok) {
    throw await figmaError("Figma list-comments request failed", res);
  }
  return ((await res.json()) as { comments: FileComment[] }).comments ?? [];
}
