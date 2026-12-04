import { DEFAULT_GITHUB_OWNER } from '../config/constants.js';
import { uncachedHtmlHeaders } from '../utils/cache.js';
import portalHtml from './html/portal.html';
import speedTestHtml from './html/speed-test.html';

export function handleSpecialPages(path) {
	const html = path === 'speed-test' ? speedTestHtml : portalHtml;
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const connectSources =
		path === 'speed-test'
			? "'self' https://cdn.jsdelivr.net"
			: "'self' https://api.github.com";

	const csp = [
		"default-src 'none'",
		`script-src 'nonce-${nonce}'`,
		`style-src 'nonce-${nonce}'`,
		`connect-src ${connectSources}`,
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join('; ');

	const processedHtml = html
		.replace(/{{DEFAULT_GITHUB_OWNER}}/g, DEFAULT_GITHUB_OWNER)
		.replace(/{{NONCE}}/g, nonce);

	return new Response(processedHtml, {
		headers: {
			...uncachedHtmlHeaders(),
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': csp,
			'X-Content-Type-Options': 'nosniff',
			'X-Frame-Options': 'DENY',
			'Referrer-Policy': 'no-referrer',
		},
	});
}
