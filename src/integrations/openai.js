/**
 * OpenAI Integration Module
 * Connects the functional agent SDK with OpenAI's API
 */

import OpenAI from 'openai';
import { withAgentMiddleware } from '../core/agent.js';
import { assertCanStream } from '../core/guardrails.js';
import { executeValidatedTool, toOpenAIFormat } from '../core/tools.js';

// Create OpenAI client factory
export const createOpenAIClient = (config = {}) => {
  const client = new OpenAI({
    apiKey: config.apiKey || process.env.OPENAI_API_KEY,
    ...config,
  });
  
  return client;
};

const completionRequest = (agent, messages) => {
  const { tools = [], model, temperature, maxTokens, responseFormat } = agent;
  
  // Convert tools to OpenAI format
  const openaiTools = tools.map(toOpenAIFormat);
  
  return {
    model,
    messages: agent.instructions == null ? [...messages] : [{ role: 'system', content: agent.instructions }, ...messages],
    temperature,
    max_tokens: maxTokens,
    response_format: responseFormat,
    tools: openaiTools.length > 0 ? openaiTools : undefined,
    tool_choice: openaiTools.length > 0 ? 'auto' : undefined,
  };
};

const completeTurn = async (client, agent, messages, allowToolCalls = true) => {
  const request = completionRequest(agent, messages);
  if (!allowToolCalls && request.tools) request.tool_choice = 'none';
  const completion = await client.chat.completions.create(request);
  const message = completion.choices[0].message;
  
  // Handle tool calls if any
  if (message.tool_calls?.length) {
    if (!allowToolCalls) throw new Error('Tool round limit reached');
    const toolResults = await executeToolCalls(message.tool_calls, agent.tools ?? []);
    
    return {
      message,
      toolResults,
      usage: completion.usage,
    };
  }
  
  return {
    message,
    usage: completion.usage,
  };
};

export const createOpenAIExecutor = (client) => (agent, messages) => completeTurn(client, agent, messages);

// Execute tool calls
const executeToolCalls = async (toolCalls, availableTools) => {
  const toolMap = new Map(availableTools.map(t => [t.name, t]));
  const results = [];
  
  for (const toolCall of toolCalls) {
    const tool = toolMap.get(toolCall.function.name);
    
    if (!tool) {
      results.push({
        toolCallId: toolCall.id,
        error: `Tool ${toolCall.function.name} not found`,
      });
      continue;
    }
    
    try {
      const args = JSON.parse(toolCall.function.arguments);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new TypeError('Invalid parameters: expected an object');
      }
      const result = await executeValidatedTool(tool, args);
      
      results.push({
        toolCallId: toolCall.id,
        result,
      });
    } catch (error) {
      results.push({
        toolCallId: toolCall.id,
        error: error?.message || String(error),
      });
    }
  }
  
  return results;
};

const toolMessage = ({ toolCallId, error, result }) => {
  let content = error;
  if (content == null) {
    try {
      content = JSON.stringify(result) ?? 'null';
    } catch {
      content = 'Tool result could not be serialized';
    }
  }
  return { role: 'tool', tool_call_id: toolCallId, content };
};

const addUsage = (total, usage) => {
  if (!total) return usage;
  if (!usage) return total;
  // The API also reports token counters nested under prompt/completion details.
  return Object.fromEntries(Object.entries({ ...total, ...usage }).map(([key, value]) => {
    if (typeof usage[key] === 'number') return [key, (total[key] ?? 0) + usage[key]];
    if (usage[key] && typeof usage[key] === 'object') return [key, addUsage(total[key], usage[key])];
    return [key, value ?? total[key]];
  }));
};

// Execute bounded tool rounds, keeping each assistant call next to its tool results.
export const withOpenAI = (baseAgent, client, { maxToolRounds = 8 } = {}) => {
  if (!Number.isSafeInteger(maxToolRounds) || maxToolRounds < 0) {
    throw new RangeError('maxToolRounds must be a nonnegative integer');
  }
  return withAgentMiddleware(baseAgent, (agent) => ({
    process: async (messages, context = {}) => {
      const transcript = [...messages];
      const toolResults = [];
      let usage;
      for (let round = 0; ; round++) {
        const turn = await completeTurn(client, agent, transcript, round < maxToolRounds);
        transcript.push(turn.message);
        usage = addUsage(usage, turn.usage);
        if (!turn.toolResults?.length) break;
        toolResults.push(...turn.toolResults);
        transcript.push(...turn.toolResults.map(toolMessage));
      }
      return {
        agent: agent.name,
        messages: transcript,
        toolResults: toolResults.length ? toolResults : undefined,
        usage,
        context: { ...context },
        timestamp: new Date().toISOString(),
      };
    },
  }));
};

// Streaming support
export const createStreamingExecutor = (client) => async function* (agent, messages, context = {}) {
  assertCanStream(agent);
  const { tools = [] } = agent;
  const stream = await client.chat.completions.create({ ...completionRequest(agent, messages), stream: true });
  
  // Process the stream
  let content = '';
  let toolCalls = [];
  
  for await (const chunk of stream) {
    const delta = chunk.choices[0].delta;
    
    if (delta.content) {
      content += delta.content;
      yield {
        type: 'content',
        content: delta.content,
      };
    }
    
    if (delta.tool_calls) {
      // Handle streaming tool calls
      for (const toolCall of delta.tool_calls) {
        if (!toolCalls[toolCall.index]) {
          toolCalls[toolCall.index] = {
            id: toolCall.id,
            type: 'function',
            function: { name: '', arguments: '' },
          };
        }
        
        if (toolCall.function?.name) {
          toolCalls[toolCall.index].function.name = toolCall.function.name;
        }
        
        if (toolCall.function?.arguments) {
          toolCalls[toolCall.index].function.arguments += toolCall.function.arguments;
        }
      }
      
      yield {
        type: 'tool_calls',
        toolCalls: structuredClone(toolCalls),
      };
    }
  }
  
  // Execute tool calls if any
  if (toolCalls.length > 0) {
    const toolResults = await executeToolCalls(toolCalls, tools);
    yield {
      type: 'tool_results',
      toolResults,
    };
  }
  
  yield {
    type: 'done',
    message: {
      role: 'assistant',
      content,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    },
  };
};

// Create a streaming agent
export const withStreaming = (baseAgent, client) => {
  assertCanStream(baseAgent);
  return withAgentMiddleware(baseAgent, (agent) => ({
    stream: (messages, context = {}) => createStreamingExecutor(client)(agent, messages, context),
  }));
};

// Batch processing for multiple agents
export const createBatchProcessor = (client) => async (agents, messages, context = {}) => {
  const executor = createOpenAIExecutor(client);
  
  // Process all agents in parallel
  const results = await Promise.all(
    agents.map(agent => executor(agent, messages, context))
  );
  
  return results.map((result, index) => ({
    agent: agents[index].name,
    result,
  }));
};

// Token counting utilities
export const estimateTokens = (messages, model = 'gpt-4') => {
  // Simplified token estimation
  // In production, use tiktoken or similar library
  const text = messages.map(m => m.content || '').join(' ');
  const wordCount = text.split(/\s+/).length;
  
  // Rough estimate: 1 word ≈ 1.3 tokens
  return Math.ceil(wordCount * 1.3);
};

// Cost estimation
export const estimateCost = (usage, model = 'gpt-4') => {
  const pricing = {
    'gpt-4': { input: 0.03, output: 0.06 },
    'gpt-4-turbo': { input: 0.01, output: 0.03 },
    'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 },
  };
  
  const modelPricing = pricing[model] || pricing['gpt-4'];
  
  const inputCost = (usage.prompt_tokens / 1000) * modelPricing.input;
  const outputCost = (usage.completion_tokens / 1000) * modelPricing.output;
  
  return {
    inputCost,
    outputCost,
    totalCost: inputCost + outputCost,
    tokens: usage.total_tokens,
  };
};