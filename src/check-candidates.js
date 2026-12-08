const API_BASE_URL = "https://api.dexscreener.com";

async function fetchJson(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${url}`);
  }

  return response.json();
}

async function main() {
  const boostedTokens = await fetchJson(
    `${API_BASE_URL}/token-boosts/latest/v1`,
  );

  const solanaTokens = boostedTokens.filter(
    (token) => token.chainId === "solana",
  );

  console.log("Solana candidate tokens:", solanaTokens.length);

  const allPairs = new Map();
  let failedRequests = 0;

  for (const token of solanaTokens) {
    try {
      const url =
        `${API_BASE_URL}/token-pairs/v1/solana/` +
        encodeURIComponent(token.tokenAddress);

      const pairs = await fetchJson(url);

      for (const pair of pairs) {
        if (pair.pairAddress) {
          allPairs.set(pair.pairAddress, pair);
        }
      }
    } catch (error) {
      failedRequests++;

      console.error(`Failed token ${token.tokenAddress}:`, error.message);
    }
  }

  const pairs = [...allPairs.values()];

  const stats = {
    candidateTokens: solanaTokens.length,
    uniquePairs: pairs.length,
    failedRequests,

    pairsWithUsdPrice: pairs.filter((pair) => pair.priceUsd != null).length,

    pairsWithLiquidity: pairs.filter((pair) => pair.liquidity?.usd != null)
      .length,

    pairsWithVolume24h: pairs.filter((pair) => pair.volume?.h24 > 0).length,

    pairsWithRecentTransactions: pairs.filter(
      (pair) => (pair.txns?.m5?.buys ?? 0) + (pair.txns?.m5?.sells ?? 0) > 0,
    ).length,

    pairsWithAllCoreMetrics: pairs.filter(
      (pair) =>
        pair.priceUsd != null &&
        pair.liquidity?.usd != null &&
        pair.volume?.h24 != null,
    ).length,
  };

  console.log("\nCandidate data quality:");
  console.table(stats);

  console.log("\nSample pairs:");

  console.table(
    pairs.slice(0, 10).map((pair) => ({
      name: pair.baseToken?.name,
      symbol: pair.baseToken?.symbol,
      dex: pair.dexId,
      priceUsd: pair.priceUsd ?? null,
      liquidityUsd: pair.liquidity?.usd ?? null,
      volume24h: pair.volume?.h24 ?? null,
      buys5m: pair.txns?.m5?.buys ?? 0,
      sells5m: pair.txns?.m5?.sells ?? 0,
    })),
  );
}

main().catch((error) => {
  console.error("Candidate check failed:", error.message);
  process.exitCode = 1;
});
