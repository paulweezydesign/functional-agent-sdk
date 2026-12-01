/**
 * Tracing Module
 * Functional approach to tracing and logging agent interactions
 */

import { withAgentMiddleware } from './agent.js';
import { createHash } from 'node:crypto';

// Trace event types
export const TraceEventType = Object.freeze({
  AGENT_START: 'agent_start',
  AGENT_END: 'agent_end',
  TOOL_START: 'tool_start',
  TOOL_END: 'tool_end',
  HANDOFF: 'handoff',
  ERROR: 'error',
  CUSTOM: 'custom',
});

// Create a trace event
export const createTraceEvent = ({
  type,
  name,
  data = {},
  metadata = {},
  parentId = null,
}) => Object.freeze({
  id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
  type,
  name,
  data: Object.freeze({ ...data }),
  metadata: Object.freeze({ ...metadata }),
  parentId,
  timestamp: Date.now(),
  isoTimestamp: new Date().toISOString(),
});

// Trace span for tracking hierarchical operations
export const createSpan = (name, metadata = {}) => {
  const id = `span-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const traceId = metadata.traceId ?? (metadata.parentSpanId == null ? id : undefined);
  const startTime = Date.now();
  const events = [];
  
  return {
    id,
    name,
    
    // Add an event to this span
    addEvent: (event) => {
      events.push({ ...event, parentId: id, traceId });
    },
    
    // Create a child span
    createChild: (childName, childMetadata = {}) =>
      createSpan(childName, { ...childMetadata, parentSpanId: id, traceId }),
    
    // End the span and return summary
    end: (result = null, error = null) => ({
      id,
      traceId,
      name,
      startTime,
      endTime: Date.now(),
      duration: Date.now() - startTime,
      metadata: Object.freeze({ ...metadata }),
      result,
      error,
      events: Object.freeze([...events]),
      success: !error,
    }),
  };
};

// Tracer factory
export const createTracer = (config = {}) => {
  const {
    enabled = true,
    maxTraces = 1000,
    logger = console.log,
    filter = () => true,
    formatter = (event) => JSON.stringify(event, null, 2),
  } = config;
  if (!Number.isSafeInteger(maxTraces) || maxTraces < 0) {
    throw new RangeError('maxTraces must be a nonnegative integer');
  }
  
  const traces = [];

  // Keep synchronous callbacks synchronous, and contain rejected observer promises.
  const whenReady = (value, next) => typeof value?.then === 'function'
    ? Promise.resolve(value).then(next) : next(value);
  const trace = (event) => {
    if (!enabled) return;
    try {
      const pending = whenReady(filter(event), (accepted) => {
        if (!accepted) return;
        if (maxTraces > 0) {
          if (traces.length === maxTraces) traces.shift();
          traces.push(event);
        }
        return whenReady(formatter(event), logger);
      });
      if (typeof pending?.then === 'function') Promise.resolve(pending).catch(() => {});
    } catch {
      // Observability must not interrupt the operation being traced.
    }
  };

  return {
    trace,

    // Create a traced function
    traced: (name, fn) => async (...args) => {
      if (!enabled) return fn(...args);

      const startEvent = createTraceEvent({
        type: TraceEventType.CUSTOM,
        name: `${name}_start`,
        data: { args },
      });
      
      trace(startEvent);
      
      let result;
      try {
        result = await fn(...args);
      } catch (error) {
        const errorEvent = createTraceEvent({
          type: TraceEventType.ERROR,
          parentId: startEvent.id,
          name: `${name}_error`,
          data: { error: error?.message },
          metadata: { duration: Date.now() - startEvent.timestamp },
        });
        
        trace(errorEvent);
        
        throw error;
      }
      trace(createTraceEvent({
        type: TraceEventType.CUSTOM,
        parentId: startEvent.id,
        name: `${name}_end`,
        data: { result },
        metadata: { duration: Date.now() - startEvent.timestamp },
      }));
      return result;
    },
    
    // Get all traces
    getTraces: () => Object.freeze([...traces]),
    
    // Clear traces
    clear: () => {
      traces.length = 0;
    },
    
    // Create a new tracer with updated config
    withConfig: (newConfig) => createTracer({ ...config, ...newConfig }),
  };
};

// Middleware to add tracing to agents
export const withTracing = (agent, tracer = createTracer({ maxTraces: 0 })) =>
  withAgentMiddleware(agent, (configured) => ({
    process: tracer.traced(`agent_${configured.name}`, configured.process.bind(configured)),
  }));

// Middleware to add tracing to tools
export const withToolTracing = (tool, tracer = createTracer({ maxTraces: 0 })) => {
  const wrapped = { ...tool, execute: tracer.traced(`tool_${tool.name}`, tool.execute.bind(tool)) };
  for (const setter of ['withName', 'withValidator', 'withExecutor']) {
    if (typeof tool[setter] === 'function') {
      wrapped[setter] = (...args) => withToolTracing(tool[setter](...args), tracer);
    }
  }
  return wrapped;
};

// Create a trace aggregator for analyzing traces
export const createTraceAggregator = () => {
  const aggregations = new Map();
  
  return {
    // Add traces to aggregation
    aggregate: (traces) => {
      for (const trace of traces) {
        const key = `${trace.type}:${trace.name}`;
        const existing = aggregations.get(key) || {
          count: 0,
          totalDuration: 0,
          errors: 0,
          minDuration: Infinity,
          maxDuration: 0,
        };
        
        const duration = trace.metadata?.duration || 0;
        
        aggregations.set(key, {
          count: existing.count + 1,
          totalDuration: existing.totalDuration + duration,
          errors: existing.errors + (trace.type === TraceEventType.ERROR ? 1 : 0),
          minDuration: Math.min(existing.minDuration, duration),
          maxDuration: Math.max(existing.maxDuration, duration),
        });
      }
    },
    
    // Get aggregated statistics
    getStats: () => {
      const stats = {};
      
      for (const [key, data] of aggregations) {
        stats[key] = {
          ...data,
          avgDuration: data.totalDuration / data.count,
          errorRate: data.errors / data.count,
        };
      }
      
      return Object.freeze(stats);
    },
    
    // Reset aggregations
    reset: () => {
      aggregations.clear();
    },
  };
};

// Create a structured logger
export const createLogger = (config = {}) => {
  const {
    level = 'info',
    prefix = '',
    format = 'json',
    output = console.log,
  } = config;
  
  const levels = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
  };
  
  const levelValue = levels[level] ?? levels.info;
  
  const formatters = {
    json: (level, message, data) => JSON.stringify({
      level,
      message,
      data,
      timestamp: new Date().toISOString(),
      prefix,
    }),
    text: (level, message, data) => 
      `[${new Date().toISOString()}] ${prefix}${level.toUpperCase()}: ${message} ${
        data ? JSON.stringify(data) : ''
      }`,
  };
  
  const formatter = formatters[format] || formatters.json;
  
  const log = (logLevel) => (message, data = null) => {
    if (levels[logLevel] >= levelValue) {
      output(formatter(logLevel, message, data));
    }
  };
  
  return {
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    
    // Create a child logger with additional context
    child: (childConfig) => createLogger({ ...config, ...childConfig }),
  };
};

// Performance monitor
export const createPerformanceMonitor = () => {
  const metrics = new Map();
  
  return {
    // Start timing an operation
    start: (name) => {
      const startTime = performance.now();
      return {
        end: () => {
          const duration = performance.now() - startTime;
          const existing = metrics.get(name) || [];
          existing.push(duration);
          metrics.set(name, existing);
          return duration;
        },
      };
    },
    
    // Get metrics for an operation
    getMetrics: (name) => {
      const durations = metrics.get(name) || [];
      if (durations.length === 0) return null;
      
      const sorted = [...durations].sort((a, b) => a - b);
      const sum = sorted.reduce((a, b) => a + b, 0);
      
      return {
        count: sorted.length,
        min: sorted[0],
        max: sorted[sorted.length - 1],
        mean: sum / sorted.length,
        median: sorted[Math.floor(sorted.length / 2)],
        p95: sorted[Math.floor(sorted.length * 0.95)],
        p99: sorted[Math.floor(sorted.length * 0.99)],
      };
    },
    
    // Clear metrics
    clear: (name = null) => {
      if (name) {
        metrics.delete(name);
      } else {
        metrics.clear();
      }
    },
  };
};

const wireId = (kind, id, length) => {
  if (typeof id === 'string' && id.length === length && /^[0-9a-f]+$/i.test(id) && !/^0+$/.test(id)) {
    return id.toLowerCase();
  }
  const hex = createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, length);
  return /^0+$/.test(hex) ? '1'.padStart(length, '0') : hex;
};

const nanoseconds = (ms) => BigInt(Math.trunc(ms)) * 1000000n +
  BigInt(Math.round((ms - Math.trunc(ms)) * 1e6));

const otlpSpans = (events) => {
  const parents = new Map(events.map((event) => [event.id, event.parentId ?? event.metadata?.parentSpanId]));
  const roots = new Map(events.filter((event) => event.traceId != null).map((event) => [event.id, event.traceId]));
  const rootOf = (id) => {
    let root = id;
    const path = new Set();
    while (parents.get(root) != null && !roots.has(root)) {
      if (path.has(root)) throw new Error('Cyclic trace parent IDs');
      path.add(root);
      root = parents.get(root);
    }
    root = roots.get(root) ?? root;
    for (const child of path) roots.set(child, root);
    return root;
  };
  return events.map((event) => {
    const parent = parents.get(event.id);
    const start = nanoseconds(event.timestamp ?? event.startTime);
    const end = event.endTime == null ? start + nanoseconds(event.metadata?.duration ?? 0) : nanoseconds(event.endTime);
    return {
      traceId: wireId('trace', rootOf(event.id), 32),
      spanId: wireId('span', event.id, 16),
      ...(parent != null && { parentSpanId: wireId('span', parent, 16) }),
      name: event.name,
      kind: 1, // SPAN_KIND_INTERNAL in OTLP JSON
      startTimeUnixNano: start.toString(),
      endTimeUnixNano: end.toString(),
      attributes: Object.entries(event.data ?? {}).map(([key, value]) => ({
        key, value: { stringValue: String(value) },
      })),
    };
  });
};

// Trace exporter for different formats
export const createTraceExporter = (format = 'json') => {
  const exporters = {
    json: (traces) => JSON.stringify(traces, null, 2),
    
    csv: (traces) => {
      const headers = ['id', 'type', 'name', 'timestamp', 'duration', 'parentId'];
      const rows = traces.map(trace => [
        trace.id,
        trace.type,
        trace.name,
        trace.isoTimestamp,
        trace.metadata?.duration || '',
        trace.parentId || '',
      ]);
      
      return [headers, ...rows]
        .map(row => row.join(','))
        .join('\n');
    },
    
    opentelemetry: (traces) => ({
      resourceSpans: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'agent-sdk' } },
          ],
        },
        scopeSpans: [{
          scope: { name: 'agent-tracer' },
          spans: otlpSpans(traces),
        }],
      }],
    }),
  };
  
  return {
    export: (traces) => exporters[format](traces),
  };
};