import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function lint(code: string, file = 'apps/web/src/lib/example.ts'): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: `${root}${file}` });
  // Only the money rules: the snippets are fragments, so unrelated rules (unused variables) are not the point.
  return (result?.messages ?? []).filter((message) => message.ruleId === 'no-restricted-syntax' || message.ruleId === 'no-restricted-globals').map((message) => message.message);
}

describe('the ESLint rule that keeps floats away from money in apps/web', () => {
  it.each([
    ['Number(price)', 'const x = Number(price);'],
    ['Number on a non-money-looking name', 'const x = Number(thing);'],
    ['parseFloat', 'const x = parseFloat(text);'],
    ['parseInt', 'const x = parseInt(text, 10);'],
    ['Number.parseFloat', 'const x = Number.parseFloat(text);'],
    ['unary plus', 'const x = +amount;'],
  ])('rejects %s', async (_name, code) => {
    expect((await lint(code)).length).toBeGreaterThan(0);
  });

  it('rejects them in components too', async () => {
    expect((await lint('export const f = (amount: string) => Number(amount);', 'apps/web/src/components/x.tsx')).length).toBeGreaterThan(0);
  });

  it('allows BigInt and string work, which is how money is handled', async () => {
    expect(await lint("const x = BigInt('100') * 2n; const y = String(x); const z = `${x}`;")).toEqual([]);
  });

  it('does not apply to the rest of the monorepo, only to apps/web', async () => {
    expect(await lint('const x = Number(thing);', 'apps/engine/src/other.ts')).toEqual([]);
  });
});
