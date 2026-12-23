/**
 * Minification for the GitHub proxy (`/gh/.../app.min.js`, `.min.css`).
 *
 * Both libraries parse the source instead of pattern-matching it, and both are
 * plain JavaScript that runs inside a Worker. Minifying is an optimization, so
 * anything that cannot be minified is served as written.
 */

import { generate, parse } from 'css-tree';
import { minify as minifyJs } from 'terser';

/**
 * Largest source to minify, in characters. Terser's syntax tree is many times
 * the size of its input, and running out of the isolate's 128 MB cannot be caught.
 */
export const MAX_MINIFY_LENGTH = 1024 * 1024;

/**
 * Top-level names are kept (Terser's default), since other scripts may use them.
 * @param {string} content
 * @returns {Promise<string>}
 */
async function minifyJavaScript(content) {
	const { code } = await minifyJs(content);
	return code ?? content;
}

/**
 * Drops comments and whitespace without rewriting or merging rules. css-tree
 * keeps syntax it does not understand as written.
 * @param {string} content
 * @returns {string}
 */
function minifyCss(content) {
	return generate(parse(content));
}

/**
 * Minify content based on file extension
 * @param {string} content - File content
 * @param {string} extension - File extension (js, css)
 * @returns {Promise<string>} Minified content, or the original if it cannot be minified
 */
export async function minifyContent(content, extension) {
	if (content.length > MAX_MINIFY_LENGTH) return content;

	try {
		if (extension === 'js') return await minifyJavaScript(content);
		if (extension === 'css') return minifyCss(content);
	} catch (error) {
		console.error('Minification failed, serving the original:', {
			extension,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return content;
}
