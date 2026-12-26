// Sends the transcript to Claude with the person's own API key, straight from this browser.

import Anthropic from "./vendor/anthropic.js";
import { ANSWER_SCHEMA, INSTRUCTIONS } from "./finder.js?v=777e93d37e";
import { forPrompt } from "./transcript.js?v=777e93d37e";

const MODEL = "claude-opus-5-6";

export async function askClaude(sentences, apiKey, signal) {
  // Safe here because the key is the visitor's own and is never part of the page.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  let message;
  try {
    message = await client.beta.messages
      .stream(
        {
          model: MODEL,
          max_tokens: 64000,
          system: INSTRUCTIONS,
          messages: [{ role: "user", content: forPrompt(sentences) }],
          output_config: { effort: "medium", format: { type: "json_schema", schema: ANSWER_SCHEMA } },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      )
      .finalMessage();
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(explain(error), { cause: error });
  }
  if (message.stop_reason !== "end_turn") {
    throw new Error(`Claude did not finish its answer (${message.stop_reason}). Try again.`);
  }
  const text = message.content.findLast((block) => block.type === "text")?.text;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Claude's answer could not be read. Try again.");
  }
}

function explain(error) {
  if (error instanceof Anthropic.AuthenticationError) return "Claude did not accept this key. Check it and try again.";
  if (error instanceof Anthropic.RateLimitError) return "Claude is rate limited. Try again in a few minutes.";
  if (error instanceof Anthropic.APIConnectionError) return "Claude could not be reached. Check your connection.";
  return `Claude returned an error: ${error?.error?.error?.message ?? error?.message}`;
}
