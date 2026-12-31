/**
 * `value` encrypted for the repository whose public key (base64) this is,
 * as "Create or update a repository secret" takes it: a libsodium sealed
 * box, in base64, which GitHub alone can open
 * (https://docs.github.com/en/rest/guides/encrypting-secrets-for-the-rest-api).
 */
export async function sealedFor(publicKey: string, value: string): Promise<string> {
  // Loaded where a secret is saved, as its WebAssembly would slow the start of every other command.
  const { default: sodium } = await import("libsodium-wrappers");

  await sodium.ready;

  const base64 = sodium.base64_variants.ORIGINAL;

  return sodium.to_base64(sodium.crypto_box_seal(value, sodium.from_base64(publicKey, base64)), base64);
}
