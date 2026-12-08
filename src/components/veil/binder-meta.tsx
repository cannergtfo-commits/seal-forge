import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { CardFace } from "@/components/veil/card";
import { cardOf, type Faction } from "@/veil/cards";
import { metadataFor } from "@/veil/store";
import {
  binderMetaView,
  formatCount,
  formatTokenId,
  polygonscanAddress,
  polygonscanToken,
  shortHex,
} from "@/veil/binder-meta";
import "./binder-meta.css";

const SEAL_ART: Record<Faction, string> = {
  elf: "/assets/veil/seals/aureth.jpg",
  human: "/assets/veil/seals/veymar.jpg",
  goblin: "/assets/veil/seals/rixen.jpg",
  robot: "/assets/veil/seals/quorin.jpg",
  demon: "/assets/veil/seals/malrec.jpg",
  veil: "/assets/veil/seals/unbound.jpg",
};

/**
 * Binder card details. Replaces the raw JSON dump with a styled panel.
 * Display only: the values come from the in-game card data, the pinned edition
 * contract addresses, and the wallet the binder already read.
 */
export function BinderMetaPanel({
  defId,
  held,
  owner,
}: {
  defId: string;
  held: number | null;
  owner: string | null;
}) {
  const view = useMemo(() => {
    try {
      return binderMetaView(cardOf(defId), { held, owner });
    } catch {
      return null;
    }
  }, [defId, held, owner]);
  const raw = useMemo(() => {
    try {
      return JSON.stringify(metadataFor(defId), null, 2);
    } catch {
      return null;
    }
  }, [defId]);
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
  }, [defId]);

  if (!view) {
    return (
      <section className="bm-panel mt-4" aria-label="Card details">
        <p className="bm-empty">Details for this card are not available.</p>
      </section>
    );
  }

  const tokenHref =
    view.contract && view.tokenId != null ? polygonscanToken(view.contract, view.tokenId) : null;

  return (
    <section
      ref={ref}
      className="bm-panel mt-4"
      data-faction={view.faction}
      data-gem={view.gem}
      aria-label={`${view.name} details`}
    >
      <div className="bm-top">
        <div className="bm-card">
          <CardFace defId={defId} size="fill" inspect={false} />
        </div>
        <div className="bm-head">
          <p className="bm-kicker">Card details</p>
          <h2 className="bm-name">{view.name}</h2>
          <div className="bm-badges">
            <span className="bm-badge bm-badge-seal">
              <img src={SEAL_ART[view.faction]} alt="" draggable={false} className="bm-crest" />
              <span>
                {view.sealName}
                {view.sealTone ? <span className="bm-badge-sub"> · {view.sealTone}</span> : null}
              </span>
            </span>
            <span className="bm-badge bm-badge-rarity">
              <span className="bm-gem" aria-hidden />
              {view.rarity}
            </span>
            <span className="bm-badge bm-badge-kind">
              {view.kind === "unit" ? "Unit" : view.kind === "trap" ? "Trap" : "Spell"}
            </span>
          </div>
          {view.text && <p className="bm-text">{view.text}</p>}
          {view.flavor && <p className="bm-flavor">{view.flavor}</p>}
          {view.keywords.length > 0 && (
            <ul className="bm-keys" aria-label="Keywords">
              {view.keywords.map((item) => (
                <li key={item.id}>
                  <span
                    className="veil-pill"
                    data-pill={item.id}
                    title={`${item.label}: ${item.reminder}`}
                  >
                    <span className="veil-pill-icon" aria-hidden>
                      {item.icon}
                    </span>
                    <span className="veil-pill-label">{item.label}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="bm-mid">
          <div className="bm-section">
            <h3 className="bm-h">Traits</h3>
            <dl className="bm-traits">
              {view.traits.map((trait) => (
                <div key={trait.label} className="bm-trait">
                  <dt>{trait.label}</dt>
                  <dd>
                    {trait.faction && (
                      <span
                        className="seal-dot bm-trait-dot"
                        data-faction={trait.faction}
                        aria-hidden
                      />
                    )}
                    {trait.value || "—"}
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          <div className="bm-section">
            <h3 className="bm-h">
              In-game stats <span className="bm-h-note">from the game card data</span>
            </h3>
            <div className="bm-stats">
              {view.gameStats.map((stat) => (
                <div key={stat.label} className="bm-stat" data-stat={stat.label.toLowerCase()}>
                  <span className="bm-stat-orb">{stat.value}</span>
                  <span className="bm-stat-label">{stat.label}</span>
                </div>
              ))}
            </div>
            {view.printed.length > 0 && (
              <details className="bm-printed">
                <summary>The NFT's printed metadata shows older values</summary>
                <table className="bm-printed-table">
                  <thead>
                    <tr>
                      <th scope="col">Field</th>
                      <th scope="col">Printed on NFT</th>
                      <th scope="col">In game now</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.printed.map((row) => (
                      <tr key={row.field}>
                        <th scope="row">{row.label}</th>
                        <td>{row.printed}</td>
                        <td>{row.current}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="bm-note">
                  NFT metadata is frozen and can't change. The in-game card is what you play with.
                </p>
              </details>
            )}
          </div>
        </div>
      </div>

      <div className="bm-section">
        <h3 className="bm-h">On Polygon</h3>
        <dl className="bm-chain">
          <ChainRow
            label="Token ID"
            display={formatTokenId(view.tokenId)}
            copyValue={view.tokenId != null ? String(view.tokenId) : null}
            href={tokenHref}
            linkLabel="View token on Polygonscan"
            mono={false}
          />
          <ChainRow
            label="Contract"
            sub={view.editionName ? `${view.editionName} edition` : undefined}
            display={shortHex(view.contract)}
            title={view.contract ?? undefined}
            copyValue={view.contract}
            href={view.contract ? polygonscanAddress(view.contract) : null}
            linkLabel="View contract on Polygonscan"
          />
          <ChainRow
            label="Held by"
            sub={
              view.held != null
                ? `${formatCount(view.held)} ${view.held === 1 ? "copy" : "copies"} in this wallet`
                : undefined
            }
            display={shortHex(view.owner)}
            title={view.owner ?? undefined}
            copyValue={view.owner}
            href={view.owner ? polygonscanAddress(view.owner) : null}
            linkLabel="View wallet on Polygonscan"
          />
        </dl>
      </div>

      {raw && (
        <details className="bm-raw">
          <summary>View raw</summary>
          <pre>{raw}</pre>
        </details>
      )}
    </section>
  );
}

function ChainRow({
  label,
  sub,
  display,
  title,
  copyValue,
  href,
  linkLabel,
  mono = true,
}: {
  label: string;
  sub?: string;
  display: string;
  title?: string;
  copyValue: string | null;
  href: string | null;
  linkLabel: string;
  mono?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );

  function copy() {
    if (!copyValue) return;
    void navigator.clipboard
      ?.writeText(copyValue)
      .then(() => {
        setCopied(true);
        if (timer.current) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => undefined);
  }

  return (
    <div className="bm-chain-row">
      <dt>
        {label}
        {sub && <span className="bm-chain-sub">{sub}</span>}
      </dt>
      <dd>
        <span
          className={mono ? "bm-chain-value font-mono" : "bm-chain-value bm-chain-token"}
          title={title}
        >
          {display}
        </span>
        {copyValue && (
          <button
            type="button"
            className="bm-icon-btn"
            onClick={copy}
            aria-label={copied ? `${label} copied` : `Copy ${label.toLowerCase()}`}
            title={copied ? "Copied" : "Copy"}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden />
            )}
            <span className="bm-icon-text">{copied ? "Copied" : "Copy"}</span>
          </button>
        )}
        {href && (
          <a
            className="bm-icon-btn"
            href={href}
            target="_blank"
            rel="noreferrer"
            aria-label={linkLabel}
            title="Polygonscan"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
            <span className="bm-icon-text">Polygonscan</span>
          </a>
        )}
      </dd>
    </div>
  );
}
