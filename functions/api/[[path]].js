export async function onRequest(context) {
  const upstream = context.env.RENDER_API_URL;
  if (!upstream) return new Response("Render API is not configured. Set RENDER_API_URL in Cloudflare Pages environment variables.", { status: 503 });
  const incoming = new URL(context.request.url);
  const target = new URL(incoming.pathname + incoming.search, upstream.replace(/\/$/, "") + "/");
  const headers = new Headers(context.request.headers);
  headers.delete("host");
  const init = { method: context.request.method, headers, redirect: "manual" };
  if (context.request.method !== "GET" && context.request.method !== "HEAD") init.body = context.request.body;
  const response = await fetch(target, init);
  const outHeaders = new Headers(response.headers);
  outHeaders.delete("content-encoding");
  outHeaders.delete("content-length");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outHeaders });
}
