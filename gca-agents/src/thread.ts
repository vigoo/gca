import { Chat, Prompt } from "@effect/ai";
import { Effect } from "effect";
import { logDebug, logInfo, logWarning } from "./log";
import { ThreadAi } from "./thread-ai";

type ToolCall = { name: string; params: unknown; result: unknown };
type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  | { role: "tool"; toolCalls: ToolCall[] };

export class Thread {
  readonly id: string;
  readonly repository: string;
  readonly branch: string;
  readonly readOnly: boolean;
  messages: Message[] = [];
  private chat: Chat.Service | undefined;

  constructor(id: string, repository: string, branch: string, readOnly: boolean = false) {
    this.id = id;
    this.repository = repository;
    this.branch = branch;
    this.readOnly = readOnly;
    console.info(`[Thread] Created thread ${id}, readOnly=${readOnly}`);
  }

  private initSession() {
    return Effect.gen(this, function* () {
      if (this.chat) {
        yield* logDebug(`[Thread:${this.id}] Session already initialized`);
        return;
      }

      yield* logInfo(`[Thread:${this.id}] Initializing AI session`);
      const systemContent = this.readOnly
        ? `You are a helpful coding assistant. ` +
          `You are working on ${this.repository}'s ${this.branch} branch ` +
          `which is checked out to the root (/) directory. ` +
          `You are in read-only mode: you can only read and analyse the codebase, not modify it.`
        : `You are a helpful coding assistant. ` +
          `You are working on ${this.repository}'s ${this.branch} branch ` +
          `which is checked out to the root (/) directory. ` +
          `You are allowed to read and write this codebase.`;
      this.chat = yield* Chat.fromPrompt([
        {
          role: "system",
          content: systemContent,
        },
      ]);
      yield* logInfo(`[Thread:${this.id}] AI session initialized`);
    });
  }

  send(
    prompt: string,
  ) {
    return Effect.gen(this, function* () {
      yield* this.initSession();

      const threadAi = yield* ThreadAi;

      yield* logInfo(
        `[Thread:${this.id}] Sending prompt: ${prompt.substring(0, 100)}...`,
      );
      this.messages.push({ role: "user", content: prompt });

      const MAX_STEPS = 15;
      let currentPrompt: Prompt.RawInput = prompt;

      for (let step = 0; step < MAX_STEPS; step++) {
        yield* logDebug(
          `[Thread:${this.id}] generateText step ${step + 1}/${MAX_STEPS}`,
        );
        const response = yield* threadAi.generateStep(this.chat!, currentPrompt);

        if (response.text.length > 0) {
          yield* logInfo(
            `[Thread:${this.id}] Got text response, length=${response.text.length}`,
          );
          yield* logDebug(
            `[Thread:${this.id}] Response preview: ${response.text.substring(0, 200)}`,
          );
          this.messages.push({ role: "assistant", content: response.text });
          return response.text;
        }

        if (response.toolCalls.length === 0) {
          yield* logInfo(
            `[Thread:${this.id}] No text and no tool calls, finishing`,
          );
          this.messages.push({ role: "assistant", content: "" });
          return "";
        }

        const toolCallEntries: ToolCall[] = response.toolCalls.map((tc) => ({
          name: tc.name,
          params: tc.params,
          result: response.toolResults.get(tc.id),
        }));
        this.messages.push({ role: "tool", toolCalls: toolCallEntries });

        yield* logDebug(
          `[Thread:${this.id}] Tool calls executed: ${response.toolCalls.map((tc) => tc.name).join(", ")}; looping back to model`,
        );
        // History is accumulated by Chat — send empty prompt to let the model
        // see the tool results and continue.
        currentPrompt = [];
      }

      yield* logWarning(`[Thread:${this.id}] Reached max steps without text`);
      this.messages.push({ role: "assistant", content: "" });
      return "";
    });
  }
}
