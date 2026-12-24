export function findMatchingUsdtTransfer(transfers, txid, receivingWallet, contractAddress, amountUsdt) {
  if (!Array.isArray(transfers)) return null;
  const expectedValue = BigInt(Math.round(Number(amountUsdt) * 1_000_000));
  return transfers.find((item) =>
    item?.type === "Transfer" &&
    typeof item.transaction_id === "string" &&
    item.transaction_id.toLowerCase() === String(txid).toLowerCase() &&
    item.to === receivingWallet &&
    item.token_info?.address === contractAddress &&
    /^[0-9]+$/.test(String(item.value || "")) &&
    BigInt(item.value) === expectedValue
  ) || null;
}
