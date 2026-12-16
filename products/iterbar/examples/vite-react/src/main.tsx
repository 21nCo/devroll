import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { SessionStatus } from "./session";

// Dev controls exist only in `vite dev`; a production build leaves this import out.
if (import.meta.env.DEV) void import("./dev-controls");

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
    <SessionStatus />
  </StrictMode>,
);
