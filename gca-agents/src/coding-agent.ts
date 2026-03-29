import { BaseAgent, agent } from "@golemcloud/golem-ts-sdk";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";

const REPO_DIR = "/";

interface RepoState {
  repoInitialized: boolean;
  repository: string;
  branch: string;
}

const initRepo = (state: RepoState) =>
  Effect.gen(function* () {
    if (state.repoInitialized) {
      console.debug("[initRepo] Repository already initialized, skipping");
      return;
    }

    console.info(`[initRepo] Cloning repository ${state.repository} into ${REPO_DIR}`);
    yield* Effect.tryPromise({
      try: () =>
        git.clone({
          fs,
          http,
          dir: REPO_DIR,
          url: state.repository,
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
    console.debug(`[initRepo] Remote branches: ${JSON.stringify(remoteBranches)}`);

    const branchExists =
      branches.includes(state.branch) || remoteBranches.includes(state.branch);

    if (branchExists) {
      console.info(`[initRepo] Branch '${state.branch}' exists, checking out`);
      yield* Effect.tryPromise({
        try: () => git.checkout({ fs, dir: REPO_DIR, ref: state.branch }),
        catch: (error) => {
          console.error(`[initRepo] Checkout failed: ${error}`);
          return error;
        },
      });
      console.info(`[initRepo] Checked out branch '${state.branch}'`);
    } else {
      console.info(`[initRepo] Branch '${state.branch}' does not exist, creating it`);
      yield* Effect.tryPromise({
        try: () => git.branch({ fs, dir: REPO_DIR, ref: state.branch }),
        catch: (error) => {
          console.error(`[initRepo] Branch creation failed: ${error}`);
          return error;
        },
      });
      console.info(`[initRepo] Created branch '${state.branch}', checking out`);
      yield* Effect.tryPromise({
        try: () => git.checkout({ fs, dir: REPO_DIR, ref: state.branch }),
        catch: (error) => {
          console.error(`[initRepo] Checkout of new branch failed: ${error}`);
          return error;
        },
      });
      console.info(`[initRepo] Checked out new branch '${state.branch}'`);
    }

    state.repoInitialized = true;
    console.info("[initRepo] Repository initialization complete");
  });

const listFilesRecursive = (
  dir: string,
  prefix: string,
): Effect.Effect<string[], unknown> =>
  Effect.gen(function* () {
    console.debug(`[listFilesRecursive] Reading directory: ${dir}`);
    const entries = yield* Effect.try(() =>
      fs.readdirSync(dir, { withFileTypes: true }),
    );
    console.debug(`[listFilesRecursive] Found ${entries.length} entries in ${dir}`);
    let result: string[] = [];

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (entry.name === ".git") {
          console.debug("[listFilesRecursive] Skipping .git directory");
          continue;
        }
        result.push(`${relativePath}/`);
        const children = yield* listFilesRecursive(fullPath, relativePath);
        result = result.concat(children);
      } else {
        result.push(relativePath);
      }
    }

    return result;
  });

const buildTree = Effect.gen(function* () {
  console.info("[buildTree] Building file tree");
  const files = yield* listFilesRecursive(REPO_DIR, "");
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

@agent()
export class CodingAgent extends BaseAgent {
  readonly repository: string;
  readonly branch: string;
  readonly readOnly: boolean;
  repoInitialized: boolean = false;

  constructor(repository: string, branch: string) {
    super();
    this.repository = repository;
    this.branch = branch;
    this.readOnly = this.phantomId() !== undefined;
    console.info(
      `[CodingAgent] Constructed: repository=${repository}, branch=${branch}, readOnly=${this.readOnly}, phantomId=${this.phantomId()}`
    );
  }

  async dump(): Promise<string> {
    console.info("[CodingAgent.dump] Starting dump");
    return Effect.runPromise(
      Effect.gen(this, function* () {
        yield* initRepo(this);
        const tree = yield* buildTree;
        console.info(`[CodingAgent.dump] Dump complete, tree length=${tree.length}`);
        return tree;
      }),
    );
  }
}
