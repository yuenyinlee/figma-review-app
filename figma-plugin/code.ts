/// <reference types="@figma/plugin-typings" />

// The plugin sandbox is browser-like but not full DOM, so btoa isn't in the
// @figma/plugin-typings lib -- it's genuinely available at runtime though.
declare function btoa(data: string): string;

// No env vars inside the Figma plugin sandbox -- edit this (and
// manifest.json's networkAccess) if the backend ever moves again.
const BACKEND_URL = "https://figma-review-app.onrender.com";

// Node types worth surfacing as review candidates -- excludes purely
// structural/internal node types not meaningful as their own comment target.
const ANNOTATABLE_TYPES = new Set<string>([
  "COMPONENT",
  "COMPONENT_SET",
  "ELLIPSE",
  "FRAME",
  "INSTANCE",
  "LINE",
  "POLYGON",
  "RECTANGLE",
  "STAR",
  "TEXT",
  "VECTOR",
]);

// Has children, but they're just constituent path fragments (BOOLEAN_OPERATION)
// or a sealed internal implementation (INSTANCE) -- not individually
// meaningful comment targets. A single button instance can otherwise
// expand into 3-4 near-duplicate nested-instance/text candidates for what a
// reviewer sees as one element, burying the one that actually has the
// useful metadata under redundant copies of its own internals.
const SKIP_DESCEND_TYPES = new Set<string>(["BOOLEAN_OPERATION", "INSTANCE"]);

// Guardrail against icon-heavy trees blowing up the prompt sent to Claude.
const MAX_CANDIDATE_NODES = 150;

// Claude allows individual images up to 8000px, but a request bundling many
// images at once (this frame plus every design-system reference page) is
// held to a stricter per-image cap of 2000px -- and Claude downsamples
// anything past ~1568px for interpretation anyway, so aiming below that
// costs nothing. Mirrors the scale-picking logic in src/figma.ts's
// computeSafeScale -- the plugin just gets the frame's real size for free,
// since it's already selected locally.
const SAFE_TARGET_PX = 1568;
const DEFAULT_SCALE = 2;
const HARD_CAP_PX = 1900;
const MAX_EXPORT_ATTEMPTS = 5;

function computeSafeScale(width: number, height: number): number {
  const largestDimension = Math.max(width, height);
  if (largestDimension <= 0) return 1;
  const safeScale = SAFE_TARGET_PX / largestDimension;
  // No lower floor: staying under Claude's hard 8000px limit always wins
  // over image quality -- a small/compressed image that succeeds beats a
  // "nicer" one the API just rejects outright.
  return Math.min(DEFAULT_SCALE, safeScale);
}

/** Reads width/height straight out of a PNG's IHDR chunk (bytes 16-23). */
function getPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

/**
 * Exports the node as a PNG, verifying the *actual* rendered pixel size
 * rather than trusting the bounding-box estimate -- effects (shadows,
 * blurs) or rotation can make Figma's real render bigger than the node's
 * own absoluteBoundingBox implies. Re-renders smaller if still oversized.
 */
async function exportFrameSafely(root: ExportableRoot, initialScale: number): Promise<Uint8Array> {
  let scale = initialScale;
  let lastDims = { width: 0, height: 0 };

  for (let attempt = 1; attempt <= MAX_EXPORT_ATTEMPTS; attempt++) {
    const bytes = await root.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: scale } });
    const dims = getPngDimensions(bytes);
    lastDims = dims;
    const largest = Math.max(dims.width, dims.height);
    if (largest <= HARD_CAP_PX) {
      return bytes;
    }
    scale = scale * (HARD_CAP_PX / largest) * 0.95;
  }

  throw new Error(
    `Rendered image is still ${lastDims.width}x${lastDims.height}px after ${MAX_EXPORT_ATTEMPTS} attempts -- too large for Claude to accept.`
  );
}

type ExportableRoot = FrameNode | ComponentNode | ComponentSetNode | InstanceNode | SectionNode;

function isExportableRoot(node: SceneNode): node is ExportableRoot {
  return (
    node.type === "FRAME" ||
    node.type === "COMPONENT" ||
    node.type === "COMPONENT_SET" ||
    node.type === "INSTANCE" ||
    node.type === "SECTION"
  );
}

interface NodeInfo {
  id: string;
  name: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  // Ground truth from the Plugin API, not visual guesswork: whether this
  // layer is really an instance of a component (and if so, whether that
  // component is remote -- i.e. actually published from a library file, as
  // opposed to a one-off component defined locally in this file).
  isComponentInstance: boolean;
  isRemoteComponentInstance?: boolean;
  mainComponentName?: string;
  // Same idea for text: whether it has a bound text style, and whether that
  // style is remote (from a library) or just locally defined.
  textStyleName?: string;
  isRemoteTextStyle?: boolean;
  // For component instances: the visible text found anywhere inside it (e.g.
  // a button's label), pulled up onto the instance's own entry -- since we
  // don't descend into instances individually (see SKIP_DESCEND_TYPES), this
  // is the only way that text reaches the reviewer at all.
  displayText?: string;
}

type AnnotationCategorySlug = "project_brief" | "design_system" | "accessibility_usability";

// The backend posts each critique as a Figma comment directly (the Plugin
// API has no way to create comments, only the REST API does), so it hands
// back what actually happened per item, already labeled for display -- the
// plugin doesn't need its own category-name mapping anymore.
interface PluginReviewResponse {
  omittedCount?: number;
  comments: {
    nodeId: string;
    category: AnnotationCategorySlug;
    categoryLabel: string;
    elementDescription: string;
    comment: string;
    commentId?: string;
    ok: boolean;
    error?: string;
  }[];
}

figma.showUI(__html__, { width: 320, height: 520 });

const ACCESS_CODE_STORAGE_KEY = "accessCode";

async function getStoredAccessCode(): Promise<string | undefined> {
  const code = await figma.clientStorage.getAsync(ACCESS_CODE_STORAGE_KEY);
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

// figma.fileKey is a private-plugin-only API -- it's always undefined once
// this plugin is installed from Community (Public plugins can't access it,
// regardless of the enablePrivatePluginApi manifest flag, which only takes
// effect in local development or for an org-private plugin). So the file's
// own Figma link has to be pasted once -- but it's stored inside the Figma
// file itself (shared plugin data on the document), not per person: the first
// person to paste it sets it up for everyone who opens that file, and
// switching files never leaves a stale link behind. Writing needs edit
// access, so a view-only user's paste is only remembered for the session.
const FILE_NAMESPACE = "designreview";
const FILE_LINK_KEY = "fileLink";
const FILE_LINK_VERIFIED_KEY = "fileLinkVerified";

let sessionFileLink: string | undefined;
let sessionVerifiedFileKey: string | undefined;

function getStoredFileLink(): { link?: string; savedInFile: boolean } {
  const inFile = figma.root.getSharedPluginData(FILE_NAMESPACE, FILE_LINK_KEY);
  if (inFile) return { link: inFile, savedInFile: true };
  return { link: sessionFileLink, savedInFile: false };
}

/** Returns whether the link could be saved into the file (vs. session-only). */
function saveFileLink(link: string): boolean {
  sessionFileLink = link || undefined;
  sessionVerifiedFileKey = undefined;
  try {
    figma.root.setSharedPluginData(FILE_NAMESPACE, FILE_LINK_KEY, link);
    // Empty string clears it -- a changed link has to be checked again.
    figma.root.setSharedPluginData(FILE_NAMESPACE, FILE_LINK_VERIFIED_KEY, "");
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this exact file key has already been confirmed against Figma
 * (the backend checks that the reviewed frame really exists in that file).
 * That check costs a Figma API read, so it's only needed the first time a
 * link is used -- afterwards the link lives in the file and can't go stale.
 */
function isFileKeyVerified(fileKey: string): boolean {
  if (sessionVerifiedFileKey === fileKey) return true;
  return figma.root.getSharedPluginData(FILE_NAMESPACE, FILE_LINK_VERIFIED_KEY) === fileKey;
}

function markFileKeyVerified(fileKey: string): void {
  sessionVerifiedFileKey = fileKey;
  try {
    figma.root.setSharedPluginData(FILE_NAMESPACE, FILE_LINK_VERIFIED_KEY, fileKey);
  } catch {
    // View-only: remembered for this session only.
  }
}

/** Mirrors the file-key half of src/figma.ts's parseFigmaLink. */
function parseFileKeyFromLink(link: string): string | undefined {
  const match = link.match(/\/(file|design)\/([a-zA-Z0-9]+)/);
  return match ? match[2] : undefined;
}

async function resolveFileKey(): Promise<string | undefined> {
  const { link } = getStoredFileLink();
  return link ? parseFileKeyFromLink(link) : undefined;
}

const PROJECT_BRIEF_NAME = "project brief";

/**
 * Reads the page's "Project Brief" (a section or frame whose name starts
 * with that phrase) straight from the open file, instead of the backend
 * fetching it back through Figma's REST API -- one fewer Figma read per
 * review, and no dependence on a read token. Mirrors the lookup in
 * src/figma.ts's fetchProjectBriefOnPage. Returns "" when there isn't one.
 */
function readProjectBriefOnCurrentPage(): string {
  const brief = figma.currentPage.findOne(
    (n) =>
      (n.type === "SECTION" || n.type === "FRAME") && n.name.trim().toLowerCase().startsWith(PROJECT_BRIEF_NAME)
  );
  if (!brief) return "";
  const parts: string[] = [];
  collectDisplayText(brief, parts);
  return parts.join("\n\n").trim();
}

type ReviewLanguage = "en" | "ja" | "zh-Hant" | "zh-Hans";
const LANGUAGE_STORAGE_KEY = "reviewLanguage";
const VALID_LANGUAGES: ReviewLanguage[] = ["en", "ja", "zh-Hant", "zh-Hans"];

async function getStoredLanguage(): Promise<ReviewLanguage> {
  const language = await figma.clientStorage.getAsync(LANGUAGE_STORAGE_KEY);
  return VALID_LANGUAGES.includes(language as ReviewLanguage) ? (language as ReviewLanguage) : "en";
}

type ReviewPlatform = "web" | "mobile";
const VALID_PLATFORMS: ReviewPlatform[] = ["web", "mobile"];

// A rough width cutoff to guess web vs. mobile from the selected frame --
// not persisted like language, since it should re-suggest fresh whenever
// the selection changes rather than sticking from a previous frame.
const MOBILE_WIDTH_THRESHOLD = 600;

function detectPlatformFromWidth(width: number): ReviewPlatform {
  return width <= MOBILE_WIDTH_THRESHOLD ? "mobile" : "web";
}

/**
 * Guesses the platform of the current selection so the UI can suggest it
 * (still overridable there) -- from the selected frame's own width, or, for
 * a flow-review section selection, its first frame child's width. Returns
 * undefined when there's nothing sensible to suggest from (e.g. no
 * selection, or a node with no width), leaving whatever was last suggested.
 */
function detectPlatformForSelection(): ReviewPlatform | undefined {
  const selection = figma.currentPage.selection;
  if (selection.length !== 1) return undefined;
  const node = selection[0];

  if (node.type === "SECTION") {
    const firstFrame = node.children.find((c): c is FrameNode => c.type === "FRAME");
    return firstFrame ? detectPlatformFromWidth(firstFrame.width) : undefined;
  }

  if ("width" in node) {
    return detectPlatformFromWidth((node as SceneNode & { width: number }).width);
  }

  return undefined;
}

function notifyPlatformSuggestion(): void {
  const platform = detectPlatformForSelection();
  if (platform) {
    figma.ui.postMessage({ type: "platformSuggestion", platform });
  }
}

figma.on("selectionchange", notifyPlatformSuggestion);

// Tell the UI right away whether an access code is already stored (so it
// shows the right view without a visible flash of the wrong one), the
// current comment-language preference so the segmented control reflects it,
// and this file's saved link so that field starts prefilled.
Promise.all([getStoredAccessCode(), getStoredLanguage()])
  .then(([code, language]) => {
    const { link, savedInFile } = getStoredFileLink();
    figma.ui.postMessage({
      type: "init",
      hasAccessCode: Boolean(code),
      language,
      fileLink: link ?? "",
      fileLinkSaved: savedInFile,
      commenterName: getCommenterName() ?? "",
    });
  })
  .catch((err) => {
    // A failure anywhere in this startup sequence used to leave the panel
    // permanently blank (both views default to hidden until "init" fires)
    // with no indication why -- surface it instead.
    figma.ui.postMessage({ type: "error", message: `Failed to start up: ${describeError(err)}` });
  });

// Suggest a platform for whatever's already selected when the plugin opens.
notifyPlatformSuggestion();

/**
 * Collects all visible text found anywhere within a node's subtree (e.g. a
 * button instance's label), since we don't descend into instances
 * individually and would otherwise lose that signal entirely.
 */
function collectDisplayText(node: SceneNode, out: string[]): void {
  if (node.type === "TEXT" && node.characters) {
    out.push(node.characters);
  }
  if ("children" in node) {
    for (const child of (node as SceneNode & { children: readonly SceneNode[] }).children) {
      collectDisplayText(child, out);
    }
  }
}

function findDisplayText(node: SceneNode): string | undefined {
  const parts: string[] = [];
  collectDisplayText(node, parts);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * Looks up whether a layer is a real (and real-ly shared) component
 * instance or text style, using the Plugin API's own bookkeeping rather
 * than guessing from pixels.
 */
async function describeNode(
  node: SceneNode
): Promise<
  Pick<
    NodeInfo,
    | "isComponentInstance"
    | "isRemoteComponentInstance"
    | "mainComponentName"
    | "textStyleName"
    | "isRemoteTextStyle"
    | "displayText"
  >
> {
  if (node.type === "INSTANCE") {
    const displayText = findDisplayText(node);
    try {
      const mainComponent = await node.getMainComponentAsync();
      // A variant's own name is just its properties (e.g. "size=md") -- the
      // component it belongs to (e.g. "typography / heading") lives on the
      // parent component set, and without it two different components with
      // similar variants are indistinguishable.
      const parent = mainComponent?.parent;
      const mainComponentName =
        mainComponent && parent && parent.type === "COMPONENT_SET"
          ? `${parent.name} (${mainComponent.name})`
          : mainComponent?.name;
      return {
        isComponentInstance: true,
        isRemoteComponentInstance: mainComponent?.remote ?? false,
        mainComponentName,
        displayText,
      };
    } catch {
      return { isComponentInstance: true, displayText };
    }
  }

  if (node.type === "TEXT" && typeof node.textStyleId === "string" && node.textStyleId.length > 0) {
    try {
      const style = await figma.getStyleByIdAsync(node.textStyleId);
      return {
        isComponentInstance: false,
        textStyleName: style?.name,
        isRemoteTextStyle: style?.remote ?? false,
      };
    } catch {
      return { isComponentInstance: false };
    }
  }

  return { isComponentInstance: false };
}

interface ExistingAnnotation {
  nodeId: string;
  elementDescription: string;
  text: string;
}

/** Existing Dev Mode annotations (design specs designers already wrote on
 * specific layers -- spacing, color, behavior notes, etc.) often carry
 * requirements the review should check the design against, not just our
 * own guidelines/brief. Joins multiple annotations on one layer together. */
function getAnnotationText(annotations: readonly Annotation[]): string | undefined {
  const texts = annotations
    .map((a) => a.label || a.labelMarkdown)
    .filter((t): t is string => Boolean(t && t.trim().length > 0));
  return texts.length > 0 ? texts.join("; ") : undefined;
}

interface FrameAnnotation {
  frameId: string;
  elementDescription: string;
  text: string;
}

/**
 * Collects existing annotations anywhere within a frame's subtree, for the
 * flow review -- these often document behavior/actions that aren't visible
 * in a static screenshot (e.g. "shows a confirmation toast after submit"),
 * which matters for judging whether the flow is actually logical/user-
 * friendly, not just how it looks.
 */
function collectFrameAnnotations(frame: FrameNode): FrameAnnotation[] {
  const found: FrameAnnotation[] = [];

  function visit(node: SceneNode): void {
    if (node.visible === false) return;
    if ("annotations" in node) {
      const text = getAnnotationText((node as SceneNode & { annotations: readonly Annotation[] }).annotations);
      if (text) {
        found.push({ frameId: frame.id, elementDescription: findDisplayText(node) || node.name, text });
      }
    }
    if ("children" in node) {
      for (const child of (node as SceneNode & { children: readonly SceneNode[] }).children) {
        visit(child);
      }
    }
  }

  visit(frame);
  return found;
}

/**
 * Flattens the selected root's descendants into candidate comment
 * targets, each with its bounding box relative to the root's top-left
 * corner (so Claude can line them up against the exported frame image).
 * Also collects any existing annotations found along the way.
 */
async function flattenCandidates(
  root: ExportableRoot,
  frameBox: Rect
): Promise<{ nodes: NodeInfo[]; existingAnnotations: ExistingAnnotation[] }> {
  const candidates: NodeInfo[] = [];
  const existingAnnotations: ExistingAnnotation[] = [];

  async function visit(node: SceneNode): Promise<void> {
    if (candidates.length >= MAX_CANDIDATE_NODES) return;
    if (node.visible === false) return;

    if (ANNOTATABLE_TYPES.has(node.type) && "absoluteBoundingBox" in node) {
      const box = (node as SceneNode & { absoluteBoundingBox: Rect | null }).absoluteBoundingBox;
      if (box) {
        const meta = await describeNode(node);
        candidates.push({
          id: node.id,
          name: node.name,
          type: node.type,
          x: box.x - frameBox.x,
          y: box.y - frameBox.y,
          width: box.width,
          height: box.height,
          ...meta,
        });

        if ("annotations" in node) {
          const text = getAnnotationText((node as SceneNode & { annotations: readonly Annotation[] }).annotations);
          if (text) {
            existingAnnotations.push({
              nodeId: node.id,
              elementDescription: meta.displayText || node.name,
              text,
            });
          }
        }
      }
    }

    if (SKIP_DESCEND_TYPES.has(node.type)) return;
    if ("children" in node) {
      for (const child of (node as SceneNode & { children: readonly SceneNode[] }).children) {
        if (candidates.length >= MAX_CANDIDATE_NODES) break;
        await visit(child);
      }
    }
  }

  await visit(root);
  return { nodes: candidates, existingAnnotations };
}

interface FlowConnection {
  sourceFrameId: string;
  sourceElementDescription: string;
  destinationFrameId: string;
}

interface FlowReviewResponse {
  omittedCount?: number;
  comments: {
    nodeId: string;
    category: string;
    categoryLabel: string;
    elementDescription: string;
    comment: string;
    commentId?: string;
    ok: boolean;
    error?: string;
  }[];
}

/** The direct FRAME children of a section are the flow's pages/screens. */
function collectFlowFrames(section: SectionNode): { id: string; name: string }[] {
  return section.children
    .filter((c): c is FrameNode => c.type === "FRAME")
    .map((f) => ({ id: f.id, name: f.name }));
}

/** Recursively finds every CONNECTOR node (FigJam-style arrows, possibly
 * copied into a design file) anywhere within a node's subtree. */
function collectConnectors(node: BaseNode): ConnectorNode[] {
  const found: ConnectorNode[] = [];

  function visit(n: BaseNode): void {
    if (n.type === "CONNECTOR") {
      found.push(n as ConnectorNode);
    }
    if ("children" in n) {
      for (const child of (n as BaseNode & { children: readonly SceneNode[] }).children) {
        visit(child);
      }
    }
  }

  visit(node);
  return found;
}

/** The point on a bounding box a given magnet direction actually touches. */
function getMagnetPoint(box: Rect, magnet: string | undefined): { x: number; y: number } {
  switch (magnet) {
    case "TOP":
      return { x: box.x + box.width / 2, y: box.y };
    case "BOTTOM":
      return { x: box.x + box.width / 2, y: box.y + box.height };
    case "LEFT":
      return { x: box.x, y: box.y + box.height / 2 };
    case "RIGHT":
      return { x: box.x + box.width, y: box.y + box.height / 2 };
    default:
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
}

/**
 * Finds the smallest (most specific) node in root's subtree whose bounding
 * box contains the given absolute canvas point -- used because a connector
 * is sometimes attached to a coarse container (even the whole frame)
 * rather than the exact small element it visually touches, so trusting the
 * attachment level as-is can misidentify what the arrow is actually about.
 */
function findSmallestNodeAtPoint(root: SceneNode, point: { x: number; y: number }): SceneNode {
  let best = root;
  let bestArea = Infinity;
  const rootBox = "absoluteBoundingBox" in root ? root.absoluteBoundingBox : null;
  if (rootBox) bestArea = rootBox.width * rootBox.height;

  function visit(node: SceneNode): void {
    if (node.visible === false) return;
    const box = "absoluteBoundingBox" in node ? node.absoluteBoundingBox : null;
    if (
      box &&
      point.x >= box.x &&
      point.x <= box.x + box.width &&
      point.y >= box.y &&
      point.y <= box.y + box.height
    ) {
      const area = box.width * box.height;
      if (area < bestArea) {
        best = node;
        bestArea = area;
      }
    }
    if ("children" in node) {
      for (const child of (node as SceneNode & { children: readonly SceneNode[] }).children) {
        visit(child);
      }
    }
  }

  visit(root);
  return best;
}

/**
 * A connector endpoint may be attached directly to a page frame, or to a
 * specific element inside one (e.g. a button) -- either way, walk up until
 * we find which of our page frames it belongs to. Then, rather than trusting
 * that attachment level for the description (it's sometimes the whole
 * frame), hit-test the actual touch point -- the attached node's magnet
 * point, or its center if no magnet -- against the frame's full subtree to
 * find the smallest real element actually there.
 */
async function resolveConnectorEndpoint(
  endpoint: ConnectorEndpoint,
  frameIds: Set<string>
): Promise<{ frameId: string; elementDescription: string } | undefined> {
  if (!("endpointNodeId" in endpoint)) return undefined;

  const node = await figma.getNodeByIdAsync(endpoint.endpointNodeId);
  if (!node) return undefined;

  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE" && current.type !== "DOCUMENT" && !frameIds.has(current.id)) {
    current = "parent" in current ? current.parent : null;
  }
  if (!current || !frameIds.has(current.id)) return undefined;

  const frameId = current.id;
  const sceneNode = node as SceneNode;
  const attachedBox = "absoluteBoundingBox" in sceneNode ? sceneNode.absoluteBoundingBox : null;

  if (attachedBox) {
    const frameNode = await figma.getNodeByIdAsync(frameId);
    if (frameNode) {
      const magnet = "magnet" in endpoint ? endpoint.magnet : undefined;
      const point = getMagnetPoint(attachedBox, magnet);
      const hit = findSmallestNodeAtPoint(frameNode as SceneNode, point);
      return { frameId, elementDescription: findDisplayText(hit) || hit.name };
    }
  }

  const elementDescription =
    sceneNode.id === frameId ? sceneNode.name : findDisplayText(sceneNode) || sceneNode.name;
  return { frameId, elementDescription };
}

async function runFlowReview(): Promise<void> {
  const accessCode = await getStoredAccessCode();
  if (!accessCode) {
    figma.ui.postMessage({ type: "needsAccessCode" });
    return;
  }

  const fileKey = await resolveFileKey();
  if (!fileKey) {
    figma.ui.postMessage({
      type: "error",
      message: "Paste this file's Figma link above (Share > Copy link) before reviewing.",
    });
    return;
  }

  const selection = figma.currentPage.selection;
  if (selection.length !== 1 || selection[0].type !== "SECTION") {
    figma.ui.postMessage({
      type: "error",
      message: "Select exactly one section containing the flow's frames.",
    });
    return;
  }

  const section = selection[0] as SectionNode;
  const pageFrames = collectFlowFrames(section);
  if (pageFrames.length < 2) {
    figma.ui.postMessage({
      type: "error",
      message: "That section needs at least two frames to review as a flow.",
    });
    return;
  }

  figma.ui.postMessage({ type: "status", message: "Finding connections..." });
  const frameIds = new Set(pageFrames.map((f) => f.id));
  const connectors = collectConnectors(section);
  const connections: FlowConnection[] = [];
  for (const connector of connectors) {
    const start = await resolveConnectorEndpoint(connector.connectorStart, frameIds);
    const end = await resolveConnectorEndpoint(connector.connectorEnd, frameIds);
    if (start && end && start.frameId !== end.frameId) {
      connections.push({
        sourceFrameId: start.frameId,
        sourceElementDescription: start.elementDescription,
        destinationFrameId: end.frameId,
      });
    }
  }

  figma.ui.postMessage({ type: "status", message: `Rendering ${pageFrames.length} frame(s)...` });
  const frames: { nodeId: string; name: string; image: string; width: number; height: number }[] = [];
  const frameAnnotations: FrameAnnotation[] = [];
  for (const pageFrame of pageFrames) {
    const node = await figma.getNodeByIdAsync(pageFrame.id);
    if (!node || node.type !== "FRAME") continue;
    const box = node.absoluteBoundingBox;
    const scale = box ? computeSafeScale(box.width, box.height) : 1;
    try {
      const bytes = await exportFrameSafely(node, scale);
      frames.push({
        nodeId: pageFrame.id,
        name: pageFrame.name,
        image: uint8ArrayToBase64(bytes),
        width: box?.width ?? 0,
        height: box?.height ?? 0,
      });
      frameAnnotations.push(...collectFrameAnnotations(node));
    } catch (err) {
      figma.ui.postMessage({
        type: "error",
        message: `Failed to render frame "${pageFrame.name}": ${describeError(err)}`,
      });
      return;
    }
  }

  figma.ui.postMessage({ type: "status", message: "Asking the review backend..." });
  let result: FlowReviewResponse;
  try {
    const response = await fetch(`${BACKEND_URL}/flow-review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Access-Code": accessCode },
      body: JSON.stringify({
        fileKey,
        fileKeyVerified: isFileKeyVerified(fileKey),
        projectBrief: readProjectBriefOnCurrentPage(),
        pageNodeId: figma.currentPage.id,
        sectionNodeId: section.id,
        frames,
        connections,
        frameAnnotations,
        language: await getStoredLanguage(),
      }),
    });
    if (response.status === 401) {
      await figma.clientStorage.deleteAsync(ACCESS_CODE_STORAGE_KEY);
      figma.ui.postMessage({
        type: "needsAccessCode",
        message: "That access code was rejected -- please re-enter it.",
      });
      return;
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${response.status}: ${text}`);
    }
    result = (await response.json()) as FlowReviewResponse;
    markFileKeyVerified(fileKey);
  } catch (err) {
    figma.ui.postMessage({
      type: "error",
      message: `Flow review request failed: ${describeError(err)}. Is the backend running at ${BACKEND_URL}?`,
    });
    return;
  }

  const applied = result.comments
    .filter((c) => c.ok)
    .map((c) => ({
      nodeId: c.nodeId,
      commentId: c.commentId,
      name: c.elementDescription,
      categorySlug: c.category,
      categoryLabel: c.categoryLabel,
      comment: c.comment,
    }));
  const failedCount = result.comments.length - applied.length;

  figma.ui.postMessage({ type: "done", applied, failedCount, fileKey, omittedCount: result.omittedCount ?? 0 });
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function runReview(platform: ReviewPlatform): Promise<void> {
  const accessCode = await getStoredAccessCode();
  if (!accessCode) {
    figma.ui.postMessage({ type: "needsAccessCode" });
    return;
  }

  const fileKey = await resolveFileKey();
  if (!fileKey) {
    figma.ui.postMessage({
      type: "error",
      message: "Paste this file's Figma link above (Share > Copy link) before reviewing.",
    });
    return;
  }

  const selection = figma.currentPage.selection;

  if (selection.length !== 1) {
    figma.ui.postMessage({
      type: "error",
      message: "Select exactly one frame, component, instance, or section to review.",
    });
    return;
  }

  const root = selection[0];
  if (!isExportableRoot(root)) {
    figma.ui.postMessage({
      type: "error",
      message: `Can't review a ${root.type.toLowerCase()}. Select a frame, component, instance, or section.`,
    });
    return;
  }

  const frameBox = root.absoluteBoundingBox;
  if (!frameBox) {
    figma.ui.postMessage({ type: "error", message: "Couldn't read that layer's bounds." });
    return;
  }

  figma.ui.postMessage({ type: "status", message: "Collecting layers..." });
  const { nodes, existingAnnotations } = await flattenCandidates(root, frameBox);
  if (nodes.length === 0) {
    figma.ui.postMessage({ type: "error", message: "No reviewable layers found in the selection." });
    return;
  }

  figma.ui.postMessage({ type: "status", message: "Rendering frame..." });
  const scale = computeSafeScale(frameBox.width, frameBox.height);
  let imageBytes: Uint8Array;
  try {
    imageBytes = await exportFrameSafely(root, scale);
  } catch (err) {
    figma.ui.postMessage({ type: "error", message: `Failed to render frame: ${describeError(err)}` });
    return;
  }

  figma.ui.postMessage({ type: "status", message: "Asking the review backend..." });
  let result: PluginReviewResponse;
  try {
    const response = await fetch(`${BACKEND_URL}/plugin-review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Access-Code": accessCode },
      body: JSON.stringify({
        fileKey,
        fileKeyVerified: isFileKeyVerified(fileKey),
        projectBrief: readProjectBriefOnCurrentPage(),
        pageNodeId: figma.currentPage.id,
        nodeId: root.id,
        // Lets the backend confirm the pasted file link actually matches
        // what's selected locally, since it can no longer trust figma.fileKey.
        frameWidth: frameBox.width,
        frameHeight: frameBox.height,
        frameImage: uint8ArrayToBase64(imageBytes),
        nodes,
        existingAnnotations,
        language: await getStoredLanguage(),
        platform,
      }),
    });
    if (response.status === 401) {
      await figma.clientStorage.deleteAsync(ACCESS_CODE_STORAGE_KEY);
      figma.ui.postMessage({
        type: "needsAccessCode",
        message: "That access code was rejected -- please re-enter it.",
      });
      return;
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${response.status}: ${text}`);
    }
    result = (await response.json()) as PluginReviewResponse;
    markFileKeyVerified(fileKey);
  } catch (err) {
    figma.ui.postMessage({
      type: "error",
      message: `Review request failed: ${describeError(err)}. Is the backend running at ${BACKEND_URL}?`,
    });
    return;
  }

  // The backend already posted each comment to Figma directly -- nothing
  // left to do here but report what happened.
  const applied = result.comments
    .filter((c) => c.ok)
    .map((c) => ({
      nodeId: c.nodeId,
      commentId: c.commentId,
      name: c.elementDescription,
      categorySlug: c.category,
      categoryLabel: c.categoryLabel,
      comment: c.comment,
    }));
  const failedCount = result.comments.length - applied.length;

  figma.ui.postMessage({ type: "done", applied, failedCount, fileKey, omittedCount: result.omittedCount ?? 0 });
}

/** The plugin's only signal of who's using it -- there's no login of our own. */
function getCommenterName(): string | undefined {
  try {
    return figma.currentUser?.name;
  } catch {
    // Throws if the "currentuser" manifest permission isn't active yet in
    // this session (e.g. a dev plugin that hasn't been fully reloaded since
    // it was added) -- degrade to unknown rather than failing whatever
    // called this.
    return undefined;
  }
}

/**
 * Sends a thumbs up/down on one posted comment to the backend, which logs it
 * and (for thumbs-down) feeds it back into future review prompts as an
 * "avoid comments like this" example -- see src/db.ts's comment_feedback
 * table and its use in src/index.ts. Best-effort: a failed reaction
 * shouldn't interrupt the reviewer, so errors are swallowed rather than
 * surfaced as a disruptive error banner.
 */
async function submitCommentReaction(payload: {
  fileKey?: string;
  nodeId?: string;
  commentId?: string;
  category?: string;
  elementDescription?: string;
  comment?: string;
  verdict?: string;
  reasonTags?: string[];
}): Promise<void> {
  const accessCode = await getStoredAccessCode();
  if (!accessCode) return;
  if (
    typeof payload.fileKey !== "string" ||
    typeof payload.nodeId !== "string" ||
    typeof payload.comment !== "string" ||
    (payload.verdict !== "up" && payload.verdict !== "down")
  ) {
    return;
  }

  try {
    await fetch(`${BACKEND_URL}/comment-feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Access-Code": accessCode },
      body: JSON.stringify({
        fileKey: payload.fileKey,
        nodeId: payload.nodeId,
        figmaCommentId: payload.commentId,
        category: payload.category,
        elementDescription: payload.elementDescription,
        comment: payload.comment,
        verdict: payload.verdict,
        commenterName: getCommenterName(),
        reasonTags: Array.isArray(payload.reasonTags) ? payload.reasonTags : undefined,
      }),
    });
  } catch {
    // Best-effort, see above.
  }
}

/**
 * Submits the "Leave Feedback" form to the backend, which logs it as a new
 * entry in the team's Notion feedback database -- see src/notion.ts.
 */
async function submitAppFeedback(payload: {
  comment?: string;
  categories?: string[];
  projectName?: string;
}): Promise<void> {
  const accessCode = await getStoredAccessCode();
  if (!accessCode) {
    figma.ui.postMessage({ type: "needsAccessCode" });
    return;
  }
  if (typeof payload.comment !== "string" || payload.comment.trim().length === 0) {
    figma.ui.postMessage({ type: "feedbackError", message: "Write a comment before submitting." });
    return;
  }
  const commenterName = getCommenterName();
  if (!commenterName) {
    figma.ui.postMessage({ type: "feedbackError", message: "Couldn't determine your Figma username." });
    return;
  }

  try {
    const response = await fetch(`${BACKEND_URL}/app-feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Access-Code": accessCode },
      body: JSON.stringify({
        comment: payload.comment.trim(),
        categories: Array.isArray(payload.categories) ? payload.categories : [],
        commenterName,
        projectName: payload.projectName,
      }),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${response.status}: ${text}`);
    }
    figma.ui.postMessage({ type: "feedbackSubmitted" });
  } catch (err) {
    figma.ui.postMessage({
      type: "feedbackError",
      message: `Couldn't submit feedback: ${describeError(err)}`,
    });
  }
}

figma.ui.onmessage = (message: {
  type: string;
  code?: string;
  language?: string;
  platform?: string;
  link?: string;
  fileKey?: string;
  nodeId?: string;
  commentId?: string;
  category?: string;
  elementDescription?: string;
  comment?: string;
  verdict?: string;
  categories?: string[];
  projectName?: string;
  reasonTags?: string[];
}) => {
  if (message.type === "review") {
    const platform = VALID_PLATFORMS.includes(message.platform as ReviewPlatform)
      ? (message.platform as ReviewPlatform)
      : "web";
    runReview(platform).catch((err) => {
      figma.ui.postMessage({ type: "error", message: `Unexpected error: ${describeError(err)}` });
    });
  } else if (message.type === "reviewFlow") {
    runFlowReview().catch((err) => {
      figma.ui.postMessage({ type: "error", message: `Unexpected error: ${describeError(err)}` });
    });
  } else if (message.type === "setAccessCode" && typeof message.code === "string" && message.code.length > 0) {
    figma.clientStorage.setAsync(ACCESS_CODE_STORAGE_KEY, message.code).then(() => {
      figma.ui.postMessage({ type: "accessCodeSaved" });
    });
  } else if (message.type === "setLanguage" && VALID_LANGUAGES.includes(message.language as ReviewLanguage)) {
    figma.clientStorage.setAsync(LANGUAGE_STORAGE_KEY, message.language);
  } else if (message.type === "setFileLink" && typeof message.link === "string") {
    const link = message.link.trim();
    if (link && !parseFileKeyFromLink(link)) {
      figma.ui.postMessage({
        type: "error",
        message: "That doesn't look like a Figma file link (it should contain /design/ or /file/).",
      });
    } else {
      figma.ui.postMessage({ type: "fileLinkStatus", hasLink: Boolean(link), savedInFile: saveFileLink(link) });
    }
  } else if (message.type === "reactToComment") {
    submitCommentReaction(message).catch(() => {});
  } else if (message.type === "submitFeedback") {
    submitAppFeedback(message).catch((err) => {
      figma.ui.postMessage({ type: "feedbackError", message: `Unexpected error: ${describeError(err)}` });
    });
  }
};
