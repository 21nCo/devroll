import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { SessionStatus } from "./session";

// Dev controls exist only in `vite dev`: a build, even one run with NODE_ENV=development, has no `import.meta.hot`
// and leaves this import out.
if (import.meta.env.DEV && import.meta.hot) void import("./dev-controls");

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
    <SessionStatus />
  </StrictMode>,
);
