export function findMatchingUsdtTransfer(transfers, txid, receivingWallet, contractAddress, amountUsdt, orderCreatedAtMs) {
  if (!Array.isArray(transfers) || orderCreatedAtMs === null || orderCreatedAtMs === undefined ||
      !Number.isSafeInteger(Number(orderCreatedAtMs))) return null;
  const expectedValue = BigInt(Math.round(Number(amountUsdt) * 1_000_000));
  return transfers.find((item) =>
    item?.type === "Transfer" &&
    Number.isSafeInteger(Number(item.block_timestamp)) &&
    Number(item.block_timestamp) >= Number(orderCreatedAtMs) &&
    typeof item.transaction_id === "string" &&
    item.transaction_id.toLowerCase() === String(txid).toLowerCase() &&
    item.to === receivingWallet &&
    item.token_info?.address === contractAddress &&
    /^[0-9]+$/.test(String(item.value || "")) &&
    BigInt(item.value) === expectedValue
  ) || null;
}
