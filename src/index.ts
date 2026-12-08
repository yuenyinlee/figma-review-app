import "dotenv/config";
import crypto from "crypto";
import path from "path";
import express, { Request, Response } from "express";
import {
  fetchFrameImageBase64,
  fetchProjectBrief,
  fetchProjectBriefOnPage,
  getNodeDimensions,
  parseFigmaLink,
  postFigmaComment,
} from "./figma";
import {
  getDesignAnnotations,
  getNodeBoundAnnotations,
  getUserFlowCritique,
  NodeInfo,
  FlowFrame,
  FlowConnection,
  FlowFrameAnnotation,
  ReviewLanguage,
  ReviewPlatform,
} from "./claude";
import { getDesignSystemReference, warmDesignSystemReference } from "./designSystemReference";
import { logReview, listReviews } from "./db";
import { getGuidelines, fetchDriveFileText } from "./guidelines";
import { appendFeedbackRow, appendCommentReactionRow, getRecentDownvotedComments, listCommentFeedback } from "./sheets";
import { extractCandidateGuidelines } from "./guidelineExtraction";
import { planGuidelinePlacements } from "./guidelinePlacement";
import { applyGuidelineUpdates } from "./driveWrite";

const app = express();
app.use(express.json({ limit: "15mb" }));

// The Figma plugin's sandbox iframe makes requests with a `null` origin, so
// the default same-origin policy would otherwise block it.
app.use((req: Request, res: Response, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Access-Code");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

function isValidAccessCode(provided: string | undefined, required: string): boolean {
  if (!provided) return false;
  const providedBuf = Buffer.from(provided);
  const requiredBuf = Buffer.from(required);
  // timingSafeEqual throws on mismatched lengths rather than just returning
  // false, so guard that case explicitly.
  if (providedBuf.length !== requiredBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, requiredBuf);
}

// The plugin is published on Figma Community -- our plan only offers Public
// visibility (no Unlisted option), so anyone could find and install it and
// start hitting this backend on our API budget. Require a shared team access
// code on every route except the bare health check and the guidelines-review
// page shell itself (that page has no sensitive data of its own -- it's just
// a form -- and prompts for the code client-side before calling any of the
// actual data endpoints below). Left unset, this fails open so local
// dev/testing is unaffected.
const ACCESS_CODE_EXEMPT_PATHS = ["/", "/guidelines-review"];
app.use((req: Request, res: Response, next) => {
  const requiredCode = process.env.TEAM_ACCESS_CODE;
  if (!requiredCode || ACCESS_CODE_EXEMPT_PATHS.includes(req.path)) {
    return next();
  }
  if (!isValidAccessCode(req.header("X-Access-Code"), requiredCode)) {
    return res.status(401).json({ error: "Missing or invalid access code" });
  }
  next();
});

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

// A hard ceiling on a whole review's wall-clock time. Individual Figma calls
// already retry with their own capped backoff, but several of them happen
// per review -- if Figma is under sustained (not just brief/bursty) rate
// limiting, those retries can still add up to several minutes with no
// single piece of code responsible for noticing. This backstops the whole
// request regardless of which step is slow, so the plugin always gets a
// clear answer within a bounded time instead of hanging indefinitely.
const REVIEW_TIMEOUT_MS = 150_000;

// Figma limits comment posting to 5/minute for View/Collab seats (25/minute
// for Full/Dev on Pro) and a review can find up to 20 issues, so a
// low-seat comment account would have most of its posts rejected with 429.
// Cap how many findings get posted per review; raise via env var if the
// comment account is ever upgraded to a seat with a higher limit.
const MAX_COMMENTS_PER_REVIEW = Number(process.env.MAX_COMMENTS_PER_REVIEW) || 5;

// Which findings to keep when over the cap -- design-system violations
// first, matching the priority the review prompt already asks for.
const CATEGORY_PRIORITY: Record<string, number> = {
  design_system: 0,
  project_brief: 1,
  flow_logic: 1,
  accessibility_usability: 2,
};

function prioritize<T extends { category: string }>(items: T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        (CATEGORY_PRIORITY[a.item.category] ?? 3) - (CATEGORY_PRIORITY[b.item.category] ?? 3) || a.index - b.index
    )
    .map((x) => x.item);
}

function reviewTimeout(): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(
      () =>
        reject(
          new Error(
            `Review timed out after ${REVIEW_TIMEOUT_MS / 1000}s -- Figma or Claude may be slow or rate-limited ` +
              "right now. Please try again in a moment."
          )
        ),
      REVIEW_TIMEOUT_MS
    )
  );
}


/**
 * Guards against a stale/wrong pasted file link. The plugin can no longer
 * read figma.fileKey directly (it's a private-plugin-only API, unavailable
 * once installed from Community -- see figma-plugin/code.ts), so the user
 * pastes the file's link instead, which they might forget to update after
 * switching files. A totally different or unrelated file either won't have
 * this exact node ID at all, or will have some other node of a very
 * different size sitting at it -- a locally-measured size close to what
 * Figma itself reports for that ID is strong evidence it's the right file.
 */
async function verifyFileMatchesLocalNode(
  fileKey: string,
  nodeId: string,
  localWidth: number,
  localHeight: number
): Promise<string | null> {
  let remote: { width: number; height: number } | null;
  try {
    remote = await getNodeDimensions(fileKey, nodeId);
  } catch (err) {
    // A failed Figma API call here (e.g. the token's account lacking access
    // to this file) used to propagate uncaught out of the route handler --
    // Express's default error page for that gives no useful information.
    const message = err instanceof Error ? err.message : String(err);
    return `Couldn't verify the pasted file link against Figma: ${message}`;
  }
  if (!remote) {
    return "That frame wasn't found in the file at the pasted link -- paste the current file's link (Share > Copy link) before reviewing.";
  }
  const closeEnough = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, a * 0.02);
  if (!closeEnough(remote.width, localWidth) || !closeEnough(remote.height, localHeight)) {
    return "This frame's size doesn't match the file at the pasted link -- make sure you've pasted the current file's link before reviewing.";
  }
  return null;
}

/**
 * The plugin reads the page's Project Brief straight from the open file and
 * sends it along (a string, "" when there isn't one) -- no Figma API read
 * needed here. Older plugin versions don't send the field at all, so fall
 * back to looking it up through the REST API for them.
 */
async function resolveProjectBrief(
  provided: unknown,
  fileKey: string,
  pageNodeId: unknown
): Promise<string | undefined> {
  if (typeof provided === "string") return provided.trim() || undefined;
  return typeof pageNodeId === "string" && pageNodeId.length > 0
    ? fetchProjectBriefOnPage(fileKey, pageNodeId)
    : fetchProjectBrief(fileKey);
}

app.get("/", (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

app.get("/reviews", (_req: Request, res: Response) => {
  res.json(listReviews());
});

app.get("/comment-feedback", async (_req: Request, res: Response) => {
  try {
    res.json(await listCommentFeedback());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

/**
 * Read-only view of what the backend currently sees as the team's
 * guidelines -- useful for confirming an edit to the Google Doc actually
 * took effect. Editing happens directly in the doc itself, not via this
 * app -- see src/guidelines.ts.
 */
app.get("/guidelines", async (_req: Request, res: Response) => {
  try {
    const content = await getGuidelines();
    return res.json({ content: content ?? "" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

app.post("/review", async (req: Request, res: Response) => {
  const { figmaLink, fileKey: rawFileKey, nodeId: rawNodeId } = req.body ?? {};

  let fileKey: string;
  let nodeId: string;

  try {
    if (typeof figmaLink === "string" && figmaLink.trim().length > 0) {
      ({ fileKey, nodeId } = parseFigmaLink(figmaLink.trim()));
    } else if (typeof rawFileKey === "string" && typeof rawNodeId === "string") {
      fileKey = rawFileKey;
      nodeId = rawNodeId;
    } else {
      return res.status(400).json({
        error:
          "Request body must include either a string field 'figmaLink' (a " +
          "\"Copy link to selection\" URL), or 'fileKey' and 'nodeId' strings",
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(400).json({ error: message });
  }

  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  try {
    // 1. Fetch the frame as an image from Figma
    console.log(`[review] fetching frame image...`);
    const frame = await fetchFrameImageBase64(fileKey, nodeId);
    console.log(`[review] frame image fetched (${elapsed()})`);

    // 2. Load the written design-system reference, if maintained -- this
    //    legacy REST endpoint has no platform detection, so it always uses
    //    the web one.
    const designSystemReferenceText = await getDesignSystemReference("web");

    // 3. Load the team's current design system guidelines, if any are set
    const guidelines = await getGuidelines();

    // 4. Look for a "Project Brief" page in the same file being reviewed
    console.log(`[review] looking for a "Project Brief" page...`);
    const projectBrief = await fetchProjectBrief(fileKey);
    console.log(
      projectBrief
        ? `[review] found project brief (${projectBrief.length} chars) (${elapsed()})`
        : `[review] no "Project Brief" page found, skipping (${elapsed()})`
    );

    // 5. Ask Claude for a set of localized critique points
    console.log(`[review] calling Claude...`);
    const annotations = await getDesignAnnotations({
      frame,
      designSystemReferenceText,
      guidelines,
      projectBrief,
    });
    console.log(`[review] got ${annotations.length} annotation(s) from Claude (${elapsed()})`);

    // 6. Look up the frame's real size, so each annotation's 0-1 fraction
    //    position can be converted into Figma's node-offset coordinates
    const dims = await getNodeDimensions(fileKey, nodeId);

    // 7. Post one pinned comment per annotation, at its corresponding spot
    console.log(`[review] posting ${annotations.length} comment(s) to Figma...`);
    const commentIds: string[] = [];
    for (const annotation of annotations) {
      const clampedX = Math.min(1, Math.max(0, annotation.x));
      const clampedY = Math.min(1, Math.max(0, annotation.y));
      const offset = dims
        ? { x: clampedX * dims.width, y: clampedY * dims.height }
        : { x: 0, y: 0 };
      const commentId = await postFigmaComment(fileKey, nodeId, annotation.comment, offset);
      commentIds.push(commentId);
    }
    console.log(`[review] done (${elapsed()})`);

    // 8. Log the result
    logReview({
      fileKey,
      nodeId,
      status: "success",
      critique: JSON.stringify(annotations),
      figmaCommentId: commentIds.join(","),
    });

    return res.json({ annotations, figmaCommentIds: commentIds });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    logReview({
      fileKey,
      nodeId,
      status: "error",
      error: message,
    });

    return res.status(500).json({ error: message });
  }
});

// Figma's Plugin API has no way to create comments -- only the REST API
// does -- so the backend posts them directly rather than handing critiques
// back for the plugin to write itself (unlike the old Dev Mode annotations
// approach, which the team has since decided against in favor of comments).
const CATEGORY_LABELS_BY_LANGUAGE: Record<ReviewLanguage, Record<string, string>> = {
  en: {
    project_brief: "Project Brief",
    design_system: "Design System Guidelines",
    accessibility_usability: "Accessibility & Usability",
    flow_logic: "Flow Logic",
  },
  ja: {
    project_brief: "プロジェクト概要",
    design_system: "デザインシステムガイドライン",
    accessibility_usability: "アクセシビリティ・ユーザビリティ",
    flow_logic: "フローロジック",
  },
  "zh-Hant": {
    project_brief: "專案簡介",
    design_system: "設計系統指南",
    accessibility_usability: "無障礙與易用性",
    flow_logic: "流程邏輯",
  },
  "zh-Hans": {
    project_brief: "项目简介",
    design_system: "设计系统指南",
    accessibility_usability: "无障碍与易用性",
    flow_logic: "流程逻辑",
  },
};

const VALID_LANGUAGES: ReviewLanguage[] = ["en", "ja", "zh-Hant", "zh-Hans"];

function parseLanguage(value: unknown): ReviewLanguage {
  return VALID_LANGUAGES.includes(value as ReviewLanguage) ? (value as ReviewLanguage) : "en";
}

const VALID_PLATFORMS: ReviewPlatform[] = ["web", "mobile"];

function parsePlatform(value: unknown): ReviewPlatform {
  return VALID_PLATFORMS.includes(value as ReviewPlatform) ? (value as ReviewPlatform) : "web";
}

/**
 * Called by the Figma plugin, which runs inside Figma itself. Unlike
 * /review, the plugin already has the rendered frame (via exportAsync) and
 * the frame's own layer tree, so this endpoint takes those directly instead
 * of fetching them from the Figma REST API -- and, after Claude critiques
 * the frame, posts each finding as a comment pinned to the specific layer
 * it's about (tagged with its category and which element it refers to),
 * rather than a generic pin at an x/y coordinate.
 */
app.post("/plugin-review", async (req: Request, res: Response) => {
  const {
    fileKey,
    nodeId,
    frameWidth,
    frameHeight,
    fileKeyVerified,
    projectBrief: providedProjectBrief,
    frameImage,
    nodes,
    existingAnnotations,
    pageNodeId,
    language,
    platform,
  } = req.body ?? {};
  const reviewLanguage = parseLanguage(language);
  const reviewPlatform = parsePlatform(platform);

  if (typeof fileKey !== "string" || typeof nodeId !== "string") {
    return res.status(400).json({
      error: "Request body must include string fields 'fileKey' and 'nodeId'",
    });
  }
  if (typeof frameImage !== "string" || frameImage.length === 0) {
    return res.status(400).json({
      error: "Request body must include a base64-encoded PNG string field 'frameImage'",
    });
  }
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return res.status(400).json({
      error: "Request body must include a non-empty 'nodes' array (the frame's candidate layers)",
    });
  }

  // The plugin remembers once a link has been confirmed (it's stored in the
  // Figma file, so it can't go stale), and then skips this Figma API read.
  if (fileKeyVerified !== true && typeof frameWidth === "number" && typeof frameHeight === "number") {
    const mismatch = await verifyFileMatchesLocalNode(fileKey, nodeId, frameWidth, frameHeight);
    if (mismatch) {
      return res.status(400).json({ error: mismatch });
    }
  }

  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  try {
    const { annotations, comments, omittedCount } = await Promise.race([
      (async () => {
        // 1-4. These four lookups are all independent of each other -- run
        //    them concurrently instead of one after another, since none
        //    needs another's result.
        console.log(
          `[plugin-review] fetching design-system reference, guidelines, project brief, and past feedback...`
        );
        const [designSystemReferenceText, guidelines, projectBrief, disfavoredExamples] = await Promise.all([
          getDesignSystemReference(
            reviewPlatform,
            nodes.flatMap((n: any) => (n.isComponentInstance && n.mainComponentName ? [n.mainComponentName] : []))
          ),
          getGuidelines(),
          resolveProjectBrief(providedProjectBrief, fileKey, pageNodeId),
          getRecentDownvotedComments(),
        ]);
        console.log(
          (projectBrief
            ? `[plugin-review] found project brief (${projectBrief.length} chars)`
            : `[plugin-review] no "Project Brief" section found`) + ` (${elapsed()})`
        );

        // 5. Ask Claude for a set of critique points, each bound to a layer id
        console.log(`[plugin-review] calling Claude...`);
        const annotations = await getNodeBoundAnnotations({
          frame: { base64: frameImage, mediaType: "image/png" },
          nodes: nodes as NodeInfo[],
          designSystemReferenceText,
          guidelines,
          projectBrief,
          existingAnnotations: Array.isArray(existingAnnotations) ? existingAnnotations : undefined,
          language: reviewLanguage,
          platform: reviewPlatform,
          disfavoredExamples,
        });
        console.log(`[plugin-review] got ${annotations.length} annotation(s) from Claude (${elapsed()})`);

        // 6. Post each critique as a comment pinned to the layer it's about,
        //    tagged with its category and a natural description of the
        //    element (Claude's own elementDescription -- much more legible
        //    than the raw layer name/metadata). Posted concurrently -- each
        //    is independent, and postFigmaComment retries on its own if
        //    Figma rate-limits a burst -- rather than one at a time, which
        //    was a meaningful chunk of a review's total latency for
        //    anything with several comments.
        const postable = prioritize(annotations).slice(0, MAX_COMMENTS_PER_REVIEW);
        const omittedCount = annotations.length - postable.length;
        console.log(
          `[plugin-review] posting ${postable.length} of ${annotations.length} comment(s) to Figma...`
        );
        const comments = await Promise.all(
          postable.map(async (annotation) => {
            const categoryLabel =
              CATEGORY_LABELS_BY_LANGUAGE[reviewLanguage][annotation.category] ?? annotation.category;
            const message = `[${categoryLabel}] ${annotation.elementDescription}: ${annotation.comment}`;
            try {
              const commentId = await postFigmaComment(fileKey, annotation.nodeId, message);
              return {
                nodeId: annotation.nodeId,
                category: annotation.category,
                categoryLabel,
                elementDescription: annotation.elementDescription,
                comment: annotation.comment,
                commentId,
                ok: true,
              };
            } catch (err) {
              return {
                nodeId: annotation.nodeId,
                category: annotation.category,
                categoryLabel,
                elementDescription: annotation.elementDescription,
                comment: annotation.comment,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          })
        );
        console.log(`[plugin-review] done (${elapsed()})`);
        return { annotations, comments, omittedCount };
      })(),
      reviewTimeout(),
    ]);

    // 7. Log the result
    logReview({
      fileKey,
      nodeId,
      status: "success",
      critique: JSON.stringify(annotations),
      annotatedNodeIds: comments.filter((c) => c.ok).map((c) => c.nodeId).join(","),
    });

    return res.json({ comments, omittedCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    logReview({
      fileKey,
      nodeId,
      status: "error",
      error: message,
    });

    return res.status(500).json({ error: message });
  }
});

/**
 * Called when a reviewer thumbs up/down a specific comment the app posted,
 * right in the plugin's results list. Thumbs-down comments feed back into
 * future reviews as "avoid comments like these" examples (see
 * getRecentDownvotedComments and its use in getNodeBoundAnnotations /
 * getUserFlowCritique) -- this is the app's only current mechanism for
 * improving comment quality from real team judgment over time.
 */
app.post("/comment-feedback", async (req: Request, res: Response) => {
  const { fileKey, nodeId, figmaCommentId, category, elementDescription, comment, verdict, commenterName, reasonTags } =
    req.body ?? {};

  if (typeof fileKey !== "string" || typeof nodeId !== "string") {
    return res.status(400).json({
      error: "Request body must include string fields 'fileKey' and 'nodeId'",
    });
  }
  if (typeof comment !== "string" || comment.length === 0) {
    return res.status(400).json({ error: "Request body must include a non-empty string field 'comment'" });
  }
  if (verdict !== "up" && verdict !== "down") {
    return res.status(400).json({ error: "Request body's 'verdict' field must be 'up' or 'down'" });
  }

  try {
    await appendCommentReactionRow({
      fileKey,
      nodeId,
      figmaCommentId: typeof figmaCommentId === "string" ? figmaCommentId : undefined,
      category: typeof category === "string" ? category : undefined,
      elementDescription: typeof elementDescription === "string" ? elementDescription : undefined,
      comment,
      verdict,
      commenterName: typeof commenterName === "string" ? commenterName : undefined,
      reasonTags: Array.isArray(reasonTags) ? reasonTags.filter((t) => typeof t === "string") : undefined,
    });
    return res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

/**
 * Called from the Figma plugin's "Leave Feedback" form: general feedback
 * about the app itself (not tied to a specific review comment), logged as a
 * new row in the team's feedback Google Sheet -- see src/sheets.ts.
 */
app.post("/app-feedback", async (req: Request, res: Response) => {
  const { comment, categories, commenterName, projectName } = req.body ?? {};

  if (typeof comment !== "string" || comment.length === 0) {
    return res.status(400).json({ error: "Request body must include a non-empty string field 'comment'" });
  }
  if (!Array.isArray(categories) || categories.some((c) => typeof c !== "string")) {
    return res.status(400).json({ error: "Request body must include a 'categories' array of strings" });
  }
  if (typeof commenterName !== "string" || commenterName.length === 0) {
    return res.status(400).json({ error: "Request body must include a non-empty string field 'commenterName'" });
  }

  try {
    await appendFeedbackRow({
      comment,
      categories,
      commenterName,
      projectName: typeof projectName === "string" && projectName.length > 0 ? projectName : undefined,
    });
    return res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

/**
 * Called by the Figma plugin's "Review User Flow" button: reviews a set of
 * connected frames (screens) as a whole -- does the flow fulfill the
 * project brief, and is the sequence itself logical/user-friendly -- as
 * opposed to /plugin-review's single-frame UI/design-system focus.
 * Deliberately doesn't touch design-system references/guidelines.
 */
app.post("/flow-review", async (req: Request, res: Response) => {
  const {
    fileKey,
    fileKeyVerified,
    projectBrief: providedProjectBrief,
    sectionNodeId,
    frames,
    connections,
    pageNodeId,
    frameAnnotations,
    language,
  } = req.body ?? {};
  const reviewLanguage = parseLanguage(language);

  if (typeof fileKey !== "string" || typeof sectionNodeId !== "string") {
    return res.status(400).json({
      error: "Request body must include string fields 'fileKey' and 'sectionNodeId'",
    });
  }
  if (!Array.isArray(frames) || frames.length < 2) {
    return res.status(400).json({
      error: "Request body must include a 'frames' array with at least 2 frames",
    });
  }

  const [firstFrame] = frames;
  if (
    fileKeyVerified !== true &&
    typeof firstFrame?.nodeId === "string" &&
    typeof firstFrame?.width === "number" &&
    typeof firstFrame?.height === "number"
  ) {
    const mismatch = await verifyFileMatchesLocalNode(fileKey, firstFrame.nodeId, firstFrame.width, firstFrame.height);
    if (mismatch) {
      return res.status(400).json({ error: mismatch });
    }
  }

  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  try {
    const { critiques, comments, omittedCount } = await Promise.race([
      (async () => {
        // 1. Look for a "Project Brief" section on the SAME PAGE as the
        //    section being reviewed -- never one that happens to live on a
        //    different page.
        console.log(`[flow-review] fetching project brief and past feedback...`);
        const [projectBrief, disfavoredExamples] = await Promise.all([
          resolveProjectBrief(providedProjectBrief, fileKey, pageNodeId),
          getRecentDownvotedComments(),
        ]);
        console.log(
          (projectBrief
            ? `[flow-review] found project brief (${projectBrief.length} chars)`
            : `[flow-review] no "Project Brief" section found`) + ` (${elapsed()})`
        );

        // 2. Ask Claude to judge the flow as a whole
        console.log(`[flow-review] calling Claude with ${frames.length} frame(s)...`);
        type RequestFrame = { nodeId: string; name: string; image: string; width?: number; height?: number };
        const requestFrames = frames as RequestFrame[];
        const flowFrames = requestFrames.map((f) => ({
          nodeId: f.nodeId,
          name: f.name,
          image: { base64: f.image, mediaType: "image/png" as const },
        }));
        const frameDimsById = new Map(
          requestFrames
            .filter((f) => typeof f.width === "number" && typeof f.height === "number")
            .map((f) => [f.nodeId, { width: f.width as number, height: f.height as number }])
        );
        const critiques = await getUserFlowCritique({
          frames: flowFrames,
          connections: Array.isArray(connections) ? (connections as FlowConnection[]) : [],
          projectBrief,
          frameAnnotations: Array.isArray(frameAnnotations) ? (frameAnnotations as FlowFrameAnnotation[]) : undefined,
          language: reviewLanguage,
          disfavoredExamples,
        });
        console.log(`[flow-review] got ${critiques.length} critique(s) from Claude (${elapsed()})`);

        // 3. Post each critique as a comment pinned to the frame it's
        //    about, concurrently rather than one at a time -- see the
        //    matching note in /plugin-review above.
        const postable = prioritize(critiques).slice(0, MAX_COMMENTS_PER_REVIEW);
        const omittedCount = critiques.length - postable.length;
        console.log(`[flow-review] posting ${postable.length} of ${critiques.length} comment(s) to Figma...`);
        const comments = await Promise.all(
          postable.map(async (critique) => {
            const categoryLabel = CATEGORY_LABELS_BY_LANGUAGE[reviewLanguage][critique.category] ?? critique.category;
            const message = `[${categoryLabel}] ${critique.elementDescription}: ${critique.comment}`;
            const dims = frameDimsById.get(critique.frameId);
            const clampedX = Math.min(1, Math.max(0, critique.x));
            const clampedY = Math.min(1, Math.max(0, critique.y));
            const offset = dims ? { x: clampedX * dims.width, y: clampedY * dims.height } : { x: 0, y: 0 };
            try {
              const commentId = await postFigmaComment(fileKey, critique.frameId, message, offset);
              return {
                nodeId: critique.frameId,
                category: critique.category,
                categoryLabel,
                elementDescription: critique.elementDescription,
                comment: critique.comment,
                commentId,
                ok: true,
              };
            } catch (err) {
              return {
                nodeId: critique.frameId,
                category: critique.category,
                categoryLabel,
                elementDescription: critique.elementDescription,
                comment: critique.comment,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          })
        );
        console.log(`[flow-review] done (${elapsed()})`);
        return { critiques, comments, omittedCount };
      })(),
      reviewTimeout(),
    ]);

    // 4. Log the result
    logReview({
      fileKey,
      nodeId: sectionNodeId,
      status: "success",
      critique: JSON.stringify(critiques),
      annotatedNodeIds: comments.filter((c) => c.ok).map((c) => c.nodeId).join(","),
    });

    return res.json({ comments, omittedCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    logReview({
      fileKey,
      nodeId: sectionNodeId,
      status: "error",
      error: message,
    });

    return res.status(500).json({ error: message });
  }
});

/**
 * Standalone page for turning meeting minutes into candidate guidelines --
 * not tied to any specific Figma file, so it lives here instead of in the
 * plugin. The page itself has no sensitive data (see the access-code
 * exemption above); its own JS prompts for/stores the code before calling
 * /extract-guidelines or /plan-guideline-updates.
 */
app.get("/guidelines-review", (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, "..", "public", "guidelines-review.html"));
});

/**
 * Reads a meeting minutes Google Doc and pulls out candidate guidelines --
 * the first step of the semi-automatic guidelines-update flow. Candidates
 * aren't tested against a synthetic mockup (that cost more API calls than
 * it was worth); instead /plan-guideline-updates checks each one against
 * the existing guidelines text directly, and real enforcement is proven
 * out the next time an actual Figma review runs against the updated file.
 */
app.post("/extract-guidelines", async (req: Request, res: Response) => {
  const { minutesDocUrl, language } = req.body ?? {};

  if (typeof minutesDocUrl !== "string" || minutesDocUrl.trim().length === 0) {
    return res.status(400).json({
      error: "Request body must include a non-empty string field 'minutesDocUrl'",
    });
  }

  try {
    const minutesText = await fetchDriveFileText(minutesDocUrl.trim());
    if (minutesText.length === 0) {
      return res.status(400).json({ error: "The meeting minutes document appears to be empty" });
    }

    const candidates = await extractCandidateGuidelines(minutesText, parseLanguage(language));
    return res.json({ candidates });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

/**
 * Given guidelines a human selected from the extracted candidates, decides
 * which existing section of the guidelines doc each belongs under -- or
 * whether it needs a new section -- and lists every existing rule that's
 * similar to or contradicts it, so the human can decide whether to add it
 * alongside those or replace one of them. Read-only, no write yet; the
 * page shows this for review before POSTing to /apply-guideline-updates.
 * See src/guidelinePlacement.ts.
 */
const VALID_CANDIDATE_PLATFORMS = ["web", "mobile", "both"];

app.post("/plan-guideline-updates", async (req: Request, res: Response) => {
  const { candidates, language } = req.body ?? {};

  const valid =
    Array.isArray(candidates) &&
    candidates.length > 0 &&
    candidates.every(
      (c) =>
        c &&
        typeof c.guideline === "string" &&
        c.guideline.length > 0 &&
        VALID_CANDIDATE_PLATFORMS.includes(c.platform)
    );
  if (!valid) {
    return res.status(400).json({
      error:
        "Request body must include a non-empty array 'candidates', each with a non-empty " +
        "string 'guideline' and a 'platform' of 'web', 'mobile', or 'both'",
    });
  }

  try {
    const existingContent = (await getGuidelines()) ?? "";
    const placements = await planGuidelinePlacements(candidates, existingContent, parseLanguage(language));
    return res.json({ placements });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

/**
 * Writes the human-confirmed placement/replacement decisions to the
 * guidelines .md file. See src/driveWrite.ts.
 */
app.post("/apply-guideline-updates", async (req: Request, res: Response) => {
  const { items } = req.body ?? {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      error: "Request body must include a non-empty array 'items'",
    });
  }
  const valid = items.every(
    (item) =>
      item &&
      typeof item.guideline === "string" &&
      typeof item.section === "string" &&
      typeof item.isNewSection === "boolean"
  );
  if (!valid) {
    return res.status(400).json({
      error: "Each item must include string 'guideline', string 'section', and boolean 'isNewSection'",
    });
  }

  try {
    await applyGuidelineUpdates(items);
    return res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`Figma review server listening on http://localhost:${PORT}`);
  warmDesignSystemReference();
});
