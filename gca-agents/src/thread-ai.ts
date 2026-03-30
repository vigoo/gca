import {
    type AiError,
    type Chat,
    LanguageModel,
    type Prompt,
} from "@effect/ai";
import { Context, Effect, Layer } from "effect";
import {
    CodingToolkit,
    makeCodingToolkitLayer,
    makeReadOnlyCodingToolkitLayer,
    ReadOnlyCodingToolkit,
    type ThreadAccessor,
} from "./tools";

export type ThreadStep = {
    readonly text: string;
    readonly toolCalls: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly params: unknown;
    }>;
    readonly toolResults: ReadonlyMap<string, unknown>;
};

export class ThreadAi extends Context.Tag("ThreadAi")<
    ThreadAi,
    {
        readonly generateStep: (
            chat: Chat.Service,
            prompt: Prompt.RawInput,
        ) => Effect.Effect<
            ThreadStep,
            AiError.AiError,
            LanguageModel.LanguageModel
        >;
        readonly generateSummary: (
            messages: ReadonlyArray<{
                role: string;
                content?: string;
                toolCalls?: unknown[];
            }>,
        ) => Effect.Effect<
            string,
            AiError.AiError,
            LanguageModel.LanguageModel
        >;
    }
>() {}

function normalize(response: {
    text: string;
    toolCalls: ReadonlyArray<{ id: string; name: string; params: unknown }>;
    toolResults: ReadonlyArray<{ id: string; result: unknown }>;
}): ThreadStep {
    return {
        text: response.text,
        toolCalls: response.toolCalls,
        toolResults: new Map(response.toolResults.map((r) => [r.id, r.result])),
    };
}

export const makeThreadAiLayer = (
    exaApiKey: string,
    readOnly: boolean,
    threadAccessor: ThreadAccessor,
    hostHttpPort: number,
) =>
    Layer.succeed(ThreadAi, {
        generateStep: readOnly
            ? (chat, prompt) =>
                  chat
                      .generateText({ prompt, toolkit: ReadOnlyCodingToolkit })
                      .pipe(
                          Effect.provide(
                              makeReadOnlyCodingToolkitLayer(
                                  exaApiKey,
                                  threadAccessor,
                                  hostHttpPort,
                              ),
                          ),
                          Effect.map(normalize),
                      )
            : (chat, prompt) =>
                  chat
                      .generateText({ prompt, toolkit: CodingToolkit })
                      .pipe(
                          Effect.provide(
                              makeCodingToolkitLayer(
                                  exaApiKey,
                                  threadAccessor,
                                  hostHttpPort,
                              ),
                          ),
                          Effect.map(normalize),
                      ),
        generateSummary: (messages) =>
            Effect.gen(function* () {
                const model = yield* LanguageModel.LanguageModel;
                const serialized = messages
                    .map((m) => {
                        if (m.role === "tool" && m.toolCalls) {
                            return `[tool] ${m.toolCalls.map((tc: any) => `${tc.name}(${JSON.stringify(tc.params)}) => ${JSON.stringify(tc.result)}`).join("; ")}`;
                        }
                        return `[${m.role}] ${m.content ?? ""}`;
                    })
                    .join("\n");
                const response = yield* model.generateText({
                    prompt: [
                        {
                            role: "system",
                            content:
                                "Summarize the following coding assistant conversation concisely. Focus on what was discussed, what decisions were made, and what changes were applied. Keep it under 500 words.",
                        },
                        { role: "user", content: serialized },
                    ],
                });
                return response.text;
            }),
    });
