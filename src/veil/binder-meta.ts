/**
 * Display model for the binder's card details panel. Pure formatting only:
 * it reads the in-game card data and the pinned contract addresses already in
 * the bundle. It never fetches metadata, ownership or balances from chain.
 *
 * Card stats (cost / attack / health) and rules text are game data. The NFT's
 * own metadata is frozen on chain and can be older; `printedDiff()` says where.
 */
import { FACTIONS, schoolOf, type CardDef, type Faction } from "@/veil/cards";
import {
  cardPills,
  gemTier,
  rarityName,
  setBadge,
  type GemTier,
  type Pill,
} from "@/veil/card-meta";
import { ASHEN_NFT, BLAZAR_NFT, CARDS_NFT, KAGE_NFT } from "@/veil/deployed";
import { printedDiff, type PrintedField } from "@/veil/printed";

export const POLYGONSCAN = "https://polygonscan.com";

export type Trait = { label: string; value: string; faction?: Faction };

export type PrintedRow = { field: PrintedField; label: string; printed: string; current: string };

export type BinderMetaView = {
  name: string;
  text: string;
  flavor: string | null;
  faction: Faction;
  sealName: string;
  sealTone: string;
  rarity: string;
  gem: GemTier;
  kind: CardDef["kind"];
  traits: Trait[];
  keywords: Pill[];
  /** In-game stats, from the game card data. */
  gameStats: Trait[];
  tokenId: number | null;
  editionName: string;
  contract: string | null;
  owner: string | null;
  held: number | null;
  printed: PrintedRow[];
};

const EDITION_NAMES: Record<string, string> = {
  core: "Founding",
  blazar: "Blazar",
  kage: "Kage",
  ashen: "Ashen",
};

const PRINTED_LABELS: Record<PrintedField, string> = {
  name: "Name",
  text: "Text",
  cost: "Cost",
  atk: "Attack",
  hp: "Health",
};

/** The NFT edition contract that holds this card. Pinned addresses, no lookup. */
export function editionContract(edition: string | undefined): string | null {
  const address =
    edition === "ashen"
      ? ASHEN_NFT
      : edition === "kage"
        ? KAGE_NFT
        : edition === "blazar"
          ? BLAZAR_NFT
          : edition === "core"
            ? CARDS_NFT
            : "";
  return isHexAddress(address) ? address : null;
}

export function isHexAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** `0x7a8a…5e8a`. Returns "—" when there is nothing to show. */
export function shortHex(value: string | null | undefined, head = 6, tail = 4): string {
  if (!value) return "—";
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US").format(value);
}

export function formatTokenId(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `#${formatCount(value)}`;
}

export function polygonscanAddress(address: string): string {
  return `${POLYGONSCAN}/address/${address}`;
}

/** ERC-1155 token page on Polygonscan. */
export function polygonscanToken(contract: string, tokenId: number): string {
  return `${POLYGONSCAN}/token/${contract}?a=${tokenId}`;
}

function titleCase(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

export function binderMetaView(
  card: CardDef,
  opts: { held?: number | null; owner?: string | null } = {},
): BinderMetaView {
  const faction = FACTIONS.find((item) => item.id === card.faction);
  const badge = setBadge(card);
  const editionName = EDITION_NAMES[card.edition] ?? titleCase(String(card.edition ?? ""));

  const traits: Trait[] = [
    { label: "Seal", value: faction?.name ?? "Unknown", faction: card.faction },
    { label: "Set", value: badge.setNo ? `Set ${badge.setNo} · ${badge.name}` : badge.name },
    { label: "Format", value: badge.format === "standard" ? "Standard" : "Eternal only" },
    { label: "Type", value: schoolOf(card) },
  ];
  if (editionName && editionName !== badge.name && !badge.name.startsWith(editionName)) {
    traits.push({ label: "NFT edition", value: editionName });
  }

  const gameStats: Trait[] = [{ label: "Cost", value: formatCount(card.cost) }];
  if (card.kind === "unit") {
    gameStats.push(
      { label: "Attack", value: formatCount(card.atk) },
      { label: "Health", value: formatCount(card.hp) },
    );
  }

  const printed: PrintedRow[] = printedDiff(card).map((item) => ({
    field: item.field,
    label: PRINTED_LABELS[item.field],
    printed: String(item.printed),
    current: String(item.current),
  }));

  return {
    name: card.name,
    text: card.text,
    flavor: card.flavor && card.flavor !== card.text ? card.flavor : null,
    faction: card.faction,
    sealName: faction?.name ?? "Unknown",
    sealTone: faction?.seal ?? "",
    rarity: rarityName(card),
    gem: gemTier(card),
    kind: card.kind,
    traits,
    keywords: cardPills(card),
    gameStats,
    tokenId: Number.isFinite(card.tokenId) ? card.tokenId : null,
    editionName,
    contract: editionContract(card.edition),
    owner: isHexAddress(opts.owner) ? opts.owner : null,
    held: opts.held != null && Number.isFinite(opts.held) ? opts.held : null,
    printed,
  };
}
