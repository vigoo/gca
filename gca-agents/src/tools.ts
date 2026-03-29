import { Tool, Toolkit } from "@effect/ai";
import { Effect, Schema } from "effect";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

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

// ---------------------------------------------------------------------------
// Toolkit + handler layer
// ---------------------------------------------------------------------------

export const CodingToolkit = Toolkit.make(
  ListFiles,
  ReadFile,
  WriteFile,
  ReplaceInFile,
);

const listFilesRecursive = async (
  dir: string,
  prefix: string,
  filter: string | null,
): Promise<string[]> => {
  const entries = await fsPromises.readdir(dir, { withFileTypes: true });
  let result: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === ".git") continue;
      const label = `${relativePath}/`;
      if (!filter || label.includes(filter)) result.push(label);
      result = result.concat(
        await listFilesRecursive(fullPath, relativePath, filter),
      );
    } else {
      if (!filter || relativePath.includes(filter)) result.push(relativePath);
    }
  }
  return result;
};

export const CodingToolkitLayer = CodingToolkit.toLayer({
  ListFiles: ({ directory, filter }) =>
    Effect.gen(function* () {
      console.debug(
        `[Tool:ListFiles] directory=${directory}, filter=${filter}`,
      );
      const result = yield* Effect.tryPromise({
        try: async () =>
          (await listFilesRecursive(directory ?? ".", "", filter)).join("\n"),
        catch: (e) => ({ message: String(e) }),
      });
      console.debug(
        `[Tool:ListFiles] returned ${result.split("\n").length} entries`,
      );
      return result;
    }),

  ReadFile: (params) =>
    Effect.gen(function* () {
      console.debug(
        `[Tool:ReadFile] path=${params.path}, startLine=${params.startLine}, endLine=${params.endLine}`,
      );
      const result = yield* Effect.tryPromise({
        try: async () => {
          const content = await fsPromises.readFile(params.path, "utf8");
          if (params.startLine !== null || params.endLine !== null) {
            const lines = content.split("\n");
            const start = (params.startLine ?? 1) - 1;
            const end = params.endLine ?? lines.length;
            return lines.slice(start, end).join("\n");
          }
          return content;
        },
        catch: (e) => ({ message: String(e) }),
      });
      console.debug(`[Tool:ReadFile] returned ${result.length} chars`);
      return result;
    }),

  WriteFile: (params) =>
    Effect.gen(function* () {
      console.debug(
        `[Tool:WriteFile] path=${params.path}, content length=${params.content.length}`,
      );
      const result = yield* Effect.tryPromise({
        try: async () => {
          const dir = path.dirname(params.path);
          try {
            await fsPromises.access(dir);
          } catch {
            await fsPromises.mkdir(dir, { recursive: true });
          }
          await fsPromises.writeFile(params.path, params.content, "utf8");
          return { bytesWritten: Buffer.from(params.content).byteLength };
        },
        catch: (e) => ({ message: String(e) }),
      });
      console.debug(
        `[Tool:WriteFile] wrote ${result.bytesWritten} bytes to ${params.path}`,
      );
      return result;
    }),

  ReplaceInFile: (params) =>
    Effect.gen(function* () {
      console.debug(
        `[Tool:ReplaceInFile] path=${params.path}, search=${params.search.substring(0, 50)}, startLine=${params.startLine}, endLine=${params.endLine}`,
      );
      const result = yield* Effect.tryPromise({
        try: async () => {
          const content = await fsPromises.readFile(params.path, "utf8");
          const lines = content.split("\n");
          const start = (params.startLine ?? 1) - 1;
          const end = params.endLine ?? lines.length;

          const before = lines.slice(0, start);
          const region = lines.slice(start, end);
          const after = lines.slice(end);

          const regionText = region.join("\n");
          if (!regionText.includes(params.search)) {
            return { replacements: 0 };
          }
          const updated = regionText.replace(params.search, params.replace);
          const newContent = [
            ...before,
            ...updated.split("\n"),
            ...after,
          ].join("\n");
          await fsPromises.writeFile(params.path, newContent, "utf8");
          return { replacements: 1 };
        },
        catch: (e) => ({ message: String(e) }),
      });
      console.debug(
        `[Tool:ReplaceInFile] ${result.replacements} replacements in ${params.path}`,
      );
      return result;
    }),
});
