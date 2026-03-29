import { Tool, Toolkit } from "@effect/ai";
import { Effect, Schema } from "effect";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { logDebug } from "./log";
import { runPipeline } from "./pipeline";
import type { Thread } from "./thread";

export type ThreadAccessor = (id: string) => Thread | undefined;

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const ListFiles = Tool.make("ListFiles", {
  description:
    "List files and directories. Returns one entry per line. Directories end with '/'. " +
    "Optionally filter entries by a substring match.",
  parameters: {
    directory: Schema.NullOr(Schema.String),
    filter: Schema.NullOr(Schema.String),
  },
  success: Schema.String,
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

const ReadFile = Tool.make("ReadFile", {
  description:
    "Read the contents of a file. Optionally specify 1-indexed start/end line numbers " +
    "to read a slice of the file.",
  parameters: {
    path: Schema.String,
    startLine: Schema.NullOr(Schema.Number),
    endLine: Schema.NullOr(Schema.Number),
  },
  success: Schema.String,
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

const WriteFile = Tool.make("WriteFile", {
  description: "Create or completely replace a file with the given content.",
  parameters: {
    path: Schema.String,
    content: Schema.String,
  },
  success: Schema.Struct({ bytesWritten: Schema.Number }),
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
});

const ReplaceInFile = Tool.make("ReplaceInFile", {
  description:
    "Replace the first occurrence of `search` with `replace` in a file. " +
    "If startLine/endLine are provided the search is constrained to that 1-indexed line range.",
  parameters: {
    path: Schema.String,
    search: Schema.String,
    replace: Schema.String,
    startLine: Schema.NullOr(Schema.Number),
    endLine: Schema.NullOr(Schema.Number),
  },
  success: Schema.Struct({ replacements: Schema.Number }),
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
});

const WebSearch = Tool.make("WebSearch", {
  description:
    "Search the web using Exa AI. Returns relevant results with titles, URLs, and text content. " +
    "Use this to find documentation, research, code examples, or any web-based information. " +
    "Optionally restrict results to specific domains or a date range.",
  parameters: {
    query: Schema.String,
    numResults: Schema.NullOr(Schema.Number),
    includeDomains: Schema.NullOr(Schema.Array(Schema.String)),
    excludeDomains: Schema.NullOr(Schema.Array(Schema.String)),
    startPublishedDate: Schema.NullOr(Schema.String),
    category: Schema.NullOr(
      Schema.Literal(
        "company",
        "research paper",
        "news",
        "pdf",
        "personal site",
      ),
    ),
  },
  success: Schema.String,
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

const ReadOnlyRunPipeline = Tool.make("RunPipeline", {
  description:
    "Run a restricted shell-like read-only pipeline. Only the listed commands are available, " +
    "with a subset of their usual flags. This is NOT a full shell: no loops, no conditionals, " +
    "no command separators (`;`, `&&`, `||`), no subshells, no env vars.\n" +
    "Supported commands and flags:\n" +
    "  grep [-r/-R, -n, -i, -v, -l, -c, -E, -H, -w] pattern [files...]\n" +
    "  find [dir] [-name pattern] [-type f/d] [-maxdepth N]\n" +
    "  cat, head [-n N], tail [-n N], sort [-r, -n, -u], uniq [-i, -c, -d]\n" +
    "  wc [-l, -w, -c], ls [-l, -a, -R], echo\n" +
    "  xargs <command> [args...] (passes piped lines as additional args)\n" +
    "  pwd\n" +
    "Supports pipes `|`, quotes, and globs.\n" +
    "Note: grep uses JavaScript regex, not POSIX BRE. Use `grep -E \"a|b\"` for alternation, NOT `grep \"a\\|b\"`.\n" +
    "Examples: `grep -rni \"TODO\" src/`, `find src -name \"*.ts\" | xargs grep \"import\"`, " +
    "`cat file.ts | grep -E \"import|require\" | sort`.",
  parameters: {
    command: Schema.String,
    cwd: Schema.NullOr(Schema.String),
  },
  success: Schema.Struct({
    stdout: Schema.String,
    stderr: Schema.String,
    exitCode: Schema.Number,
    truncated: Schema.Boolean,
  }),
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

const RunPipeline = Tool.make("RunPipeline", {
  description:
    "Run a restricted shell-like linear pipeline. Only the listed commands are available, " +
    "with a subset of their usual flags. This is NOT a full shell: no loops, no conditionals, " +
    "no command separators (`;`, `&&`, `||`), no subshells, no env vars.\n" +
    "Supported commands and flags:\n" +
    "  grep [-r/-R, -n, -i, -v, -l, -c, -E, -H, -w] pattern [files...]\n" +
    "  find [dir] [-name pattern] [-type f/d] [-maxdepth N]\n" +
    "  sed [-i] [-e] 's/pattern/replacement/[flags]' [files...]\n" +
    "  cat, head [-n N], tail [-n N], sort [-r, -n, -u], uniq [-i, -c, -d]\n" +
    "  wc [-l, -w, -c], ls [-l, -a, -R], echo\n" +
    "  xargs <command> [args...] (passes piped lines as additional args)\n" +
    "  cp, mv, rm [-r/-f], mkdir [-p], touch, chmod, ln, pwd, cd\n" +
    "Supports pipes `|`, output redirection `>` and `>>`, quotes, and globs.\n" +
    "Note: grep uses JavaScript regex, not POSIX BRE. Use `grep -E \"a|b\"` for alternation, NOT `grep \"a\\|b\"`.\n" +
    "Examples: `grep -rni \"TODO\" src/`, `find src -name \"*.ts\" | xargs grep \"import\"`, " +
    "`sed -i \"s/foo/bar/g\" file.ts`, `cat file.ts | grep -E \"import|require\" | sort > imports.txt`.",
  parameters: {
    command: Schema.String,
    cwd: Schema.NullOr(Schema.String),
  },
  success: Schema.Struct({
    stdout: Schema.String,
    stderr: Schema.String,
    exitCode: Schema.Number,
    truncated: Schema.Boolean,
  }),
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
});

const GetThreadInfo = Tool.make("GetThreadInfo", {
  description:
    "Get information about a thread by its ID, including parent/handed-off threads. " +
    "Returns the total message count, whether the thread is archived, and the archived summary if available. " +
    "Use this to recall what was discussed in previous threads. " +
    "Always use this tool first to understand a thread before reading its messages.",
  parameters: {
    threadId: Schema.String,
  },
  success: Schema.Struct({
    messageCount: Schema.Number,
    archived: Schema.Boolean,
    summary: Schema.NullOr(Schema.String),
  }),
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

const ReadThreadMessages = Tool.make("ReadThreadMessages", {
  description:
    "Read messages from a thread by ID within a given index range (0-based, max 50 messages per call). " +
    "IMPORTANT: Only use this tool when the summary from GetThreadInfo is insufficient and you " +
    "need to examine specific messages in detail. Reading full message history is expensive and " +
    "fills up context quickly — prefer relying on the archived summary whenever possible.",
  parameters: {
    threadId: Schema.String,
    startIndex: Schema.Number,
    endIndex: Schema.Number,
  },
  success: Schema.String,
  failure: Schema.Struct({ message: Schema.String }),
  failureMode: "return" as const,
}).annotate(Tool.Readonly, true);

// ---------------------------------------------------------------------------
// Toolkits
// ---------------------------------------------------------------------------

export const CodingToolkit = Toolkit.make(
  ListFiles,
  ReadFile,
  WriteFile,
  ReplaceInFile,
  WebSearch,
  RunPipeline,
  GetThreadInfo,
  ReadThreadMessages,
);

export const ReadOnlyCodingToolkit = Toolkit.make(
  ListFiles,
  ReadFile,
  WebSearch,
  ReadOnlyRunPipeline,
  GetThreadInfo,
  ReadThreadMessages,
);

// ---------------------------------------------------------------------------
// Shared handler implementations
// ---------------------------------------------------------------------------

type ToolFailure = { readonly message: string };

const listFilesRecursive = (
  dir: string,
  prefix: string,
  filter: string | null,
): Effect.Effect<string[], ToolFailure> =>
  Effect.gen(function* () {
    const entries = yield* Effect.tryPromise({
      try: () => fsPromises.readdir(dir, { withFileTypes: true }),
      catch: (e) => ({ message: String(e) }),
    });
    let result: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        const label = `${relativePath}/`;
        if (!filter || label.includes(filter)) result.push(label);
        const nested = yield* listFilesRecursive(fullPath, relativePath, filter);
        result = result.concat(nested);
      } else {
        if (!filter || relativePath.includes(filter)) result.push(relativePath);
      }
    }
    return result;
  });

const handleListFiles = ({ directory, filter }: { directory: string | null; filter: string | null }) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:ListFiles] directory=${directory}, filter=${filter}`,
    );
    const entries = yield* listFilesRecursive(directory ?? ".", "", filter);
    const result = entries.join("\n");
    yield* logDebug(
      `[Tool:ListFiles] returned ${entries.length} entries`,
    );
    return result;
  });

const handleReadFile = (params: { path: string; startLine: number | null; endLine: number | null }) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:ReadFile] path=${params.path}, startLine=${params.startLine}, endLine=${params.endLine}`,
    );
    const content = yield* Effect.tryPromise({
      try: () => fsPromises.readFile(params.path, "utf8"),
      catch: (e) => ({ message: String(e) }),
    });
    const result =
      params.startLine !== null || params.endLine !== null
        ? (() => {
            const lines = content.split("\n");
            const start = (params.startLine ?? 1) - 1;
            const end = params.endLine ?? lines.length;
            return lines.slice(start, end).join("\n");
          })()
        : content;
    yield* logDebug(`[Tool:ReadFile] returned ${result.length} chars`);
    return result;
  });

const handleWriteFile = (params: { path: string; content: string }) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:WriteFile] path=${params.path}, content length=${params.content.length}`,
    );
    const dir = path.dirname(params.path);
    yield* Effect.tryPromise({
      try: () => fsPromises.access(dir),
      catch: (e) => ({ message: String(e) }),
    }).pipe(
      Effect.catchAll(() =>
        Effect.tryPromise({
          try: () => fsPromises.mkdir(dir, { recursive: true }),
          catch: (e) => ({ message: String(e) }),
        }),
      ),
    );
    yield* Effect.tryPromise({
      try: () => fsPromises.writeFile(params.path, params.content, "utf8"),
      catch: (e) => ({ message: String(e) }),
    });
    const result = { bytesWritten: Buffer.from(params.content).byteLength };
    yield* logDebug(
      `[Tool:WriteFile] wrote ${result.bytesWritten} bytes to ${params.path}`,
    );
    return result;
  });

const handleReplaceInFile = (params: { path: string; search: string; replace: string; startLine: number | null; endLine: number | null }) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:ReplaceInFile] path=${params.path}, search=${params.search.substring(0, 50)}, startLine=${params.startLine}, endLine=${params.endLine}`,
    );
    const content = yield* Effect.tryPromise({
      try: () => fsPromises.readFile(params.path, "utf8"),
      catch: (e) => ({ message: String(e) }),
    });
    const lines = content.split("\n");
    const start = (params.startLine ?? 1) - 1;
    const end = params.endLine ?? lines.length;

    const before = lines.slice(0, start);
    const region = lines.slice(start, end);
    const after = lines.slice(end);

    const regionText = region.join("\n");
    if (!regionText.includes(params.search)) {
      yield* logDebug(
        `[Tool:ReplaceInFile] 0 replacements in ${params.path}`,
      );
      return { replacements: 0 };
    }
    const updated = regionText.replace(params.search, params.replace);
    const newContent = [
      ...before,
      ...updated.split("\n"),
      ...after,
    ].join("\n");
    yield* Effect.tryPromise({
      try: () => fsPromises.writeFile(params.path, newContent, "utf8"),
      catch: (e) => ({ message: String(e) }),
    });
    yield* logDebug(
      `[Tool:ReplaceInFile] 1 replacements in ${params.path}`,
    );
    return { replacements: 1 };
  });

const handleWebSearch = (exaApiKey: string) => (params: {
  query: string;
  numResults: number | null;
  includeDomains: readonly string[] | null;
  excludeDomains: readonly string[] | null;
  startPublishedDate: string | null;
  category: "company" | "research paper" | "news" | "pdf" | "personal site" | null;
}) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:WebSearch] query=${params.query}, numResults=${params.numResults}`,
    );
    const body: Record<string, unknown> = {
      query: params.query,
      numResults: params.numResults ?? 5,
      type: "auto",
      contents: {
        text: { maxCharacters: 3000 },
      },
    };
    if (params.includeDomains) body.includeDomains = params.includeDomains;
    if (params.excludeDomains) body.excludeDomains = params.excludeDomains;
    if (params.startPublishedDate) body.startPublishedDate = params.startPublishedDate;
    if (params.category) body.category = params.category;

    const res = yield* Effect.tryPromise({
      try: () =>
        fetch("https://api.exa.ai/search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": exaApiKey,
          },
          body: JSON.stringify(body),
        }),
      catch: (e) => ({ message: String(e) }),
    });

    if (!res.ok) {
      const text = yield* Effect.tryPromise({
        try: () => res.text(),
        catch: (e) => ({ message: String(e) }),
      });
      return yield* Effect.fail({ message: `Exa API error ${res.status}: ${text}` });
    }

    const data = yield* Effect.tryPromise({
      try: () =>
        res.json() as Promise<{
          results: Array<{
            title?: string;
            url: string;
            publishedDate?: string;
            text?: string;
          }>;
        }>,
      catch: (e) => ({ message: String(e) }),
    });

    const result = data.results
      .map(
        (r) =>
          `### ${r.title ?? "(no title)"}\nURL: ${r.url}${r.publishedDate ? `\nPublished: ${r.publishedDate}` : ""}${r.text ? `\n\n${r.text}` : ""}`,
      )
      .join("\n\n---\n\n");

    yield* logDebug(
      `[Tool:WebSearch] returned ${result.length} chars`,
    );
    return result;
  });

const handleRunPipeline = (readOnly: boolean) => (params: { command: string; cwd: string | null }) =>
  Effect.gen(function* () {
    yield* logDebug(
      `[Tool:RunPipeline] command=${params.command}, cwd=${params.cwd}`,
    );
    const result = runPipeline(params.command, params.cwd ?? ".", 100000, readOnly);
    yield* logDebug(
      `[Tool:RunPipeline] exitCode=${result.exitCode}, stdout=${result.stdout.length} chars, truncated=${result.truncated}`,
    );
    return result;
  });

const handleGetThreadInfo = (threadAccessor: ThreadAccessor) => (params: { threadId: string }) =>
  Effect.gen(function* () {
    yield* logDebug(`[Tool:GetThreadInfo] threadId=${params.threadId}`);
    const thread = threadAccessor(params.threadId);
    if (!thread) {
      return yield* Effect.fail({ message: `Thread not found: ${params.threadId}` });
    }
    return {
      messageCount: thread.messageCount,
      archived: thread.archived,
      summary: thread.archivedSummary ?? null,
    };
  });

const handleReadThreadMessages = (threadAccessor: ThreadAccessor) => (params: { threadId: string; startIndex: number; endIndex: number }) =>
  Effect.gen(function* () {
    yield* logDebug(`[Tool:ReadThreadMessages] threadId=${params.threadId}, range=[${params.startIndex}, ${params.endIndex})`);
    const thread = threadAccessor(params.threadId);
    if (!thread) {
      return yield* Effect.fail({ message: `Thread not found: ${params.threadId}` });
    }
    const messages = thread.getMessages(params.startIndex, params.endIndex);
    const serialized = messages.map((m) => {
      if (m.role === "tool" && "toolCalls" in m) {
        return `[tool] ${m.toolCalls.map((tc) => `${tc.name}(${JSON.stringify(tc.params)}) => ${JSON.stringify(tc.result)}`).join("; ")}`;
      }
      return `[${m.role}] ${(m as any).content ?? ""}`;
    }).join("\n");
    yield* logDebug(`[Tool:ReadThreadMessages] returned ${messages.length} messages`);
    return serialized;
  });

// ---------------------------------------------------------------------------
// Layer constructors
// ---------------------------------------------------------------------------

export const makeCodingToolkitLayer = (exaApiKey: string, threadAccessor: ThreadAccessor) => CodingToolkit.toLayer({
  ListFiles: handleListFiles,
  ReadFile: handleReadFile,
  WriteFile: handleWriteFile,
  ReplaceInFile: handleReplaceInFile,
  WebSearch: handleWebSearch(exaApiKey),
  RunPipeline: handleRunPipeline(false),
  GetThreadInfo: handleGetThreadInfo(threadAccessor),
  ReadThreadMessages: handleReadThreadMessages(threadAccessor),
});

export const makeReadOnlyCodingToolkitLayer = (exaApiKey: string, threadAccessor: ThreadAccessor) => ReadOnlyCodingToolkit.toLayer({
  ListFiles: handleListFiles,
  ReadFile: handleReadFile,
  WebSearch: handleWebSearch(exaApiKey),
  RunPipeline: handleRunPipeline(true),
  GetThreadInfo: handleGetThreadInfo(threadAccessor),
  ReadThreadMessages: handleReadThreadMessages(threadAccessor),
});
