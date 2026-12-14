// Address allocation: the range of the VNet azine makes for an Environment.
// Pure: the caller reads the networks and the declared ranges, and turns the
// result into a notice (an override's overlaps: `address-range-overlap`, a
// warning) or an error code (`ADDRESS_BAND_FULL`, `INVALID_ARGUMENTS`).

/** The space azine picks VNet ranges from: `blocks` blocks of `/blockSize`, the first at `start`. */
export type AddressBand = { start: string; blockSize: number; blocks: number };

/** The default band: 8,192 /24 blocks from 10.27.0.0 to 10.58.255.255. */
export const defaultAddressBand: AddressBand = { start: "10.27.0.0", blockSize: 24, blocks: 8192 };

/** The subnets inside a block: the Environment's /26 at its start, the endpoints' /27 after it. */
export type AddressSubnets = { environment: string; endpoint: string };

/** A band as `ADDRESS_BAND_FULL` names it: its first and last address, block size and count. */
export type AddressBandDetails = { start: string; end: string; blockSize: number; blocks: number };

/** A taken range a range overlaps, as the `address-range-overlap` notice's `overlaps[]` names it: the VNet it belongs to, or "declared". */
export type AddressOverlap = { source: string; prefix: string };

/** Which input an `invalid` result is about, as the flag that gives it: `--address-range`, `--taken-range`, or the band's settings. */
export type AddressArgument = "address-range" | "taken-range" | "band";

/**
 * What the allocation decided: a range and its subnets; an override that
 * overlaps taken ranges (a warning: the caller still uses the override); no free block in the band
 * (`ADDRESS_BAND_FULL`); or an input that is no usable range
 * (`INVALID_ARGUMENTS`), with the problem in words.
 */
export type AddressAllocation =
  | { kind: "range"; range: string; subnets: AddressSubnets }
  | { kind: "taken"; range: string; overlaps: AddressOverlap[] }
  | { kind: "band-full"; band: AddressBandDetails }
  | { kind: "invalid"; argument: AddressArgument; value: string; problem: string };

/** A VNet azine can list: its address prefixes, and each peering's remote VNet and address space (readable even when that VNet isn't). */
export type KnownNetwork = { id: string; addressPrefixes: string[]; peerings: { remoteNetwork: string; remoteAddressPrefixes: string[] }[] };

/** What the allocation avoids: the networks azine can see, and ranges declared as taken. */
export type TakenRanges = { networks: KnownNetwork[]; declared: string[] };

/** The group whose VNet it is (its full ID), the taken ranges, the band (the default if none) and the range set with `--address-range` or `azine.json`, if any. */
export type AddressAllocationInput = { resourceGroupId: string; taken: TakenRanges; band?: AddressBand; override?: string };

/** An IPv4 range as its first address and its prefix length; addresses are numbers 0 to 2³²−1. */
type Cidr = { first: number; prefix: number };

/** A range to avoid, with where it came from. */
type Taken = AddressOverlap & { cidr: Cidr };

/** Ranges Container Apps reserves in a workload-profiles Environment's VNet. */
const reservedRanges = ["169.254.0.0/16", "172.30.0.0/16", "172.31.0.0/16", "192.0.2.0/24", "100.100.0.0/17", "100.100.128.0/19", "100.100.160.0/19", "100.100.192.0/19"];

/** The smallest block, as its prefix length (/25; a longer prefix is a smaller block): an Environment subnet /26 and an endpoint subnet /27 must fit. */
const smallestBlock = 25;

const tooSmall = `is smaller than /${smallestBlock}: it needs room for the Environment's /26 and the endpoints' /27`;

const notACidr = "isn't an IPv4 range in CIDR form, like 10.27.0.0/24";

const addressCount = (prefix: number) => 2 ** (32 - prefix);

const lastOf = (cidr: Cidr) => cidr.first + addressCount(cidr.prefix) - 1;

const overlap = (a: Cidr, b: Cidr) => a.first <= lastOf(b) && b.first <= lastOf(a);

/** The first address of the `/prefix` range holding an address. */
const aligned = (address: number, prefix: number) => address - (address % addressCount(prefix));

function formatAddress(address: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join(".");
}

function formatCidr(cidr: Cidr): string {
  return `${formatAddress(cidr.first)}/${cidr.prefix}`;
}

function parseAddress(text: string): number | null {
  const parts = text.split(".");

  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;

  return parts.reduce((address, part) => address * 256 + Number(part), 0);
}

/** An IPv4 CIDR as written, host bits and all, or null for anything else (an IPv6 prefix, a typo). */
function parseCidr(text: string): Cidr | null {
  const match = /^([\d.]+)\/(\d{1,2})$/.exec(text);
  const first = match?.[1] === undefined ? null : parseAddress(match[1]);
  const prefix = Number(match?.[2]);

  return first === null || prefix > 32 ? null : { first, prefix };
}

/** Every IPv4 range to avoid: the reserved ones (when asked for), every VNet prefix, every peering's remote range, the declared ones. A VNet's IPv6 prefixes take nothing. */
function takenRanges(taken: TakenRanges, include: { reserved: boolean }): Taken[] {
  const entries = [
    ...(include.reserved ? reservedRanges : []).map((prefix) => ({ source: "reserved", prefix })),
    ...taken.networks.flatMap((network) => [
      ...network.addressPrefixes.map((prefix) => ({ source: network.id, prefix })),
      ...network.peerings.flatMap((peering) => peering.remoteAddressPrefixes.map((prefix) => ({ source: peering.remoteNetwork, prefix }))),
    ]),
    ...taken.declared.map((prefix) => ({ source: "declared", prefix })),
  ];

  return entries.flatMap((entry) => {
    const cidr = parseCidr(entry.prefix);

    return cidr === null ? [] : [{ ...entry, cidr }];
  });
}

function subnetsOf(block: Cidr): AddressSubnets {
  return { environment: formatCidr({ first: block.first, prefix: 26 }), endpoint: formatCidr({ first: block.first + addressCount(26), prefix: 27 }) };
}

/** Why a band can't be scanned, or null when it can. */
function bandProblem(band: AddressBand): string | null {
  const start = parseAddress(band.start);

  if (start === null) return `The band's start ${band.start} isn't an IPv4 address, like 10.27.0.0`;

  if (!Number.isInteger(band.blockSize) || band.blockSize < 1) return `A block of /${band.blockSize} isn't a prefix length`;

  if (band.blockSize > smallestBlock) return `A block of /${band.blockSize} ${tooSmall}`;

  if (aligned(start, band.blockSize) !== start) return `The band's start ${band.start} doesn't start on a /${band.blockSize} boundary: ${formatAddress(aligned(start, band.blockSize))} does`;

  if (!Number.isInteger(band.blocks) || band.blocks < 1) return "A band needs a whole number of blocks, at least 1";

  if (start + band.blocks * addressCount(band.blockSize) > 2 ** 32) return "The band runs past 255.255.255.255";

  return null;
}

/** Why a range can't be a VNet's, or null when it can: not a CIDR, host bits set, too small, or overlapping a reserved range. */
function rangeProblem(range: string): string | null {
  const cidr = parseCidr(range);

  if (cidr === null) return `${range} ${notACidr}`;

  if (aligned(cidr.first, cidr.prefix) !== cidr.first) return `${range} doesn't start on a /${cidr.prefix} boundary: ${formatCidr({ first: aligned(cidr.first, cidr.prefix), prefix: cidr.prefix })} does`;

  if (cidr.prefix > smallestBlock) return `${range} ${tooSmall}`;

  const reserved = takenRanges({ networks: [], declared: [] }, { reserved: true }).find((entry) => overlap(entry.cidr, cidr));

  return reserved === undefined ? null : `${range} overlaps ${reserved.prefix}, which Container Apps reserves`;
}

/** The first input that is no range, as an `invalid` result, or null. */
function invalidInput(input: { band?: AddressBand; declared: string[]; override?: string }): AddressAllocation | null {
  const band = input.band === undefined ? null : bandProblem(input.band);

  if (input.band !== undefined && band !== null) return { kind: "invalid", argument: "band", value: `${input.band.start} × ${input.band.blocks} /${input.band.blockSize}`, problem: band };

  const declared = input.declared.find((range) => parseCidr(range) === null);

  if (declared !== undefined) return { kind: "invalid", argument: "taken-range", value: declared, problem: `${declared} ${notACidr}` };

  const override = input.override === undefined ? null : rangeProblem(input.override);

  return input.override === undefined || override === null ? null : { kind: "invalid", argument: "address-range", value: input.override, problem: override };
}

/**
 * Whether a range can be a VNet's: a usable IPv4 range of /25 or larger,
 * clear of Container Apps' reserved ranges and of every taken range. Used for
 * an override, and for the re-check after creating the VNet (the caller
 * leaves the VNet it just made out of `taken`).
 */
export function checkAddressRange(range: string, taken: TakenRanges): AddressAllocation {
  const invalid = invalidInput({ declared: taken.declared, override: range });
  const cidr = parseCidr(range);

  if (invalid !== null || cidr === null) return invalid ?? { kind: "invalid", argument: "address-range", value: range, problem: `${range} ${notACidr}` };

  const overlaps = takenRanges(taken, { reserved: false })
    .filter((entry) => overlap(entry.cidr, cidr))
    // VNets' ranges lowest address first, then the declared ones: Azure lists VNets in no promised order, and the notice shouldn't change between two runs.
    .toSorted((a, b) => Number(a.source === "declared") - Number(b.source === "declared") || a.cidr.first - b.cidr.first || a.cidr.prefix - b.cidr.prefix || a.source.localeCompare(b.source))
    .map(({ source, prefix }) => ({ source, prefix }));

  return overlaps.length === 0 ? { kind: "range", range, subnets: subnetsOf(cidr) } : { kind: "taken", range, overlaps };
}

/**
 * The block a group's scan starts at: SHA-256 of its lowercased full ID, the
 * first four bytes read big-endian, modulo the band's block count. A standard
 * hash through WebCrypto, so the CLI, a Worker and every machine get the same
 * block for the same group.
 */
async function startBlock(resourceGroupId: string, blocks: number): Promise<number> {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resourceGroupId.toLowerCase())));

  return digest.getUint32(0) % blocks;
}

/**
 * The range for a group's VNet. An override is used as given once
 * `checkAddressRange` passes it. Otherwise the scan starts at the group's
 * hashed block, always (also when the scan saw every VNet: one path, and
 * fewer clashes with networks azine can't see), and steps up a block at a
 * time, wrapping at the band's end, to the first block overlapping nothing
 * taken or reserved.
 */
export async function allocateAddressRange(input: AddressAllocationInput): Promise<AddressAllocation> {
  const band = input.band ?? defaultAddressBand;
  const invalid = invalidInput({ band, declared: input.taken.declared });

  if (invalid !== null) return invalid;

  if (input.override !== undefined) return checkAddressRange(input.override, input.taken);

  const start = parseAddress(band.start) ?? 0;
  const size = addressCount(band.blockSize);
  const from = await startBlock(input.resourceGroupId, band.blocks);
  const taken = takenRanges(input.taken, { reserved: true });

  for (let step = 0; step < band.blocks; step++) {
    const block = { first: start + ((from + step) % band.blocks) * size, prefix: band.blockSize };

    if (!taken.some((entry) => overlap(entry.cidr, block))) return { kind: "range", range: formatCidr(block), subnets: subnetsOf(block) };
  }

  return { kind: "band-full", band: { start: band.start, end: formatAddress(start + band.blocks * size - 1), blockSize: band.blockSize, blocks: band.blocks } };
}

/**
 * The Function Apps' subnet inside a range azine made: the /27 at `.96`,
 * after the Environment's /26 and the endpoints' /27. Null for anything
 * but a usable range.
 */
export function functionsSubnetOf(range: string): string | null {
  const cidr = parseCidr(range);

  if (cidr === null || cidr.prefix > smallestBlock) return null;

  return formatCidr({ first: aligned(cidr.first, cidr.prefix) + addressCount(26) + addressCount(27), prefix: 27 });
}

/** A range's prefix length (`/27` → 27), or null for anything but an IPv4 range in CIDR form. */
export function prefixLength(range: string): number | null {
  return parseCidr(range)?.prefix ?? null;
}

/**
 * The first free `/prefix` inside a VNet's ranges, on a `/prefix` boundary,
 * overlapping none of its subnets and none of Container Apps' reserved
 * ranges: where azine makes the endpoint subnet in a VNet someone else made.
 * The VNet's ranges in their order, each from its start. IPv6 and malformed
 * prefixes take nothing. Null when nothing fits.
 */
export function freeSubnetRange(vnetRanges: readonly string[], subnetRanges: readonly string[], prefix: number): string | null {
  const used = [...subnetRanges.flatMap((range) => parseCidr(range) ?? []), ...takenRanges({ networks: [], declared: [] }, { reserved: true }).map((entry) => entry.cidr)];
  const size = addressCount(prefix);

  for (const range of vnetRanges) {
    const cidr = parseCidr(range);

    if (cidr === null || cidr.prefix > prefix) continue;

    for (let first = aligned(cidr.first, cidr.prefix); first + size - 1 <= lastOf(cidr); first += size) {
      const block = { first, prefix };

      if (!used.some((entry) => overlap(entry, block))) return formatCidr(block);
    }
  }

  return null;
}
