export async function onRequest({ request }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
  }
  const headers = new Headers()
  const language = request.headers.get('Accept-Language')
  if (language) headers.set('Accept-Language', language)
  const cookie = (request.headers.get('Cookie') ?? '').split(';').find(part => part.trim().startsWith('user_lang_preference='))
  if (cookie) headers.set('Cookie', cookie.trim())
  try {
    const response = await fetch('https://comicine.com/418', { method: request.method, headers })
    if (response.status !== 418) throw new Error('Unexpected upstream status')
    return new Response(request.method === 'HEAD' ? null : response.body, response)
  } catch {
    return new Response(request.method === 'HEAD' ? null : 'Service Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
