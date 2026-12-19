export const HTLC_PREIMAGE_BYTES = 32;

export async function hashHtlcPreimage(preimage) {
  if (!(preimage instanceof Uint8Array) || preimage.length !== HTLC_PREIMAGE_BYTES) {
    throw new TypeError("An HTLC preimage must be exactly 32 bytes.");
  }
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", preimage));
}

export async function createHtlcSecret() {
  const preimage = globalThis.crypto.getRandomValues(new Uint8Array(HTLC_PREIMAGE_BYTES));
  return { preimage, hash: await hashHtlcPreimage(preimage) };
}
