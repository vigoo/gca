import { AiError, Chat, LanguageModel, Prompt } from "@effect/ai";
import { Context, Effect, Layer } from "effect";
import {
  CodingToolkit,
  ReadOnlyCodingToolkit,
  makeCodingToolkitLayer,
  makeReadOnlyCodingToolkitLayer,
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
    ) => Effect.Effect<ThreadStep, AiError.AiError, LanguageModel.LanguageModel>;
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
    toolResults: new Map(
      response.toolResults.map((r) => [r.id, r.result]),
    ),
  };
}

export const makeThreadAiLayer = (exaApiKey: string, readOnly: boolean) =>
  Layer.succeed(ThreadAi, {
    generateStep: readOnly
      ? (chat, prompt) =>
          chat
            .generateText({ prompt, toolkit: ReadOnlyCodingToolkit })
            .pipe(
              Effect.provide(makeReadOnlyCodingToolkitLayer(exaApiKey)),
              Effect.map(normalize),
            )
      : (chat, prompt) =>
          chat
            .generateText({ prompt, toolkit: CodingToolkit })
            .pipe(
              Effect.provide(makeCodingToolkitLayer(exaApiKey)),
              Effect.map(normalize),
            ),
  });
