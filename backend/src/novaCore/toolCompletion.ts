import type { MemoryWriteTool } from "./memory/memoryIntent";
import type { Message } from "../types/conversationType";

export function requestedToolCompletion(
  latest: Message | undefined,
  memoryWrite: MemoryWriteTool | undefined,
  discord: boolean
) {
  if (latest?.role !== "user") return undefined;
  if (!discord && memoryWrite) {
    return {
      tools: [memoryWrite],
      incomplete: "I didn't change any saved memory. Please specify the fact and what you want me to do with it."
    };
  }

  const request = (latest.content.split("\n").at(-1) ?? "")
    .trim()
    .replace(/^\w[\w.-]{0,31}:\s*/, "")
    .replace(/^nova[,!:]?\s+/i, "")
    .replace(/^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, "");
  if (!discord && /^remind me (?!what\b|when\b|where\b|why\b|who\b|how\b)/i.test(request)) {
    return {
      tools: ["scheduleTask"],
      incomplete: "I didn't set a reminder. Please tell me what to remind you about and when."
    };
  }
  const weatherRequest =
    /^(?:what(?:'s| is| will)|check|(?:show|give|tell) me) (?:the )?(?:(?:current|local) )?(weather|forecast)\b/i.exec(request) ??
    /^(?:(?:current|local) )?(weather|forecast)(?:\s+(?:in|for|at|today|tomorrow)\b|[?.!]*$)/i.exec(request);
  if (weatherRequest) {
    return {
      tools: weatherRequest[1].toLowerCase() === "forecast"
        ? ["getForecast"]
        : ["getWeather", "getForecast"],
      incomplete: "I couldn't verify the weather for that request. Please include the city and, for a forecast, the day you want."
    };
  }
}
