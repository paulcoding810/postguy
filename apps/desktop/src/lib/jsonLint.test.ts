import { describe, expect, it } from 'vitest';
import { jsonProblems, withoutTemplates } from './jsonLint';

describe('JSON check with {{variables}}', () => {
  it('accepts a variable wherever a value goes, quoted or not', () => {
    expect(jsonProblems('{\n  "user_input": "Hi {{name}}",\n  "history": {{chat_history}},\n  "n": {{count}}\n}')).toEqual([]);
    expect(jsonProblems('[{{a}}, {{b}}]')).toEqual([]);
    expect(jsonProblems('{{body}}')).toEqual([]);
    expect(jsonProblems('')).toEqual([]);
  });

  it('keeps offsets, so real mistakes are marked where they are', () => {
    const text = '{"history": {{chat_history}} "stream": false}';
    expect(withoutTemplates(text)).toHaveLength(text.length);
    const [problem] = jsonProblems(text);
    expect(problem).toMatchObject({ offset: text.indexOf('"stream"'), message: 'Comma expected' });
  });

  it('still reports comments and trailing commas', () => {
    expect(jsonProblems('{"a": 1,}').map((p) => p.message)).toEqual(['Property name expected']);
    expect(jsonProblems('{"a": 1 // note\n}').map((p) => p.message)).toEqual(['Invalid comment token']);
  });
});
