
import "dotenv/config";

const RPC_URL =
  process.env.SOLANA_RPC_URL ||
  "https://api.mainnet-beta.solana.com";

const PAIR_ADDRESS =
  "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL";

async function rpc(method, params) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });

  const body = await response.json();

  if (!response.ok || body.error) {
    throw new Error(
      `${method}: ${JSON.stringify(body.error ?? body)}`
    );
  }

  return body.result;
}

async function main() {
  console.log("Pair:", PAIR_ADDRESS);
  console.log("RPC:", RPC_URL);
  console.log("\nFetching recent signatures...");

  const signatures = await rpc("getSignaturesForAddress", [
    PAIR_ADDRESS,
    { limit: 10 },
  ]);

  const successful = signatures.filter(
    (item) => item.err === null
  );

  if (successful.length === 0) {
    console.log("No successful transactions found.");
    return;
  }

  const signature = successful[0].signature;

  console.log("\nSelected signature:", signature);
  console.log(
    "Block time:",
    successful[0].blockTime
      ? new Date(successful[0].blockTime * 1000).toISOString()
      : "Unknown"
  );

  console.log("\nFetching transaction details...");

  const transaction = await rpc("getTransaction", [
    signature,
    {
      encoding: "jsonParsed",
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    },
  ]);

  if (!transaction) {
    console.log(
      "Transaction details unavailable from this RPC."
    );
    return;
  }

  const message = transaction.transaction.message;
  const accountKeys = message.accountKeys.map((item) =>
    typeof item === "string" ? item : item.pubkey
  );

  console.log("\nTransaction summary:");
  console.log({
    slot: transaction.slot,
    blockTime: transaction.blockTime
      ? new Date(transaction.blockTime * 1000).toISOString()
      : null,
    fee: transaction.meta?.fee ?? null,
    error: transaction.meta?.err ?? null,
    accountCount: accountKeys.length,
    instructionCount: message.instructions.length,
    innerInstructionGroups:
      transaction.meta?.innerInstructions?.length ?? 0,
  });

  console.log("\nAccount keys:");
  accountKeys.forEach((key, index) => {
    console.log(`${index}: ${key}`);
  });

  console.log("\nTop-level instructions:");

  for (const [index, instruction] of message.instructions.entries()) {
    console.log(`\nInstruction ${index}:`);

    console.dir(
      {
        program: instruction.program ?? null,
        programId: instruction.programId ?? null,
        parsedType: instruction.parsed?.type ?? null,
        parsedInfo: instruction.parsed?.info ?? null,
        accounts: instruction.accounts ?? null,
        data: instruction.data ?? null,
      },
      { depth: 4 }
    );
  }

  console.log("\nInner instructions:");

  for (const group of transaction.meta?.innerInstructions ?? []) {
    console.log(`\nParent instruction index: ${group.index}`);

    for (const instruction of group.instructions) {
      console.dir(
        {
          program: instruction.program ?? null,
          programId: instruction.programId ?? null,
          parsedType: instruction.parsed?.type ?? null,
          parsedInfo: instruction.parsed?.info ?? null,
          accounts: instruction.accounts ?? null,
          data: instruction.data ?? null,
        },
        { depth: 3 }
      );
    }
  }

  console.log("\nToken balance changes:");

  console.dir(
    {
      preTokenBalances: transaction.meta?.preTokenBalances ?? [],
      postTokenBalances: transaction.meta?.postTokenBalances ?? [],
    },
    { depth: 5 }
  );
}

main().catch((error) => {
  console.error("\nDiagnostic failed:", error.message);
  process.exitCode = 1;
});
