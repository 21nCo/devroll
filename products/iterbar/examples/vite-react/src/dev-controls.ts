import { registerDevControl } from "@iterbar/controls";
import { getSession, subscribeSession, updateSession } from "./session";

// Dev controls for the bar's Dev sheet. main.tsx loads this module only in `vite dev`, so a production build has none.
const disposers = [
  registerDevControl(
    {
      id: "session.plan",
      label: "Signed-in plan",
      group: "Session",
      kind: "select",
      options: [{ id: "starter", label: "Starter" }, { id: "team", label: "Team" }],
      initial: getSession().plan,
    },
    (plan) => updateSession({ plan: plan === "team" ? "team" : "starter" }),
  ),
  registerDevControl(
    { id: "network.offline", label: "Offline mode (mock)", group: "Network", kind: "toggle" },
    (offline) => updateSession({ offline }),
  ),
  registerDevControl(
    { id: "session.summary", label: "Session", group: "Session", kind: "value" },
    (emit) => {
      const send = () => emit({ ...getSession() });
      send();
      return subscribeSession(send);
    },
  ),
];

import.meta.hot?.dispose(() => disposers.forEach((unregister) => unregister()));
