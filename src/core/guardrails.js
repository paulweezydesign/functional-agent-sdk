/**
 * Guardrails Module
 * Functional approach to input/output validation and safety checks
 */

import { withAgentMiddleware } from './agent.js';
import { isCompletion } from './handoff.js';

const guardedAgent = Symbol('guardedAgent');
const streamingError = 'Guarded agents require process() so the complete output can be validated before delivery';

export const assertCanStream = (agent) => {
  if (agent[guardedAgent]) throw new Error(streamingError);
};

// Validation result types
export const ValidationResult = {
  valid: (value, metadata = {}) => ({
    isValid: true,
    value,
    metadata: Object.freeze({ ...metadata }),
  }),
  
  invalid: (errors, value = null, metadata = {}) => ({
    isValid: false,
    errors: Array.isArray(errors) ? Object.freeze([...errors]) : Object.freeze([errors]),
    value,
    metadata: Object.freeze({ ...metadata }),
  }),
};

// Core validator type - a function that returns a ValidationResult
export const createValidator = (validationFn, name = 'anonymous') => {
  const validator = (value) => {
    try {
      return validationFn(value);
    } catch (error) {
      return ValidationResult.invalid(
        `Validator ${name} threw error: ${error.message}`,
        value
      );
    }
  };
  
  validator.validatorName = name;
  return validator;
};

// Combinator functions for validators
export const compose = (...validators) =>
  createValidator((value) => {
    for (const validator of validators) {
      const result = validator(value);
      if (!result.isValid) {
        return result;
      }
    }
    return ValidationResult.valid(value);
  }, 'composed');

export const any = (...validators) =>
  createValidator((value) => {
    const errors = [];
    
    for (const validator of validators) {
      const result = validator(value);
      if (result.isValid) {
        return result;
      }
      errors.push(...result.errors);
    }
    
    return ValidationResult.invalid(errors, value);
  }, 'any');

export const all = (...validators) =>
  createValidator((value) => {
    const errors = [];
    let hasError = false;
    
    for (const validator of validators) {
      const result = validator(value);
      if (!result.isValid) {
        hasError = true;
        errors.push(...result.errors);
      }
    }
    
    return hasError 
      ? ValidationResult.invalid(errors, value)
      : ValidationResult.valid(value);
  }, 'all');

// Common validators
export const validators = {
  required: createValidator(
    (value) => 
      value !== null && value !== undefined && value !== ''
        ? ValidationResult.valid(value)
        : ValidationResult.invalid('Value is required', value),
    'required'
  ),
  
  minLength: (min) => createValidator(
    (value) =>
      String(value).length >= min
        ? ValidationResult.valid(value)
        : ValidationResult.invalid(`Minimum length is ${min}`, value),
    `minLength(${min})`
  ),
  
  maxLength: (max) => createValidator(
    (value) =>
      String(value).length <= max
        ? ValidationResult.valid(value)
        : ValidationResult.invalid(`Maximum length is ${max}`, value),
    `maxLength(${max})`
  ),
  
  pattern: (regex, message = 'Invalid format') => createValidator(
    (value) =>
      new RegExp(regex).test(String(value))
        ? ValidationResult.valid(value)
        : ValidationResult.invalid(message, value),
    `pattern(${regex})`
  ),
  
  custom: (fn, name = 'custom') => createValidator(fn, name),
  
  // Content validators
  noPersonalInfo: createValidator(
    (value) => {
      const text = String(value);
      const patterns = [
        /\b\d{3}-\d{2}-\d{4}\b/, // SSN
        /\b\d{16}\b/, // Credit card
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/, // Email
        /\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/, // Phone
      ];
      
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          return ValidationResult.invalid('Contains potential personal information', value);
        }
      }
      
      return ValidationResult.valid(value);
    },
    'noPersonalInfo'
  ),
  
  safeContent: createValidator(
    (value) => {
      const text = String(value).toLowerCase();
      const harmfulPatterns = [
        /\b(hack|exploit|injection|malware)\b/,
        /<script[^>]*>|<\/script>/,
        /\bexec\s*\(/,
      ];
      
      for (const pattern of harmfulPatterns) {
        if (pattern.test(text)) {
          return ValidationResult.invalid('Contains potentially harmful content', value);
        }
      }
      
      return ValidationResult.valid(value);
    },
    'safeContent'
  ),
};

const inputChecks = (inputValidator, requestValidator, onError) => {
  const report = (result) => {
    if (!result.isValid) onError?.(result);
    return result;
  };
  const checkText = (input) => report(inputValidator(input));
  if (!requestValidator) return { validateInput: checkText };
  return {
    validateInput: (input) => {
      const request = report(requestValidator([input]));
      return request.isValid ? checkText(input) : request;
    },
    validateInputMessages: (messages, context) => {
      const request = report(requestValidator(messages, context));
      return request.isValid ? validateMessages(messages, checkText) : [{ index: 0, result: request }];
    },
  };
};

// Guardrail factory - creates a guardrail with input/output validators
export const createGuardrail = ({
  name,
  inputValidator = () => ValidationResult.valid(true),
  outputValidator = () => ValidationResult.valid(true),
  requestValidator = null,
  onInputError = null,
  onOutputError = null,
}) => ({
  name,
  
  // Validate input
  ...inputChecks(inputValidator, requestValidator, onInputError),
  
  // Validate output
  validateOutput: (output) => {
    const result = outputValidator(output);
    if (!result.isValid && onOutputError) {
      onOutputError(result);
    }
    return result;
  },
  
  // Wrap a function with validation
  protect: (fn) => async (...args) => {
    const request = requestValidator?.(args);
    if (request && !request.isValid) {
      const error = new Error('Input validation failed');
      error.validationErrors = [{ index: 0, result: request }];
      throw error;
    }
    // Validate inputs
    const inputResults = args.map((arg, index) => ({
      index,
      result: inputValidator(arg),
    }));
    
    const invalidInputs = inputResults.filter(r => !r.result.isValid);
    if (invalidInputs.length > 0) {
      const error = new Error('Input validation failed');
      error.validationErrors = invalidInputs;
      throw error;
    }
    
    // Execute function
    const output = await fn(...args);
    
    // Validate output
    const outputResult = outputValidator(output);
    if (!outputResult.isValid) {
      const error = new Error('Output validation failed');
      error.validationErrors = outputResult.errors;
      error.output = output;
      throw error;
    }
    
    return output;
  },
  
  // Create a new guardrail with additional validators
  withInputValidator: (newValidator) =>
    createGuardrail({
      name,
      inputValidator: compose(inputValidator, newValidator),
      requestValidator,
      outputValidator,
      onInputError,
      onOutputError,
    }),
    
  withOutputValidator: (newValidator) =>
    createGuardrail({
      name,
      inputValidator,
      outputValidator: compose(outputValidator, newValidator),
      requestValidator,
      onInputError,
      onOutputError,
    }),
});

const messageText = (message) => {
  if (typeof message === 'string') return message;
  const content = Array.isArray(message) ? message : message?.content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) => part?.text ?? part?.refusal)
      .filter((text) => typeof text === 'string');
    return parts.length ? parts.join('') : undefined;
  }
  return typeof content === 'string' ? content : message?.refusal;
};

const validateMessages = (messages, validate) => {
  const failures = [];
  messages.forEach((message, index) => {
    const text = messageText(message);
    if (text == null) return;
    const result = validate(text);
    if (!result.isValid) failures.push({ index, result });
  });
  return failures;
};

// Charge request-level guards once, then check the text of each message.
export const validateAgentInput = (guardrail, messages, context = {}) => {
  const inputs = Array.isArray(messages) ? messages : [messages];
  const failures = guardrail.validateInputMessages
    ? guardrail.validateInputMessages(inputs, context)
    : validateMessages(inputs, guardrail.validateInput);
  if (failures.length) {
    const error = new Error('Input validation failed');
    error.validationErrors = failures;
    throw error;
  }
  return inputs;
};

// Higher-order function to apply guardrails to an agent
export const withGuardrails = (agent, guardrail) => {
  if (typeof agent.stream === 'function') throw new Error(streamingError);
  return withAgentMiddleware(agent, (configured) => ({
    [guardedAgent]: true,
    process: async (messages, ...args) => {
      const inputs = validateAgentInput(guardrail, messages, args[0]);
      const output = await configured.process(messages, ...args);
      const transcript = Array.isArray(output?.messages) ? output.messages : [output];
      const includesHistory = transcript.length >= inputs.length && inputs.every((message, index) => {
        const returned = transcript[index];
        return message === returned ||
          (message?.role === returned?.role && messageText(message) === messageText(returned));
      });
      const replies = includesHistory ? transcript.slice(inputs.length) : transcript;
      // A pass-through agent returns its last input as the answer.
      const answers = replies.length ? replies : transcript.slice(-1);
      const outputs = isCompletion(output?.handoff) ? [...answers, output.handoff.message] : answers;
      const invalidOutputs = validateMessages(outputs, guardrail.validateOutput);
      if (invalidOutputs.length) {
        const error = new Error('Output validation failed');
        error.validationErrors = invalidOutputs.flatMap(({ result }) => result.errors);
        error.output = output;
        throw error;
      }
      return output;
    },
  }));
};

// Create a guardrail chain - validates through multiple guardrails
export const createGuardrailChain = (...guardrails) => ({
  validate: (value, type = 'input') => {
    const results = [];
    
    for (const guardrail of guardrails) {
      const validator = type === 'input' 
        ? guardrail.validateInput 
        : guardrail.validateOutput;
        
      const result = validator(value);
      results.push({
        guardrail: guardrail.name,
        result,
      });
      
      if (!result.isValid) {
        return {
          isValid: false,
          failedAt: guardrail.name,
          results: Object.freeze(results),
        };
      }
    }
    
    return {
      isValid: true,
      results: Object.freeze(results),
    };
  },
  
  // Add a guardrail to the chain
  withGuardrail: (guardrail) =>
    createGuardrailChain(...guardrails, guardrail),
});

// Utility to create conditional guardrails
export const conditionalGuardrail = (condition, guardrail) => ({
  ...guardrail,
  ...(guardrail.validateInputMessages && {
    validateInputMessages: (messages, context) => {
      const selected = messages.map((message) => {
        const text = messageText(message);
        return text != null && condition(text) ? message : undefined;
      });
      return selected.some((message) => message !== undefined) ? guardrail.validateInputMessages(selected, context) : [];
    },
  }),
  validateInput: (input) =>
    condition(input) ? guardrail.validateInput(input) : ValidationResult.valid(input),
  validateOutput: (output) =>
    condition(output) ? guardrail.validateOutput(output) : ValidationResult.valid(output),
});

// Rate limiting guardrail
export const createRateLimiter = (maxCalls, windowMs) => {
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('Expected a nonnegative maxCalls and a positive windowMs');
  }
  let calls = [];
  
  return createGuardrail({
    name: 'rateLimiter',
    inputValidator: (input) => ValidationResult.valid(input),
    requestValidator: () => {
      const now = Date.now();
      calls = calls.filter((time) => now - time < windowMs);
      if (calls.length >= maxCalls) {
        return ValidationResult.invalid(
          `Rate limit exceeded: ${maxCalls} calls per ${windowMs}ms`
        );
      }
      calls.push(now);
      return ValidationResult.valid(true);
    },
  });
};