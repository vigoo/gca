import { BaseAgent, agent, Config, Secret } from "@golemcloud/golem-ts-sdk";
import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai";
import { FetchHttpClient } from "@effect/platform";
import { Data, Effect, Layer, Redacted } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { Thread } from "./thread";
import { CodingToolkitLayer } from "./tools";

const REPO_DIR = "/";

class ThreadNotFound extends Data.TaggedError("ThreadNotFound")<{
  readonly threadId: string;
}> {}

type CodingAgentConfig = {
  openaiApiKey: Secret<string>;
};

@agent()
export class CodingAgent extends BaseAgent {
  readonly repository: string;
  readonly branch: string;
  readonly readOnly: boolean;
  readonly config: Config<CodingAgentConfig>;
  repoInitialized: boolean = false;
  threads: Map<string, Thread> = new Map();
  activeThreadId: string;

  constructor(
    repository: string,
    branch: string,
    config: Config<CodingAgentConfig>,
  ) {
    super();
    this.repository = repository;
    this.branch = branch;
    this.config = config;
    this.readOnly = this.phantomId() !== undefined;

    const threadId = crypto.randomUUID();
    const thread = new Thread(threadId, repository, branch);
    this.threads.set(threadId, thread);
    this.activeThreadId = threadId;

    console.info(
      `[CodingAgent] Constructed: repository=${repository}, branch=${branch}, readOnly=${this.readOnly}, activeThreadId=${threadId}`,
    );
  }

  async sendPrompt(prompt: string): Promise<string> {
    return Effect.runPromise(
      Effect.gen(this, function* () {
        yield* this.initRepo();

        const thread = this.threads.get(this.activeThreadId);
        if (!thread) {
          return yield* new ThreadNotFound({ threadId: this.activeThreadId });
        }
        const apiKey = this.config.value.openaiApiKey.get();
        console.info(
          `[CodingAgent.sendPrompt] API key starts with: ${apiKey.substring(0, 10)}...`,
        );
        console.info(
          `[CodingAgent.sendPrompt] Sending prompt to thread ${this.activeThreadId}`,
        );
        const response = yield* thread
          .send(prompt)
          .pipe(
            Effect.provide(this.makeModelLayer(apiKey)),
            Effect.provide(CodingToolkitLayer),
          );
        console.info(
          `[CodingAgent.sendPrompt] Got response, length=${response.length}`,
        );
        return response;
      }),
    );
  }

  async dump(): Promise<string> {
    console.info("[CodingAgent.dump] Starting dump");
    return Effect.runPromise(
      Effect.gen(this, function* () {
        yield* this.initRepo();
        const tree = yield* this.buildTree();
        console.info(
          `[CodingAgent.dump] Dump complete, tree length=${tree.length}`,
        );
        return tree;
      }),
    );
  }

  // Private methods

  private listFilesRecursive(dir: string, prefix: string): string[] {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    let result: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        result.push(`${relativePath}/`);
        result = result.concat(this.listFilesRecursive(fullPath, relativePath));
      } else {
        result.push(relativePath);
      }
    }
    return result;
  }

  private buildTree() {
    return Effect.gen(this, function* () {
      console.info("[buildTree] Building file tree");
      const files = this.listFilesRecursive(REPO_DIR, "");
      console.info(`[buildTree] Found ${files.length} files/directories total`);

      const lines: string[] = [];
      for (const file of files) {
        const depth = file.split("/").length - 1;
        const name = file.split("/").pop()!;
        const indent = "  ".repeat(depth);
        lines.push(`${indent}${name}`);
      }

      console.debug("[buildTree] Tree construction complete");
      return lines.join("\n");
    });
  }

  private initRepo() {
    return Effect.gen(this, function* () {
      if (this.repoInitialized) {
        console.debug("[initRepo] Repository already initialized, skipping");
        return;
      }

      console.info(
        `[initRepo] Cloning repository ${this.repository} into ${REPO_DIR}`,
      );
      yield* Effect.tryPromise({
        try: () =>
          git.clone({
            fs,
            http,
            dir: REPO_DIR,
            url: this.repository,
            singleBranch: false,
            noCheckout: true,
          }),
        catch: (error) => {
          console.error(`[initRepo] Clone failed: ${error}`);
          return error;
        },
      });
      console.info("[initRepo] Clone completed successfully");

      console.debug("[initRepo] Listing local branches");
      const branches = yield* Effect.tryPromise({
        try: () => git.listBranches({ fs, dir: REPO_DIR }),
        catch: (error) => {
          console.error(`[initRepo] Listing local branches failed: ${error}`);
          return error;
        },
      });
      console.debug(`[initRepo] Local branches: ${JSON.stringify(branches)}`);

      console.debug("[initRepo] Listing remote branches");
      const remoteBranches = yield* Effect.tryPromise({
        try: () => git.listBranches({ fs, dir: REPO_DIR, remote: "origin" }),
        catch: (error) => {
          console.error(`[initRepo] Listing remote branches failed: ${error}`);
          return error;
        },
      });
      console.debug(
        `[initRepo] Remote branches: ${JSON.stringify(remoteBranches)}`,
      );

      const branchExists =
        branches.includes(this.branch) || remoteBranches.includes(this.branch);

      if (branchExists) {
        console.info(`[initRepo] Branch '${this.branch}' exists, checking out`);
        yield* Effect.tryPromise({
          try: () => git.checkout({ fs, dir: REPO_DIR, ref: this.branch }),
          catch: (error) => {
            console.error(`[initRepo] Checkout failed: ${error}`);
            return error;
          },
        });
        console.info(`[initRepo] Checked out branch '${this.branch}'`);
      } else {
        console.info(
          `[initRepo] Branch '${this.branch}' does not exist, creating it`,
        );
        yield* Effect.tryPromise({
          try: () => git.branch({ fs, dir: REPO_DIR, ref: this.branch }),
          catch: (error) => {
            console.error(`[initRepo] Branch creation failed: ${error}`);
            return error;
          },
        });
        console.info(
          `[initRepo] Created branch '${this.branch}', checking out`,
        );
        yield* Effect.tryPromise({
          try: () => git.checkout({ fs, dir: REPO_DIR, ref: this.branch }),
          catch: (error) => {
            console.error(`[initRepo] Checkout of new branch failed: ${error}`);
            return error;
          },
        });
        console.info(`[initRepo] Checked out new branch '${this.branch}'`);
      }

      this.repoInitialized = true;
      console.info("[initRepo] Repository initialization complete");
    });
  }

  private makeModelLayer(apiKey: string) {
    return OpenAiLanguageModel.model("gpt-4o").pipe(
      Layer.provide(
        OpenAiClient.layer({
          apiKey: Redacted.make(apiKey),
        }),
      ),
      Layer.provide(FetchHttpClient.layer),
    );
  }
}
