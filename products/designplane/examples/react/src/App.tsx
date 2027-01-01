import { Button } from "./lib/Button";

/** The app itself. The canvas can show this page as a route tile next to the frames in src/design. */
export function App() {
  return (
    <main className="min-h-screen bg-ink px-5 py-14 text-fg md:px-10 md:py-20">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
        <p className="font-mono text-sm text-accent">relay</p>
        <h1 className="text-3xl font-medium tracking-tight md:text-5xl">Your deploys, in order.</h1>
        <p className="text-base text-muted md:text-lg">
          This is the app's home page. The landing page is still being designed: its sections are frames in{" "}
          <code className="font-mono text-fg">src/design/landing</code>.
        </p>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button href="#deploys">View deploys</Button>
          <Button href="#settings" variant="secondary">Settings</Button>
        </div>
      </div>
      <section id="deploys" className="mx-auto mt-14 flex w-full max-w-2xl flex-col gap-3">
        <h2 className="text-xl font-medium tracking-tight">Deploys</h2>
        <ul className="flex flex-col gap-2 text-base text-muted">
          <li>main to production, live</li>
          <li>fix/login to preview, waiting for checks</li>
        </ul>
      </section>
      <section id="settings" className="mx-auto mt-14 flex w-full max-w-2xl flex-col gap-3">
        <h2 className="text-xl font-medium tracking-tight">Settings</h2>
        <ul className="flex flex-col gap-2 text-base text-muted">
          <li>Production deploys need one approval</li>
          <li>Previews are removed after seven days</li>
        </ul>
      </section>
    </main>
  );
}
