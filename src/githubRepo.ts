import fetch from "node-fetch";
import zlib from "zlib";

const REQUEST_TIMEOUT_MS = 30_000;

export interface RepoSource {
  /** "owner/name" */
  repo: string;
  /** Branch, tag or commit; the repo's default branch when omitted. */
  ref?: string;
  /** A read-only token, needed for private repos. */
  token?: string;
}

/**
 * Reads the regular files out of an uncompressed tar archive, as GitHub
 * serves them: every path sits under a single top-level folder
 * ("owner-repo-<sha>/"), which is stripped, and long paths arrive in PAX
 * extended headers (typeflag "x") ahead of the entry they belong to.
 */
export function* readTar(buf: Buffer): Generator<{ path: string; content: Buffer }> {
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const name = header.toString("utf-8", 0, 100).replace(/\0.*$/s, "");
    const size = parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = header.toString("utf-8", 345, 500).replace(/\0.*$/s, "");
    const body = buf.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === "x") {
      const match = body.toString("utf-8").match(/(?:^|\n)\d+ path=([^\n]*)/);
      paxPath = match ? match[1] : undefined;
      continue;
    }
    if (type === "g") continue; // global header (the commit comment): nothing to read
    const fullPath = paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = undefined;
    if (type !== "0") continue; // directories, symlinks, ...

    const slash = fullPath.indexOf("/");
    yield { path: slash === -1 ? fullPath : fullPath.slice(slash + 1), content: body };
  }
}

/**
 * Downloads the repo as one tarball and returns just the text files `want`
 * accepts -- a single request for a consistent snapshot, rather than one API
 * call per file (a design system is ~100 spec files, and per-file calls would
 * both be slow and burn through the API rate limit).
 */
export async function fetchRepoFiles(
  source: RepoSource,
  want: (path: string) => boolean
): Promise<Map<string, string>> {
  const url = `https://api.github.com/repos/${source.repo}/tarball${source.ref ? `/${encodeURIComponent(source.ref)}` : ""}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "figma-review-app",
      ...(source.token ? { Authorization: `Bearer ${source.token}` } : {}),
    },
    timeout: REQUEST_TIMEOUT_MS,
  });

  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403 || res.status === 404
        ? " (check that the token is valid, hasn't expired, and has read access to the repo)"
        : "";
    throw new Error(`GitHub ${source.repo} download failed: ${res.status}${hint}`);
  }

  const tar = zlib.gunzipSync(await res.buffer());
  const files = new Map<string, string>();
  for (const entry of readTar(tar)) {
    if (want(entry.path)) files.set(entry.path, entry.content.toString("utf-8"));
  }
  return files;
}
