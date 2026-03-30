import * as fs from "node:fs";
import * as path from "node:path";
import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai";
import { FetchHttpClient } from "@effect/platform";
import {
    agent,
    BaseAgent,
    type Config,
    type Secret,
} from "@golemcloud/golem-ts-sdk";
import { Data, Effect, Layer, Redacted } from "effect";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { logDebug, logInfo } from "./log";
import { Thread, type ThreadId } from "./thread";
import { makeThreadAiLayer, ThreadAi } from "./thread-ai";

const REPO_DIR = "/";

type HistoryEntry =
    | { tag: "user"; message: string }
    | { tag: "assistant"; message: string };

type ThreadInfo = {
    id: ThreadId;
    archived: boolean;
    topic: string | undefined;
    summary: string | undefined;
};

class ThreadNotFound extends Data.TaggedError("ThreadNotFound")<{
    readonly threadId: ThreadId;
}> {}

class ThreadArchived extends Data.TaggedError("ThreadArchived")<{
    readonly threadId: ThreadId;
}> {}

class NoActiveThread extends Data.TaggedError("NoActiveThread")<{
    readonly reason: string;
}> {}

class GitError extends Data.TaggedError("GitError")<{
    readonly operation: string;
    readonly cause: unknown;
}> {}

type CodingAgentConfig = {
    openaiApiKey: Secret<string>;
    exaApiKey: Secret<string>;
    hostHttpPort: number;
};

@agent()
export class CodingAgent extends BaseAgent {
    readonly repository: string;
    readonly branch: string;
    readonly readOnly: boolean;
    readonly config: Config<CodingAgentConfig>;
    repoInitialized: boolean = false;
    threads: Map<string, Thread> = new Map();
    activeThreadId: ThreadId;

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

        const threadId: ThreadId = { id: crypto.randomUUID() };
        const thread = new Thread(threadId, repository, branch, this.readOnly);
        this.threads.set(threadId.id, thread);
        this.activeThreadId = threadId;

        console.info(
            `[CodingAgent] Constructed: repository=${repository}, branch=${branch}, readOnly=${this.readOnly}, activeThreadId=${threadId.id}`,
        );
    }

    async sendPrompt(prompt: string): Promise<string> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                yield* this.initRepo();

                const thread = this.threads.get(this.activeThreadId.id);
                if (!thread) {
                    return yield* new ThreadNotFound({
                        threadId: this.activeThreadId,
                    });
                }
                const apiKey = this.config.value.openaiApiKey.get();
                yield* logInfo(
                    `[CodingAgent.sendPrompt] API key starts with: ${apiKey.substring(0, 10)}...`,
                );
                yield* logInfo(
                    `[CodingAgent.sendPrompt] Sending prompt to thread ${this.activeThreadId.id}`,
                );
                const exaKey = this.config.value.exaApiKey.get();
                const hostHttpPort = this.config.value.hostHttpPort;
                const threadAccessor = (id: string) => this.threads.get(id);
                const response = yield* thread
                    .send(prompt)
                    .pipe(
                        Effect.provide(this.makeModelLayer(apiKey)),
                        Effect.provide(
                            makeThreadAiLayer(
                                exaKey,
                                this.readOnly,
                                threadAccessor,
                                hostHttpPort,
                            ),
                        ),
                    );
                yield* logInfo(
                    `[CodingAgent.sendPrompt] Got response, length=${response.length}`,
                );
                return response;
            }),
        );
    }

    async getActiveThreadId(): Promise<ThreadId> {
        return this.activeThreadId;
    }

    async listThreads(): Promise<ThreadInfo[]> {
        const result: ThreadInfo[] = [];
        for (const [, thread] of this.threads) {
            result.push({
                id: thread.id,
                archived: thread.archived,
                topic: thread.archived ? undefined : thread.topic,
                summary: thread.archived ? thread.archivedSummary : undefined,
            });
        }
        return result;
    }

    async newThread(): Promise<ThreadId> {
        const threadId: ThreadId = { id: crypto.randomUUID() };
        const thread = new Thread(
            threadId,
            this.repository,
            this.branch,
            this.readOnly,
        );
        this.threads.set(threadId.id, thread);
        this.activeThreadId = threadId;
        console.info(
            `[CodingAgent.newThread] Created and activated new thread ${threadId.id}`,
        );
        return threadId;
    }

    async getHistory(): Promise<HistoryEntry[]> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                const thread = this.threads.get(this.activeThreadId.id);
                if (!thread) {
                    return yield* new NoActiveThread({
                        reason: "No active thread",
                    });
                }
                const messages = thread.getMessages(0, thread.messageCount);
                const result: HistoryEntry[] = [];
                for (const m of messages) {
                    if (m.role === "user") {
                        result.push({ tag: "user", message: m.content });
                    } else if (m.role === "assistant") {
                        result.push({ tag: "assistant", message: m.content });
                    }
                }
                return result;
            }),
        );
    }

    async activateThread(threadId: ThreadId): Promise<void> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                const thread = this.threads.get(threadId.id);
                if (!thread) {
                    return yield* new ThreadNotFound({ threadId });
                }
                if (thread.archived) {
                    return yield* new ThreadArchived({ threadId });
                }
                this.activeThreadId = threadId;
                yield* logInfo(
                    `[CodingAgent.activateThread] Activated thread ${threadId.id}`,
                );
            }),
        );
    }

    async archiveThread(): Promise<string> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                const thread = this.threads.get(this.activeThreadId.id);
                if (!thread) {
                    return yield* new NoActiveThread({
                        reason: "No active thread",
                    });
                }

                const apiKey = this.config.value.openaiApiKey.get();
                const exaKey = this.config.value.exaApiKey.get();
                const hostHttpPort = this.config.value.hostHttpPort;
                const threadAccessor = (id: string) => this.threads.get(id);

                yield* logInfo(
                    `[CodingAgent.archiveThread] Archiving thread ${this.activeThreadId.id}`,
                );

                const summary = yield* Effect.gen(function* () {
                    const threadAi = yield* ThreadAi;
                    return yield* threadAi.generateSummary(thread.messages);
                }).pipe(
                    Effect.provide(
                        makeThreadAiLayer(
                            exaKey,
                            this.readOnly,
                            threadAccessor,
                            hostHttpPort,
                        ),
                    ),
                    Effect.provide(this.makeModelLayer(apiKey)),
                );

                thread.archived = true;
                thread.archivedSummary = summary;

                const newThreadId: ThreadId = { id: crypto.randomUUID() };
                const newThread = new Thread(
                    newThreadId,
                    this.repository,
                    this.branch,
                    this.readOnly,
                );
                this.threads.set(newThreadId.id, newThread);
                this.activeThreadId = newThreadId;

                yield* logInfo(
                    `[CodingAgent.archiveThread] Archived thread, new active thread: ${newThreadId.id}`,
                );
                return summary;
            }),
        );
    }

    async handoff(goal: string): Promise<ThreadId> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                const oldThreadId = this.activeThreadId;
                const thread = this.threads.get(oldThreadId.id);
                if (!thread) {
                    return yield* new NoActiveThread({
                        reason: "No active thread",
                    });
                }

                const apiKey = this.config.value.openaiApiKey.get();
                const exaKey = this.config.value.exaApiKey.get();
                const hostHttpPort = this.config.value.hostHttpPort;
                const threadAccessor = (id: string) => this.threads.get(id);

                yield* logInfo(
                    `[CodingAgent.handoff] Handing off from thread ${oldThreadId.id}`,
                );

                const summary = yield* Effect.gen(function* () {
                    const threadAi = yield* ThreadAi;
                    return yield* threadAi.generateSummary(thread.messages);
                }).pipe(
                    Effect.provide(
                        makeThreadAiLayer(
                            exaKey,
                            this.readOnly,
                            threadAccessor,
                            hostHttpPort,
                        ),
                    ),
                    Effect.provide(this.makeModelLayer(apiKey)),
                );

                thread.archived = true;
                thread.archivedSummary = summary;

                const newThreadId: ThreadId = { id: crypto.randomUUID() };
                const newThread = new Thread(
                    newThreadId,
                    this.repository,
                    this.branch,
                    this.readOnly,
                );
                newThread.handoffContext =
                    `This thread was handed off from parent thread ${oldThreadId.id}. ` +
                    `Parent thread summary: ${summary}\n\nGoal for this thread: ${goal}\n\n` +
                    `You can use the GetThreadInfo and ReadThreadMessages tools to inspect the parent thread's ` +
                    `messages if you need more detail than the summary provides.`;
                this.threads.set(newThreadId.id, newThread);
                this.activeThreadId = newThreadId;

                yield* logInfo(
                    `[CodingAgent.handoff] Created new thread ${newThreadId.id} from parent ${oldThreadId.id}`,
                );
                return newThreadId;
            }),
        );
    }

    async dump(): Promise<string> {
        return Effect.runPromise(
            Effect.gen(this, function* () {
                yield* logInfo("[CodingAgent.dump] Starting dump");
                yield* this.initRepo();
                const tree = yield* this.buildTree();
                yield* logInfo(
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
            const relativePath = prefix
                ? `${prefix}/${entry.name}`
                : entry.name;
            if (entry.isDirectory()) {
                if (entry.name === ".git") continue;
                result.push(`${relativePath}/`);
                result = result.concat(
                    this.listFilesRecursive(fullPath, relativePath),
                );
            } else {
                result.push(relativePath);
            }
        }
        return result;
    }

    private buildTree() {
        return Effect.gen(this, function* () {
            yield* logInfo("[buildTree] Building file tree");
            const files = yield* Effect.sync(() =>
                this.listFilesRecursive(REPO_DIR, ""),
            );
            yield* logInfo(
                `[buildTree] Found ${files.length} files/directories total`,
            );

            const lines: string[] = [];
            for (const file of files) {
                const depth = file.split("/").length - 1;
                const name = file.split("/").pop()!;
                const indent = "  ".repeat(depth);
                lines.push(`${indent}${name}`);
            }

            yield* logDebug("[buildTree] Tree construction complete");
            return lines.join("\n");
        });
    }

    private initRepo() {
        return Effect.gen(this, function* () {
            if (this.repoInitialized) {
                yield* logDebug(
                    "[initRepo] Repository already initialized, skipping",
                );
                return;
            }

            yield* logInfo(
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
                catch: (cause) => new GitError({ operation: "clone", cause }),
            });
            yield* logInfo("[initRepo] Clone completed successfully");

            yield* logDebug("[initRepo] Listing local branches");
            const branches = yield* Effect.tryPromise({
                try: () => git.listBranches({ fs, dir: REPO_DIR }),
                catch: (cause) =>
                    new GitError({ operation: "listBranches", cause }),
            });
            yield* logDebug(
                `[initRepo] Local branches: ${JSON.stringify(branches)}`,
            );

            yield* logDebug("[initRepo] Listing remote branches");
            const remoteBranches = yield* Effect.tryPromise({
                try: () =>
                    git.listBranches({ fs, dir: REPO_DIR, remote: "origin" }),
                catch: (cause) =>
                    new GitError({ operation: "listRemoteBranches", cause }),
            });
            yield* logDebug(
                `[initRepo] Remote branches: ${JSON.stringify(remoteBranches)}`,
            );

            const branchExists =
                branches.includes(this.branch) ||
                remoteBranches.includes(this.branch);

            if (branchExists) {
                yield* logInfo(
                    `[initRepo] Branch '${this.branch}' exists, checking out`,
                );
                yield* Effect.tryPromise({
                    try: () =>
                        git.checkout({ fs, dir: REPO_DIR, ref: this.branch }),
                    catch: (cause) =>
                        new GitError({ operation: "checkout", cause }),
                });
                yield* logInfo(
                    `[initRepo] Checked out branch '${this.branch}'`,
                );
            } else {
                yield* logInfo(
                    `[initRepo] Branch '${this.branch}' does not exist, creating it`,
                );
                yield* Effect.tryPromise({
                    try: () =>
                        git.branch({ fs, dir: REPO_DIR, ref: this.branch }),
                    catch: (cause) =>
                        new GitError({ operation: "createBranch", cause }),
                });
                yield* logInfo(
                    `[initRepo] Created branch '${this.branch}', checking out`,
                );
                yield* Effect.tryPromise({
                    try: () =>
                        git.checkout({ fs, dir: REPO_DIR, ref: this.branch }),
                    catch: (cause) =>
                        new GitError({ operation: "checkoutNewBranch", cause }),
                });
                yield* logInfo(
                    `[initRepo] Checked out new branch '${this.branch}'`,
                );
            }

            this.repoInitialized = true;
            yield* logInfo("[initRepo] Repository initialization complete");
        });
    }

    private makeModelLayer(apiKey: string) {
        return OpenAiLanguageModel.model("gpt-5.4").pipe(
            Layer.provide(
                OpenAiClient.layer({
                    apiKey: Redacted.make(apiKey),
                }),
            ),
            Layer.provide(FetchHttpClient.layer),
        );
    }
}
