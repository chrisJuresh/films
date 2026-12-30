/** fetch() for this site's JSON routes: returns the body, or throws an Error whose
 *  message is fit to show. */
export async function api(path, { method = 'GET', body, signal, keepalive } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method, signal, keepalive,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new Error('Can’t reach the server. Check your connection.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.message || 'Something went wrong on the server.'), { status: response.status });
  if (data === null) throw new Error('Your session has expired. Reload the page to sign in again.');   // a login page, not JSON
  return data;
}
