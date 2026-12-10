import { listFileComments, postFileComment } from "./figma";

/**
 * Review feedback (thumbs up/down on a posted comment) is stored as comments
 * on one dedicated Figma file (FEEDBACK_FIGMA_FILE_KEY): it needs no extra
 * service or account, is shared by the whole team, and can be read and
 * cleaned up by hand right in Figma.
 *
 * Each reaction is one comment in a fixed, parseable shape:
 *
 *   [Design Review Feedback] down | Bug, Inaccurate
 *   Category: design_system
 *   Element: Primary button
 *   By: Taro
 *   Source: <fileKey> <nodeId>
 *   Comment: <the review comment that was rated>
 */

const HEADER = "[Design Review Feedback]";
const MAX_COMMENT_CHARS = 1500;
const CACHE_MS = 10 * 60_000;

export interface CommentReactionInput {
  fileKey: string;
  nodeId: string;
  category?: string;
  elementDescription?: string;
  comment: string;
  verdict: "up" | "down";
  commenterName?: string;
  reasonTags?: string[];
}

export interface ReactionRow {
  timestamp: string;
  verdict: string;
  reasonTags: string;
  category: string;
  elementDescription: string;
  comment: string;
  commenterName: string;
}

export interface DownvotedComment {
  comment: string;
  reasonTags: string | null;
}

function getFeedbackFileKey(): string {
  const key = process.env.FEEDBACK_FIGMA_FILE_KEY;
  if (!key) {
    throw new Error("FEEDBACK_FIGMA_FILE_KEY is not set (the file key of the Figma feedback file)");
  }
  return key;
}

const oneLine = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export async function appendCommentReactionRow(input: CommentReactionInput): Promise<void> {
  const tags = input.reasonTags && input.reasonTags.length > 0 ? input.reasonTags.join(", ") : "";
  const message = [
    `${HEADER} ${input.verdict}${tags ? ` | ${tags}` : ""}`,
    `Category: ${oneLine(input.category)}`,
    `Element: ${oneLine(input.elementDescription)}`,
    `By: ${oneLine(input.commenterName)}`,
    `Source: ${input.fileKey} ${input.nodeId}`,
    `Comment: ${input.comment.slice(0, MAX_COMMENT_CHARS)}`,
  ].join("\n");
  await postFileComment(getFeedbackFileKey(), message);
  cache = undefined; // next read should include this one
}

function parse(message: string, createdAt: string): ReactionRow | undefined {
  if (!message.startsWith(HEADER)) return undefined;
  const lines = message.split("\n");
  const head = lines[0].slice(HEADER.length).trim().match(/^(up|down)(?:\s*\|\s*(.*))?$/);
  if (!head) return undefined;
  const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
  const commentIndex = lines.findIndex((l) => l.startsWith("Comment: "));
  const comment = commentIndex === -1 ? "" : [lines[commentIndex].slice(9), ...lines.slice(commentIndex + 1)].join("\n");
  return {
    timestamp: createdAt,
    verdict: head[1],
    reasonTags: head[2] ?? "",
    category: field("Category"),
    elementDescription: field("Element"),
    comment,
    commenterName: field("By"),
  };
}

let cache: { rows: ReactionRow[]; at: number } | undefined;

/** All reactions, oldest first. Cached briefly: Figma's comment API is rate limited. */
async function fetchReactionRows(): Promise<ReactionRow[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  try {
    const comments = await listFileComments(getFeedbackFileKey());
    const rows = comments
      .filter((c) => !c.parent_id)
      .flatMap((c) => {
        const row = parse(c.message, c.created_at);
        return row ? [row] : [];
      })
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    cache = { rows, at: Date.now() };
    return rows;
  } catch (err) {
    if (cache) return cache.rows; // stale beats nothing
    throw err;
  }
}

/**
 * Recent thumbs-down comments, used as "avoid comments like these" examples
 * in review prompts (see src/claude.ts). Most recent first, capped so a long
 * history doesn't bloat the prompt.
 */
export async function getRecentDownvotedComments(limit = 15): Promise<DownvotedComment[]> {
  const rows = await fetchReactionRows();
  return rows
    .filter((r) => r.verdict === "down")
    .slice(-limit)
    .reverse()
    .map((r) => ({ comment: r.comment, reasonTags: r.reasonTags || null }));
}

/** Most recent reactions of either verdict, for the /comment-feedback inspection endpoint. */
export async function listCommentFeedback(limit = 20): Promise<ReactionRow[]> {
  const rows = await fetchReactionRows();
  return rows.slice(-limit).reverse();
}
