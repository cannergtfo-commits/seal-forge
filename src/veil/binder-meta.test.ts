import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CARDS } from "./cards.ts";
import { ASHEN_NFT, BLAZAR_NFT, CARDS_NFT, KAGE_NFT } from "./deployed.ts";
import {
  binderMetaView,
  editionContract,
  formatCount,
  formatTokenId,
  polygonscanToken,
  shortHex,
} from "./binder-meta.ts";

const OWNER = "0x82C7eb3CA2271F2813B2eC0372EA3f9F5e11EDD1";

describe("binder metadata view", () => {
  it("maps each NFT edition to its pinned contract", () => {
    assert.equal(editionContract("core"), CARDS_NFT);
    assert.equal(editionContract("blazar"), BLAZAR_NFT);
    assert.equal(editionContract("kage"), KAGE_NFT);
    assert.equal(editionContract("ashen"), ASHEN_NFT);
    assert.equal(editionContract("future"), null);
    assert.equal(editionContract(undefined), null);
  });

  it("uses the card's edition contract, not its set, for unbound cards on the Blazar edition", () => {
    const card = CARDS.find((item) => item.set === "founding" && item.edition === "blazar");
    assert.ok(card);
    const view = binderMetaView(card);
    assert.equal(view.contract, BLAZAR_NFT);
    assert.ok(
      view.traits.some((trait) => trait.label === "NFT edition" && trait.value === "Blazar"),
    );
  });

  it("labels traits with seal names, not internal faction ids", () => {
    const card = CARDS.find((item) => item.id === "treant");
    assert.ok(card);
    const view = binderMetaView(card, { held: 2, owner: OWNER });
    const seal = view.traits.find((trait) => trait.label === "Seal");
    assert.equal(seal?.value, "Aureth");
    assert.equal(view.sealName, "Aureth");
    assert.equal(view.held, 2);
    assert.equal(view.owner, OWNER);
  });

  it("hides attack and health for spells and traps", () => {
    const spell = CARDS.find((item) => item.kind !== "unit");
    assert.ok(spell);
    assert.deepEqual(
      binderMetaView(spell).gameStats.map((stat) => stat.label),
      ["Cost"],
    );
    const unit = CARDS.find((item) => item.kind === "unit");
    assert.ok(unit);
    assert.deepEqual(
      binderMetaView(unit).gameStats.map((stat) => stat.label),
      ["Cost", "Attack", "Health"],
    );
  });

  it("drops an owner that is not an address and a missing held count", () => {
    const view = binderMetaView(CARDS[0], { held: null, owner: "nope" });
    assert.equal(view.owner, null);
    assert.equal(view.held, null);
  });

  it("lists where the frozen NFT print differs from the game card", () => {
    const card = CARDS.find((item) => item.id === "shot");
    assert.ok(card);
    const rows = binderMetaView(card).printed;
    assert.ok(
      rows.some(
        (row) =>
          row.field === "name" && row.printed === "Precise Shot" && row.current === "True Bolt",
      ),
    );
  });

  it("formats ids and addresses for display", () => {
    assert.equal(shortHex(OWNER), "0x82C7…EDD1");
    assert.equal(shortHex(null), "—");
    assert.equal(formatTokenId(9), "#9");
    assert.equal(formatTokenId(null), "—");
    assert.equal(formatCount(1234), "1,234");
    assert.equal(polygonscanToken(CARDS_NFT, 9), `https://polygonscan.com/token/${CARDS_NFT}?a=9`);
  });
});
