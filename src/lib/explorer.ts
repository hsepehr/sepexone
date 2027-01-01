/** Public explorer pages. A TON hash in base64 has "/" and "+", so it is always escaped. */
export const explorerTx = (chain: string | null, hash: string) =>
  chain === 'BSC' ? `https://bscscan.com/tx/${encodeURIComponent(hash)}` : `https://tonviewer.com/transaction/${encodeURIComponent(hash)}`;
export const explorerAddress = (chain: string | null, address: string) =>
  chain === 'BSC' || chain === 'FUTURES' ? `https://bscscan.com/address/${encodeURIComponent(address)}` : `https://tonviewer.com/${encodeURIComponent(address)}`;
