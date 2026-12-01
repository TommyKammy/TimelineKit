import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url);

const readText = (relativePath: string): string =>
  readFileSync(new URL(relativePath, root), 'utf8');

const readmeFiles = [
  'README.md',
  'apps/demo/README.md',
  'apps/integration/README.md',
  'examples/host/README.md',
  'examples/memory-provider/README.md',
  'fixtures/consumers/README.md',
  'packages/core/schema/README.md',
];

const markdownFiles = [
  ...readmeFiles,
  ...(
    readdirSync(new URL('docs/', root), {
      recursive: true,
      encoding: 'utf8',
    }) as string[]
  )
    .filter((path) => path.endsWith('.md'))
    .map((path) => `docs/${path.split(sep).join('/')}`),
].sort();

const ACCEPTANCE_IDS = [
  'A01',
  'A02',
  'A03',
  'A04',
  'A05',
  'A06',
  'A07',
  'A08',
  'D01',
  'D02',
  'D03',
  'D04',
  'D05',
  'D06',
  'D07',
  'D08',
  'D09',
  'D10',
  'C01',
  'C02',
  'C03',
  'C04',
  'C05',
  'C06',
  'C07',
  'C08',
  'C09',
  'C10',
  'U01',
  'U02',
  'U03',
  'U04',
  'U05',
  'U06',
  'P01',
  'P02',
  'P03',
  'P04',
  'I01',
  'I02',
  'I03',
];

describe('G0 documentation', () => {
  it('has exactly six short ADRs', () => {
    const adrFiles = (
      readdirSync(new URL('docs/adr/', root), { encoding: 'utf8' }) as string[]
    )
      .filter((path) => /^ADR-0[1-6]-.+\.md$/.test(path))
      .sort();
    expect(adrFiles).toHaveLength(6);
    for (const [index, file] of adrFiles.entries()) {
      const text = readText(`docs/adr/${file}`);
      expect(text, file).toMatch(new RegExp(`ADR-0${index + 1}`));
      expect(text, `${file}: status`).toMatch(/## (Status|状態)/);
      expect(text, `${file}: decision`).toMatch(/## (Decision|決定)/);
    }
  });

  it('tracks every acceptance case', () => {
    const tracking = readText('docs/acceptance-tracking.md');
    for (const id of ACCEPTANCE_IDS) {
      expect(tracking, `acceptance ${id}`).toMatch(
        new RegExp(`\\|\\s*${id}\\s*\\|`),
      );
    }
  });

  it('indexes every public entry point and schema', () => {
    const contracts = readText('docs/contracts.md');
    for (const entry of [
      '@timelinekit/core',
      '@timelinekit/core/controller',
      '@timelinekit/element',
      'entry.schema.json',
      'page.schema.json',
      'submission-status.schema.json',
      'TimelineControllerState',
      'ValidationResult',
      'TimelineProviderError',
      'LIMITS',
    ]) {
      expect(contracts, `contracts.md: ${entry}`).toContain(entry);
    }
  });

  it('documents the verification commands and G0 status', () => {
    const readme = readText('README.md');
    for (const command of [
      'pnpm build',
      'pnpm typecheck',
      'pnpm test',
      'pnpm verify',
    ]) {
      expect(readme, `README: ${command}`).toContain(command);
    }
    expect(readme).toContain('docs/progress.md');
    expect(readText('docs/progress.md')).toContain('G0');
    expect(readme).toContain('Node');
    expect(readme).toContain('pnpm');
  });

  it('keeps shipped READMEs in English', () => {
    const cjk =
      /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff01-\uff60]/u;
    for (const file of readmeFiles) {
      const match = readText(file).match(cjk);
      expect(match?.[0], `${file}: contains CJK text`).toBeUndefined();
    }
  });

  it('has no broken relative Markdown links', () => {
    for (const file of markdownFiles) {
      const fileUrl = new URL(file, root);
      const text = readText(file);
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = match[1] ?? '';
        if (
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('#') ||
          target.startsWith('mailto:') ||
          target.startsWith('urn:')
        ) {
          continue;
        }
        const withoutFragment = target.split('#')[0] ?? '';
        expect(
          existsSync(new URL(withoutFragment, fileUrl)),
          `${file}: broken link ${target}`,
        ).toBe(true);
      }
    }
  });
});
