import { afterEach, describe, expect, test, vi } from 'vitest';
import { getFileFromGitHub } from './github.js';
import { MAX_MINIFY_LENGTH, minifyContent } from './minification.js';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('JS minification', () => {
	test('keeps // inside a string', async () => {
		expect(await minifyContent('const u = "//cdn.example.com/a.js";\nrun(u);', 'js')).toContain('"//cdn.example.com/a.js"');
	});

	test('keeps comment-like glob patterns inside a string', async () => {
		const output = await minifyContent('const g = "src/**/*.js"; go(g); /* x */ end();', 'js');
		expect(output).toContain('"src/**/*.js"');
		expect(output).not.toContain('/* x */');
		expect(output).toContain('end()');
	});

	test('keeps whitespace inside a template literal', async () => {
		// Terser may emit the newlines raw or escaped; both are the same string.
		const output = await minifyContent('const t = `a\n\n  b`;\nrun(t);', 'js');
		expect(output.replaceAll('\\n', '\n')).toContain('a\n\n  b');
	});

	test('removes comments and keeps top-level names and module syntax', async () => {
		const script = await minifyContent('// note\nvar api = 1;\nfunction init(longName) { return longName; }', 'js');
		expect(script).not.toContain('note');
		expect(script).toContain('var api=1');
		expect(script).toContain('function init(');
		expect(script).not.toContain('longName');

		const module = await minifyContent('import a from "./a.js";\nexport const value = a(1);', 'js');
		expect(module).toBe('import a from"./a.js";export const value=a(1);');
	});
});

describe('CSS minification', () => {
	test('keeps the descendant space before a pseudo-class', async () => {
		expect(await minifyContent('.nav :hover { color: red }', 'css')).toBe('.nav :hover{color:red}');
	});

	test('keeps strings, data URLs and calc() spacing', async () => {
		const source = 'a { content: "/* no */  x : y"; background: url(data:image/svg+xml;utf8,<svg/>); width: calc(1px + 2px) }';
		expect(await minifyContent(source, 'css')).toBe(
			'a{content:"/* no */  x : y";background:url(data:image/svg+xml;utf8,<svg/>);width:calc(1px + 2px)}',
		);
	});

	test('keeps modern syntax, including nested rules', async () => {
		expect(await minifyContent('/* note */ .a { color: red; &:hover { color: blue } @media (width > 1px) { top: 0 } }', 'css')).toBe(
			'.a{color:red;&:hover{color:blue}@media (width>1px){top:0}}',
		);
	});
});

describe('fallbacks', () => {
	test('serves JS that does not parse as written', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const source = 'const = ; // broken';
		expect(await minifyContent(source, 'js')).toBe(source);
		expect(logged).toHaveBeenCalledOnce();
	});

	test('serves oversized files and other file types as written', async () => {
		const oversized = `// note\n${' '.repeat(MAX_MINIFY_LENGTH)}`;
		expect(await minifyContent(oversized, 'js')).toBe(oversized);
		expect(await minifyContent('{ "a": 1 }', 'json')).toBe('{ "a": 1 }');
	});
});

test('the GitHub proxy minifies only when asked', async () => {
	const source = '.nav :hover { color: red }';
	vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(source)));

	expect(await getFileFromGitHub('site', 'v1.0', 'a.css', {}, true)).toBe('.nav :hover{color:red}');
	expect(await getFileFromGitHub('site', 'v1.0', 'a.css', {}, false)).toBe(source);
});
