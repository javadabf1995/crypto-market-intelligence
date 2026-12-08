const DEFAULT_TIMEOUT = Number(process.env.MARKET_REQUEST_TIMEOUT_MS || 15000);

export async function getJson(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const response = await fetch(url, {
    headers: { "user-agent": "market-intelligence-research/2.0", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} ${response.statusText}: ${body.slice(0, 240)}`);
  }
  return response.json();
}

export async function getText(url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const response = await fetch(url, {
    headers: { "user-agent": "market-intelligence-research/2.0", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  return response.text();
}
