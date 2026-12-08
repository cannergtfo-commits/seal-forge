import { useEffect, useState } from "react";
import { readBzb, type BzbQuote } from "@/veil/bzb";
import { usePlayer } from "@/veil/connect";

export function useBzbQuote() {
  const { ready, address } = usePlayer();
  const [quote, setQuote] = useState<BzbQuote | null>(null);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    if (!ready) return;
    let cancel = false;
    let retry = 0;
    const load = () => {
      void readBzb(address)
        .then((next) => {
          if (cancel) return;
          setQuote(next);
          setFailed(false);
        })
        .catch(() => {
          if (cancel) return;
          setFailed(true);
          retry = window.setTimeout(load, 8_000);
        });
    };
    load();
    const timer = window.setInterval(load, 45_000);
    return () => {
      cancel = true;
      window.clearInterval(timer);
      window.clearTimeout(retry);
    };
  }, [ready, address, again]);

  return { ready, address, quote, failed, retry: () => setAgain((value) => value + 1) };
}

export function BzbBox() {
  const { ready, address, quote, failed, retry } = useBzbQuote();
  const stale = Boolean(address && !quote && failed);
  const amount = stale ? "Can't read" : !ready || (address && !quote) ? "…" : (quote?.amount ?? "—");
  const value = !address ? "No wallet" : stale ? "" : (quote?.usd ?? "");
  return (
    <div className="veil-box shrink-0 rounded-sm px-2.5 py-1.5 text-right">
      <p className="text-xs tracking-widest text-brass">BZB</p>
      <p className="font-mono text-sm leading-tight">{amount}</p>
      {stale ? (
        <button type="button" className="font-mono text-xs leading-tight text-brass underline" onClick={retry}>
          Retry
        </button>
      ) : (
        <p className="font-mono text-xs leading-tight text-ash">{value}</p>
      )}
    </div>
  );
}
