import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
// 0.5.0's public declarations refer to an unpublished cst-definitions file.
// This adapter uses the pinned package's parser and visitor, including all its macros.
const require = createRequire(import.meta.url);
const base = new URL('./', pathToFileURL(require.resolve('cel-js')));
const { parse: celParse } = await import(new URL('lib.js', base).href);
const { CELLexer } = await import(new URL('tokens.js', base).href);
const { CelVisitor } = await import(new URL('visitor.js', base).href);
const { getResult, getUnaryResult } = await import(new URL('helper.js', base).href);
// Keep the literal's CEL numeric type through lists, maps and conditional expressions.
// The upstream visitor erases 7.0 to an integer and rejects nonintegral division.
class Double extends Number {}
const number = (v: unknown): v is number | Double => typeof v === 'number' || v instanceof Double;
function box(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof value === 'number' && !Number.isInteger(value)) return new Double(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
  seen.set(value, result);
  for (const [key, child] of Object.entries(value)) Object.defineProperty(result, key, { value: box(child, seen), enumerable: true, writable: true, configurable: true });
  return result;
}
const scalar = (v: unknown): unknown => v instanceof Double ? v.valueOf() : v;
class NumericVisitor extends CelVisitor {
  constructor(context: Record<string, unknown>, cache?: WeakMap<object, unknown>) { super(box(context, cache)); }
  getIdentifier(context: unknown, identifier: string): unknown {
    if (!context || typeof context !== 'object' || !Object.hasOwn(context, identifier)) throw new Error('INVALID_EXPRESSION');
    return (context as Record<string, unknown>)[identifier];
  }
  atomicExpression(ctx: any): unknown {
    if (ctx.StringLiteral) return JSON.parse(ctx.StringLiteral[0].image);
    if (ctx.Float) return new Double(Number(ctx.Float[0].image));
    return super.atomicExpression(ctx);
  }
  multiplication(ctx: any): unknown { return this.arithmetic(ctx, 'MultiplicationOperator'); }
  addition(ctx: any): unknown { return this.arithmetic(ctx, 'AdditionOperator'); }
  arithmetic(ctx: any, operators: string): unknown {
    let left: unknown = this.visit(ctx.lhs);
    for (let i = 0; i < (ctx.rhs?.length ?? 0); i++) {
      const right: unknown = this.visit(ctx.rhs[i]); const op = ctx[operators][i];
      if (number(left) && number(right)) {
        const a = Number(left), b = Number(right); let value: number;
        switch (op.image) {
          case '+': value = a + b; break;
          case '-': value = a - b; break;
          case '*': value = a * b; break;
          case '/': if (!b) throw new Error('division'); value = left instanceof Double || right instanceof Double || !Number.isInteger(a) || !Number.isInteger(b) ? a / b : Math.trunc(a / b); break;
          case '%': if (!b || left instanceof Double || right instanceof Double || !Number.isInteger(a) || !Number.isInteger(b)) throw new Error('modulus'); value = a % b; break;
          default: throw new Error('operator');
        }
        if (!Number.isFinite(value)) throw new Error('number');
        left = left instanceof Double || right instanceof Double || !Number.isInteger(a) || !Number.isInteger(b) ? new Double(value) : value;
      } else left = getResult(op, left, right);
    }
    return left;
  }
  unaryExpression(ctx: any): unknown {
    const value: unknown = this.visit(ctx.atomicExpression);
    if (!ctx.UnaryOperator) return value;
    if (value instanceof Double) return new Double(getUnaryResult(ctx.UnaryOperator, value.valueOf()));
    return getUnaryResult(ctx.UnaryOperator, value);
  }
  relation(ctx: any): unknown {
    const left: unknown = this.visit(ctx.lhs);
    if (!ctx.rhs) return left;
    const right: unknown = this.visit(ctx.rhs); const op = ctx.ComparisonOperator[0];
    if (['<', '<=', '>', '>='].includes(op.image)) return getResult(op, scalar(left), scalar(right));
    return getResult(op, left, right);
  }
  indexExpression(ctx: any): unknown { return scalar(this.visit(ctx.expr)); }
}
export function parse(source: string): { isSuccess: boolean; cst?: unknown } {
  if (CELLexer.tokenize(source).errors.length) return { isSuccess: false };
  return celParse(source);
}
export function evaluate(source: string, context: Record<string, unknown>, cache?: WeakMap<object, unknown>): unknown {
  const parsed = parse(source);
  if (!parsed.isSuccess) throw new Error('INVALID_EXPRESSION');
  const value: unknown = new NumericVisitor(context, cache).visit(parsed.cst);
  const unwrap = (v: unknown): unknown => v instanceof Double ? v.valueOf() : Array.isArray(v) ? v.map(unwrap) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unwrap(x)])) : v;
  return unwrap(value);
}
