import { resolvePagesApiProxyConfig } from '../../scripts/pages-config.mjs';

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
]);

function failClosedJson(status, code, message) {
  return new Response(
    JSON.stringify({ status: 'error', code, message }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

export async function onRequest(context) {
  const { request, env } = context || {};
  if (!request || !request.url) {
    return failClosedJson(400, 'INVALID_REQUEST', 'Missing request');
  }

  let reqUrl;
  try {
    reqUrl = new URL(request.url);
  } catch {
    return failClosedJson(400, 'INVALID_REQUEST_URL', 'Malformed request URL');
  }

  if (!reqUrl.pathname.startsWith('/api/')) {
    return failClosedJson(404, 'NOT_FOUND', 'Not found');
  }

  const proxyConfig = resolvePagesApiProxyConfig(env || {}, request.url);
  if (!proxyConfig.ok) {
    return failClosedJson(proxyConfig.status, proxyConfig.code, proxyConfig.message);
  }

  const upstreamUrl = `${proxyConfig.targetOrigin}${reqUrl.pathname}${reqUrl.search}`;
  const forwardHeaders = new Headers();
  for (const [key, value] of request.headers.entries()) {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      forwardHeaders.set(key, value);
    }
  }
  forwardHeaders.set('X-Forwarded-Host', reqUrl.host);
  forwardHeaders.set('X-Forwarded-Proto', reqUrl.protocol.replace(/:$/, ''));

  const method = (request.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  const fetchImpl = typeof context?.fetchImpl === 'function' ? context.fetchImpl : fetch;
  try {
    const upstreamResponse = await fetchImpl(upstreamUrl, {
      method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });

    const respHeaders = new Headers(upstreamResponse.headers);
    if (!respHeaders.has('X-Content-Type-Options')) {
      respHeaders.set('X-Content-Type-Options', 'nosniff');
    }
    if (!respHeaders.has('Cache-Control')) {
      respHeaders.set('Cache-Control', 'no-store');
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: respHeaders,
    });
  } catch {
    return failClosedJson(502, 'UPSTREAM_API_UNREACHABLE', 'Failed to reach Worker API origin');
  }
}
