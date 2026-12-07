import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Crown, Plus, RefreshCw, Swords, Trophy } from "lucide-react";
import { BzbBox } from "@/components/veil/bzb-box";
import { ConnectButton } from "@/components/veil/connect-button";
import { Ranked, type TourneySeat } from "@/components/veil/ranked";
import { usePlayer } from "@/veil/connect";
import { openSession } from "@/veil/game-session";
import { redactKey } from "@/veil/keys";
import { readSession, writeSession } from "@/veil/session";
import { BRACKET_SIZES, SPLIT_PRESETS, formatAmount, hostPrizeFloor, parseAmount, poolOf, sharesOf, type SplitPreset, type TourneyToken } from "@/veil/tournament-core";
import {
  approveBzbExact,
  approveCards,
  createOnChain,
  chainClockSkew,
  escrowCall,
  finalizeOnly,
  joinOnChain,
  myChainState,
  signedIn,
  tourneyConfig,
  tourneyDetail,
  tourneyList,
  tourneyOp,
  type MyChainState,
  type TourneyConfig,
  type TourneyDetail,
  type TourneySummary,
} from "@/veil/tourney-client";
import "./tournaments.css";

const UNIT: Record<TourneyToken, string> = { free: "", bzb: "BzB", pol: "POL" };
const GAS_NOTE = "Each transaction costs a little POL for gas (the amount shown in your wallet before you confirm).";

function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

function short(wallet: string) {
  return `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
}

/** "6 hours", "90 minutes": the escrow's review window between result and claims. */
function reviewWindow(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  return `${Math.round(seconds / 60)} minutes`;
}

function amount(wei: string, token: TourneyToken) {
  return `${formatAmount(wei)} ${UNIT[token]}`.trim();
}

function useNow(stepMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), stepMs);
    return () => window.clearInterval(timer);
  }, [stepMs]);
  return now;
}

function countdown(target: string | number, now: number): string {
  const ms = (typeof target === "number" ? target : Date.parse(target)) - now;
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "now";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function roundName(round: number, rounds: number): string {
  const left = rounds - round;
  if (left === 1) return "Final";
  if (left === 2) return "Semifinals";
  if (left === 3) return "Quarterfinals";
  return `Round ${round + 1}`;
}

function placeName(p: number) {
  return ["Champion", "Runner-up", "3rd", "4th", "5th", "6th", "7th", "8th"][p] ?? `${p + 1}th`;
}

/** Why a paid tournament is refunding, in player words. */
const REFUND_WHY: Record<string, string> = {
  underfilled: "Not enough players joined.",
  cancelled: "The tournament was cancelled.",
  expired: "No result landed in time.",
  vetoed: "The posted result was vetoed during its review window.",
  "signer-retired": "The results key for this tournament was rotated, so it can only refund.",
  "signer-mismatch": "This server cannot sign results for this tournament, so it can only refund.",
};

function statusLabel(t: TourneySummary): { text: string; cls: string } {
  if (t.status === "open") return { text: "Sign-ups open", cls: "" };
  if (t.status === "running") return { text: "Live", cls: "tn-badge-live" };
  if (t.status === "done") return t.claimableAt && Date.parse(t.claimableAt) > Date.now() + chainClockSkew() * 1000 ? { text: "Result under review", cls: "" } : { text: "Finished", cls: "" };
  if (t.status === "refund") {
    if (t.note === "underfilled") return { text: "Did not fill · refunds", cls: "" };
    if (t.note === "vetoed") return { text: "Result vetoed · refunds", cls: "" };
    if (t.note === "signer-retired" || t.note === "signer-mismatch") return { text: "Signer rotated · refunds", cls: "" };
    return { text: "Refunds open", cls: "" };
  }
  if (t.status === "pending") return { text: "Awaiting escrow", cls: "" };
  return { text: "Cancelled", cls: "" };
}

/* ======================================================================= root */

export function Tournaments({ onBack }: { onBack: () => void }) {
  const [tab, setTab] = useState<"open" | "mine" | "create">("open");
  const [selected, setSelected] = useState<string | null>(null);
  const [playing, setPlaying] = useState<TourneySeat | null>(null);
  const [config, setConfig] = useState<TourneyConfig | null>(null);
  const [lists, setLists] = useState<{ open: TourneySummary[]; mine: TourneySummary[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setLists(await tourneyList());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load tournaments.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void tourneyConfig()
      .then(setConfig)
      .catch(() => setConfig({ paid: false, feeBps: 0, resultDelay: 0, escrow: null, chainId: 137, bzb: "", cards: [] }));
  }, []);

  useEffect(() => {
    if (selected || playing) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => window.clearInterval(timer);
  }, [selected, playing, refresh]);

  if (playing) {
    const back = playing.id;
    return (
      <Ranked
        tourney={playing}
        onBack={() => {
          setPlaying(null);
          setSelected(back);
        }}
      />
    );
  }

  if (selected) {
    return <TourneyView id={selected} config={config} onBack={() => setSelected(null)} onPlay={setPlaying} />;
  }

  return (
    <div className="tn-root">
      <header className="tn-head">
        <div className="flex items-center gap-3">
          <button type="button" className="veil-btn" onClick={onBack}>
            Back
          </button>
          <div>
            <p className="tn-kicker">SEAL FORGE</p>
            <h1 className="tn-title">Tournaments</h1>
          </div>
        </div>
        <div className="bar-tools">
          <ConnectButton />
          <BzbBox />
        </div>
      </header>
      <main className="tn-wrap">
        <div className="tn-tabs" role="tablist" aria-label="Tournaments">
          {(
            [
              ["open", "Open"],
              ["mine", "My tournaments"],
              ["create", "Create"],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className="tn-tab" onClick={() => setTab(key)}>
              {key === "create" && <Plus className="mr-1 inline h-4 w-4" aria-hidden />}
              {label}
            </button>
          ))}
        </div>
        {tab === "open" && <OpenList rows={lists?.open ?? null} loading={loading} onOpen={setSelected} onRefresh={() => void refresh()} onCreate={() => setTab("create")} />}
        {tab === "mine" && <MineList rows={lists?.mine ?? null} onOpen={setSelected} />}
        {tab === "create" && (
          <CreateForm
            config={config}
            onCreated={(id) => {
              setTab("mine");
              setSelected(id);
            }}
          />
        )}
        {error && <p className="text-sm text-danger">{error}</p>}
      </main>
    </div>
  );
}

/* ======================================================================= list */

function TourneyCard({ t, onOpen }: { t: TourneySummary; onOpen: (id: string) => void }) {
  const now = useNow(15_000);
  const label = statusLabel(t);
  const fill = Math.round((t.joined / t.size) * 100);
  const pool = BigInt(t.pool);
  return (
    <button type="button" className="tn-card" onClick={() => onOpen(t.id)}>
      <div className="tn-card-top">
        <div>
          <div className="tn-card-name">{t.name}</div>
          <div className="tn-card-host">Hosted by {t.creatorName}</div>
        </div>
        <span className={cx("tn-badge", `tn-badge-${t.token}`)}>{t.token === "free" ? "Free" : t.token === "bzb" ? "BzB" : "POL"}</span>
      </div>
      <div className="tn-pool">
        {t.token === "free" ? (
          <>
            <Trophy className="h-5 w-5 text-brass" aria-hidden />
            <span className="tn-pool-num">Glory</span>
            <span className="tn-pool-unit">NO BUY-IN</span>
          </>
        ) : (
          <>
            <span className="tn-pool-num">{formatAmount(pool, 2)}</span>
            <span className="tn-pool-unit">{UNIT[t.token]} POOL{t.buyInsToPool && BigInt(t.buyIn) > 0n ? " · GROWS" : ""}</span>
          </>
        )}
      </div>
      <div className="tn-meta">
        <span>
          Buy-in <b>{t.token === "free" || BigInt(t.buyIn) === 0n ? "Free" : amount(t.buyIn, t.token)}</b>
        </span>
        <span>
          Bracket <b>{t.size}</b>
          {t.sizeMode === "random" ? " (random)" : ""}
        </span>
        <span>
          {t.status === "open" ? "Starts in" : Date.parse(t.startAt) > now ? "Was to start" : "Started"} <b>{t.status === "open" ? countdown(t.startAt, now) : new Date(t.startAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</b>
        </span>
      </div>
      {(t.cardPrizes.length > 0 || t.joinerBonus.length > 0) && (
        <div className="tn-bonus">
          {t.cardPrizes.map((p, i) => (
            <span key={`p${i}`}>
              {placeName(p.place)}: {p.amount}× {p.name}
            </span>
          ))}
          {t.joinerBonus.map((b, i) => (
            <span key={`b${i}`}>
              Every player: {b.amountEach}× {b.name}
            </span>
          ))}
        </div>
      )}
      <div className="tn-seats">
        <div className="flex justify-between text-xs text-ash">
          <span>
            {t.joined} / {t.size} seats
          </span>
          <span className={cx("tn-badge", label.cls)}>{label.text}</span>
        </div>
        <div className="tn-seat-bar" aria-hidden>
          <div className="tn-seat-fill" style={{ width: `${fill}%` }} />
        </div>
      </div>
    </button>
  );
}

function OpenList({ rows, loading, onOpen, onRefresh, onCreate }: { rows: TourneySummary[] | null; loading: boolean; onOpen: (id: string) => void; onRefresh: () => void; onCreate: () => void }) {
  const [token, setToken] = useState<"all" | TourneyToken>("all");
  const [size, setSize] = useState<number | 0>(0);
  const [maxBuyIn, setMaxBuyIn] = useState("");
  const shown = useMemo(() => {
    const cap = maxBuyIn.trim() ? parseAmount(maxBuyIn) : null;
    return (rows ?? []).filter((t) => (token === "all" || t.token === token) && (!size || t.size === size) && (cap === null || BigInt(t.buyIn) <= cap));
  }, [rows, token, size, maxBuyIn]);
  return (
    <section className="tn-panel grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="tn-h flex-1">Tournaments</h2>
        <button type="button" className="veil-btn" onClick={onRefresh} disabled={loading} aria-label="Refresh">
          <RefreshCw className={cx("h-4 w-4", loading && "animate-spin")} aria-hidden />
        </button>
      </div>
      <div className="tn-filters" aria-label="Filters">
        {(["all", "free", "bzb", "pol"] as const).map((key) => (
          <button key={key} type="button" className="tn-chip" aria-pressed={token === key} onClick={() => setToken(key)}>
            {key === "all" ? "Any entry" : key === "free" ? "Free" : key === "bzb" ? "BzB" : "POL"}
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-line" aria-hidden />
        {[0, ...BRACKET_SIZES].map((n) => (
          <button key={n} type="button" className="tn-chip" aria-pressed={size === n} onClick={() => setSize(n)}>
            {n ? `${n} seats` : "Any size"}
          </button>
        ))}
        <label className="ml-auto flex items-center gap-2 text-xs text-ash">
          Max buy-in
          <input className="tn-input" style={{ width: "6.5rem", minHeight: 36 }} inputMode="decimal" placeholder="any" value={maxBuyIn} onChange={(e) => setMaxBuyIn(e.target.value)} />
        </label>
      </div>
      {rows === null ? (
        <p className="tn-note">Loading tournaments…</p>
      ) : shown.length === 0 ? (
        <div className="rounded-md border border-dashed border-line px-4 py-8 text-center">
          <p className="text-sm text-ash">No tournaments match. Host one and the hall will see it here.</p>
          <button type="button" className="veil-btn veil-btn-primary mt-3" onClick={onCreate}>
            Create a tournament
          </button>
        </div>
      ) : (
        <>
          {(
            [
              ["Sign-ups open", shown.filter((t) => t.status === "open")],
              ["In progress", shown.filter((t) => t.status === "running")],
              ["Recently finished", shown.filter((t) => t.status !== "open" && t.status !== "running")],
            ] as const
          ).map(([title, group]) =>
            group.length ? (
              <div key={title} className="grid gap-2">
                <h3 className="tn-kicker">{title}</h3>
                <div className="tn-grid">
                  {group.map((t) => (
                    <TourneyCard key={t.id} t={t} onOpen={onOpen} />
                  ))}
                </div>
              </div>
            ) : null,
          )}
        </>
      )}
    </section>
  );
}

function MineList({ rows, onOpen }: { rows: TourneySummary[] | null; onOpen: (id: string) => void }) {
  if (!signedIn())
    return (
      <section className="tn-panel">
        <h2 className="tn-h">My tournaments</h2>
        <p className="tn-note mt-3">Connect a wallet and sign in to see the tournaments you host or joined.</p>
      </section>
    );
  return (
    <section className="tn-panel grid gap-4">
      <h2 className="tn-h">My tournaments</h2>
      {rows === null ? (
        <p className="tn-note">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="tn-note">Nothing yet. Join one from Open or host your own.</p>
      ) : (
        <div className="tn-grid">
          {rows.map((t) => (
            <TourneyCard key={t.id} t={t} onOpen={onOpen} />
          ))}
        </div>
      )}
    </section>
  );
}

/* ======================================================================= sign in */

function useSignIn() {
  const { key, address } = usePlayer();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // A stored session only counts for the wallet that is connected right now.
  const session = readSession();
  const ok = signedIn() && Boolean(address) && session?.address.toLowerCase() === address?.toLowerCase();
  async function signIn() {
    if (!address) {
      setError("Connect a wallet first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const opened = await openSession(key, address);
      writeSession({ token: opened.token, address: opened.address });
      setTick((n) => n + 1);
    } catch (err) {
      setError(redactKey(err instanceof Error ? err.message : "Sign-in failed.", key));
    } finally {
      setBusy(false);
    }
  }
  return { ok, signIn, busy, error, address, key, tick };
}

function SignInNote({ auth }: { auth: ReturnType<typeof useSignIn> }) {
  if (auth.ok) return null;
  return (
    <div className="tn-callout">
      <p className="text-sm text-bone">{auth.address ? "Sign in with your wallet so the bracket knows it is you. Signing is free." : "Connect a wallet (top right), then sign in."}</p>
      {auth.address && (
        <div className="tn-actions">
          <button type="button" className="veil-btn veil-btn-primary" disabled={auth.busy} onClick={() => void auth.signIn()}>
            {auth.busy ? "Signing…" : "Sign in"}
          </button>
        </div>
      )}
      {auth.error && <p className="text-sm text-danger">{auth.error}</p>}
    </div>
  );
}

/* ======================================================================= create */

type CardOwned = { id: string; name: string; balance: number };
type Steps = Array<{ label: string; state: "todo" | "busy" | "done" }>;

function TxSteps({ steps }: { steps: Steps }) {
  if (!steps.length) return null;
  return (
    <ol className="tn-txlist">
      {steps.map((step, i) => (
        <li key={step.label} className="tn-tx" data-state={step.state}>
          <span className="tn-tx-num">{step.state === "done" ? "✓" : i + 1}</span>
          <span>{step.label}</span>
          <span className="text-xs text-ash">{step.state === "busy" ? "confirm in wallet…" : step.state === "done" ? "done" : ""}</span>
        </li>
      ))}
    </ol>
  );
}

const STARTS = [
  [15, "15 min"],
  [30, "30 min"],
  [60, "1 hour"],
  [180, "3 hours"],
  [1440, "1 day"],
] as const;

export function CreateForm({ config, onCreated }: { config: TourneyConfig | null; onCreated: (id: string) => void }) {
  const auth = useSignIn();
  const paidOk = Boolean(config?.paid && config.escrow);
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [size, setSize] = useState<number | "random">(8);
  const [startIn, setStartIn] = useState(60);
  const [token, setToken] = useState<TourneyToken>("free");
  const [buyIn, setBuyIn] = useState("1");
  const [poolMode, setPoolMode] = useState<"buyins" | "fixed" | "both">("buyins");
  const [guaranteed, setGuaranteed] = useState("0");
  const [split, setSplit] = useState<SplitPreset>("winner");
  const [prizes, setPrizes] = useState<Array<{ card: string; amount: number; place: number }>>([]);
  const [bonus, setBonus] = useState<Array<{ card: string; amountEach: number }>>([]);
  const [owned, setOwned] = useState<CardOwned[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [steps, setSteps] = useState<Steps>([]);

  const paid = token !== "free";
  const seats = size === "random" ? 32 : size;
  const needsPool = paid && (poolMode === "fixed" || poolMode === "both");
  const buyInWei = paid ? parseAmount(buyIn) ?? 0n : 0n;
  const guaranteedWei = needsPool ? parseAmount(guaranteed) ?? 0n : 0n;
  const toPool = poolMode !== "fixed";

  useEffect(() => {
    if (step !== 2 || owned || !auth.address) return;
    void fetch(`/api/veilforge/profile?address=${auth.address}`)
      .then((res) => res.json())
      .then((data: { owned?: CardOwned[] }) => setOwned(data.owned ?? []))
      .catch(() => setOwned([]));
  }, [step, owned, auth.address]);

  const titles = ["Basics", "Entry & prizes", "Bonus cards", "Review"];
  const places = SPLIT_PRESETS[split].bps.length;

  function draftBody() {
    return {
      name,
      size,
      startInMinutes: startIn,
      token,
      buyIn: paid ? buyIn : "0",
      guaranteed: needsPool ? guaranteed : "0",
      buyInsToPool: toPool,
      split,
      cardPrizes: paid ? prizes : [],
      joinerBonus: paid ? bonus : [],
    };
  }

  function txPlan(): string[] {
    if (!paid) return [];
    const plan: string[] = [];
    if (token === "bzb" && guaranteedWei > 0n) plan.push(`Approve ${formatAmount(guaranteedWei)} BzB for the escrow (exact amount)`);
    if (prizes.length || bonus.length) plan.push("Let the escrow move the prize cards (one approval per card collection)");
    plan.push(token === "pol" && guaranteedWei > 0n ? `Create the tournament and lock ${formatAmount(guaranteedWei)} POL as the prize pool` : "Create the tournament on chain (locks your prize pool and cards)");
    return plan;
  }

  async function submit() {
    setBusy(true);
    setError(null);
    const plan = txPlan();
    let live: Steps = [{ label: "Save the tournament", state: "busy" }, ...plan.map((label) => ({ label, state: "todo" as const }))];
    const mark = (i: number, state: "busy" | "done") => {
      live = live.map((s, j) => (j === i ? { ...s, state } : s));
      setSteps(live);
    };
    setSteps(live);
    try {
      const made = await tourneyOp("create", { draft: draftBody() });
      mark(0, "done");
      if (!paid) {
        onCreated(made.id);
        return;
      }
      if (!config?.escrow || !made.chainArgs) throw new Error("Paid tournaments are not live yet.");
      let i = 1;
      if (token === "bzb" && guaranteedWei > 0n) {
        mark(i, "busy");
        await approveBzbExact(auth.key, config.bzb, config.escrow, guaranteedWei);
        mark(i++, "done");
      }
      if (prizes.length || bonus.length) {
        mark(i, "busy");
        await approveCards(auth.key, [...made.chainArgs.cards.map((c) => c.nft), ...made.chainArgs.bonuses.map((b) => b.nft)], config.escrow);
        mark(i++, "done");
      }
      mark(i, "busy");
      const hash = await createOnChain(auth.key, config.escrow, made.chainArgs);
      await tourneyOp("confirm", { id: made.id, txHash: hash });
      mark(i, "done");
      onCreated(made.id);
    } catch (err) {
      setError(redactKey(err instanceof Error ? err.message.split("\n")[0]! : "Could not create the tournament.", auth.key));
    } finally {
      setBusy(false);
    }
  }

  const minField = Math.max(2, SPLIT_PRESETS[split].bps.length);
  // L-2: when buy-ins go to the host, the prize must cover the smallest field's buy-ins (the escrow enforces this too).
  const hostFloor = paid && !toPool && buyInWei > 0n ? hostPrizeFloor(buyInWei, minField) : 0n;
  const underFloor = hostFloor > 0n && guaranteedWei < hostFloor;
  const canNext =
    step === 0 ? name.trim().length >= 3 : step === 1 ? (!paid || buyInWei > 0n || guaranteedWei > 0n || prizes.length > 0 || bonus.length > 0) && !underFloor : true;
  const feeBps = paid && config?.paid ? (config.feeBps ?? 0) : 0;
  const estPool = poolOf({ buyIn: buyInWei, guaranteed: guaranteedWei, buyInsToPool: toPool }, seats, feeBps);
  const feeNote =
    feeBps > 0
      ? ` A ${feeBps / 100}% platform fee (${feeBps} bps) is taken from buy-ins only when prizes are paid — never from a creator-funded prize pool, and never from refunds.`
      : "";

  return (
    <section className="tn-panel tn-panel-brass grid gap-4">
      <h2 className="tn-h">Create a tournament</h2>
      <div className="tn-steps" aria-label="Steps">
        {titles.map((title, i) => (
          <button key={title} type="button" className="tn-step" data-on={i === step} data-done={i < step} onClick={() => i < step && setStep(i)}>
            <span className="tn-step-dot">{i < step ? "✓" : i + 1}</span>
            <span>{title}</span>
          </button>
        ))}
      </div>
      <SignInNote auth={auth} />

      {step === 0 && (
        <div className="grid gap-4">
          <label className="tn-label">
            Name
            <input className="tn-input" maxLength={40} placeholder="Friday Night Seals" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="tn-label">
            Bracket size
            <div className="tn-pick-row">
              {BRACKET_SIZES.map((n) => (
                <button key={n} type="button" className="tn-pick" aria-pressed={size === n} onClick={() => setSize(n)}>
                  {n}
                </button>
              ))}
              <button type="button" className="tn-pick" aria-pressed={size === "random"} onClick={() => setSize("random")}>
                Random
              </button>
            </div>
            <span className="tn-note">{size === "random" ? "The server rolls 4, 8, 16 or 32 when you create it and shows everyone the result." : "Empty seats become byes: whoever draws one moves on automatically."}</span>
          </div>
          <div className="tn-label">
            Sign-ups close and round one starts in
            <div className="tn-pick-row">
              {STARTS.map(([min, label]) => (
                <button key={min} type="button" className="tn-pick" aria-pressed={startIn === min} onClick={() => setStartIn(min)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="grid gap-4">
          <div className="tn-label">
            Entry
            <div className="tn-pick-row">
              {(["free", "bzb", "pol"] as const).map((key) => (
                <button key={key} type="button" className="tn-pick" aria-pressed={token === key} disabled={key !== "free" && !paidOk} onClick={() => setToken(key)}>
                  {key === "free" ? "Free" : key === "bzb" ? "BzB" : "POL"}
                  {key !== "free" && !paidOk ? " · soon" : ""}
                </button>
              ))}
            </div>
            <span className="tn-note">
              {paidOk ? "Free brackets are for glory and need no transactions. BzB and POL brackets hold every buy-in, pool and prize card in the tournament escrow until winners claim." : "BzB and POL buy-ins are coming soon. Free tournaments work now."}
            </span>
          </div>
          {paid && (
            <>
              <label className="tn-label">
                Buy-in per player ({UNIT[token]})
                <input className="tn-input" inputMode="decimal" value={buyIn} onChange={(e) => setBuyIn(e.target.value)} />
              </label>
              <div className="tn-label">
                Prize pool
                <div className="tn-pick-row">
                  {(
                    [
                      ["buyins", "Buy-ins are the pool"],
                      ["fixed", "I set the prize"],
                      ["both", "My prize + buy-ins"],
                    ] as const
                  ).map(([key, label]) => (
                    <button key={key} type="button" className="tn-pick" aria-pressed={poolMode === key} onClick={() => setPoolMode(key)}>
                      {label}
                    </button>
                  ))}
                </div>
                {poolMode === "fixed" && (
                  <span className="tn-note tn-warn">
                    You fund the prize now and every buy-in goes to you after the final. Players see this before they join. Your prize must be at least {minField} buy-ins
                    {buyInWei > 0n ? ` (${formatAmount(hostFloor)} ${UNIT[token]})` : ""}, so the smallest field never pays you more than it can win.
                  </span>
                )}
              </div>
              {needsPool && (
                <label className="tn-label">
                  Your guaranteed prize ({UNIT[token]})
                  <input className="tn-input" inputMode="decimal" value={guaranteed} onChange={(e) => setGuaranteed(e.target.value)} />
                  {underFloor && (
                    <span className="text-xs text-danger">
                      At least {formatAmount(hostFloor)} {UNIT[token]} ({minField} × the buy-in) when buy-ins go to you.
                    </span>
                  )}
                </label>
              )}
            </>
          )}
          <div className="tn-label">
            Payout
            <div className="tn-pick-row">
              {(Object.keys(SPLIT_PRESETS) as SplitPreset[]).map((key) => (
                <button key={key} type="button" className="tn-pick" aria-pressed={split === key} disabled={SPLIT_PRESETS[key].bps.length > seats} onClick={() => setSplit(key)}>
                  {SPLIT_PRESETS[key].label}
                </button>
              ))}
            </div>
            {paid && (
              <span className="tn-note">
                If every seat fills, winners share about {formatAmount(estPool, 3)} {UNIT[token]}.{feeNote}
              </span>
            )}
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="grid gap-3">
          {!paid ? (
            <p className="tn-note">Card prizes are held by the tournament escrow, so they need a BzB or POL tournament (a 0 buy-in is fine). Go back to Entry to switch, or skip this step.</p>
          ) : (
            <>
              <p className="tn-note">Offer card NFTs from your wallet: a prize for a place, or a bonus every player can claim after the final. Joiner bonuses lock one set per seat; unused ones come back to you.</p>
              {owned === null ? (
                <p className="tn-note">{auth.address ? "Reading your cards…" : "Connect a wallet to offer cards."}</p>
              ) : owned.length === 0 ? (
                <p className="tn-note">This wallet holds no Seal Forge card NFTs.</p>
              ) : (
                <CardIncentives owned={owned} places={places} seats={seats} prizes={prizes} setPrizes={setPrizes} bonus={bonus} setBonus={setBonus} />
              )}
            </>
          )}
        </div>
      )}

      {step === 3 && (
        <div className="grid gap-3">
          <div className="tn-stats">
            <Stat k="Bracket" v={size === "random" ? "Random" : `${size} seats`} />
            <Stat k="Starts" v={STARTS.find(([m]) => m === startIn)?.[1] ?? `${startIn} min`} />
            <Stat k="Buy-in" v={paid && buyInWei > 0n ? `${formatAmount(buyInWei)} ${UNIT[token]}` : "Free"} />
            <Stat k="Payout" v={SPLIT_PRESETS[split].label.split(" · ")[0]!} />
          </div>
          {paid ? (
            <>
              <p className="text-sm text-bone">What your wallet will ask you to sign:</p>
              <TxSteps steps={steps.length ? steps : txPlan().map((label) => ({ label, state: "todo" }))} />
              <p className="tn-note">
                {GAS_NOTE} Approvals let the escrow take only what you set here. Funds sit in the escrow: you can cancel before the start for a full refund to everyone, and if the bracket does not fill or no result lands in time, everyone refunds and you reclaim your prize.{feeNote}
                {config?.resultDelay ? ` Prizes unlock ${reviewWindow(config.resultDelay)} after the result is posted; in that window a wrong result can be vetoed, which refunds everyone in full.` : ""}
              </p>
            </>
          ) : (
            <p className="tn-note">Free tournament: no transactions, no gas. You are seated automatically.</p>
          )}
        </div>
      )}

      {error && <p className="text-sm text-danger">{error}</p>}
      <div className="tn-actions">
        {step > 0 && (
          <button type="button" className="veil-btn" disabled={busy} onClick={() => setStep(step - 1)}>
            Back
          </button>
        )}
        {step < 3 ? (
          <button type="button" className="veil-btn veil-btn-primary" disabled={!canNext} onClick={() => setStep(step + 1)}>
            Next
          </button>
        ) : (
          <button type="button" className="veil-btn veil-btn-primary" disabled={busy || !auth.ok} onClick={() => void submit()}>
            {busy ? "Working…" : paid ? "Create and fund" : "Create tournament"}
          </button>
        )}
      </div>
    </section>
  );
}

function CardIncentives({
  owned,
  places,
  seats,
  prizes,
  setPrizes,
  bonus,
  setBonus,
}: {
  owned: CardOwned[];
  places: number;
  seats: number;
  prizes: Array<{ card: string; amount: number; place: number }>;
  setPrizes: (rows: Array<{ card: string; amount: number; place: number }>) => void;
  bonus: Array<{ card: string; amountEach: number }>;
  setBonus: (rows: Array<{ card: string; amountEach: number }>) => void;
}) {
  const [card, setCard] = useState(owned[0]?.id ?? "");
  const [count, setCount] = useState(1);
  const [target, setTarget] = useState<string>("0");
  const nameOf = (id: string) => owned.find((c) => c.id === id)?.name ?? id;
  const used = (id: string) => prizes.filter((p) => p.card === id).reduce((s, p) => s + p.amount, 0) + bonus.filter((b) => b.card === id).reduce((s, b) => s + b.amountEach * seats, 0);
  const have = owned.find((c) => c.id === card)?.balance ?? 0;
  const need = target === "join" ? count * seats : count;
  const fits = used(card) + need <= have;
  return (
    <div className="grid gap-3">
      <div className="grid gap-2 sm:grid-cols-[1fr_6rem_10rem_auto]">
        <select className="tn-select" value={card} onChange={(e) => setCard(e.target.value)} aria-label="Card">
          {owned.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} (you hold {c.balance})
            </option>
          ))}
        </select>
        <input className="tn-input" type="number" min={1} max={target === "join" ? 5 : 20} value={count} onChange={(e) => setCount(Math.max(1, Number(e.target.value) || 1))} aria-label="Copies" />
        <select className="tn-select" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Who gets it">
          {Array.from({ length: places }, (_, p) => (
            <option key={p} value={String(p)}>
              {placeName(p)}
            </option>
          ))}
          <option value="join">Every player (bonus)</option>
        </select>
        <button
          type="button"
          className="veil-btn"
          disabled={!card || !fits || (target === "join" ? bonus.length >= 2 : prizes.length >= 8)}
          onClick={() => {
            if (target === "join") setBonus([...bonus, { card, amountEach: count }]);
            else setPrizes([...prizes, { card, amount: count, place: Number(target) }]);
          }}
        >
          Add
        </button>
      </div>
      {!fits && <p className="text-xs text-danger">Not enough copies: that needs {need}, you have {have - used(card)} free.</p>}
      <div className="tn-bonus">
        {prizes.map((p, i) => (
          <span key={`p${i}`}>
            {placeName(p.place)}: {p.amount}× {nameOf(p.card)}{" "}
            <button type="button" aria-label="Remove" onClick={() => setPrizes(prizes.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
        {bonus.map((b, i) => (
          <span key={`b${i}`}>
            Every player: {b.amountEach}× {nameOf(b.card)} (locks {b.amountEach * seats}){" "}
            <button type="button" aria-label="Remove" onClick={() => setBonus(bonus.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="tn-stat">
      <div className="tn-stat-k">{k}</div>
      <div className="tn-stat-v">{v}</div>
    </div>
  );
}

/* ======================================================================= detail */

export function TourneyView({ id, config, onBack, onPlay }: { id: string; config: TourneyConfig | null; onBack: () => void; onPlay: (seat: TourneySeat) => void }) {
  const auth = useSignIn();
  const now = useNow();
  const [t, setT] = useState<TourneyDetail | null>(null);
  const [chain, setChain] = useState<MyChainState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [steps, setSteps] = useState<Steps>([]);

  const load = useCallback(async () => {
    try {
      setT(await tourneyDetail(id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the tournament.");
    }
  }, [id]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 4_000);
    return () => window.clearInterval(timer);
  }, [load, auth.tick]);

  const paid = t ? t.token !== "free" : false;
  const escrow = t?.escrow ?? config?.escrow ?? null;
  // Re-read the escrow every 15 s while a result is posted or refunds are open (veto, claim window, refunds).
  const [chainPulse, setChainPulse] = useState(0);
  useEffect(() => {
    if (!paid || !t || !["done", "refund"].includes(t.status)) return;
    const timer = window.setInterval(() => setChainPulse((n) => n + 1), 15_000);
    return () => window.clearInterval(timer);
  }, [paid, t?.status]);
  useEffect(() => {
    if (!t || !paid || !t.chainTid || !escrow || !auth.address) return;
    if (!["done", "refund", "cancelled", "open", "running"].includes(t.status)) return;
    let cancel = false;
    void myChainState(escrow, t.chainTid, auth.address)
      .then((state) => !cancel && setChain(state))
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, [t?.status, t?.chainTid, escrow, auth.address, paid, busy, chainPulse]);

  async function run(job: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await job();
      await load();
    } catch (err) {
      setError(redactKey(err instanceof Error ? err.message.split("\n")[0]! : "That did not work.", auth.key));
    } finally {
      setBusy(false);
      setSteps([]);
    }
  }

  async function join() {
    if (!t) return;
    await run(async () => {
      if (!paid) {
        setT(await tourneyOp("join", { id }));
        return;
      }
      if (!escrow || !t.chainTid || !config) throw new Error("Paid tournaments are not live yet.");
      const buyIn = BigInt(t.buyIn);
      let live: Steps = [
        ...(t.token === "bzb" && buyIn > 0n ? [{ label: `Approve ${formatAmount(buyIn)} BzB (exact buy-in)`, state: "todo" as const }] : []),
        { label: t.token === "pol" && buyIn > 0n ? `Join and pay ${formatAmount(buyIn)} POL` : "Join on chain", state: "todo" },
      ];
      setSteps(live);
      const mark = (i: number, state: "busy" | "done") => {
        live = live.map((s, j) => (j === i ? { ...s, state } : s));
        setSteps(live);
      };
      let i = 0;
      if (t.token === "bzb" && buyIn > 0n) {
        mark(i, "busy");
        await approveBzbExact(auth.key, config.bzb, escrow, buyIn);
        mark(i++, "done");
      }
      mark(i, "busy");
      const hash = await joinOnChain(auth.key, escrow, t.chainTid, t.token === "pol", buyIn);
      mark(i, "done");
      setT(await tourneyOp("join", { id, txHash: hash }));
    });
  }

  if (!t) {
    return (
      <div className="tn-root">
        <header className="tn-head">
          <button type="button" className="veil-btn" onClick={onBack}>
            Back
          </button>
        </header>
        <main className="tn-wrap">{error ? <p className="text-sm text-danger">{error}</p> : <p className="tn-note">Loading…</p>}</main>
      </div>
    );
  }

  const label = statusLabel(t);
  const pool = BigInt(t.pool);
  const shares = sharesOf(pool, t.split);
  const you = t.you;
  const myPlace = you?.place ?? null;
  const champion = t.winners?.[0] ?? null;
  const nameOf = (wallet: string) => t.players.find((p) => p.wallet === wallet)?.name ?? short(wallet);
  const openSeat = t.status === "open" && Date.parse(t.startAt) > now && t.joined < t.size;
  const paidBlocked = paid && !(config?.paid && escrow);

  return (
    <div className="tn-root">
      <header className="tn-head">
        <div className="flex items-center gap-3">
          <button type="button" className="veil-btn" onClick={onBack}>
            Back
          </button>
          <div>
            <p className="tn-kicker">TOURNAMENT · HOSTED BY {t.creatorName.toUpperCase()}</p>
            <h1 className="tn-title">{t.name}</h1>
          </div>
        </div>
        <div className="bar-tools">
          <ConnectButton />
        </div>
      </header>
      <main className="tn-wrap">
        <div className="tn-detail-top">
          <section className="tn-panel grid gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cx("tn-badge", `tn-badge-${t.token}`)}>{t.token === "free" ? "Free" : t.token === "bzb" ? "BzB" : "POL"}</span>
              <span className={cx("tn-badge", label.cls)}>{label.text}</span>
              {t.sizeMode === "random" && <span className="tn-badge">Random size · rolled {t.size}</span>}
            </div>
            <div className="tn-stats">
              <Stat k="Pool" v={t.token === "free" ? "Glory" : amount(t.pool, t.token)} />
              <Stat k="Buy-in" v={t.token === "free" || BigInt(t.buyIn) === 0n ? "Free" : amount(t.buyIn, t.token)} />
              <Stat k="Seats" v={`${t.joined} / ${t.size}`} />
              <Stat k={t.status === "open" ? "Starts in" : Date.parse(t.startAt) > now ? "Was to start" : "Started"} v={t.status === "open" ? countdown(t.startAt, now) : new Date(t.startAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} />
            </div>
            <div className="tn-payouts">
              {t.split.map((bps, p) => (
                <div key={p} className="tn-payout">
                  <span>
                    {placeName(p)} · {bps / 100}%
                  </span>
                  <span>
                    {t.token !== "free" && <b>{amount(shares[p]!.toString(), t.token)}</b>}
                    {t.cardPrizes
                      .filter((c) => c.place === p)
                      .map((c) => ` + ${c.amount}× ${c.name}`)
                      .join("")}
                    {t.token === "free" && !t.cardPrizes.some((c) => c.place === p) && <span className="text-ash">Bragging rights</span>}
                  </span>
                </div>
              ))}
              {t.joinerBonus.map((b, i) => (
                <div key={`b${i}`} className="tn-payout">
                  <span>Every player</span>
                  <span>
                    {b.amountEach}× {b.name}
                  </span>
                </div>
              ))}
              {paid && !t.buyInsToPool && BigInt(t.buyIn) > 0n && (
                <p className="tn-note tn-warn">
                  Heads up: the host keeps every buy-in ({amount(t.buyIn, t.token)} each). Winners share only the host&apos;s prize of {amount(t.guaranteed, t.token)}
                  {t.cardPrizes.length ? " plus the card prizes" : ""}.
                </p>
              )}
            </div>
          </section>

          <section className="grid content-start gap-3">
            <SignInNote auth={auth} />
            {paidBlocked && (
              <div className="tn-callout">
                <p className="text-sm">
                  {t.chainTid && t.escrow
                    ? "New paid sign-ups are paused on this server. Claims and refunds still go straight to the escrow below."
                    : "Paid tournaments are coming soon on this server. You can browse, but joining is switched off."}
                </p>
              </div>
            )}

            {you?.match && t.status === "running" && (
              <div className="tn-callout">
                <p className="tn-kicker">YOUR MATCH · {roundName(you.match.round, Math.log2(t.size))}</p>
                <p className="tn-callout-big">vs {you.match.rival.name}</p>
                {you.match.deadline && !you.match.live && (
                  <p className="text-sm text-ash">
                    Check in within <span className="tn-timer" data-urgent={Date.parse(you.match.deadline) - now < 60_000}>{countdown(you.match.deadline, now)}</span> or the seat is forfeited.
                  </p>
                )}
                <div className="tn-actions">
                  <button type="button" className="veil-btn veil-btn-primary" onClick={() => onPlay({ id: t.id, title: t.name, rival: you.match!.rival.name })}>
                    <Swords className="h-4 w-4" aria-hidden />
                    {you.match.live ? "Return to the table" : "Play now"}
                  </button>
                </div>
              </div>
            )}

            {t.status === "done" && champion && (
              <div className="tn-crown">
                <Crown className="mx-auto h-7 w-7 text-brass" aria-hidden />
                <p className="tn-kicker mt-1">CHAMPION</p>
                <p className="tn-crown-name">{nameOf(champion)}</p>
              </div>
            )}

            <div className="tn-panel grid gap-3">
              <h2 className="tn-h">{t.status === "open" ? "Sign up" : t.status === "done" ? "Prizes" : "Your seat"}</h2>
              {openSeat && !you?.joined && (
                <>
                  <p className="tn-note">
                    {paid
                      ? `${t.token === "bzb" && BigInt(t.buyIn) > 0n ? "Two steps: approve the exact buy-in, then join." : "One transaction: join and pay."} ${GAS_NOTE} Your buy-in is held by the escrow, not the host.${config?.feeBps ? ` A ${config.feeBps / 100}% platform fee comes out of buy-ins only when prizes are paid — refunds are always 100%.` : ""}${config?.resultDelay ? ` Prizes unlock ${reviewWindow(config.resultDelay)} after the result is posted.` : ""}`
                      : "Free to join. No transactions."}
                  </p>
                  <TxSteps steps={steps} />
                  <div className="tn-actions">
                    <button type="button" className="veil-btn veil-btn-primary" disabled={busy || !auth.ok || paidBlocked} onClick={() => void join()}>
                      {busy ? "Joining…" : paid && BigInt(t.buyIn) > 0n ? `Pay ${amount(t.buyIn, t.token)} and join` : "Join tournament"}
                    </button>
                  </div>
                </>
              )}
              {t.status === "open" && you?.joined && (
                <>
                  <p className="text-sm text-bone">You're in. Round one starts in {countdown(t.startAt, now)}. Keep this screen open or come back at the start: your match waits {5} minutes for you to check in.</p>
                  <div className="tn-actions">
                    {!paid && (
                      <button type="button" className="veil-btn" disabled={busy} onClick={() => void run(async () => setT(await tourneyOp("leave", { id })))}>
                        Leave
                      </button>
                    )}
                  </div>
                </>
              )}
              {t.status === "open" && !openSeat && !you?.joined && <p className="tn-note">{t.joined >= t.size ? "The bracket is full." : "Sign-ups are closed."}</p>}
              {t.status === "running" && !you?.match && <p className="tn-note">{you?.out ? "You're out of this one. The bracket keeps updating below." : you?.joined ? "Waiting for your next opponent…" : "This bracket is underway."}</p>}

              {you?.creator && t.status === "open" && (
                <div className="tn-actions">
                  <button
                    type="button"
                    className="veil-btn"
                    disabled={busy || (paid && paidBlocked)}
                    onClick={() =>
                      void run(async () => {
                        if (paid && escrow && t.chainTid) await escrowCall(auth.key, escrow, "cancel", t.chainTid);
                        setT(await tourneyOp("cancel", { id }));
                      })
                    }
                  >
                    Cancel tournament
                  </button>
                </div>
              )}
              {you?.creator && t.status === "pending" && (
                <div className="tn-actions">
                  <button type="button" className="veil-btn" disabled={busy} onClick={() => void run(async () => setT(await tourneyOp("cancel", { id })))}>
                    Discard draft
                  </button>
                </div>
              )}

              {paid && escrow && t.chainTid && chain && (
                <ClaimPanel t={t} chain={chain} myPlace={myPlace} busy={busy} shares={shares} escrow={escrow} run={run} localKey={auth.key} />
              )}
              {!paid && t.status === "done" && <p className="tn-note">{myPlace !== null ? `You finished ${placeName(myPlace)}. Free brackets pay glory only.` : "Free bracket: glory only."}</p>}
              {(t.status === "cancelled" || t.status === "refund") && !paid && <p className="tn-note">{t.note === "underfilled" ? "Not enough players signed up, so this one was called off." : "This tournament was cancelled."}</p>}
              {error && <p className="text-sm text-danger">{error}</p>}
            </div>
          </section>
        </div>

        <section className="tn-panel grid gap-3">
          <h2 className="tn-h">Bracket</h2>
          {t.bracket ? (
            <BracketGrid t={t} me={auth.address?.toLowerCase() ?? null} />
          ) : (
            <>
              <p className="tn-note">Seats are drawn at random when sign-ups close. Empty seats become byes.</p>
              <div className="flex flex-wrap gap-2">
                {t.players.map((p) => (
                  <span key={p.wallet} className="tn-badge" style={{ textTransform: "none", letterSpacing: 0 }}>
                    {p.name}
                  </span>
                ))}
                {Array.from({ length: Math.max(0, t.size - t.players.length) }, (_, i) => (
                  <span key={`e${i}`} className="tn-badge" style={{ opacity: 0.45 }}>
                    open seat
                  </span>
                ))}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

function BracketGrid({ t, me }: { t: TourneyDetail; me: string | null }) {
  const rounds = t.bracket!;
  return (
    <div className="tn-bracket-scroll">
      <div className="tn-bracket">
        {rounds.map((row, r) => (
          <div key={r} className="tn-round">
            <div className="tn-round-name">{roundName(r, rounds.length)}</div>
            {row.map((m) => {
              const mine = Boolean(me && m.state === "ready" && (m.a?.wallet === me || m.b?.wallet === me));
              const seat = (side: typeof m.a, other: typeof m.a) => {
                if (side === undefined) return { text: "To be decided", tbd: true as const };
                if (side === null) return { text: m.state === "done" && other ? "Bye" : "Empty seat", empty: true as const };
                return { text: side.name, wallet: side.wallet };
              };
              const a = seat(m.a, m.b);
              const b = seat(m.b, m.a);
              const winA = m.state === "done" && m.winner && m.a && m.winner === m.a.wallet;
              const winB = m.state === "done" && m.winner && m.b && m.winner === m.b.wallet;
              const tag = m.state === "ready" ? (m.live ? "Live" : "Ready") : m.via === "forfeit" ? "Forfeit" : m.via === "noshow" ? "No-show" : m.via === "stale" ? "Timed out" : "";
              return (
                <div key={m.slot} className="tn-match" data-state={m.state} data-mine={mine}>
                  {[
                    [a, winA, m.a],
                    [b, winB, m.b],
                  ].map(([info, win, side], i) => {
                    const s = info as ReturnType<typeof seat>;
                    return (
                      <div
                        key={i}
                        className="tn-match-seat"
                        data-win={m.state === "done" && side ? String(Boolean(win)) : undefined}
                        data-empty={"empty" in s ? "true" : undefined}
                        data-tbd={"tbd" in s ? "true" : undefined}
                      >
                        <span className="truncate">
                          {win ? "▸ " : ""}
                          {s.text}
                          {"wallet" in s && s.wallet === me ? " (you)" : ""}
                        </span>
                        {i === 0 && tag && <span className="tn-match-tag">{tag}</span>}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function ClaimPanel({
  t,
  chain,
  myPlace,
  busy,
  shares,
  escrow,
  run,
  localKey,
}: {
  t: TourneyDetail;
  chain: MyChainState;
  myPlace: number | null;
  busy: boolean;
  shares: bigint[];
  escrow: string;
  run: (job: () => Promise<void>) => Promise<void>;
  localKey: `0x${string}` | null;
}) {
  const now = useNow(1_000);
  const tid = t.chainTid!;
  const rows: ReactNode[] = [];
  const sig = t.resultSig as `0x${string}` | null;
  const finalized = chain.status === 2;
  // Chain time, not device time: the escrow decides when claims open.
  const chainNow = Math.floor(now / 1000) + chain.clockSkew;
  const waitLeft = finalized ? chain.claimableAt - chainNow : 0;
  const claimsOpen = finalized && waitLeft <= 0;
  const opensAt = chain.claimableAt ? new Date((chain.claimableAt - chain.clockSkew) * 1000) : null;
  const myBit = myPlace !== null ? 1 << myPlace : 0;
  const myCards = myPlace !== null ? t.cardPrizes.filter((c) => c.place === myPlace) : [];

  if (t.status === "done" && sig && t.winners && chain.status !== 3) {
    // Step 1: anyone posts the signed result. That starts the review window.
    if (!finalized) {
      rows.push(
        <div key="post" className="tn-callout">
          <p className="tn-kicker">STEP 1 OF 2 · POST THE RESULT</p>
          <p className="text-sm text-bone">
            The server signed the final standings. Posting them to the escrow starts a review window; prizes can be claimed once it ends. Anyone can post it, and it only needs to happen once.
          </p>
          <p className="tn-note">{GAS_NOTE}</p>
          <div className="tn-actions">
            <button type="button" className="veil-btn veil-btn-primary" disabled={busy} onClick={() => void run(async () => void (await finalizeOnly(localKey, escrow, tid, t.winners!, sig)))}>
              Post the result
            </button>
          </div>
        </div>,
      );
    }
    // Step 2: under review, then claim.
    if (finalized && !claimsOpen) {
      rows.push(
        <div key="review" className="tn-callout">
          <p className="tn-kicker">STEP 2 OF 2 · CLAIMS OPEN IN</p>
          <p className="tn-countdown" aria-live="polite">
            {countdown((chain.claimableAt - chain.clockSkew) * 1000, now)}
          </p>
          <p className="tn-note">
            {opensAt ? `At ${opensAt.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}. ` : ""}
            The result is under review. If it were wrong, the Seal Forge Safe can veto it in this window, and then every player gets a 100% refund. No one, including the Safe, can take the prize pool.
          </p>
        </div>,
      );
    }
    if (myPlace !== null && !chain.placeClaimed[myPlace]) {
      rows.push(
        <div key="prize" className="tn-callout">
          <p className="tn-kicker">YOU PLACED {placeName(myPlace).toUpperCase()}</p>
          <p className="tn-callout-big">
            {amount(shares[myPlace]!.toString(), t.token)}
            {myCards.map((c) => ` + ${c.amount}× ${c.name}`).join("")}
          </p>
          <p className="tn-note">{claimsOpen ? `One transaction sends your prize to this wallet. ${GAS_NOTE}` : finalized ? "Your claim button unlocks when the countdown ends." : "Post the result first, then claim after the review window."}</p>
          <div className="tn-actions">
            <button type="button" className="veil-btn veil-btn-primary" disabled={busy || !claimsOpen} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "claim", tid)))}>
              <Trophy className="h-4 w-4" aria-hidden />
              Claim prize
            </button>
            {myCards.length > 0 && (
              <button type="button" className="veil-btn" disabled={busy || !claimsOpen} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "claimTokensOnly", tid)))}>
                Claim {UNIT[t.token]} only
              </button>
            )}
          </div>
          {myCards.length > 0 && <p className="tn-note">Use &ldquo;{UNIT[t.token]} only&rdquo; if this wallet cannot hold card NFTs; your cards stay claimable later.</p>}
        </div>,
      );
    } else if (myPlace !== null && chain.cardsPending & myBit) {
      rows.push(
        <div key="cards" className="tn-actions">
          <button type="button" className="veil-btn veil-btn-primary" disabled={busy} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "claimCards", tid)))}>
            Claim your prize cards
          </button>
        </div>,
      );
    } else if (myPlace !== null) rows.push(<p key="claimed" className="text-sm text-bone">Prize claimed. Well fought.</p>);
    if (chain.entrant && t.joinerBonus.length && !chain.bonusClaimed) {
      rows.push(
        <div key="bonus" className="tn-actions">
          <button type="button" className="veil-btn veil-btn-primary" disabled={busy || !claimsOpen} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "claimJoinerBonus", tid)))}>
            Claim joiner bonus
          </button>
        </div>,
      );
    }
    if (t.you?.creator && !chain.hostClaimed && finalized && (!t.buyInsToPool || t.joinerBonus.length > 0)) {
      rows.push(
        <div key="host" className="tn-actions">
          <button type="button" className="veil-btn" disabled={busy || !claimsOpen} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "claimHost", tid)))}>
            Claim host share
          </button>
        </div>,
      );
    }
    if (claimsOpen && myPlace === null && !t.you?.creator) rows.push(<p key="wait" className="tn-note">Claims are open. Winners collect their prizes from the escrow.</p>);
  } else if (t.status === "done" && chain.status !== 3) {
    rows.push(<p key="sign" className="tn-note">The result is being signed. Refresh in a moment.</p>);
  }
  const why = REFUND_WHY[t.note] ?? (chain.status === 3 && chain.claimableAt > 0 ? REFUND_WHY.vetoed : "No result landed in time.");
  if (chain.refundable) {
    if (chain.entrant && !chain.refunded && BigInt(t.buyIn) > 0n) {
      rows.push(
        <div key="refund" className="tn-callout">
          <p className="tn-kicker">REFUND · 100%</p>
          <p className="text-sm text-bone">{why} Your full buy-in is waiting in the escrow.</p>
          <div className="tn-actions">
            <button type="button" className="veil-btn veil-btn-primary" disabled={busy} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "refund", tid)))}>
              Refund {amount(t.buyIn, t.token)}
            </button>
          </div>
        </div>,
      );
    } else if (chain.refunded) rows.push(<p key="refunded" className="text-sm text-bone">Buy-in refunded.</p>);
    else if (chain.entrant) rows.push(<p key="why" className="tn-note">{why}</p>);
    if (t.you?.creator && !chain.hostClaimed) {
      rows.push(
        <div key="reclaim" className="tn-actions">
          <button type="button" className="veil-btn" disabled={busy} onClick={() => void run(async () => void (await escrowCall(localKey, escrow, "reclaim", tid)))}>
            Reclaim your pool and cards
          </button>
        </div>,
      );
    }
  } else if (t.status === "refund" && chain.status === 1) {
    const end = new Date(Date.parse(t.startAt) + t.playHours * 3_600_000);
    rows.push(
      <p key="later" className="tn-note">
        {why} The escrow opens refunds when the play window ends ({end.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}).
      </p>,
    );
  }
  if (!rows.length) return null;
  return <div className="grid gap-3">{rows}</div>;
}
