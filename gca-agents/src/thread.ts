import { Chat, type Prompt } from "@effect/ai";
import { Effect } from "effect";
import { logDebug, logInfo, logWarning } from "./log";
import { ThreadAi } from "./thread-ai";

export type ThreadId = { id: string };

type ToolCall = { name: string; params: unknown; result: unknown };
type Message =
    | { role: "user"; content: string }
    | { role: "assistant"; content: string }
    | { role: "tool"; toolCalls: ToolCall[] };

export class Thread {
    readonly id: ThreadId;
    readonly repository: string;
    readonly branch: string;
    readonly readOnly: boolean;
    messages: Message[] = [];
    archived: boolean = false;
    archivedSummary: string | undefined;
    handoffContext: string | undefined;
    private chat: Chat.Service | undefined;

    constructor(
        id: ThreadId,
        repository: string,
        branch: string,
        readOnly: boolean = false,
    ) {
        this.id = id;
        this.repository = repository;
        this.branch = branch;
        this.readOnly = readOnly;
        console.info(`[Thread] Created thread ${id.id}, readOnly=${readOnly}`);
    }

    get messageCount(): number {
        return this.messages.length;
    }

    get topic(): string | undefined {
        const firstUser = this.messages.find((m) => m.role === "user");
        if (!firstUser || firstUser.role !== "user") return undefined;
        return firstUser.content.substring(0, 30);
    }

    getMessages(startIndex: number, endIndex: number): Message[] {
        const maxRange = 50;
        const clampedEnd = Math.min(
            endIndex,
            startIndex + maxRange,
            this.messages.length,
        );
        const clampedStart = Math.max(0, startIndex);
        return this.messages.slice(clampedStart, clampedEnd);
    }

    private initSession() {
        return Effect.gen(this, function* () {
            if (this.chat) {
                yield* logDebug(
                    `[Thread:${this.id.id}] Session already initialized`,
                );
                return;
            }

            yield* logInfo(`[Thread:${this.id.id}] Initializing AI session`);
            let systemContent = this.readOnly
                ? `You are a helpful coding assistant. ` +
                  `You are working on ${this.repository}'s ${this.branch} branch ` +
                  `which is checked out to the root (/) directory. ` +
                  `You are in read-only mode: you can only read and analyse the codebase, not modify it.`
                : `You are a helpful coding assistant. ` +
                  `You are working on ${this.repository}'s ${this.branch} branch ` +
                  `which is checked out to the root (/) directory. ` +
                  `You are allowed to read and write this codebase.`;
            if (this.handoffContext) {
                systemContent += `\n\n${this.handoffContext}`;
            }
            this.chat = yield* Chat.fromPrompt([
                {
                    role: "system",
                    content: systemContent,
                },
            ]);
            yield* logInfo(`[Thread:${this.id.id}] AI session initialized`);
        });
    }

    send(prompt: string) {
        return Effect.gen(this, function* () {
            yield* this.initSession();

            const threadAi = yield* ThreadAi;

            yield* logInfo(
                `[Thread:${this.id.id}] Sending prompt: ${prompt.substring(0, 100)}...`,
            );
            this.messages.push({ role: "user", content: prompt });

            const MAX_STEPS = 15;
            let currentPrompt: Prompt.RawInput = prompt;

            for (let step = 0; step < MAX_STEPS; step++) {
                yield* logDebug(
                    `[Thread:${this.id.id}] generateText step ${step + 1}/${MAX_STEPS}`,
                );
                const response = yield* threadAi.generateStep(
                    this.chat!,
                    currentPrompt,
                );

                if (response.text.length > 0) {
                    yield* logInfo(
                        `[Thread:${this.id.id}] Got text response, length=${response.text.length}`,
                    );
                    yield* logDebug(
                        `[Thread:${this.id.id}] Response preview: ${response.text.substring(0, 200)}`,
                    );
                    this.messages.push({
                        role: "assistant",
                        content: response.text,
                    });
                    return response.text;
                }

                if (response.toolCalls.length === 0) {
                    yield* logInfo(
                        `[Thread:${this.id.id}] No text and no tool calls, finishing`,
                    );
                    this.messages.push({ role: "assistant", content: "" });
                    return "";
                }

                const toolCallEntries: ToolCall[] = response.toolCalls.map(
                    (tc) => ({
                        name: tc.name,
                        params: tc.params,
                        result: response.toolResults.get(tc.id),
                    }),
                );
                this.messages.push({
                    role: "tool",
                    toolCalls: toolCallEntries,
                });

                yield* logDebug(
                    `[Thread:${this.id.id}] Tool calls executed: ${response.toolCalls.map((tc) => tc.name).join(", ")}; looping back to model`,
                );
                // History is accumulated by Chat — send empty prompt to let the model
                // see the tool results and continue.
                currentPrompt = [];
            }

            yield* logWarning(
                `[Thread:${this.id.id}] Reached max steps without text`,
            );
            this.messages.push({ role: "assistant", content: "" });
            return "";
        });
    }
}
