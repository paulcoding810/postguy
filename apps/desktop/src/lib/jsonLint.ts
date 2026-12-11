import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';

export interface JsonProblem {
  offset: number;
  length: number;
  message: string;
}

/** Each {{variable}} becomes a JSON value of the same length, so offsets stay put. */
export function withoutTemplates(text: string): string {
  return text.replace(/\{\{[^{}]*\}\}/g, (m) => `0${' '.repeat(m.length - 1)}`);
}

const words = (code: string) => code.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase()).replace(/ ([A-Z])/g, (_, c: string) => ` ${c.toLowerCase()}`);

/** Syntax problems in a JSON body that may use {{variables}} anywhere a value goes. */
export function jsonProblems(text: string): JsonProblem[] {
  if (!text.trim()) return [];
  const errors: ParseError[] = [];
  parse(withoutTemplates(text), errors, { allowTrailingComma: false, disallowComments: true });
  const seen = new Set<number>();
  return errors
    .filter((e) => !seen.has(e.offset) && seen.add(e.offset))
    .map((e) => ({ offset: e.offset, length: Math.max(e.length, 1), message: words(printParseErrorCode(e.error)) }));
}
