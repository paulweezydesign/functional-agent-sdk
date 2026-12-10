// Calculator grammar: numbers, parentheses, unary signs and the four arithmetic operators.
export function evaluateArithmetic(expression) {
  if (typeof expression !== 'string' || expression.length > 1024) {
    throw new Error('Expected an arithmetic expression of at most 1024 characters');
  }
  const tokens = expression.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[^\s]/g) ?? [];
  let index = 0;

  function factor() {
    const token = tokens[index++];
    if (token === '+') return factor();
    if (token === '-') return -factor();
    if (token === '(') {
      const value = sum();
      if (tokens[index++] !== ')') throw new Error('Expected a closing parenthesis');
      return value;
    }
    if (!/^[\d.]/.test(token ?? '') || !Number.isFinite(Number(token))) {
      throw new Error('Expected a finite number');
    }
    return Number(token);
  }

  function product() {
    let value = factor();
    while (tokens[index] === '*' || tokens[index] === '/') {
      const operator = tokens[index++];
      const right = factor();
      value = operator === '*' ? value * right : value / right;
    }
    return value;
  }

  function sum() {
    let value = product();
    while (tokens[index] === '+' || tokens[index] === '-') {
      const operator = tokens[index++];
      const right = product();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  }

  const value = sum();
  if (index !== tokens.length || !Number.isFinite(value)) throw new Error('Invalid arithmetic expression');
  return value;
}
