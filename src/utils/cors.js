/**
 * CORS utilities for DXD CDN
 * Handles cross-origin headers and preflight responses for public and API routes.
 */

/**
 * Get CORS headers for public and Objects API responses.
 * @param {string|null} [origin] - Request origin (optional, for Vary header)
 * @returns {Record<string, string>}
 */
export function getCorsHeaders(origin = null) {
	/** @type {Record<string, string>} */
	const headers = {
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
		'Access-Control-Allow-Headers':
			'Content-Type, Authorization, X-DXD-Object-Key, X-DXD-Cache-Control, X-DXD-Overwrite, X-DXD-Json-Envelope',
		'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Type, Accept-Ranges, Content-Range, X-DXD-Object-Key, X-DXD-Object-Size, X-DXD-Content-Type, X-DXD-Cache-Control, X-DXD-SHA256',
	};

	if (origin) {
		headers['Vary'] = 'Origin';
	}

	return headers;
}

/**
 * JSON API responses: never cache, always CORS.
 * @returns {Record<string, string>}
 */
export function jsonApiHeaders() {
	return {
		'Content-Type': 'application/json',
		'Cache-Control': 'no-store',
		...getCorsHeaders(),
	};
}

/**
 * Handle CORS preflight requests (OPTIONS) for public & token-authenticated routes.
 * Never used for `/admin/*`.
 * @returns {Response} Preflight response with CORS headers
 */
export function handleCorsPreflightRequest() {
	return new Response(null, {
		status: 204,
		headers: {
			...getCorsHeaders(),
			'Access-Control-Max-Age': '86400', // Cache preflight for 24 hours
		},
	});
}
