/**
 * Tools Module
 * Functional approach to tool definitions and execution
 */

// Tool type definition
export const createTool = ({
  name,
  description,
  parameters,
  strict,
  execute,
  validate = () => ({ isValid: true }),
}) => Object.freeze({
  name,
  description,
  parameters: Object.freeze(parameters || {}),
  ...(strict !== undefined && { strict }),
  validate,
  execute,
  
  // Create a new tool with modified properties
  withName: (newName) => createTool({
    name: newName,
    description,
    parameters,
    strict,
    execute,
    validate,
  }),
  
  withExecutor: (newExecutor) => createTool({
    name,
    description,
    parameters,
    strict,
    execute: newExecutor,
    validate,
  }),
  
  withValidator: (newValidator) => createTool({
    name,
    description,
    parameters,
    strict,
    execute,
    validate: newValidator,
  }),
});

const checkToolArguments = async (tool, params) => {
  const required = toParameterSchema(tool.parameters).required ?? [];
  const missing = required.filter((key) => params == null || !Object.hasOwn(params, key));
  if (missing.length) throw new Error(`Invalid parameters: missing ${missing.join(', ')}`);
  if (typeof tool.validate === 'function') {
    const validation = await tool.validate(params);
    if (!validation?.isValid) throw new Error(`Invalid parameters: ${validation?.errors?.join(', ') ?? tool.name}`);
  }
};

export const executeValidatedTool = async (tool, params) => {
  await checkToolArguments(tool, params);
  return tool.execute(params);
};

// Tool combinator - creates a tool that executes multiple tools
export const combineTool = (...tools) => createTool({
  name: `combined_${tools.map(t => t.name).join('_')}`,
  description: `Executes tools: ${tools.map(t => t.name).join(', ')}`,
  parameters: composeParameters(tools),
  execute: async (params) => {
    for (const tool of tools) await checkToolArguments(tool, params);
    const results = [];
    for (const tool of tools) {
      const result = await tool.execute(params);
      results.push({ tool: tool.name, result });
    }
    return results;
  },
});

// Parallel tool execution
export const parallelTool = (...tools) => createTool({
  name: `parallel_${tools.map(t => t.name).join('_')}`,
  description: `Executes tools in parallel: ${tools.map(t => t.name).join(', ')}`,
  parameters: composeParameters(tools),
  execute: async (params) => {
    for (const tool of tools) await checkToolArguments(tool, params);
    const results = await Promise.all(
      tools.map(async (tool) => ({
        tool: tool.name,
        result: await tool.execute(params),
      }))
    );
    return results;
  },
});

// Conditional tool execution
export const conditionalTool = (condition, toolIfTrue, toolIfFalse = null) => createTool({
  name: `conditional_${toolIfTrue.name}`,
  description: `Conditionally executes ${toolIfTrue.name}`,
  parameters: typeof condition === 'function'
    ? composeParameters([toolIfTrue, toolIfFalse], true)
    : toParameterSchema((condition ? toolIfTrue : toolIfFalse)?.parameters),
  execute: async (params) => {
    const shouldExecute = typeof condition === 'function' ? condition(params) : condition;
    
    if (shouldExecute) {
      return executeValidatedTool(toolIfTrue, params);
    } else if (toolIfFalse) {
      return executeValidatedTool(toolIfFalse, params);
    }
    
    return null;
  },
});

// Tool middleware - wraps a tool with additional functionality
export const withMiddleware = (tool, middleware) => createTool({
  ...tool,
  execute: middleware(tool.execute),
});

// Common middleware functions
export const middleware = {
  // Logging middleware
  withLogging: (logger = console.log) => (execute) => async (params) => {
    logger(`Executing with params:`, params);
    const start = Date.now();
    try {
      const result = await execute(params);
      logger(`Completed in ${Date.now() - start}ms:`, result);
      return result;
    } catch (error) {
      logger(`Failed after ${Date.now() - start}ms:`, error);
      throw error;
    }
  },
  
  // Retry middleware
  withRetry: (maxAttempts = 3, delay = 1000) => (execute) => async (params) => {
    let lastError;
    
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await execute(params);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, delay * attempt));
        }
      }
    }
    
    throw lastError;
  },
  
  // Caching middleware
  withCache: (ttl = 60000) => (execute) => {
    const cache = new Map();
    
    return async (params) => {
      const key = JSON.stringify(params);
      const cached = cache.get(key);
      
      if (cached && Date.now() < cached.expiresAt) {
        return cached.result;
      }
      
      const result = await execute(params);
      const now = Date.now();
      for (const [oldKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(oldKey);
      }
      cache.set(key, { result, expiresAt: now + ttl });
      
      return result;
    };
  },
  
  // Timeout middleware
  withTimeout: (ms) => (execute) => async (params) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout')), ms);
    });
    try {
      return await Promise.race([execute(params), timeout]);
    } finally {
      clearTimeout(timer);
    }
  },
};

// Tool registry for managing available tools
export const createToolRegistry = (initialTools = []) => {
  const tools = new Map(initialTools.map(tool => [tool.name, tool]));
  
  return {
    // Register a tool
    register: (tool) => {
      const newTools = new Map(tools);
      newTools.set(tool.name, tool);
      return createToolRegistry(Array.from(newTools.values()));
    },
    
    // Get a tool by name
    get: (name) => tools.get(name),
    
    // Get all tools
    getAll: () => Array.from(tools.values()),
    
    // Execute a tool by name
    execute: async (name, params) => {
      const tool = tools.get(name);
      if (!tool) {
        throw new Error(`Tool ${name} not found`);
      }
      
      return executeValidatedTool(tool, params);
    },
    
    // Create a subset registry
    subset: (...toolNames) => {
      const subsetTools = toolNames
        .map(name => tools.get(name))
        .filter(Boolean);
      return createToolRegistry(subsetTools);
    },
  };
};

// Built-in tools
export const builtInTools = {
  // Echo tool - returns the input
  echo: createTool({
    name: 'echo',
    description: 'Returns the input message',
    parameters: {
      message: { type: 'string', required: true },
    },
    execute: async ({ message }) => message,
  }),
  
  // Delay tool - waits for specified time
  delay: createTool({
    name: 'delay',
    description: 'Waits for specified milliseconds',
    parameters: {
      ms: { type: 'number', required: true },
    },
    execute: async ({ ms }) => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return `Waited ${ms}ms`;
    },
  }),
  
  // Transform tool - applies a transformation
  transform: createTool({
    name: 'transform',
    description: 'Transforms input using a function',
    parameters: {
      input: { required: true },
      operation: { type: 'string', required: true },
    },
    execute: async ({ input, operation }) => {
      const operations = {
        uppercase: (s) => String(s).toUpperCase(),
        lowercase: (s) => String(s).toLowerCase(),
        reverse: (s) => String(s).split('').reverse().join(''),
        length: (s) => String(s).length,
      };
      
      const fn = operations[operation];
      if (!fn) {
        throw new Error(`Unknown operation: ${operation}`);
      }
      
      return fn(input);
    },
  }),
};

// Function to create a tool from an OpenAI function schema
export const fromOpenAISchema = (schema) => createTool({
  name: schema.name,
  description: schema.description,
  parameters: { type: 'object', properties: {}, ...schema.parameters },
  strict: schema.strict,
  execute: async (params) => {
    // This would be implemented to call the actual function
    return { name: schema.name, params };
  },
  validate: (params) => {
    // Basic validation based on schema
    const required = schema.parameters?.required || [];
    const missing = required.filter(key => params == null || !Object.hasOwn(params, key));
    
    if (missing.length > 0) {
      return {
        isValid: false,
        errors: missing.map(key => `Missing required parameter: ${key}`),
      };
    }
    
    return { isValid: true };
  },
});

// Imported tools already carry an object schema. Native tools use a property map.
const toParameterSchema = (parameters = {}) => {
  if (parameters.type === 'object') return parameters;

  const required = [];
  const properties = Object.fromEntries(Object.entries(parameters).map(([name, spec]) => {
    if (typeof spec?.required !== 'boolean') return [name, spec];
    const { required: isRequired, ...property } = spec;
    if (isRequired) required.push(name);
    return [name, property];
  }));
  return { type: 'object', properties, required };
};

function composeParameters(tools, alternatives = false) {
  const schemas = tools.map((tool) => toParameterSchema(tool?.parameters));
  if (schemas.length === 1) return schemas[0];

  const properties = new Map();
  const definitions = new Map();
  const constraints = [];
  for (const schema of schemas) {
    const { type, properties: fields = {}, required, additionalProperties, $defs, ...rest } = schema;
    for (const [name, field] of Object.entries(fields)) {
      const previous = properties.get(name);
      properties.set(name, previous === undefined || JSON.stringify(previous) === JSON.stringify(field)
        ? field : { [alternatives ? 'anyOf' : 'allOf']: [previous, field] });
    }
    for (const [name, definition] of Object.entries($defs ?? {})) {
      if (definitions.has(name) && JSON.stringify(definitions.get(name)) !== JSON.stringify(definition)) {
        throw new TypeError(`Conflicting tool schema definition: ${name}`);
      }
      definitions.set(name, definition);
    }
    if (alternatives) constraints.push({ ...rest, properties: fields, required: required ?? [] });
    else if (Object.keys(rest).length) constraints.push(rest);
  }
  const required = [...new Set(schemas.flatMap((schema) => schema.required ?? []))];
  return {
    type: 'object',
    properties: Object.fromEntries(properties),
    required: alternatives ? required.filter((key) => schemas.every((s) => s.required?.includes(key))) : required,
    ...(constraints.length > 0 && { [alternatives ? 'anyOf' : 'allOf']: constraints }),
    ...(definitions.size > 0 && { $defs: Object.fromEntries(definitions) }),
    ...(schemas.length > 0 && schemas.every((s) => s.additionalProperties === false) && { additionalProperties: false }),
  };
}

function strictSchema(schema, root = false) {
  if (!schema || typeof schema !== 'object' || (!schema.type && !schema.$ref && !schema.anyOf)) {
    throw new TypeError('Strict tool parameters require typed schemas, references or anyOf alternatives');
  }
  if (root && (schema.type !== 'object' || schema.anyOf)) {
    throw new TypeError('Strict tool parameters require a root object without anyOf');
  }
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.some((type) => !['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'].includes(type))) {
    throw new TypeError('Unsupported type in strict tool parameters');
  }
  if (['allOf', 'oneOf', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas', 'patternProperties']
    .some((key) => key in schema)) {
    throw new TypeError('Unsupported constraint in strict tool parameters');
  }
  const result = { ...schema };
  if (schema.anyOf) result.anyOf = schema.anyOf.map((choice) => strictSchema(choice));
  if (schema.$defs) result.$defs = Object.fromEntries(Object.entries(schema.$defs)
    .map(([key, definition]) => [key, strictSchema(definition)]));
  if (types.includes('array')) result.items = strictSchema(schema.items);
  if (types.includes('object')) {
    if (schema.additionalProperties) {
      throw new TypeError('Strict tool parameters cannot include dynamic object keys');
    }
    const nativeFields = toParameterSchema(schema.properties ?? {});
    const required = new Set([...(schema.required ?? []), ...nativeFields.required]);
    const fields = Object.entries(nativeFields.properties);
    result.properties = Object.fromEntries(fields.map(([key, property]) => {
      const field = strictSchema(property);
      return [key, required.has(key) ? field : { anyOf: [field, { type: 'null' }] }];
    }));
    result.required = fields.map(([key]) => key);
    result.additionalProperties = false;
  }
  return result;
}

// Utility to convert tools to OpenAI function format
export const toOpenAIFormat = (tool) => ({
  type: 'function',
  function: {
    name: tool.name,
    description: tool.description,
    ...(tool.strict !== undefined && { strict: tool.strict }),
    parameters: tool.strict ? strictSchema(toParameterSchema(tool.parameters), true) : toParameterSchema(tool.parameters),
  },
});