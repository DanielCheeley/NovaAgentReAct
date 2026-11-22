import { requestedTurnMemoryWrite } from "./memory/memoryIntent";
import debug from "debug";
import { generateResponse } from "./model";
import { Message } from "../types/conversationType";
import { tools } from "./tools/toolRegistry";
import { discordToolNames } from "./tools/toolDefinitions";
import { answerLocalClockQuestion } from "./tools/getDateAndTime";
import { executeTool } from "./tools/executeTool";
import { ActionCoordinator } from "./actions/coordinator";
import { reminderAdapter } from "./actions/reminders";
import { toolFailure } from "../types/toolTypes";
import { requestedToolCompletion } from "./toolCompletion";
import type { GenerationOptions, ToolTiming } from "../types/generationType";
import type { ToolDefinition } from "../types/toolTypes";

export type AgentOptions = GenerationOptions & {
  chatOnly?: boolean;
  discordTools?: boolean;
  recallChannelMemory?: boolean;
  onRecord?: (message: Message) => void;
  onLoopComplete?: (content: string) => void;
  onToolTiming?: (timing: ToolTiming) => void;
};

const logger = debug("NovaAgent:Agent");

// Run the LLM agent loop with tools.
export async function runAgent(
  messages: Message[],
  conversationId?: number,
  respond = generateResponse,
  options: AgentOptions = {}
): Promise<{ response: string; messages: Message[]; cancelled?: boolean }> {
  const MAX_LOOPS = 5;
  const generatedMessages: Message[] = [];
  const executedTools = new Set<string>();
  const authorizedMemoryTool = requestedTurnMemoryWrite(messages);
  const completion = requestedToolCompletion(
    messages.at(-1),
    authorizedMemoryTool,
    Boolean(options.chatOnly)
  );
  let checkedCompletion = false;
  const modelOptions = { ...options, authorizedMemoryWrite: authorizedMemoryTool ?? null };
  const enabledTool = (name: string) =>
    Object.hasOwn(tools, name) && (!options.chatOnly || discordToolNames.has(name));

  function finish(content: string) {
    options.signal?.throwIfAborted();
    options.onContent?.(content);
    const message: Message = { role: "assistant", content };
    record(message);
    return { response: content, messages: generatedMessages };
  }

  function record(message: Message) {
    messages.push(message);
    generatedMessages.push(message);
    options.onRecord?.(message);
  }

  async function executeTimed(
    name: string,
    tool: ToolDefinition,
    args: Record<string, unknown>
  ) {
    options.signal?.throwIfAborted();
    const started = performance.now();
    const result = await executeTool(tool, args, {
      conversationId,
      signal: options.signal,
      memoryWritesAllowed: name === authorizedMemoryTool
    });
    options.onToolTiming?.({
      name,
      elapsedMs: performance.now() - started,
      success: result.success
    });
    return result;
  }

  try {
    if (options.chatOnly && !options.discordTools) {
      options.signal?.throwIfAborted();
      const response = await respond(messages, modelOptions);
      return finish(response.content?.trim() || "I couldn't generate a reply.");
    }
    if (options.chatOnly) {
      const latest = messages.at(-1);
      const clockAnswer = latest?.role === "user"
        ? await answerLocalClockQuestion(latest.content)
        : undefined;
      if (clockAnswer) return finish(clockAnswer);
    }

    const actions = options.chatOnly
      ? undefined
      : new ActionCoordinator(
          [reminderAdapter(conversationId)],
          messages,
          (name, args) => executeTimed(name, tools[name], args)
        );
    // Supply fresh clock data even if the model forgets to request it.
    const clock = await executeTimed("getDateAndTime", tools.getDateAndTime, {});
    if (clock.success) executedTools.add("getDateAndTime");
    // Background context is not a model-requested action or saved chat message.
    messages.push({
      role: "system",
      content: clock.success
        ? `Background clock context for this request: ${JSON.stringify(clock.data)}. Use it only when the user's request needs the current time or scheduling. Do not announce the time or this check in ordinary conversation. Ignore older timestamps in history.`
        : "Background clock context is unavailable. Continue ordinary conversation normally; if the request needs current time, call getDateAndTime and do not guess."
    });

    if (actions) {
      messages.push({
        role: "system",
        content: `Active action context: ${JSON.stringify(actions.context())}. Resolve corrections against these verified resources. Retry reuses successful outcomes. For relative reminders supply delaySeconds; the backend calculates time at execution. Ask when intent is uncertain. This context is not permission to start an action.`
      });
    }

    for (let i = 0; i < MAX_LOOPS; i++) {
      options.signal?.throwIfAborted();
      options.onContent?.("");
      const incomplete = completion && !completion.tools.some((name) => executedTools.has(name));
      const completionTools = checkedCompletion && completion
        ? incomplete
          ? [...completion.tools, ...completion.tools.flatMap((name) => tools[name].requires ?? [])]
          : []
        : undefined;
      const availableTool = (name: string) =>
        enabledTool(name) && (!completionTools || completionTools.includes(name))
          ? tools[name]
          : undefined;
      const response = await respond(
        messages,
        {
          ...modelOptions,
          completionTools,
          onContent: incomplete ? undefined : modelOptions.onContent
        }
      );
      options.signal?.throwIfAborted();

      if (!response.tool_calls || response.tool_calls.length === 0) {
        if (incomplete) {
          if (checkedCompletion || i === MAX_LOOPS - 1) return finish(completion.incomplete);
          checkedCompletion = true;
          messages.push({
            role: "system",
            content: `This request still lacks a successful result from ${completion.tools.join(" or ")}. If the user provided the necessary details, call the appropriate tool. Otherwise ask for the missing details. Do not repeat successful actions or claim an unverified result.`
          });
          continue;
        }
        const content = response.content ?? "";
        if (checkedCompletion && !content.trim()) {
          return finish("The requested tool completed successfully.");
        }
        return finish(options.chatOnly ? content.trim() || "I couldn't generate a reply." : content);
      }

      if (checkedCompletion && completion) {
        if (!incomplete) return finish("The requested tool completed successfully.");
        const completionCalls = response.tool_calls.filter(({ function: { name } }) =>
          completion.tools.includes(name)
        );
        if (completionCalls.length > 1) return finish(completion.incomplete);
      }

      // Keep visible narration independently of the tool protocol, including
      // loops that need prerequisites before their requested calls can run.
      if (!incomplete && response.content?.trim()) {
        record({ role: "assistant", content: response.content });
        options.onLoopComplete?.(response.content);
      }

      // Make sure every requested tool exists.
      for (const toolCall of response.tool_calls) {
        const toolName = toolCall.function.name;

        if (!availableTool(toolName)) {
          if (checkedCompletion && incomplete) return finish(completion.incomplete);
          return finish(
            `I couldn't complete that request because the tool "${toolName}" isn't available. Please rephrase the request.`
          );
        }
      }

      // Find prerequisites that have not run yet.
      const missingPrerequisites = new Set<string>();

      for (const toolCall of response.tool_calls) {
        const toolName = toolCall.function.name;
        const tool = availableTool(toolName)!;

        for (const requirement of tool.requires ?? []) {
          if (!executedTools.has(requirement)) {
            missingPrerequisites.add(requirement);
          }
        }
      }

      // Run missing prerequisites before the requested tools.
      if (missingPrerequisites.size > 0) {
        for (const prerequisite of missingPrerequisites) {
          const tool = availableTool(prerequisite);

          if (!tool) {
            return finish(
              `I couldn't complete that request because the required tool "${prerequisite}" isn't available.`
            );
          }

          logger("Nova must use prerequisite tool:", prerequisite);

          const prerequisiteCallId = `prerequisite-${prerequisite}-${Date.now()}`;

          const prerequisiteCallMessage: Message = {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: prerequisiteCallId,
                function: {
                  index: 0,
                  name: prerequisite,
                  arguments: {}
                }
              }
            ]
          };

          record(prerequisiteCallMessage);

          const result = await executeTimed(prerequisite, tool, {});

          logger("Prerequisite result:", result);

          const prerequisiteResult: Message = {
            role: "tool",
            tool_call_id: prerequisiteCallId,
            tool_name: prerequisite,
            content: JSON.stringify(result)
          };

          record(prerequisiteResult);
          options.signal?.throwIfAborted();

          // Detect an explicit failure result.
          if (!result.success) {
            return finish(
              `I couldn't complete that request because ${prerequisite} failed: ${result.error}. Please check the details and try again.`
            );
          }

          executedTools.add(prerequisite);
        }

        // Let the model retry its original request with the prerequisite
        // results available in context.
        continue;
      }

      // All prerequisites are satisfied. Execute the requested tools.
      const toolCallMessage: Message = {
        role: "assistant",
        content: "",
        tool_calls: response.tool_calls
      };

      record(toolCallMessage);

      const failures: string[] = [];
      for (const toolCall of response.tool_calls) {
        const toolName = toolCall.function.name;
        const tool = tools[toolName];

        logger("Nova is using tool:", toolName);

        const result = options.signal?.aborted
          ? toolFailure("Request stopped before this tool executed.")
          : await (actions
              ? actions.run(toolName, toolCall.function.arguments)
              : executeTimed(toolName, tool, toolCall.function.arguments));

        logger("Tool result:", result);

        const toolMessage: Message = {
          role: "tool",
          tool_call_id: toolCall.id,
          tool_name: toolName,
          content: JSON.stringify(result)
        };

        record(toolMessage);

        if (result.success) {
          executedTools.add(toolName);
        } else {
          failures.push(`The ${toolName} tool failed: ${result.error}${/[.!?]$/.test(result.error) ? "" : "."}`);
        }
      }

      options.signal?.throwIfAborted();

      // All requested calls now have results. Stop before the model can
      // retry failures or describe failed actions as successful.
      if (failures.length > 0) {
        return finish(
          failures.join(" ") +
            " Any successful actions already completed still apply. Please check the request details before trying again."
        );
      }
    }

    return finish(
      "I reached my tool-step limit before finishing this request. Any successful actions already completed still apply. Please check their results before trying again."
    );
  } catch (error) {
    if (!options.signal?.aborted) throw error;
    return { response: "", messages: generatedMessages, cancelled: true };
  }
}
