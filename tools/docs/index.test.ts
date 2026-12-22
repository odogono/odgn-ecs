// Keep the navigation in agent guides, plans and corpus docs in sync with the tree.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');

const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const dirs = (path: string) =>
  readdirSync(join(ROOT, path), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name);

/** The text of `## heading` in `markdown`, up to the next `## ` heading */
const section = (markdown: string, heading: string) => {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start < 0) {
    throw new Error(`no "## ${heading}" section`);
  }
  const end = markdown.indexOf('\n## ', start + 1);
  return markdown.slice(start, end < 0 ? undefined : end);
};

test("the root AGENTS.md's Layout names every package and Mix project", () => {
  const layout = section(read('AGENTS.md'), 'Layout');
  const missing = ['impl/ts', 'impl/elixir'].flatMap(parent =>
    dirs(parent)
      .filter(name => !layout.includes(`\`${name}\``))
      .map(name => `${parent}/${name}`)
  );
  expect(missing).toEqual([]);
});

test('corpus/README.md has a row for every suite', () => {
  const readme = read('corpus/README.md');
  const missing = dirs('corpus').filter(
    name => !readme.includes(`[\`${name}/\`](${name})`)
  );
  expect(missing).toEqual([]);
});

test('every runner corpus/README.md names exists', () => {
  const readme = read('corpus/README.md');
  const paths = [...readme.matchAll(/`(impl\/[^`\s]+)`/g)].map(m => m[1]!);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.filter(path => !existsSync(join(ROOT, path)))).toEqual([]);
});

const markdownFiles = (folder: string) =>
  readdirSync(join(ROOT, folder))
    .filter(name => name.endsWith('.md'))
    .map(name => join(folder, name));

const plans = markdownFiles('docs/plans');
const planIndex = 'docs/plans/README.md';

// Bun resolves reference links and skips Markdown examples inside code fences.
const localLinks = (source: string) => {
  const links: string[] = [];
  Bun.markdown.render(read(source), {
    link(text, { href }) {
      if (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) links.push(href);
      return text;
    }
  });
  return links;
};

const target = (source: string, href: string) => {
  const path = decodeURIComponent(href.split(/[?#]/)[0]!);
  return path
    ? join(path.startsWith('/') ? '.' : dirname(source), path)
    : source;
};

test('the plans index links every implementation plan', () => {
  const indexed = localLinks(planIndex).map(link => target(planIndex, link));
  expect(
    plans.filter(plan => plan !== planIndex && !indexed.includes(plan))
  ).toEqual([]);
});

const headingIds = (file: string) => {
  const ids = new Set<string>();
  Bun.markdown.render(read(file), {
    heading(text) {
      const slug = text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, '')
        .replaceAll(' ', '-');
      let id = slug;
      for (let n = 1; ids.has(id); n++) id = slug + '-' + n;
      ids.add(id);
      return text;
    }
  });
  return ids;
};

test('local links in guides, plans, ADRs and specs reach existing files and headings', () => {
  const sources = [
    'AGENTS.md',
    'README.md',
    ...new Bun.Glob('impl/*/*.md').scanSync(ROOT),
    ...new Bun.Glob('impl/*/*/*.md').scanSync(ROOT),
    ...new Bun.Glob('impl/*/*/docs/*.md').scanSync(ROOT),
    'GLOSSARY.md',
    ...markdownFiles('spec'),
    ...markdownFiles('docs/adr'),
    'corpus/README.md',
    'CODING_STANDARDS.md',
    ...markdownFiles('docs/agents'),
    ...plans
  ];
  const broken: string[] = [];
  for (const source of sources) {
    for (const href of localLinks(source)) {
      const file = target(source, href);
      const anchor = href.split('#')[1];
      if (
        !existsSync(join(ROOT, file)) ||
        (anchor &&
          file.endsWith('.md') &&
          !headingIds(file).has(decodeURIComponent(anchor)))
      ) {
        broken.push(source + ' -> ' + href);
      }
    }
  }
  expect(broken).toEqual([]);
});

const registerIds = (markdown: string) => {
  const entries = markdown.matchAll(/^(?:- )?\*\*([^*\n]+)\*\*/gm);
  return new Set(
    [...entries].flatMap(([, label]) => label!.match(/\b[A-Z]\d+\b/g) ?? [])
  );
};

const citedIds = (markdown: string) => {
  const prose = Bun.markdown.render(markdown, {
    code: () => '',
    codespan: () => ''
  });
  const citations = prose.matchAll(/\([A-Z]\d+(?:\s*[,–-]\s*[A-Z]\d+)*\)/g);
  return [...citations].flatMap(([group]) => group.match(/[A-Z]\d+/g) ?? []);
};

test('discrepancy citations distinguish grouped entries from examples and task labels', () => {
  expect([
    ...registerIds('- **E1 and E2.** Text\n- **E8, semantic errors.**')
  ]).toEqual(['E1', 'E2', 'E8']);
  expect(
    citedIds('P0 H1 V2 [example](E4) `(S5)` (E1, E2) (S8)\n\n~~~\n(E9)\n~~~')
  ).toEqual(['E1', 'E2', 'S8']);
});

test('plan discrepancy IDs exist in the open or resolved register', () => {
  const known = registerIds(read('spec/discrepancies.md'));
  const missing = plans.flatMap(plan =>
    citedIds(read(plan))
      .filter(id => !known.has(id))
      .map(id => plan + ' -> ' + id)
  );
  expect(missing).toEqual([]);
});
