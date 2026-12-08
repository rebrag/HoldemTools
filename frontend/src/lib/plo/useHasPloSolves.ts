// src/lib/plo/useHasPloSolves.ts
//
// Whether the signed-in account has a solved Pot-Limit Omaha spot, which is
// what decides whether the Hold'em Solutions page offers the way to the PLO
// one. Pot-Limit Omaha is not open to every account yet (the API's
// Solve:Plo:Enabled), and for an account with nothing solved /solutions/plo
// is an empty page pointing at a solver that will not take the game - so the
// switch is drawn only when there is something on the other side of it.
//
// One request to api/plo/solves per account per page session. A yes is kept
// (a published solve is never taken away), so an account that has one never
// asks again from this browser; a no, an API from before the feature and a
// failed request all read as no and are asked again on the next load.
import { useEffect, useState } from "react";
import { fetchPloSolves } from "./ploApi";

const KEY = (uid: string) => `ht.plo.hasSolves:${uid}`;

const remembered = (uid: string): boolean => {
  try {
    return localStorage.getItem(KEY(uid)) === "1";
  } catch {
    return false;
  }
};

/** In flight or answered, per account, so two mounts ask once. */
const asked = new Map<string, Promise<boolean>>();

function ask(uid: string): Promise<boolean> {
  let pending = asked.get(uid);
  if (!pending) {
    pending = fetchPloSolves().then((result) => {
      const has = result.state === "ok" && result.solves.length > 0;
      if (has) {
        try {
          localStorage.setItem(KEY(uid), "1");
        } catch {
          /* private mode: asked again next load */
        }
      }
      return has;
    });
    asked.set(uid, pending);
  }
  return pending;
}

export function useHasPloSolves(uid: string | null | undefined): boolean {
  const [has, setHas] = useState<boolean>(() => !!uid && remembered(uid));

  useEffect(() => {
    if (!uid) {
      setHas(false);
      return;
    }
    if (remembered(uid)) {
      setHas(true);
      return;
    }
    setHas(false);
    let live = true;
    void ask(uid).then((answer) => {
      if (live) setHas(answer);
    });
    return () => {
      live = false;
    };
  }, [uid]);

  return has;
}
